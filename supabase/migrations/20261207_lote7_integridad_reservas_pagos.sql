-- ─── Lote 7 — Integridad de reservas y pagos ─────────────────────────────────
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
