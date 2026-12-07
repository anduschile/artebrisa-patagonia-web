-- Rollback del Lote 7 (no destructivo para los datos: solo quita las defensas agregadas).
drop trigger if exists core_reservations_guard on public.core_reservations;
drop function if exists public.core_reservations_guard();
drop function if exists public.core_calcular_total_estadia(uuid, date, date);
drop index if exists public.core_reservations_payment_id_unique;

-- Lote 7B: quitar el bloqueo de cobros y las incidencias. ATENCIÓN: core_payment_incidents contiene evidencia de pagos por
-- conciliar; exportarla antes (select * from core_payment_incidents) y confirmar que no hay incidencias abiertas.
drop function if exists public.core_pago_adquirir(uuid, text, integer);
drop function if exists public.core_pago_marcar(uuid, text, text, timestamptz, text, uuid);
drop function if exists public.core_pago_liberar_admin(uuid, text);
drop function if exists public.core_incidente_registrar(uuid, text, text, numeric, text, text, text);
drop table if exists public.core_payment_locks;
-- drop table if exists public.core_payment_incidents;  -- solo tras exportarla y resolver las incidencias abiertas
