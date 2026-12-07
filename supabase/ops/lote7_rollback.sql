-- Rollback del Lote 7 (no destructivo para los datos: solo quita las defensas agregadas).
drop trigger if exists core_reservations_guard on public.core_reservations;
drop function if exists public.core_reservations_guard();
drop function if exists public.core_calcular_total_estadia(uuid, date, date);
drop index if exists public.core_reservations_payment_id_unique;
