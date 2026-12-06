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

Archivos nuevos: `supabase/migrations/20261206_core_search_log.sql`, `supabase/functions/_shared/search-log.ts` (validación), `supabase/functions/log-search/{index,handler}.ts`, `supabase/functions/whatsapp-bot/search-log.ts`, `src/lib/searchLog.js`, `supabase/ops/lote4_cron_1_resumen.sql`, `supabase/ops/lote4_cron_2_purga.sql` (activaciones SEPARADAS), `supabase/ops/lote4_informes.sql`.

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
| `unit_codes` | text[] | códigos **reales** de alojamiento (la función `log-search` los contrasta con `core_units`; una expresión regular no basta) |
| `totals` | jsonb | `{código: total CLP entero}` solo de tarifas verificadas |
| `rates_status` | text | `ok`, `partial`, `error` (fallo técnico al leer tarifas), `invalid` (cotización inválida), `not_requested` |
| `error_code` | text null | `availability_error`, `rates_error`, `quote_invalid`, `availability_unverified`, `unexpected_error` (lista cerrada, nunca texto libre) |
| `client_version` | text null | **siempre `null`**: el navegador no es de fiar (una cadena numérica podría ser un teléfono) y el servidor no tiene una forma simple de acreditar la versión. La función ignora cualquier valor recibido y la tabla (`CHECK`) solo admite `null`. Columna reservada por si más adelante el servidor puede acreditar la versión sin mantenimiento por despliegue |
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
| `error` | — | `error` | `rates_error` | **Ficha**: el visitante pulsó «Verificar disponibilidad» pero falló la lectura de tarifas, así que la disponibilidad **no se llegó a verificar**. Sin unidades ni importes |
| `error` | — | `invalid` | `quote_invalid` | **Ficha**: tarifas leídas pero la cotización no es válida; disponibilidad no verificada. Sin unidades ni importes |
| `error` | — | `not_requested` | `availability_unverified` | **Ficha**: clic explícito mientras la cotización cargaba o con un aviso de cambio de precio pendiente; disponibilidad aún no verificada |

`result = 'error'` significa siempre «disponibilidad **no verificada**»: jamás se afirma disponibilidad sin comprobarla ni se inventan importes. Coherencia exigida (validador y `CHECK`): `ok` = un importe por cada unidad de `unit_codes`; `partial` = algunos pero no todos; `error`/`invalid`/`not_requested` = ninguno. Cada clic explícito en la ficha es una fila (repetir el clic mientras cargan las tarifas genera filas adicionales, acotadas por el límite diario).

`rendered_at`:
- **Web**: lo marca la función `core_search_log_mark_rendered` cuando React confirma, **después del commit** (`useEffect`), que presentó el resultado de **esa** búsqueda (incluidos estado vacío, exceso de capacidad y error). Se acepta una sola vez y dentro de 30 minutos. Una búsqueda reemplazada por otra (respuesta obsoleta) o un render que falla **no** lo marcan; tampoco se marca si el registro previo no fue aceptado por el servidor.
- **Chatbot**: significa que **Twilio aceptó el mensaje de respuesta (HTTP 2xx)**. No es entrega al teléfono ni lectura (no hay callback de estado). Si el envío falla, queda vacío.

Búsquedas web reemplazadas por una más nueva **sí se registran** (con lo comprobado hasta ese momento, sin precios y sin presentación): alimentan la métrica de «resultados no presentados».

## 5. Seguridad y privacidad

**No se guarda**: nombre, teléfono, correo, documento, IP, user-agent, identificadores de sesión/dispositivo/visitante, ids de conversación de WhatsApp, mensajes, prompts, respuestas del chatbot, textos de error ni datos de pago. La función rechaza cualquier campo fuera de la lista permitida (`ip`, `user_agent`, `session_id`, `message`… se prueban uno por uno) y `error_code` es una lista cerrada. Los límites no usan datos personales (cuota global por día).

**Acceso**: RLS activada **sin políticas** en las tres tablas + `REVOKE ALL … FROM anon, authenticated, PUBLIC` sobre tablas y funciones; solo `service_role` ejecuta las funciones (`SECURITY DEFINER`, `search_path=''`). No hay lectura ni escritura directa por PostgREST. Probado en un PostgreSQL real: `anon` y `authenticated` reciben `42501` en SELECT/INSERT/UPDATE/DELETE y en EXECUTE; el catálogo no muestra privilegios para `PUBLIC`.

