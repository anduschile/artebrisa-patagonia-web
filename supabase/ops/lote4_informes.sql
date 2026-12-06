-- Lote 4 — consultas de ejemplo para informes comerciales sobre core_search_log (acceso interno: SQL editor / service_role).
-- Todas excluyen smoke_test. Día comercial = America/Punta_Arenas. Sin datos personales.

-- 1. Búsquedas por día y fuente, con tasa de disponibilidad.
select (created_at at time zone 'America/Punta_Arenas')::date as dia, source,
       count(*) as busquedas,
       count(*) filter (where result = 'available') as con_disponibilidad,
       round(100.0 * count(*) filter (where result = 'available') / count(*), 1) as pct_disponibilidad
from public.core_search_log
where source <> 'smoke_test' and created_at >= now() - interval '30 days'
group by 1, 2
order by 1 desc, 2;

-- 2. Demanda no atendida: sin disponibilidad por ocupación vs. por capacidad, por mes de entrada.
select date_trunc('month', check_in)::date as mes_entrada,
       count(*) filter (where none_reason = 'occupied') as sin_disponibilidad_ocupacion,
       count(*) filter (where none_reason = 'capacity') as sin_disponibilidad_capacidad
from public.core_search_log
where source <> 'smoke_test' and result = 'none'
group by 1
order by 1;

-- 3. Anticipación de la reserva (días entre la búsqueda y el check-in) por tramos.
select case
         when (check_in - (created_at at time zone 'America/Punta_Arenas')::date) <= 7 then '0-7'
         when (check_in - (created_at at time zone 'America/Punta_Arenas')::date) <= 30 then '8-30'
         when (check_in - (created_at at time zone 'America/Punta_Arenas')::date) <= 90 then '31-90'
         when (check_in - (created_at at time zone 'America/Punta_Arenas')::date) <= 180 then '91-180'
         else '181+' end as tramo,
       count(*) as busquedas
from public.core_search_log
where source <> 'smoke_test'
group by 1
order by min(check_in - (created_at at time zone 'America/Punta_Arenas')::date);

-- 4. Noches y huéspedes más buscados (web; el chatbot no informa huéspedes).
select nights, guests, count(*) as busquedas
from public.core_search_log
where source like 'web_%' and guests is not null
group by 1, 2
order by busquedas desc
limit 20;

-- 5. Importe cotizado promedio por noche y unidad (solo importes verificados: rates_status ok/partial).
select u.key as unidad, count(*) as cotizaciones,
       round(avg((u.value)::numeric / l.nights)) as promedio_por_noche_clp
from public.core_search_log l, jsonb_each_text(l.totals) as u
where l.source <> 'smoke_test' and l.rates_status in ('ok', 'partial')
group by 1
order by 3 desc;

-- 6. Salud del registro y del buscador: errores técnicos, fallos de tarifas y resultados no presentados.
select source,
       count(*) as busquedas,
       count(*) filter (where result = 'error') as no_verificadas,            -- disponibilidad NO verificada (cualquier causa)
       count(*) filter (where error_code in ('availability_error', 'unexpected_error')) as errores_disponibilidad,
       count(*) filter (where rates_status = 'error') as errores_tarifas,     -- lectura de tarifas fallida (con o sin disponibilidad)
       count(*) filter (where rates_status = 'invalid') as cotizaciones_invalidas,
       count(*) filter (where error_code = 'availability_unverified') as sin_verificar,
       count(*) filter (where rendered_at is null) as no_presentadas,
       round(100.0 * count(*) filter (where rendered_at is null) / count(*), 1) as pct_no_presentadas
from public.core_search_log
where source <> 'smoke_test' and created_at >= now() - interval '7 days'
group by 1
order by 1;

-- 7. Unidades más ofrecidas (web y chatbot).
select code as unidad, count(*) as veces_disponible
from public.core_search_log, unnest(unit_codes) as code
where source <> 'smoke_test' and result = 'available'
group by 1
order by 2 desc;

-- 8. Histórico largo desde el resumen diario (sobrevive a la retención de 180 días).
select date_trunc('month', day)::date as mes, source,
       sum(searches) as busquedas, sum(available) as disponibles, sum(none_occupied) as ocupadas,
       sum(none_capacity) as capacidad, sum(errors) as errores, sum(rates_errors) as errores_tarifas,
       sum(rates_invalid) as cotizaciones_invalidas, sum(unverified) as sin_verificar
from public.core_search_daily_summary
group by 1, 2
order by 1 desc, 2;
