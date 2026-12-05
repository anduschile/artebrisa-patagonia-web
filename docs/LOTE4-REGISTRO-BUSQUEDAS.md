# Lote 4 — Registro de búsquedas e inteligencia comercial

Rama `feat/lote4-registro-busquedas` (desde `origin/main` `5e25fba`). **Nada de este lote está desplegado ni aplicado en producción.** El código nuevo queda **apagado por defecto** (ver «Activación por etapas»): fusionarlo no registra ninguna búsqueda real.

## 1. Diagnóstico previo

| Punto | Dónde empieza | Dónde se obtiene el resultado | Cuándo se presenta |
|---|---|---|---|
| Buscador de Home y de Trek (`SearchWidget.jsx`, mismo componente en `/` y `/en/trek`) | `handleSearch` (envío del formulario) | `searchUnits` (disponibilidad + capacidad, Lote 2) y `cotizarUnidades` (tarifas, Lote 3) | `setResults`/`setOverCapacity`/`setApiError` + `loading=false` en un mismo lote de React |
| Ficha de alojamiento (`ReservationWidget.jsx`) | `handleCheckAvailability` (botón «Verificar disponibilidad») | `getConflicts` + cotización ya calculada (Lote 3) | `setStep(2)`, aviso «no disponible», error o exceso de capacidad |
| Comprobaciones que **no** son búsquedas | carga de la ficha con datos del buscador (auto-verificación), cambio de fechas, lectura de tarifas, doble verificación en `handleSubmit` | — | — |
| Chatbot (`whatsapp-bot`) | marcadores `##VERIFICAR_DISPONIBILIDAD##`, `##COTIZAR##`, `##LISTAR_PRECIOS##` emitidos por el modelo | **el servidor** (`checkUnitAvailability`, `getOccupiedUnitIds`, `calculateReservationPrice`) | el texto sale en el paso 15 (Twilio REST) |
| GA4 | `trackCheckAvailability` (Home y ficha) | — | — |
| Retención / migraciones | no existía ningún mecanismo para búsquedas; `core_payment_attempts` es la única tabla de registro (sin retención) | — | — |
| Aislamiento de red (Lote 1) | `tests/e2e/helpers/network.js` bloquea todo `/functions/v1/*` | — | — |

Hallazgos relevantes: (1) Home y Trek comparten componente, así que la fuente se deduce de la ruta; (2) la ficha monta dos widgets (móvil y escritorio), pero solo uno recibe el clic: se registra por clic, no por montaje; (3) el chatbot reprocesa marcadores en Guard 12b, por eso se deduplica por turno; (4) `calculateReservationPrice` del bot cae silenciosamente a la tarifa base si falla la lectura de tarifas: esos importes **no** se registran como válidos.

## 2. Arquitectura

```
Navegador (SearchWidget / ReservationWidget)
   │  registrarBusqueda()  ── mejor esfuerzo, timeout 4 s, sin reintentos, apagado por defecto
   ▼
Edge Function log-search (pública; clave de servicio solo aquí)
   │  validarEvento() (lista permitida) → core_search_log_register() [SQL atómico: cuota + dedupe + insert]
   ▼
core_search_log  ◄── whatsapp-bot (service_role, source 'chatbot', bucket 'chatbot')
   │  core_search_log_summarize()/core_search_log_purge()  (pg_cron, por etapas)
   ▼
core_search_daily_summary (2 años)
```

Archivos nuevos: `supabase/migrations/20261206_core_search_log.sql`, `supabase/functions/_shared/search-log.ts` (validación), `supabase/functions/log-search/{index,handler}.ts`, `supabase/functions/whatsapp-bot/search-log.ts`, `src/lib/searchLog.js`, `supabase/ops/lote4_pg_cron.sql`, `supabase/ops/lote4_informes.sql`.

## 3. Esquema (`core_search_log`)