**`log-search` (público)**: validación estricta (campos, tipos, tamaños ≤ 4 KB, fechas calendario, rango −1 día…+800 días, estadía ≤ 60 noches, noches = fechas, unidades únicas, con formato y **existentes en `core_units`** (si no pueden leerse, 500 sin registrar), `client_version` ignorado (se guarda `null`; un valor del navegador nunca se almacena), importes enteros plausibles 1.000–2.000.000 CLP por noche, coherencia resultado/unidades/importes/tarifas/error). **La fuente `chatbot` es imposible desde el endpoint público** (validación + SQL: el bucket público no acepta `chatbot`). Deduplicación por UUID (un id repetido no duplica ni consume cuota). Errores devueltos al navegador sin detalle.

**Límite diario atómico** (en SQL, por bucket): `INSERT … ON CONFLICT DO UPDATE … WHERE n < límite`. Probado con 60 escrituras simultáneas reales (30 conexiones) y límite 25 → exactamente 25 filas; 40 intentos simultáneos con el mismo UUID → 1 fila y 1 de cuota. Límites iniciales propuestos: **2.000/día web** (`SEARCH_LOG_DAILY_LIMIT`) y **1.500/día chatbot** (`SEARCH_LOG_BOT_DAILY_LIMIT`); el tráfico normal esperado es de decenas a pocos cientos de búsquedas diarias. Superado el límite la función responde 429 y el sitio lo ignora.

**Riesgo residual de abuso**: el endpoint es público y **CORS y la clave anónima no son autenticación** (cualquiera puede llamarlo con la clave anónima del sitio). Un atacante puede (a) llenar la cuota del día con eventos válidos pero falsos, contaminando las estadísticas y dejando sin registro a los visitantes reales hasta el día siguiente, y (b) consumir invocaciones de Edge Functions. El daño está **acotado** por el tope diario (filas ≤ límite, almacenamiento ≤ unos 1,5 MB/día) y no alcanza a reservas, pagos ni datos personales. Mitigaciones previstas, fuera de este lote: alerta si `not_rendered` o la cuota diaria se disparan; reglas de firewall de Vercel/Supabase; subir el límite solo con monitoreo. Los eventos `smoke_test` se excluyen de las métricas y de los resúmenes.

## 6. Integración web

- `src/lib/searchLog.js`: `registrarBusqueda` (una vez por UUID; sin await en el flujo del visitante), `confirmarPresentacion` (una vez; solo si el registro fue aceptado), `enviarEvento` (timeout 4 s, **sin reintentos**, nunca lanza), `armarEventoBusqueda` (puro: construye el evento desde el resultado real).
- `SearchWidget.jsx`: el UUID se crea al enviar una búsqueda válida (fechas válidas); el resultado se registra con lo comprobado (disponibilidad por `searchUnits`, importes por `cotizarUnidades`); `presentacion` se fija junto al estado visible y un `useEffect` confirma **solo si** `seq` sigue siendo el vigente.
- `nuevoIdBusqueda()` nunca lanza: con la telemetría apagada devuelve `null` sin tocar `crypto`; con ella activa usa `crypto.randomUUID` y, si falta o falla, `getRandomValues`; sin ninguna, devuelve `null` y esa búsqueda simplemente no se registra (la búsqueda del visitante no se ve afectada).
- `ReservationWidget.jsx`: solo `handleCheckAvailability` (clic explícito: incluye los retornos anticipados por cotización cargando, error de tarifas, cotización inválida o cambio de precio pendiente, registrados como «disponibilidad no verificada») y el exceso de capacidad con fechas válidas. No se registran la auto-verificación de llegada, los cambios de fecha, las consultas de tarifas ni la doble verificación previa al pago. La confirmación usa la generación `generacionRef` (Lote 3): un cambio de fechas/personas posterior invalida la confirmación.
- **Apagado y sin escrituras en el preview**: se envía solo con `VITE_SEARCH_LOG='true'`, `VITE_READ_ONLY` distinto de `'true'` y URL de Supabase válida. Los previews (`VITE_READ_ONLY=true`) no emiten nada aunque la variable estuviera activada.
- El cliente ya no envía versión (`client_version: null`): no hay ningún valor del navegador que almacenar ni mantenimiento por despliegue.

## 7. Integración con el chatbot

