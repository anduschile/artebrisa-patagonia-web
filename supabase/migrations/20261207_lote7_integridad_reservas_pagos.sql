-- ─── Lote 7 / 7B — Integridad de reservas y pagos ─────────────────────────────────
-- PREPARADA, NO APLICADA. Probada contra PostgreSQL local (tests/lote7-integridad-sql.test.mjs).
-- Aditiva y reversible (rollback: supabase/ops/lote7_rollback.sql). No cambia tarifas, políticas ni datos existentes.
--
-- Qué agrega:
--  1. core_calcular_total_estadia(): total CLP de una estadía con las tarifas de la base (tarifa del día > 0; si no, base_price;
--     una noche sin precio válido => NULL = no verificable). Misma regla que src/data/stayQuote.js y que el bot.
--  2. Trigger core_reservations_guard() (BEFORE INSERT/UPDATE) con DOS defensas atómicas:
--     a) Antisolapamiento por unidad: serializa por unidad con un bloqueo asesor y rechaza (SQLSTATE 23P01) una reserva
--        activa que se solape en [check_in, check_out) con otra activa. Activas = confirmed, blocked y inquiry NO vencida
--        (4 h; 2 h si notes contiene [ULTIMO_MOMENTO], igual que web y bot). Salida y entrada el mismo día NO se solapan.
--        Las filas importadas por iCal (external_source = 'ical') están exentas: reflejan hechos de otra plataforma y la
--        sincronización nunca debe fallar por ellas (el conflicto lo resuelve una persona). Sí bloquean a las internas.
--     b) Consultas creadas por el rol anónimo (sitio web): el servidor fija el importe (quoted_total/nights/currency) con las
--        tarifas de la base y descarta cualquier campo de pago o de origen externo enviado por el navegador. Sin tarifa
--        verificable la consulta se rechaza (mensaje TARIFA_NO_VERIFICABLE).
--  3. Índice único en payment_id: una misma operación de pago no puede quedar aplicada a dos reservas.
--
-- Pre-verificación (solo lectura) antes de aplicar; ambas deben dar 0 filas:
--   select payment_id, count(*) from core_reservations where payment_id is not null group by 1 having count(*) > 1;
--   select a.id, b.id from core_reservations a join core_reservations b on a.unit_id = b.unit_id and a.id < b.id
--    and a.check_in < b.check_out and a.check_out > b.check_in and a.status in ('confirmed','blocked') and b.status in ('confirmed','blocked')
--    and a.check_out >= current_date and coalesce(a.external_source,'') <> 'ical' and coalesce(b.external_source,'') <> 'ical';

create or replace function public.core_calcular_total_estadia(p_unit_id uuid, p_check_in date, p_check_out date)
returns numeric
language plpgsql
stable
security definer
set search_path = public
as $$
declare
    v_base numeric;
    v_total numeric;
    v_sin_precio integer;
begin
    if p_unit_id is null or p_check_in is null or p_check_out is null or p_check_out <= p_check_in then return null; end if;
    if (p_check_out - p_check_in) > 60 then return null; end if;
    select base_price into v_base from core_units where id = p_unit_id;
    if not found then return null; end if;

    select sum(t.precio), count(*) filter (where t.precio is null)
      into v_total, v_sin_precio
      from (
          select coalesce(case when r.price > 0 then r.price end, case when v_base > 0 then v_base end) as precio
            from generate_series(p_check_in::timestamp, (p_check_out - 1)::timestamp, interval '1 day') d
            left join core_unit_daily_rates r on r.unit_id = p_unit_id and r.date = d::date
      ) t;
    if v_sin_precio > 0 or v_total is null or v_total <= 0 then return null; end if;
    return v_total;
end;
$$;

revoke all on function public.core_calcular_total_estadia(uuid, date, date) from public, anon, authenticated;
grant execute on function public.core_calcular_total_estadia(uuid, date, date) to service_role;

create or replace function public.core_reservations_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
    v_rol text := coalesce(current_setting('role', true), '');
    v_total numeric;
    v_otra uuid;
