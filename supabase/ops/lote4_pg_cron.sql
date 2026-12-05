-- Lote 4 — trabajos diarios de pg_cron para core_search_log.
-- ⚠ NO se ejecuta automáticamente ni forma parte de las migraciones. Se aplica a mano, por etapas, DESPUÉS de
-- desplegar la migración 20261206_core_search_log.sql y de comprobar que el registro funciona.
-- Requiere la extensión pg_cron (disponible en el proyecto).

-- ETAPA 1 — resumen diario (no elimina nada). Recalcula antier y ayer: es idempotente y deja cerradas las cifras de ayer
-- (la confirmación de presentación solo se admite dentro de los 30 minutos posteriores a la búsqueda).
select cron.schedule(
  'core_search_log_summary_daily',
  '10 7 * * *',   -- 07:10 UTC (≈ 04:10 en Puerto Natales en verano)
  $$ select public.core_search_log_summarize(
       (now() at time zone 'America/Punta_Arenas')::date - 2,
       (now() at time zone 'America/Punta_Arenas')::date - 1) $$
);

-- ETAPA 2 — retención (solo cuando el resumen lleve días funcionando y se haya revisado con p_dry_run = true):
--   select public.core_search_log_purge(180, 2, true);   -- informa cuántas filas se eliminarían, sin borrar
-- La función resume antes de eliminar, en la MISMA transacción: si el resumen falla, no se elimina nada.
select cron.schedule(
  'core_search_log_purge_daily',
  '40 7 * * *',
  $$ select public.core_search_log_purge(180, 2, false) $$
);

-- Revisión y reversión:
--   select jobid, jobname, schedule, active from cron.job where jobname like 'core_search_log_%';
--   select * from cron.job_run_details where jobid in (select jobid from cron.job where jobname like 'core_search_log_%') order by start_time desc limit 20;
--   select cron.unschedule('core_search_log_purge_daily');
--   select cron.unschedule('core_search_log_summary_daily');