Instrumentadas (con cambios mínimos en `index.ts`, sin tocar prompts ni respuestas): `processVerificarDisponibilidadMarker`, `processCotizarMarker`, `processListarPreciosMarker`. Solo se anotan resultados **comprobados por el servidor**; lo que diga el modelo no cuenta. Las consultas se acumulan por turno en un `Map` (deduplicadas por alcance/fechas/unidades/resultado) y se registran en el `finally` del turno, **después** de liberar el lock, vía `registrarBusquedasBot` (tope 2,5 s, sin reintentos; usa `EdgeRuntime.waitUntil` si existe). Huéspedes e idioma: siempre `null` (el bot no los conoce de forma confiable). **Fallo posterior de la 2.ª llamada al modelo** (`processCotizarMarker`): si el precio ya estaba calculado y comprobado, el registro se conserva (`available` con el total verificado, `rates_status ok`); el catch solo anota si todavía no había registro (`anotarBusqueda(..., soloSiFalta)`), de modo que un fallo de generación no se clasifica como error de tarifas ni anula el importe. El registro describe el **resultado verificado por el servidor**; que la respuesta la haya generado el modelo o el texto determinístico de respaldo no se registra, y la entrega se distingue por `rendered_at` (= Twilio aceptó el mensaje). Pasar `precioMeta` a `calculateReservationPrice` es opcional y no cambia su resultado; sirve para no registrar como válido un importe que cayó a la tarifa base por un error de lectura.

Activación: `SEARCH_LOG_ENABLED='true'` en las variables de la función `whatsapp-bot` (por defecto no registra nada). Importa `../_shared/search-log.ts`: **desplegar con `supabase functions deploy whatsapp-bot`** (que empaqueta `_shared`) y no copiando solo `index.ts`.

## 8. GA4

**Los parámetros nuevos se incorporan al evento `check_availability` ya existente** (no se crea otro evento, no hay envíos adicionales ni cambia el consentimiento). GA4 los recibe desde la primera visita tras el despliegue, **aunque las dimensiones personalizadas todavía no estén registradas**; mientras no se registren no aparecerán en informes estándar ni en exploraciones (los datos previos al registro no se reconstruyen retroactivamente).

`check_availability` conserva todos sus parámetros (`guests`, `available`, `page_type`, `unit_id`, `unit_name`, `nights`, `result_count`). Parámetros nuevos, sin fechas exactas, UUID, unidades ni importes, y sin cambiar eventos ni reglas de consentimiento:

| Parámetro | Valores |
|---|---|
| `checkin_month` | 1–12 |
| `lead_time_bucket` | `0-7`, `8-30`, `31-90`, `91-180`, `181+` |
| `search_source` | `web_home`, `web_trek`, `web_unit` |

`nights`, `guests` y `result_count` ya se enviaban; la ficha ahora también envía `result_count` (1/0). **Dimensiones personalizadas por registrar después en GA4** (ámbito **Evento**; no se modificó GA4 ni Google Ads): `checkin_month`, `lead_time_bucket`, `search_source`, `nights`, `guests`, `result_count`.

## 9. Retención

- Detalle: **al menos 180 días**. Resumen diario (`core_search_daily_summary`): 2 años. `smoke_test` no se resume (no cuenta en métricas comerciales) y se elimina junto con el detalle.
- **Solo días comerciales completos** (`America/Punta_Arenas`): el primer día conservado es *hoy − 180 días*; se elimina únicamente lo anterior a su medianoche local. Jamás se corta un día por la mitad (el corte por instante exacto, de la versión anterior, permitía resumir y borrar solo una parte de un día y, en una purga posterior, recalcular el resumen con las filas restantes y perder los conteos históricos).
- `core_search_log_summarize(desde, hasta)`: idempotente y **nunca decreciente**: un recálculo solo actualiza un día si el nuevo conteo es mayor o igual al guardado.
- `core_search_log_purge(180, 2, dry_run=true)`: con `dry_run=true` es de **solo lectura** (no escribe ni el resumen ni la cuota ni nada: informa `eligible_rows`, `groups_to_summarize`, `keep_from_day`, `summary_rows_prunable`). Con `dry_run=false` **resume antes de eliminar, todo en una transacción**; elimina solo filas cuyo día/fuente/alcance tiene un resumen igual o mayor (o `smoke_test`); si el resumen falla, se revierte todo y no se elimina nada. Ejecuciones sucesivas (mismo día o días distintos) no reducen ni duplican los conteos históricos (pruebas SQL con purgas consecutivas, paso de días simulado y fallo intermedio).
- **Dos activaciones independientes**: `supabase/ops/lote4_cron_1_resumen.sql` (solo resumen) y `supabase/ops/lote4_cron_2_purga.sql` (eliminación; exige un resumen no vacío y un ensayo `dry_run` previo). Ninguno forma parte de la migración ni se ejecutó; programar uno **no** programa el otro.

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
6. **Resumen** (`supabase/ops/lote4_cron_1_resumen.sql`); tras varios días y un ensayo `select core_search_log_purge(180, 2, true)`, y solo con autorización expresa, la **retención** (`lote4_cron_2_purga.sql`, activación aparte).
7. **Rollback**:
   - **Frontend**: `VITE_SEARCH_LOG` es una variable de **compilación** (Vite la incrusta al construir). Ponerla en `false` o quitarla **no surte efecto hasta una nueva compilación y despliegue** del frontend (redeploy *sin* reutilizar la caché de compilación, o un nuevo commit). Hasta entonces el sitio ya desplegado sigue enviando. Para detener la telemetría web de inmediato, desde el servidor: desactivar/eliminar la función `log-search` (el navegador ignora el fallo) o revocar `execute` de `core_search_log_register` a `service_role`.
   - **Chatbot**: `SEARCH_LOG_ENABLED=false` (variable de la función; vale desde la siguiente invocación, sin redeploy de código).
   - **Cron**: `cron.unschedule('core_search_log_purge_daily')` y `cron.unschedule('core_search_log_summary_daily')`.
   - Opcional: revertir el commit de fusión y eliminar la función y las tablas. Ningún flujo comercial depende del registro.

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

