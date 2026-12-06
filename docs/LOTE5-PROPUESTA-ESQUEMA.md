# Lote 5 — Propuesta de esquema para medir alternativas (NO aplicada, sin migración)

**Estado: solo propuesta para revisión.** No hay archivo en `supabase/migrations/`; nada se aplica sin autorización expresa. Hoy la medición va por GA4 (ver `LOTE5-ALTERNATIVAS-ALOJAMIENTO.md` §4) y no necesita esquema.

## Qué no cubre GA4
Conversión cruzada con resultados reales (búsquedas sin disponibilidad que terminan en una alternativa elegida), medición del chatbot, e informes SQL propios (Lote 4).

## Opción mínima (recomendada si se quiere persistir)
Columnas nuevas, **todas nulas por defecto**, en `core_search_log` (Lote 4), sin datos personales:

| Columna | Tipo | Significado |
|---|---|---|
| `alt_count` | smallint null, `CHECK (alt_count BETWEEN 0 AND 3)` | alternativas verificadas presentadas en esa búsqueda |
| `alt_stage` | text null, `CHECK (alt_stage IN ('other_units','nearby_dates'))` | etapa que las originó |
| `alt_selected_position` | smallint null, `CHECK (… BETWEEN 1 AND 3)` | posición elegida (una sola vez) |
| `alt_selected_at` | timestamptz null | cuándo |

Funciones: ampliar `core_search_log_register` con `alt_count`/`alt_stage` y una `core_search_log_mark_alt_selected(id, position)` análoga a `mark_rendered` (una sola vez, ventana de 30 min, `SECURITY DEFINER`, solo `service_role`); `log-search` aceptaría el evento `alt_selected`; `validarEvento` y los `CHECK` mantendrían coherencia (`alt_selected_position <= alt_count`). Reversible con `ALTER TABLE … DROP COLUMN` y `DROP FUNCTION`.

**No se registraría**: fechas alternativas, unidades ofrecidas ni importes (no hacen falta para medir presentación/selección y evitan ampliar el riesgo de privacidad).

## Impacto
Fila de ~+8 bytes; sin cambios de cuota ni de retención (`core_search_daily_summary` podría sumar `alt_shown`/`alt_selected` por día, opcional). Requiere nueva revisión de las pruebas SQL del Lote 4 (`tests/search-log-sql.test.mjs`).

## Decisión pendiente
¿Persistir en SQL o quedarse con GA4? El chatbot solo podría medirse en SQL (o en logs).
