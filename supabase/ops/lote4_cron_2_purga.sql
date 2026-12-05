-- Lote 4 — ACTIVACIÓN 2 de 2: cron de ELIMINACIÓN (retención) de core_search_log. ⚠ BORRA FILAS DE DETALLE.
-- ⚠ No se ejecuta automáticamente ni es una migración. Es independiente del cron de resumen (lote4_cron_1_resumen.sql):
-- programar uno NO programa el otro. Procedimiento previo OBLIGATORIO (todo manual, en este orden):
--   1) Resumen funcionando varios días:      select * from public.core_search_daily_summary order by day desc limit 20;
--   2) Ensayo de solo lectura (no escribe):  select public.core_search_log_purge(180, 2, true);
--      Revisar keep_from_day (primer día conservado), eligible_rows y groups_to_summarize.
--   3) Solo entonces, con autorización expresa, ejecutar el bloque de abajo.
-- La función solo elimina días comerciales COMPLETOS (America/Punta_Arenas), resume antes de eliminar en la misma transacción
-- y conserva al menos 180 días de detalle.

do $$
begin
  -- Salvaguarda: no se programa la eliminación si el resumen nunca se ha ejecutado.
  if not exists (select 1 from public.core_search_daily_summary) then
    raise exception 'No se programa la eliminación: core_search_daily_summary está vacío (active primero el cron de resumen).';
  end if;
  perform cron.schedule(
    'core_search_log_purge_daily',
    '40 7 * * *',
    $job$ select public.core_search_log_purge(180, 2, false) $job$
  );
end $$;

-- Reversión:
--   select cron.unschedule('core_search_log_purge_daily');