begin
    -- (b) Consultas del sitio web (rol anónimo): el importe y el estado de pago los decide el servidor, nunca el navegador.
    if TG_OP = 'INSERT' and v_rol = 'anon' then
        v_total := core_calcular_total_estadia(NEW.unit_id, NEW.check_in, NEW.check_out);
        if v_total is null then
            raise exception 'TARIFA_NO_VERIFICABLE: no se puede verificar la tarifa de la estadía' using errcode = 'P0001';
        end if;
        -- Lote 7B: si el navegador informa el total que el huésped aceptó y difiere del vigente, NO se crea la consulta: el huésped
        -- debe aceptar el nuevo valor (nunca se cobra un importe distinto del aceptado).
        if NEW.quoted_total is not null and abs(NEW.quoted_total - v_total) >= 0.5 then
            raise exception 'PRECIO_CAMBIADO:%', v_total::bigint using errcode = 'P0001';
        end if;
        NEW.quoted_total := v_total;
        NEW.quoted_currency := 'CLP';
        NEW.quoted_nights := NEW.check_out - NEW.check_in;
        NEW.total_amount := null;
        NEW.payment_status := 'none';
        NEW.payment_id := null;
        NEW.payment_url := null;
        NEW.payment_method := null;
        NEW.payment_buy_order := null;
        NEW.payment_created_at := null;
        NEW.paid_amount := null;
        NEW.external_source := null;
        NEW.external_uid := null;
        NEW.external_calendar_id := null;
        NEW.external_provider := null;
        -- Lote 7B: la vigencia de la consulta la fija el servidor; el navegador no puede adelantar/atrasar created_at ni
        -- acortar la ventana con la marca interna de último momento.
        NEW.created_at := now();
        NEW.updated_at := now();
        if NEW.notes is not null then NEW.notes := replace(NEW.notes, '[ULTIMO_MOMENTO]', ''); end if;
    end if;

    -- (a) Antisolapamiento. Importaciones iCal y estados que no ocupan la unidad quedan exentos.
    if NEW.external_source is not distinct from 'ical' then return NEW; end if;
    if NEW.status not in ('inquiry', 'confirmed', 'blocked') then return NEW; end if;
    if TG_OP = 'UPDATE' and OLD.unit_id = NEW.unit_id and OLD.check_in = NEW.check_in
       and OLD.check_out = NEW.check_out and OLD.status = NEW.status then
        return NEW; -- cambios de pago/notas sobre la misma ocupación: nada que comprobar
    end if;

    perform pg_advisory_xact_lock(hashtextextended('core_reservations:' || NEW.unit_id::text, 0));

    select o.id into v_otra
      from core_reservations o
     where o.unit_id = NEW.unit_id
       and o.id <> NEW.id
       and o.check_in < NEW.check_out
       and o.check_out > NEW.check_in
       and (o.status in ('confirmed', 'blocked')
            or (o.status = 'inquiry' and o.payment_status = 'paid_conflict') -- pago aprobado en revisión: retiene hasta resolverse
            or (o.status = 'inquiry'
                and o.created_at > now() - case when coalesce(o.notes, '') like '%[ULTIMO_MOMENTO]%' then interval '2 hours' else interval '4 hours' end))
     limit 1;
    if found then
        raise exception 'RESERVA_CONFLICTO: la unidad ya está ocupada en esas fechas' using errcode = '23P01', detail = v_otra::text;
    end if;
    return NEW;
end;
$$;

drop trigger if exists core_reservations_guard on public.core_reservations;
create trigger core_reservations_guard
    before insert or update of unit_id, check_in, check_out, status on public.core_reservations
    for each row execute function public.core_reservations_guard();

create unique index if not exists core_reservations_payment_id_unique
    on public.core_reservations (payment_id) where payment_id is not null;

-- ─── Lote 7B — Derecho atómico a iniciar un cobro e incidencias de pago ──────────────────────────────────────────
-- Una fila por reserva en core_payment_locks. Solo la manejan funciones SECURITY DEFINER ejecutables por service_role: sin
-- acceso para anon/authenticated. Estados: en_curso (cobro con tarjeta en vuelo o enlace creándose), incierto (timeout/respuesta
-- dudosa: hay que verificar en Mercado Pago antes de otro cobro), pendiente (MP aceptó y está por acreditar), enlace (preferencia
-- emitida, vigente hasta expira_at), aprobado (pago aprobado: nunca otro cobro), liberado (rechazo definitivo/enlace vencido).
create table if not exists public.core_payment_locks (
    reservation_id uuid primary key references public.core_reservations(id) on delete cascade,
    tipo text not null check (tipo in ('tarjeta', 'enlace')),
    estado text not null check (estado in ('en_curso', 'incierto', 'pendiente', 'enlace', 'aprobado', 'liberado')),
    payment_ref text,
    expira_at timestamptz,
    -- Identificador del intento propietario: solo él puede cambiar el estado (una respuesta antigua no pisa a otro intento).
    intento uuid not null default gen_random_uuid(),
    iniciado_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);
alter table public.core_payment_locks enable row level security;
revoke all on public.core_payment_locks from public, anon, authenticated;
grant all on public.core_payment_locks to service_role;