### Validación previa a la activación (procedimiento)

No hay un entorno Supabase local autorizado en este equipo: la CLI de Supabase está instalada pero **no hay Docker** (necesario para `supabase start`) ni `deno`. Por eso **no se verificaron** aquí la migración sobre Supabase real, PostgREST ni las Edge Functions bajo Deno. Antes de activar cualquier cosa, hacerlo en un proyecto/rama de pruebas autorizado (nunca en producción):

1. `supabase start` (o una *branch* de Supabase de pruebas) y `supabase db reset` aplicando todas las migraciones, incluida `20261206_core_search_log.sql`.
2. **PostgREST**: con la clave `anon` y con un JWT `authenticated`, `GET/POST/PATCH/DELETE /rest/v1/core_search_log`, `core_search_log_quota`, `core_search_daily_summary` y `POST /rest/v1/rpc/core_search_log_register|mark_rendered|summarize|purge` deben devolver 401/403 (sin filas ni efectos). Con `service_role` las funciones sí responden.
3. **Edge Function bajo Deno**: `supabase functions serve log-search` y `deno check supabase/functions/log-search/index.ts supabase/functions/whatsapp-bot/index.ts`. Llamar con `curl` (clave anónima de la instancia local): evento válido → 200 `inserted`; mismo UUID → 200 `duplicate`; campo extra, `source: chatbot`, unidad inexistente, `client_version` libre → 400; superar `SEARCH_LOG_DAILY_LIMIT` (p. ej. 3) → 429; sin cuerpo JSON → 415.
4. **Concurrencia**: repetir la prueba de 60 escrituras simultáneas contra la función (por ejemplo con `xargs -P 30 curl`) con límite 25.
5. **pg_cron** (solo si la instancia lo incluye): programar el resumen, ejecutar el trabajo una vez, revisar `cron.job_run_details`; ensayar la purga solo con `dry_run=true`.
6. Con `core_units` real o una copia, comprobar que `log-search` acepta los 14 códigos reales y rechaza el resto.
7. Solo después, activar por etapas (§12).

Limitaciones de las pruebas: (a) la base de datos de prueba es un **PostgreSQL 17 real y temporal** (`embedded-postgres`) con roles `anon/authenticated/service_role` emulados; **no es Supabase** (no incluye `pg_cron`, PostgREST ni Auth), por lo que los trabajos de `pg_cron` (`lote4_cron_*.sql`) no se ejecutaron; (b) la Edge Function se prueba en Node con `Request/Response` estándar: no se ejercitó el runtime Deno ni la importación de supabase-js por `esm.sh`; (c) no existe un entorno de pruebas de Supabase autorizado, y no se llamó a ninguna función ni tabla real; (d) en el chatbot no hay evidencia de **entrega** (solo aceptación por Twilio).

## 14. Riesgos residuales

- Endpoint público abusable hasta el tope diario (ver §5).
- `rendered_at` del chatbot no es entrega ni lectura.
- Una búsqueda web con grupo mayor que algunas unidades pero menor que otras, con las aptas ocupadas, se clasifica `occupied`.
- `not_requested` en `available` significa «tarifas no calculadas», no «tarifas correctas».
- Si la migración no está aplicada y se activa la telemetría, el registro falla en silencio (no afecta al visitante): activar solo después de la migración y de `log-search`.
- Las pruebas contra producción de este lote solo pasarán tras desplegar el código; la telemetría no se activa en ellas.

## Resultados de verificación

Ver el informe de entrega de la corrección (conteos finales de `npm test`, build, Playwright completo y regresión de recursión).
