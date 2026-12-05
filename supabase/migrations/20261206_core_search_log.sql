-- Lote 4 — Registro interno de búsquedas de alojamiento (web y chatbot).
-- NO se aplica en producción hasta la autorización de despliegue. Solo contiene objetos nuevos:
-- no toca tablas, políticas ni funciones existentes.
--
-- PRIVACIDAD: ninguna columna admite datos personales. No hay IP, user-agent, identificadores de
-- sesión/dispositivo/visitante, ids de conversación de WhatsApp, textos de mensajes ni de errores.
-- `id` es un UUID aleatorio generado por BÚSQUEDA (no identifica al visitante).
--
-- ACCESO: RLS activa SIN políticas + REVOKE explícito a anon, authenticated y PUBLIC. Solo el rol
-- service_role (Edge Functions) puede ejecutar las funciones de escritura.

-- ── Tabla principal ───────────────────────────────────────────────────────────
create table if not exists public.core_search_log (
  id             uuid primary key,
  created_at     timestamptz not null default now(),
  source         text not null,
  scope          text not null,
  lang           text,
  check_in       date not null,
  check_out      date not null,
  guests         smallint,
  nights         smallint not null,
  result         text not null,
  none_reason    text,
  result_count   smallint not null default 0,
  unit_codes     text[] not null default '{}',
  totals         jsonb not null default '{}'::jsonb,
  rates_status   text not null default 'not_requested',
  error_code     text,
  client_version text,
  rendered_at    timestamptz,

  constraint core_search_log_source_chk   check (source in ('web_home','web_trek','web_unit','chatbot','smoke_test')),
  constraint core_search_log_scope_chk    check (scope in ('general','unit')),
  constraint core_search_log_lang_chk     check (lang is null or lang in ('es','en','de','pt')),
  constraint core_search_log_guests_chk   check (guests is null or guests between 1 and 99),
  constraint core_search_log_dates_chk    check (check_out > check_in),
  constraint core_search_log_nights_chk   check (nights between 1 and 60 and nights = (check_out - check_in)),
  constraint core_search_log_result_chk   check (result in ('available','none','error')),
  constraint core_search_log_none_chk     check (
    (result = 'none' and none_reason is not null and none_reason in ('occupied','capacity'))
    or (result <> 'none' and none_reason is null)
  ),
  constraint core_search_log_capacity_chk check (none_reason is distinct from 'capacity' or guests is not null),
  constraint core_search_log_count_chk    check (result_count between 0 and 50 and result_count = coalesce(cardinality(unit_codes), 0)),
  constraint core_search_log_result_count_chk check (
    (result = 'available' and result_count >= 1) or (result <> 'available' and result_count = 0)
  ),
  constraint core_search_log_scope_units_chk check (scope <> 'unit' or result_count <= 1),
  -- rates_status: ok = todas las unidades con importe real; partial = solo algunas; error = fallo técnico al leer tarifas;
  -- invalid = cotización inválida (tarifas leídas pero sin importe utilizable); not_requested = no se calcularon.
  constraint core_search_log_rates_chk    check (rates_status in ('ok','partial','error','invalid','not_requested')),
  -- result = 'error' significa «disponibilidad NO verificada»: nunca se afirma disponibilidad sin comprobarla.
  --   availability_error / unexpected_error / availability_unverified → rates not_requested
  --   rates_error  → falló la lectura de tarifas (rates error);  quote_invalid → cotización inválida (rates invalid)
  -- result = 'available' con rates error: disponibilidad válida y tarifas fallidas (totals vacío, nunca se inventa un importe).
  -- Cada alternativa comprueba IS NOT NULL: en un CHECK un NULL pasaría en silencio.
  constraint core_search_log_error_chk    check (
    (result = 'error' and error_code is not null and error_code in ('availability_error','unexpected_error','availability_unverified') and rates_status = 'not_requested')
    or (result = 'error' and error_code is not null and error_code = 'rates_error' and rates_status = 'error')
    or (result = 'error' and error_code is not null and error_code = 'quote_invalid' and rates_status = 'invalid')
    or (result = 'available' and rates_status = 'error' and error_code is not null and error_code = 'rates_error')
    or (result = 'available' and rates_status in ('ok','partial','not_requested') and error_code is null)
    or (result = 'none' and error_code is null and rates_status = 'not_requested')
  ),
  constraint core_search_log_totals_chk   check (
    jsonb_typeof(totals) = 'object'
    and (totals = '{}'::jsonb or (result = 'available' and rates_status in ('ok','partial')))
  ),
  -- Formatos controlados: 'local', un commit (hex 7–40) o una versión semántica. Nunca texto libre.
  constraint core_search_log_version_chk  check (client_version is null or client_version ~ '^(local|[0-9a-f]{7,40}|v?[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3})$'),
  constraint core_search_log_rendered_chk check (rendered_at is null or rendered_at >= created_at)
);