| Columna | Tipo | Notas |
|---|---|---|
| `id` | uuid PK | UUID aleatorio **por búsqueda** (no identifica al visitante) |
| `created_at` | timestamptz | `now()` del servidor |
| `source` | text | `web_home`, `web_trek`, `web_unit`, `chatbot`, `smoke_test` |
| `scope` | text | `general` (varias unidades) o `unit` (una unidad concreta) |
| `lang` | text null | `es/en/de/pt`; nulo si se desconoce (siempre nulo en el chatbot) |
| `check_in`, `check_out` | date | fechas solicitadas |
| `guests` | smallint null | 1–99; nulo si se desconoce (chatbot). En la ficha = adultos + niños |
| `nights` | smallint | 1–60, **igual a `check_out − check_in`** (CHECK) |
| `result` | text | `available`, `none`, `error` |
| `none_reason` | text null | `occupied` o `capacity` (solo con `result='none'`) |
| `result_count` | smallint | unidades con disponibilidad comprobada (= `cardinality(unit_codes)`) |
| `unit_codes` | text[] | códigos de esas unidades |
| `totals` | jsonb | `{código: total CLP entero}` solo de tarifas verificadas |
| `rates_status` | text | `ok`, `partial`, `error`, `not_requested` |
| `error_code` | text null | `availability_error`, `rates_error`, `unexpected_error` (lista cerrada, nunca texto libre) |
| `client_version` | text null | hash corto del commit desplegado (web) |
| `rendered_at` | timestamptz null | ver «Semántica» |

Tablas auxiliares: `core_search_log_quota (day, bucket, n)` (cuota diaria atómica) y `core_search_daily_summary` (resumen por día/fuente/alcance).

Las restricciones `CHECK` son la última línea de defensa (la validación estricta ocurre antes, en la función): coherencia noches/fechas, resultado ↔ unidades ↔ importes ↔ estado de tarifas ↔ código de error. Aprendizaje: en un `CHECK` un `NULL` «pasa» en silencio; las pruebas lo detectaron y las condiciones usan `IS [NOT] NULL`.

## 4. Semántica de cada resultado

| `result` | `none_reason` | `rates_status` | `error_code` | Significado |
|---|---|---|---|---|
| `available` | — | `ok` | — | Hay disponibilidad comprobada y todas las unidades tienen cotización verificada (`totals`) |
| `available` | — | `partial` | — | Disponibilidad comprobada; algunas unidades sin cotización válida (no figuran en `totals`) |
| `available` | — | `error` | `rates_error` | **Disponibilidad válida con fallo posterior de tarifas** (o ninguna noche con precio válido): `totals` vacío, no se inventan importes |
| `available` | — | `not_requested` | — | Disponibilidad comprobada sin cotización: `VERIFICAR_DISPONIBILIDAD` del chatbot, o búsqueda web reemplazada antes de cotizar |
| `none` | `occupied` | `not_requested` | — | Ninguna unidad libre por **ocupación** (también cuando las libres no alcanzan por capacidad parcial) |
| `none` | `capacity` | `not_requested` | — | El grupo supera la capacidad de **toda** unidad individual (Home/Trek) o de la unidad consultada (ficha). Requiere `guests` |
| `error` | — | `not_requested` | `availability_error` / `unexpected_error` | Fallo técnico al comprobar disponibilidad. **No** es «sin disponibilidad» |

`rendered_at`:
- **Web**: lo marca la función `core_search_log_mark_rendered` cuando React confirma, **después del commit** (`useEffect`), que presentó el resultado de **esa** búsqueda (incluidos estado vacío, exceso de capacidad y error). Se acepta una sola vez y dentro de 30 minutos. Una búsqueda reemplazada por otra (respuesta obsoleta) o un render que falla **no** lo marcan; tampoco se marca si el registro previo no fue aceptado por el servidor.
- **Chatbot**: significa que **Twilio aceptó el mensaje de respuesta (HTTP 2xx)**. No es entrega al teléfono ni lectura (no hay callback de estado). Si el envío falla, queda vacío.

Búsquedas web reemplazadas por una más nueva **sí se registran** (con lo comprobado hasta ese momento, sin precios y sin presentación): alimentan la métrica de «resultados no presentados».

## 5. Seguridad y privacidad

**No se guarda**: nombre, teléfono, correo, documento, IP, user-agent, identificadores de sesión/dispositivo/visitante, ids de conversación de WhatsApp, mensajes, prompts, respuestas del chatbot, textos de error ni datos de pago. La función rechaza cualquier campo fuera de la lista permitida (`ip`, `user_agent`, `session_id`, `message`… se prueban uno por uno) y `error_code` es una lista cerrada. Los límites no usan datos personales (cuota global por día).

**Acceso**: RLS activada **sin políticas** en las tres tablas + `REVOKE ALL … FROM anon, authenticated, PUBLIC` sobre tablas y funciones; solo `service_role` ejecuta las funciones (`SECURITY DEFINER`, `search_path=''`). No hay lectura ni escritura directa por PostgREST. Probado en un PostgreSQL real: `anon` y `authenticated` reciben `42501` en SELECT/INSERT/UPDATE/DELETE y en EXECUTE; el catálogo no muestra privilegios para `PUBLIC`.