-- Incidencias de pago a conciliar a mano. SIN datos personales (solo identificadores, importes y motivo). RLS activa y sin
-- política para anon/authenticated; el panel (is_admin) la lee si esa función existe.
create table if not exists public.core_payment_incidents (
    id uuid primary key default gen_random_uuid(),
    created_at timestamptz not null default now(),
    reservation_id uuid,
    payment_id text not null,
    motivo text not null,
    monto numeric,
    moneda text,
    origen text,
    detalle text,
    resuelta_at timestamptz,
    resolucion text,
    unique (payment_id, motivo)
);
alter table public.core_payment_incidents enable row level security;
revoke all on public.core_payment_incidents from public, anon, authenticated;
grant all on public.core_payment_incidents to service_role;
do $$ begin
    if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'is_admin') then
        execute 'grant select, update on public.core_payment_incidents to authenticated';
        execute 'drop policy if exists rls_admin_incidents on public.core_payment_incidents';
        execute 'create policy rls_admin_incidents on public.core_payment_incidents for all to authenticated using (public.is_admin()) with check (public.is_admin())';
    end if;
end $$;

create or replace function public.core_pago_adquirir(p_res uuid, p_tipo text, p_ttl_segundos integer default 120)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    r record;
    l record;
    v_ahora timestamptz := clock_timestamp();
    v_hold timestamptz;
    v_intento uuid;
begin
    if p_tipo not in ('tarjeta', 'enlace') then raise exception 'tipo de cobro invalido'; end if;
    -- La fila de la reserva se bloquea: serializa a todos los que quieren cobrar la MISMA reserva (tarjeta o enlace).
    select id, status, payment_status, created_at, notes into r from core_reservations where id = p_res for update;
    if not found then return jsonb_build_object('ok', false, 'motivo', 'sin_reserva'); end if;
    if r.status <> 'inquiry' then return jsonb_build_object('ok', false, 'motivo', 'estado_reserva', 'estado', r.status); end if;
    if r.payment_status in ('paid', 'paid_conflict') then return jsonb_build_object('ok', false, 'motivo', 'ya_pagada'); end if;
    v_hold := r.created_at + case when coalesce(r.notes, '') like '%[ULTIMO_MOMENTO]%' then interval '2 hours' else interval '4 hours' end;
    if v_ahora >= v_hold then return jsonb_build_object('ok', false, 'motivo', 'vencida'); end if;

    select * into l from core_payment_locks where reservation_id = p_res for update;
    if not found then
        v_intento := gen_random_uuid();
        insert into core_payment_locks (reservation_id, tipo, estado, expira_at, intento, iniciado_at, updated_at)
        values (p_res, p_tipo, 'en_curso', v_ahora + make_interval(secs => p_ttl_segundos), v_intento, v_ahora, v_ahora);
        return jsonb_build_object('ok', true, 'hold_hasta', v_hold, 'intento', v_intento);
    end if;

    -- Un cobro «en curso» cuyo plazo venció sin resolverse es de resultado INCIERTO: no se asume que fracasó.
    if l.estado = 'en_curso' and l.expira_at <= v_ahora then
        update core_payment_locks set estado = 'incierto', updated_at = v_ahora where reservation_id = p_res;
        l.estado := 'incierto'; l.updated_at := v_ahora;
    end if;
    if l.estado = 'enlace' and l.expira_at <= v_ahora then
        update core_payment_locks set estado = 'liberado', updated_at = v_ahora where reservation_id = p_res;
        l.estado := 'liberado';
    end if;

    if l.estado = 'liberado' then
        v_intento := gen_random_uuid();
        update core_payment_locks set tipo = p_tipo, estado = 'en_curso', payment_ref = null, intento = v_intento, iniciado_at = v_ahora,
               expira_at = v_ahora + make_interval(secs => p_ttl_segundos), updated_at = v_ahora where reservation_id = p_res;
        return jsonb_build_object('ok', true, 'hold_hasta', v_hold, 'intento', v_intento);
    end if;
    return jsonb_build_object('ok', false, 'motivo',
        case l.estado when 'aprobado' then 'ya_pagada' when 'enlace' then 'enlace_vigente' else l.estado end,
        'tipo', l.tipo, 'edad_s', extract(epoch from (v_ahora - l.updated_at))::int, 'ref', l.payment_ref,
        'intento', l.intento, 'iniciado_at', l.iniciado_at);
end;
$$;