-- NOTA: en los CHECK, un NULL «pasa» en silencio; por eso los campos condicionales se comprueban con IS [NOT] NULL.
-- Los importes solo pueden referirse a unidades de unit_codes (no se puede comprobar en CHECK sin subconsulta).
create or replace function public.core_search_totals_ok(p_totals jsonb, p_codes text[])
returns boolean
language sql immutable
set search_path = ''
as $$
  select coalesce(bool_and(
           k = any (p_codes)
           and jsonb_typeof(p_totals -> k) = 'number'
           and (p_totals ->> k) ~ '^[0-9]{1,9}$'
         ), true)
  from jsonb_object_keys(p_totals) as k
$$;

create or replace function public.core_search_totals_count(p_totals jsonb)
returns integer
language sql immutable
set search_path = ''
as $$ select count(*)::integer from jsonb_object_keys(p_totals) $$;

alter table public.core_search_log
  add constraint core_search_log_totals_keys_chk check (public.core_search_totals_ok(totals, unit_codes));
-- Coherencia entre estado de tarifas, unidades e importes: ok = un importe por unidad; partial = algunos; resto = ninguno.
alter table public.core_search_log
  add constraint core_search_log_rates_totals_chk check (
    (rates_status = 'ok' and public.core_search_totals_count(totals) = result_count and result_count >= 1)
    or (rates_status = 'partial' and public.core_search_totals_count(totals) >= 1 and public.core_search_totals_count(totals) < result_count)
    or (rates_status in ('error','invalid','not_requested') and public.core_search_totals_count(totals) = 0)
  );

create index if not exists core_search_log_created_idx on public.core_search_log (created_at desc);
create index if not exists core_search_log_source_created_idx on public.core_search_log (source, created_at desc);

comment on table public.core_search_log is
  'Una fila por búsqueda de alojamiento iniciada por el visitante (web) o consulta comercial determinista (chatbot). Sin datos personales. rendered_at: web = React presentó ese resultado; chatbot = el proveedor (Twilio) aceptó el mensaje, NO es entrega ni lectura.';

-- ── Cuota diaria (límite atómico, sin datos personales) ──────────────────────
create table if not exists public.core_search_log_quota (
  day    date not null,
  bucket text not null,
  n      integer not null default 0,
  primary key (day, bucket),
  constraint core_search_log_quota_bucket_chk check (bucket in ('public','chatbot')),
  constraint core_search_log_quota_n_chk check (n >= 0)
);

-- ── Resumen diario (retención 2 años) ────────────────────────────────────────
create table if not exists public.core_search_daily_summary (
  day            date not null,
  source         text not null,
  scope          text not null,
  searches       integer not null,
  available      integer not null,
  none_occupied  integer not null,
  none_capacity  integer not null,
  errors         integer not null,
  rates_errors   integer not null,
  rates_invalid  integer not null default 0,
  unverified     integer not null default 0,
  not_rendered   integer not null,
  updated_at     timestamptz not null default now(),
  primary key (day, source, scope),
  constraint core_search_daily_summary_source_chk check (source in ('web_home','web_trek','web_unit','chatbot')) -- smoke_test queda fuera de las métricas comerciales
);

-- ── RLS y privilegios: sin acceso directo desde el navegador ─────────────────
alter table public.core_search_log enable row level security;
alter table public.core_search_log_quota enable row level security;
alter table public.core_search_daily_summary enable row level security;

revoke all on table public.core_search_log from anon, authenticated, public;
revoke all on table public.core_search_log_quota from anon, authenticated, public;
revoke all on table public.core_search_daily_summary from anon, authenticated, public;
revoke all on function public.core_search_totals_ok(jsonb, text[]) from anon, authenticated, public;
revoke all on function public.core_search_totals_count(jsonb) from anon, authenticated, public;

-- ── Registro atómico: cuota + deduplicación en una sola transacción ──────────
-- Devuelve 'inserted' | 'duplicate' | 'limit'. Un id repetido NO consume cuota.
-- La cuota se reserva con un UPSERT condicional: bajo concurrencia el bloqueo de fila garantiza que
-- nunca se superen p_limit escrituras por día y bucket.
create or replace function public.core_search_log_register(p jsonb, p_limit integer, p_bucket text default 'public', p_rendered boolean default false)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_day date := (now() at time zone 'UTC')::date;
  v_n integer;
  v_rows integer;
  v_codes text[];