**`log-search` (público)**: validación estricta (campos, tipos, tamaños ≤ 4 KB, fechas calendario, rango −1 día…+800 días, estadía ≤ 60 noches, noches = fechas, unidades únicas con formato, importes enteros plausibles 1.000–2.000.000 CLP por noche, coherencia resultado/unidades/importes/tarifas/error). **La fuente `chatbot` es imposible desde el endpoint público** (validación + SQL: el bucket público no acepta `chatbot`). Deduplicación por UUID (un id repetido no duplica ni consume cuota). Errores devueltos al navegador sin detalle.

**Límite diario atómico** (en SQL, por bucket): `INSERT … ON CONFLICT DO UPDATE … WHERE n < límite`. Probado con 60 escrituras simultáneas reales (30 conexiones) y límite 25 → exactamente 25 filas; 40 intentos simultáneos con el mismo UUID → 1 fila y 1 de cuota. Límites iniciales propuestos: **2.000/día web** (`SEARCH_LOG_DAILY_LIMIT`) y **1.500/día chatbot** (`SEARCH_LOG_BOT_DAILY_LIMIT`); el tráfico normal esperado es de decenas a pocos cientos de búsquedas diarias. Superado el límite la función responde 429 y el sitio lo ignora.

**Riesgo residual de abuso**: el endpoint es público y **CORS y la clave anónima no son autenticación** (cualquiera puede llamarlo con la clave anónima del sitio). Un atacante puede (a) llenar la cuota del día con eventos válidos pero falsos, contaminando las estadísticas y dejando sin registro a los visitantes reales hasta el día siguiente, y (b) consumir invocaciones de Edge Functions. El daño está **acotado** por el tope diario (filas ≤ límite, almacenamiento ≤ unos 1,5 MB/día) y no alcanza a reservas, pagos ni datos personales. Mitigaciones previstas, fuera de este lote: alerta si `not_rendered` o la cuota diaria se disparan; reglas de firewall de Vercel/Supabase; subir el límite solo con monitoreo. Los eventos `smoke_test` se excluyen de las métricas y de los resúmenes.

## 6. Integración web

- `src/lib/searchLog.js`: `registrarBusqueda` (una vez por UUID; sin await en el flujo del visitante), `confirmarPresentacion` (una vez; solo si el registro fue aceptado), `enviarEvento` (timeout 4 s, **sin reintentos**, nunca lanza), `armarEventoBusqueda` (puro: construye el evento desde el resultado real).
- `SearchWidget.jsx`: el UUID se crea al enviar una búsqueda válida (fechas válidas); el resultado se registra con lo comprobado (disponibilidad por `searchUnits`, importes por `cotizarUnidades`); `presentacion` se fija junto al estado visible y un `useEffect` confirma **solo si** `seq` sigue siendo el vigente.
- `ReservationWidget.jsx`: solo `handleCheckAvailability` (clic explícito) y el exceso de capacidad con fechas válidas. No se registran la auto-verificación de llegada, los cambios de fecha, las consultas de tarifas ni la doble verificación previa al pago. La confirmación usa la generación `generacionRef` (Lote 3): un cambio de fechas/personas posterior invalida la confirmación.
- **Apagado y sin escrituras en el preview**: se envía solo con `VITE_SEARCH_LOG='true'`, `VITE_READ_ONLY` distinto de `'true'` y URL de Supabase válida. Los previews (`VITE_READ_ONLY=true`) no emiten nada aunque la variable estuviera activada.
- `vite.config.js` define `__CLIENT_VERSION__` (hash corto de `VERCEL_GIT_COMMIT_SHA`; `local` fuera de Vercel).

## 7. Integración con el chatbot

Instrumentadas (con cambios mínimos en `index.ts`, sin tocar prompts ni respuestas): `processVerificarDisponibilidadMarker`, `processCotizarMarker`, `processListarPreciosMarker`. Solo se anotan resultados **comprobados por el servidor**; lo que diga el modelo no cuenta. Las consultas se acumulan por turno en un `Map` (deduplicadas por alcance/fechas/unidades/resultado) y se registran en el `finally` del turno, **después** de liberar el lock, vía `registrarBusquedasBot` (tope 2,5 s, sin reintentos; usa `EdgeRuntime.waitUntil` si existe). Huéspedes e idioma: siempre `null` (el bot no los conoce de forma confiable). Pasar `precioMeta` a `calculateReservationPrice` es opcional y no cambia su resultado; sirve para no registrar como válido un importe que cayó a la tarifa base por un error de lectura.