-- Transiciones del derecho de cobro, protegidas por el intento propietario.
-- p_modo 'propio': solo el intento propietario (p_intento = el que devolvió core_pago_adquirir) puede cambiar el estado; una
-- respuesta antigua (otro intento, o un pago ya aprobado) recibe 'obsoleto' y no modifica nada. Excepción: 'aprobado' es un hecho
-- (dinero cobrado) y se registra siempre, salvo que ya haya otro pago aprobado distinto ('otro_pago').
-- p_modo 'webhook': avisos de Mercado Pago, que pueden llegar tarde o desordenados: nunca degradan un pago aprobado ni pisan
-- un cobro en vuelo u otro pago distinto.
drop function if exists public.core_pago_marcar(uuid, text, text, timestamptz, text);
create or replace function public.core_pago_marcar(p_res uuid, p_estado text, p_ref text default null, p_expira timestamptz default null,
                                                   p_modo text default 'propio', p_intento uuid default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
    l record;
    v_ahora timestamptz := clock_timestamp();
begin
    if p_estado not in ('en_curso', 'incierto', 'pendiente', 'enlace', 'aprobado', 'liberado') then raise exception 'estado invalido'; end if;
    if p_modo not in ('propio', 'webhook') then raise exception 'modo invalido'; end if;
    perform 1 from core_reservations where id = p_res for update;
    select * into l from core_payment_locks where reservation_id = p_res for update;
    if not found then return 'sin_lock'; end if;

    if p_estado = 'aprobado' then
        if l.estado = 'aprobado' and l.payment_ref is distinct from p_ref then return 'otro_pago'; end if;
    elsif p_modo = 'propio' then
        if l.estado = 'aprobado' then return 'obsoleto'; end if;
        if p_intento is null or l.intento is distinct from p_intento then return 'obsoleto'; end if;
    else
        if l.estado in ('en_curso', 'aprobado') then return 'obsoleto'; end if;
        if l.payment_ref is not null and l.payment_ref <> p_ref then return 'obsoleto'; end if;
        if l.estado = 'liberado' then return 'obsoleto'; end if;
        -- Un rechazo por aviso no prueba que ESE intento incierto fracasó (puede ser de otro intento): no libera.
        if l.estado = 'incierto' and p_estado = 'liberado' then return 'obsoleto'; end if;
        if l.estado = 'enlace' and p_estado = 'liberado' then return 'enlace_conservado'; end if;
    end if;
    update core_payment_locks set estado = p_estado, payment_ref = coalesce(p_ref, payment_ref),
           expira_at = coalesce(p_expira, expira_at), updated_at = v_ahora where reservation_id = p_res;
    return 'ok';
end;
$$;

-- Resolución administrativa: tras comprobar EN EL PANEL de Mercado Pago que no hay cobro (ni aprobado ni pendiente) de esa reserva,
-- libera un derecho de cobro bloqueado (incierto / pendiente / en curso). Deja constancia en core_payment_incidents.
create or replace function public.core_pago_liberar_admin(p_res uuid, p_nota text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare l record;
begin
    perform 1 from core_reservations where id = p_res for update;
    select * into l from core_payment_locks where reservation_id = p_res for update;
    if not found then return 'sin_lock'; end if;
    if l.estado = 'aprobado' then return 'ya_aprobado'; end if;
    update core_payment_locks set estado = 'liberado', updated_at = clock_timestamp() where reservation_id = p_res;
    insert into core_payment_incidents (reservation_id, payment_id, motivo, origen, detalle)
    values (p_res, 'admin:' || p_res::text || ':' || l.intento::text, 'liberacion_administrativa', 'admin', left(p_nota, 500))
    on conflict (payment_id, motivo) do nothing;
    return 'ok';
end;
$$;

create or replace function public.core_incidente_registrar(p_res uuid, p_payment_id text, p_motivo text, p_monto numeric default null,
                                                           p_moneda text default null, p_origen text default null, p_detalle text default null)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare v_id uuid;
begin
    insert into core_payment_incidents (reservation_id, payment_id, motivo, monto, moneda, origen, detalle)
    values (p_res, p_payment_id, p_motivo, p_monto, p_moneda, p_origen, left(p_detalle, 500))
    on conflict (payment_id, motivo) do nothing returning id into v_id;
    return v_id is not null; -- true solo la primera vez: las alertas no se repiten
end;
$$;

revoke all on function public.core_pago_adquirir(uuid, text, integer) from public, anon, authenticated;
revoke all on function public.core_pago_marcar(uuid, text, text, timestamptz, text, uuid) from public, anon, authenticated;
revoke all on function public.core_pago_liberar_admin(uuid, text) from public, anon, authenticated;
revoke all on function public.core_incidente_registrar(uuid, text, text, numeric, text, text, text) from public, anon, authenticated;
grant execute on function public.core_pago_adquirir(uuid, text, integer) to service_role;
grant execute on function public.core_pago_marcar(uuid, text, text, timestamptz, text, uuid) to service_role;
grant execute on function public.core_pago_liberar_admin(uuid, text) to service_role;
grant execute on function public.core_incidente_registrar(uuid, text, text, numeric, text, text, text) to service_role;
