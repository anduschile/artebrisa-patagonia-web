// Esquema mínimo (réplica de lo relevante del esquema real, verificado en modo lectura) para probar el Lote 7 en PostgreSQL local.
export const ESQUEMA_RESERVAS = `
create table core_units (id uuid primary key default gen_random_uuid(), code text, name text, base_price numeric default 0, property_id uuid);
create table core_unit_daily_rates (id uuid primary key default gen_random_uuid(), unit_id uuid not null references core_units(id), date date not null, price numeric not null, unique (unit_id, date));
create table core_guests (id uuid primary key default gen_random_uuid(), full_name text, phone text, email text);
create table core_reservations (
  id uuid primary key default gen_random_uuid(), property_id uuid, unit_id uuid not null references core_units(id), guest_id uuid, channel_id uuid,
  status text not null, check_in date not null, check_out date not null, adults integer not null default 1, children integer not null default 0,
  total_amount numeric, currency text default 'CLP', notes text, created_at timestamptz not null default now(), updated_at timestamptz,
  external_source text, external_uid text, external_calendar_id uuid, quoted_total numeric, quoted_currency text default 'CLP', quoted_nights integer,
  external_provider text, payment_id text, payment_status text default 'none', payment_method text, paid_amount integer, payment_url text,
  payment_created_at timestamptz, payment_buy_order text,
  constraint core_reservations_chk_dates check (check_out > check_in),
  constraint core_reservations_guest_required check (status = 'blocked' or guest_id is not null)
);
create unique index idx_reservations_external_uid on core_reservations (external_source, external_uid, external_calendar_id)
  where external_source is not null and external_uid is not null and external_calendar_id is not null;
create table core_payment_attempts (id uuid primary key default gen_random_uuid(), created_at timestamptz not null default now(), reservation_id uuid, source text not null default 'web_brick',
  mp_http_status integer, mp_status text, mp_status_detail text, mp_payment_id text, payment_method_id text, payment_type_id text, installments integer, amount numeric,
  identification_type text, error_code text, error_message text, client_lang text, client_tz text, ip_country text);
alter table core_reservations enable row level security;
create policy rls_anon_insert_inquiry on core_reservations for insert to anon with check (status = 'inquiry');
create policy rls_anon_select on core_reservations for select to anon using (status in ('inquiry','confirmed','blocked'));
create policy rls_service on core_reservations for all to service_role using (true) with check (true);
`