Activación: `SEARCH_LOG_ENABLED='true'` en las variables de la función `whatsapp-bot` (por defecto no registra nada). Importa `../_shared/search-log.ts`: **desplegar con `supabase functions deploy whatsapp-bot`** (que empaqueta `_shared`) y no copiando solo `index.ts`.

## 8. GA4

`check_availability` conserva todos sus parámetros (`guests`, `available`, `page_type`, `unit_id`, `unit_name`, `nights`, `result_count`). Parámetros nuevos, sin fechas exactas, UUID, unidades ni importes, y sin cambiar eventos ni reglas de consentimiento:

| Parámetro | Valores |
|---|---|
| `checkin_month` | 1–12 |
| `lead_time_bucket` | `0-7`, `8-30`, `31-90`, `91-180`, `181+` |
| `search_source` | `web_home`, `web_trek`, `web_unit` |

`nights`, `guests` y `result_count` ya se enviaban; la ficha ahora también envía `result_count` (1/0). **Dimensiones personalizadas por registrar después en GA4** (ámbito **Evento**; no se modificó GA4 ni Google Ads): `checkin_month`, `lead_time_bucket`, `search_source`, `nights`, `guests`, `result_count`.

## 9. Retención

- Detalle: 180 días. Resumen diario (`core_search_daily_summary`): 2 años. `smoke_test` no se resume (no cuenta en métricas comerciales) y puede eliminarse a los 180 días.
- `core_search_log_summarize(desde, hasta)`: idempotente (upsert recalculado desde las filas).
- `core_search_log_purge(180, 2, dry_run=true)`: **resume antes de eliminar, todo en una transacción**; elimina solo días cuyo resumen coincide con las filas; si el resumen falla, se revierte todo y no se elimina nada. Por defecto solo informa.
- `supabase/ops/lote4_pg_cron.sql`: trabajos diarios de `pg_cron`, **no incluidos en la migración y no ejecutados**; se aplican a mano en dos etapas (resumen primero, retención después).

## 10. Consultas de ejemplo

Ver `supabase/ops/lote4_informes.sql` (8 informes: búsquedas por día/fuente, demanda no atendida por ocupación vs. capacidad, anticipación por tramos, noches×huéspedes, importe medio por noche y unidad, salud del registro, unidades más ofrecidas, histórico mensual desde el resumen). Las pruebas las ejecutan sobre datos de prueba.

## 11. Estimación de consumo (Supabase)

- Fila ≈ 350–450 B + índices ≈ 0,5 KB. Con 200 búsquedas/día: ~100 KB/día, **~18 MB** a 180 días. Techo teórico por los límites (2.000 + 1.500/día): ~1,75 MB/día → **~315 MB** a 180 días (peor caso, improbable; los resúmenes ocupan unos pocos KB por día).
- Invocaciones de la Edge Function: 2 por búsqueda web (registro + confirmación) → ~400/día con 200 búsquedas; techo de abuso: 2.000 registros + hasta el mismo número de confirmaciones/día.
- Es la cifra a vigilar contra el plan contratado de Supabase (no verificado desde aquí).

## 12. Despliegue por etapas y rollback

1. **Revisión independiente** de la rama (ChatGPT) y autorización de José.
2. **Migración** `20261206_core_search_log.sql` en producción (solo objetos nuevos; reversible con `drop table/function` de los objetos `core_search_*`). Verificar RLS/privilegios con las consultas de `tests/search-log-sql.test.mjs`.
3. **Desplegar `log-search`** (verify_jwt por defecto) con `SEARCH_LOG_DAILY_LIMIT`. Probar con un evento `smoke_test` desde fuera del sitio.
4. **Fusionar el código web** (sigue apagado). Luego activar `VITE_SEARCH_LOG=true` en Vercel (**solo producción**, nunca preview) y redeploy.
5. **Chatbot**: desplegar `whatsapp-bot` con `supabase functions deploy` y activar `SEARCH_LOG_ENABLED=true`.
6. **Resumen** (`lote4_pg_cron.sql`, etapa 1); tras varios días y una prueba con `dry_run`, la **retención** (etapa 2).
7. **Rollback**: poner `VITE_SEARCH_LOG` en `false` (o quitarla) y `SEARCH_LOG_ENABLED` en `false`: el sitio y el bot dejan de enviar sin redeploy de lógica; `cron.unschedule`; revertir el commit de fusión; opcionalmente eliminar la función y las tablas. Ningún flujo comercial depende del registro.

