-- Lote 4 — ACTIVACIÓN 1 de 2: cron del RESUMEN diario de core_search_log. NO elimina nada.
-- ⚠ No se ejecuta automáticamente ni es una migración. Se aplica a mano, DESPUÉS de desplegar la migración
-- 20261206_core_search_log.sql y de comprobar que el registro funciona. Requiere pg_cron.
-- La eliminación (retención) tiene su propio archivo y su propia activación: lote4_cron_2_purga.sql. Este archivo NO la programa.

-- Recalcula antier y ayer (idempotente; el resumen nunca disminuye). Deja cerradas las cifras de ayer: la confirmación de
-- presentación solo se admite dentro de los 30 minutos posteriores a la búsqueda.
select cron.schedule(
  'core_search_log_summary_daily',
  '10 7 * * *',   -- 07:10 UTC (≈ 04:10 en Puerto Natales en verano)
  $$ select public.core_search_log_summarize(
       (now() at time zone 'America/Punta_Arenas')::date - 2,
       (now() at time zone 'America/Punta_Arenas')::date - 1) $$
);

-- Revisión y reversión:
--   select jobid, jobname, schedule, active from cron.job where jobname like 'core_search_log_%';
--   select * from cron.job_run_details where jobid in (select jobid from cron.job where jobname like 'core_search_log_%') order by start_time desc limit 20;
--   select cron.unschedule('core_search_log_summary_daily');
