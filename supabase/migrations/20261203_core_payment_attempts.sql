create table if not exists public.core_payment_attempts (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  reservation_id uuid,
  source text not null default 'web_brick',
  mp_http_status integer,
  mp_status text,
  mp_status_detail text,
  mp_payment_id text,
  payment_method_id text,
  payment_type_id text,
  installments integer,
  amount numeric,
  identification_type text,
  error_code text,
  error_message text,
  client_lang text,
  client_tz text,
  ip_country text
);
create index if not exists core_payment_attempts_reservation_idx on public.core_payment_attempts (reservation_id);
create index if not exists core_payment_attempts_created_idx on public.core_payment_attempts (created_at desc);
alter table public.core_payment_attempts enable row level security;
comment on table public.core_payment_attempts is 'Un registro por intento de pago con tarjeta (Card Payment Brick). Sin PII: nunca token, correo, numero de documento ni digitos de tarjeta.';