## 13. Pruebas ejecutadas

Ver el informe de entrega (conteos finales). Resumen de cobertura:

| # | Requisito | Dónde se prueba |
|---|---|---|
| 1 | Búsqueda válida → un registro | `telemetria-busquedas.spec.js` (Home, ficha), `search-log-sql.test.mjs` |
| 2 | Disponibilidad y precios coinciden con la consulta | E2E Home (importes = los visibles), `whatsapp-bot-search-log.test.mjs` (COTIZAR/LISTAR) |
| 3 | Sin disponibilidad vs. exceso de capacidad | E2E Home/ficha; SQL; bot |
| 4 | Errores de tarifas y disponibilidad | E2E (`availability_error`, `rates_error`); bot |
| 5 | Fallo del registro no bloquea | E2E (500 y lentitud); unit (`enviarEvento`); bot (rpc con error/excepción/colgado) |
| 6 | Fallo de presentación → `rendered_at` vacío | E2E (fallo real de React #31) |
| 7 | Obsoletas no presentadas | E2E (búsqueda reemplazada) |
| 8 | Mismo UUID no duplica | SQL (secuencial y 40 simultáneos), unit cliente |
| 9 | Clave pública sin acceso | SQL (roles `anon`/`authenticated`/`PUBLIC`) |
| 10 | Payloads malformados/campos no permitidos | `search-log.test.mjs` (validador y handler) |
| 11 | Límite diario bajo concurrencia | SQL con 60/90 conexiones simultáneas reales |
| 12 | Chatbot sin datos personales | `whatsapp-bot-search-log.test.mjs` (handler real) |
| 13 | Retención conserva el resumen | SQL (resumen antes de eliminar, fallo → nada se elimina, idempotencia, 2 años) |
| 14 | Preview no escribe | `telemetria-preview.spec.js` + `preview-guard` + flag apagado |
| 15 | Pruebas contra producción sin telemetría real | clasificador de red (`e2e-network.test.mjs`): `log-search` solo se intercepta localmente; `telemetria-preview.spec.js` con `BASE_URL` |

Limitaciones de las pruebas: (a) la base de datos de prueba es un **PostgreSQL 17 real y temporal** (`embedded-postgres`) con roles `anon/authenticated/service_role` emulados; **no es Supabase** (no incluye `pg_cron`, PostgREST ni Auth), por lo que `lote4_pg_cron.sql` no se ejecutó; (b) la Edge Function se prueba en Node con `Request/Response` estándar: no se ejercitó el runtime Deno ni la importación de supabase-js por `esm.sh`; (c) no existe un entorno de pruebas de Supabase autorizado, y no se llamó a ninguna función ni tabla real; (d) en el chatbot no hay evidencia de **entrega** (solo aceptación por Twilio).

## 14. Riesgos residuales

- Endpoint público abusable hasta el tope diario (ver §5).
- `rendered_at` del chatbot no es entrega ni lectura.
- Una búsqueda web con grupo mayor que algunas unidades pero menor que otras, con las aptas ocupadas, se clasifica `occupied`.
- `not_requested` en `available` significa «tarifas no calculadas», no «tarifas correctas».
- Si la migración no está aplicada y se activa la telemetría, el registro falla en silencio (no afecta al visitante): activar solo después de la migración y de `log-search`.
- Las pruebas contra producción de este lote solo pasarán tras desplegar el código; la telemetría no se activa en ellas.

## Resultados de verificación (última corrida local)

- `npm test`: 193 pruebas, 193 pasan (incluye SQL contra PostgreSQL 17 embebido, validador, handler, cliente, GA4 y chatbot con el handler real).
- `npm run build`: OK.
- Playwright completo: 171 pasan (proyecto `envio-aislado` con telemetría interceptada; compilación de solo lectura sin telemetría).
- Regresión de recursión: con defecto DETECTADA; control con versión corregida 78/78; `Layout.jsx` restaurado.
- Limitación: PostgreSQL embebido no es Supabase (sin pg_cron, PostgREST ni Auth); la Edge Function no se ejecutó en Deno real.