begin
  if p_bucket not in ('public','chatbot') then raise exception 'bucket inválido'; end if;
  if p_limit is null or p_limit < 1 then raise exception 'límite inválido'; end if;
  -- Solo el bucket interno puede registrar la fuente chatbot; el bucket público nunca.
  if (p ->> 'source' = 'chatbot') <> (p_bucket = 'chatbot') then raise exception 'fuente no permitida para este bucket'; end if;

  insert into public.core_search_log_quota as q (day, bucket, n) values (v_day, p_bucket, 1)
  on conflict (day, bucket) do update set n = q.n + 1 where q.n < p_limit
  returning q.n into v_n;
  if v_n is null then return 'limit'; end if;

  select coalesce(array_agg(x), '{}') into v_codes from jsonb_array_elements_text(coalesce(p -> 'unit_codes', '[]'::jsonb)) x;

  insert into public.core_search_log
    (id, source, scope, lang, check_in, check_out, guests, nights, result, none_reason,
     result_count, unit_codes, totals, rates_status, error_code, client_version, rendered_at)
  values (
    (p ->> 'id')::uuid, p ->> 'source', p ->> 'scope', p ->> 'lang',
    (p ->> 'check_in')::date, (p ->> 'check_out')::date, (p ->> 'guests')::smallint, (p ->> 'nights')::smallint,
    p ->> 'result', p ->> 'none_reason',
    coalesce((p ->> 'result_count')::smallint, 0), v_codes, coalesce(p -> 'totals', '{}'::jsonb),
    coalesce(p ->> 'rates_status', 'not_requested'), p ->> 'error_code', p ->> 'client_version',
    case when p_rendered then now() else null end
  )
  on conflict (id) do nothing;
  get diagnostics v_rows = row_count;

  if v_rows = 0 then
    update public.core_search_log_quota set n = n - 1 where day = v_day and bucket = p_bucket and n > 0;
    return 'duplicate';
  end if;
  return 'inserted';
end;
$$;

-- ── Confirmación de presentación (solo filas web, una vez, dentro de una ventana) ──
create or replace function public.core_search_log_mark_rendered(p_id uuid, p_window interval default interval '30 minutes')
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.core_search_log%rowtype;
begin
  select * into r from public.core_search_log where id = p_id;
  if not found or r.source = 'chatbot' then return 'not_found'; end if;
  if r.rendered_at is not null then return 'already'; end if;
  if now() - r.created_at > p_window then return 'expired'; end if;
  update public.core_search_log set rendered_at = now() where id = p_id and rendered_at is null;
  return 'marked';
end;
$$;

-- ── Resumen diario: idempotente y NUNCA decreciente ─────────────────────────────
-- Recalcula los días pedidos desde las filas detalladas. Día comercial = America/Punta_Arenas. smoke_test no se resume.
-- Salvaguarda: si el detalle de un día ya fue parcialmente retirado, un recálculo jamás REDUCE el conteo guardado
-- (solo se actualiza cuando el nuevo conteo es mayor o igual). La retención elimina únicamente días completos.
create or replace function public.core_search_log_summarize(p_from date, p_to date)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  if p_from is null or p_to is null or p_to < p_from then raise exception 'rango inválido'; end if;
  insert into public.core_search_daily_summary as s
    (day, source, scope, searches, available, none_occupied, none_capacity, errors, rates_errors, rates_invalid, unverified, not_rendered, updated_at)
  select (created_at at time zone 'America/Punta_Arenas')::date as d, source, scope,
         count(*),
         count(*) filter (where result = 'available'),
         count(*) filter (where result = 'none' and none_reason = 'occupied'),
         count(*) filter (where result = 'none' and none_reason = 'capacity'),
         count(*) filter (where result = 'error'),
         count(*) filter (where rates_status = 'error'),
         count(*) filter (where rates_status = 'invalid'),
         count(*) filter (where error_code = 'availability_unverified'),
         count(*) filter (where rendered_at is null),
         now()
  from public.core_search_log
  where source <> 'smoke_test'
    and (created_at at time zone 'America/Punta_Arenas')::date between p_from and p_to
  group by 1, 2, 3
  on conflict (day, source, scope) do update set
    searches = excluded.searches, available = excluded.available,
    none_occupied = excluded.none_occupied, none_capacity = excluded.none_capacity,
    errors = excluded.errors, rates_errors = excluded.rates_errors,
    rates_invalid = excluded.rates_invalid, unverified = excluded.unverified,
    not_rendered = excluded.not_rendered, updated_at = excluded.updated_at
  where excluded.searches >= s.searches;
  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;

-- ── Retención: SOLO días comerciales completos; resume ANTES de eliminar, todo en una transacción ──────────
-- · Límite: el primer día comercial CONSERVADO es (hoy en Punta Arenas − p_retention_days). Se eliminan solo filas de
--   días anteriores a ese día, a partir de su medianoche local: jamás una parte de un día. Detalle conservado ≥ 180 días
--   con el valor por defecto (en rigor 181 días calendario, contando el de hoy).
-- · Cada ejecución resume los días completos antes de eliminarlos; una ejecución posterior no puede perder ni duplicar
--   conteos, porque un día ya eliminado no vuelve a resumirse y el resumen nunca disminuye (ver summarize).
-- · Si el resumen falla, la función completa se revierte y no se elimina nada.
-- · Solo se eliminan filas cuyo día/fuente/alcance tiene un resumen igual o mayor (o filas smoke_test, que no se resumen).
-- · p_dry_run = true (por defecto) es de SOLO LECTURA: no escribe en ninguna tabla (ni resumen ni cuota); solo informa.
create or replace function public.core_search_log_purge(p_retention_days integer default 180, p_summary_years integer default 2, p_dry_run boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tz constant text := 'America/Punta_Arenas';
  v_today date := (now() at time zone 'America/Punta_Arenas')::date;
  v_keep_from date := ((now() at time zone 'America/Punta_Arenas')::date - p_retention_days);
  v_bound timestamptz;      -- medianoche local del primer día conservado
  v_first date;
  v_summarized integer := 0;
  v_eligible integer;
  v_pending_groups integer;
  v_deleted integer := 0;
  v_summ_deleted integer := 0;
  v_summ_prunable integer;
begin
  if p_retention_days is null or p_retention_days < 30 or p_summary_years is null or p_summary_years < 1 then raise exception 'retención demasiado corta'; end if;
  v_bound := v_keep_from::timestamp at time zone v_tz;

  select min((created_at at time zone v_tz)::date) into v_first from public.core_search_log where created_at < v_bound;

  select count(*) into v_eligible from public.core_search_log where created_at < v_bound;
  select count(*) into v_summ_prunable from public.core_search_daily_summary where day < (v_today - make_interval(years => p_summary_years))::date;
  select count(*) into v_pending_groups from (
    select 1 from public.core_search_log where created_at < v_bound and source <> 'smoke_test'
    group by (created_at at time zone v_tz)::date, source, scope) g;

  if p_dry_run then
    return jsonb_build_object('dry_run', true, 'keep_from_day', v_keep_from, 'summarized_rows', 0,
                              'groups_to_summarize', v_pending_groups, 'eligible_rows', v_eligible, 'deleted_rows', 0,
                              'summary_rows_deleted', 0, 'summary_rows_prunable', v_summ_prunable);
  end if;

  if v_first is not null then
    v_summarized := public.core_search_log_summarize(v_first, v_keep_from - 1);
  end if;

  delete from public.core_search_log l
  where l.created_at < v_bound
    and (l.source = 'smoke_test' or exists (
      select 1 from public.core_search_daily_summary s
      where s.day = (l.created_at at time zone v_tz)::date and s.source = l.source and s.scope = l.scope
        and s.searches >= (select count(*) from public.core_search_log x
                           where x.created_at < v_bound and x.source = l.source and x.scope = l.scope
                             and (x.created_at at time zone v_tz)::date = s.day)
    ));
  get diagnostics v_deleted = row_count;

  delete from public.core_search_daily_summary where day < (v_today - make_interval(years => p_summary_years))::date;
  get diagnostics v_summ_deleted = row_count;

  delete from public.core_search_log_quota where day < (now() at time zone 'UTC')::date - 7;

  return jsonb_build_object('dry_run', false, 'keep_from_day', v_keep_from, 'summarized_rows', v_summarized,
                            'groups_to_summarize', v_pending_groups, 'eligible_rows', v_eligible, 'deleted_rows', v_deleted,
                            'summary_rows_deleted', v_summ_deleted, 'summary_rows_prunable', v_summ_prunable);
end;
$$;

-- Solo service_role ejecuta las funciones internas.
revoke all on function public.core_search_log_register(jsonb, integer, text, boolean) from anon, authenticated, public;
revoke all on function public.core_search_log_mark_rendered(uuid, interval) from anon, authenticated, public;
revoke all on function public.core_search_log_summarize(date, date) from anon, authenticated, public;
revoke all on function public.core_search_log_purge(integer, integer, boolean) from anon, authenticated, public;
grant execute on function public.core_search_log_register(jsonb, integer, text, boolean) to service_role;
grant execute on function public.core_search_log_mark_rendered(uuid, interval) to service_role;
grant execute on function public.core_search_log_summarize(date, date) to service_role;
grant execute on function public.core_search_log_purge(integer, integer, boolean) to service_role;
