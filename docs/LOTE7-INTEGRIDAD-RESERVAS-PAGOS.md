# Lote 7 / 7B — Integridad de reservas y pagos

Rama `feat/lote7-integridad-reservas-pagos` (desde `origin/main` = `093107c`). **Nada de esto está desplegado ni aplicado en producción.**
La migración está preparada y probada en PostgreSQL local; el esquema remoto se consultó solo en modo lectura.

## 1. Diagnóstico

Rutas revisadas: sitio web (`ReservationWidget` → insert anónimo en `core_reservations` → `process-payment`), chatbot (`processReservaLista` → insert con service role → `create-payment`),
panel (`NewReservationModal`, insert autenticado), iCal (`sync-ical` / `export-ical`), webhook de Mercado Pago (`confirm-payment`), `test-payment` (solo pruebas).

**Ya existía y se conservó** (comprobado antes de tocar): el redirect del navegador (`confirm-payment` GET) nunca confirma; el webhook consulta el pago a la API de MP y verifica
monto exacto y moneda; retiene (`blocked`) los pagos que no concilian; todo update está protegido por estado (`inquiry`); `idx_reservations_external_uid` impide duplicar eventos iCal;
el widget tiene guardia de doble clic; el bot reutiliza una solicitud idéntica de los últimos 30 min; la medición de intentos (`core_payment_attempts`); firma `x-signature` configurable.

**Problemas confirmados** (verificados contra el esquema remoto, solo lectura):

| # | Gravedad | Problema |
|---|---|---|
| 1 | **Crítico** | No existe ninguna protección de solapamiento en la base: web y bot hacen «leer disponibilidad y luego insertar», así que dos solicitudes simultáneas (o web + bot) pueden reservar la misma unidad. |
| 2 | **Crítico** | La política `rls_anon_insert_inquiry` deja al navegador fijar `quoted_total`, `payment_status`, `paid_amount`, `payment_id`, `external_source`… `process-payment` cobraba lo que dijera `quoted_total` sin contrastarlo con las tarifas. |
| 3 | **Crítico** | `create-payment` cobraba el `amount` recibido sin verificarlo. |
| 4 | Alto | `process-payment`, sin cotización, usaba el precio de la **primera noche** como respaldo (cobro menor en estadías largas). |
| 5 | Alto | Un pago aprobado sobre una consulta vencida (4 h) cuyas fechas ya tomó otra reserva la confirmaba igual (doble ocupación); el `neq('status','confirmed')` de `process-payment` además podía pisar reservas `blocked`/`cancelled`. |
| 6 | Medio | `X-Idempotency-Key = reservation_id`: tras un rechazo, un reintento con otra tarjeta puede recibir la respuesta cacheada del primero. Doble clic simultáneo → correo duplicado. |
| 7 | Medio | Un mismo `payment_id` podía quedar en dos reservas; un aviso de «rechazado» podía pisar una reserva con pago aprobado en revisión. |

## 2. Cambios implementados

**Migración `supabase/migrations/20261207_lote7_integridad_reservas_pagos.sql`** (preparada, NO aplicada; rollback en `supabase/ops/lote7_rollback.sql`):
- `core_calcular_total_estadia(unit, entrada, salida)`: total CLP con la regla vigente (tarifa del día > 0, si no `base_price`; una noche sin precio válido ⇒ NULL = no verificable; máx. 60 noches). Solo ejecutable por `service_role`.
- Trigger `core_reservations_guard` (BEFORE INSERT / UPDATE de unidad, fechas o estado):
  - **Antisolapamiento atómico por unidad** (bloqueo asesor + comprobación; SQLSTATE `23P01`). Ocupan: `confirmed`, `blocked` (bloqueos manuales incluidos) e `inquiry` vigente (4 h; 2 h si es de último momento: misma regla de web y bot). Intervalo `[entrada, salida)`: salida y entrada el mismo día no chocan.
  - **Filas iCal exentas** (`external_source='ical'`): reflejan hechos de otra plataforma; el sync nunca falla por el trigger. Sí bloquean a las reservas internas. Un solape iCal–interna se registra y lo resuelve una persona.
  - **Consultas del rol anónimo**: el servidor fija `quoted_total/nights/currency` con las tarifas de la base, anula cualquier campo de pago u origen externo y rechaza si la tarifa no es verificable (`TARIFA_NO_VERIFICABLE`).
- Índice único parcial sobre `payment_id`: una operación de pago no se aplica a dos reservas.

**Funciones Edge**
- `create-payment`: el importe es siempre el total verificado por el servidor; `amount` (si llega) solo se contrasta (409 `price_changed` con `current_total`). Rechaza reservas vencidas, pagadas o sin tarifa verificable (422); un reintento reutiliza el enlace de los últimos 30 min.
- `process-payment`: sin respaldo de primera noche (422 si no verifica); `price_changed` (409) si la cotización guardada difiere del total vigente, **sin cobrar**; reintento sobre una reserva ya pagada devuelve el resultado vigente (sin cobrar, sin otro correo ni aviso); pago pendiente o en revisión bloquea otro intento (`payment_in_progress`); consulta vencida (410); clave de idempotencia `reserva:huella(token)`; updates solo sobre `inquiry`; un aprobado que no puede confirmar (conflicto/pago repetido/estado inesperado) queda `paid_conflict`, se alerta a José y Karina por correo y al cliente se le responde `pending` (nunca «confirmada»).
- `confirm-payment`: guarda `payment_id`; ante conflicto de fechas (pago tardío) o pago repetido deja la reserva en `paid_conflict` (identificada, sin segunda reserva), alerta una sola vez y responde 200; avisos posteriores no la pisan ni repiten alertas. Se conservan intactas la verificación de monto/moneda y la retención.
- `whatsapp-bot`: un `23P01` al crear la reserva devuelve «fechas ocupadas» (se ofrece revisar otras fechas, sin crear reserva ni enlace ni derivar como falla).
- `_shared/reservas-pago.ts`: reglas compartidas (vigencia, errores, total verificado, alerta, huella).

**Web y panel**
- `ReservationWidget`: mensaje de «tarifa cambió, no se cobró nada» (4 idiomas) y tratamiento del conflicto del trigger como «fechas ya tomadas». El USD sigue siendo referencial; CLP la moneda de cobro; «Desde» no se tocó.
- `NewReservationModal` (panel): para reserva directa, **Pago recibido fuera de la web** (SumUp / Transferencia / Efectivo / Otro) + monto CLP + notas; guarda `payment_method='externo_*'`, `payment_status='paid'`, `paid_amount`, sin `payment_id` (no simula Mercado Pago). Error claro si las fechas están ocupadas.

No se modificaron tarifas, políticas comerciales, plazos de expiración, GA4/Ads, Booking/Airbnb ni se integró SumUp.

## 3. Pruebas

| Archivo | Cubre |
|---|---|
| `tests/lote7-integridad-sql.test.mjs` (12, PostgreSQL 17 temporal, conexiones simultáneas reales) | 1 simultáneas misma unidad (8 conexiones × 3 rondas: solo una entra) · 2 unidades distintas · 3 mismo día salida/entrada · estados que ocupan/vencidas · 4 manipulación anónima · 5–6 tarifas especiales/incompletas · 7 reintento · pago repetido · 11 pago tardío · 13 reserva manual externa · 14 iCal (insert/update/cancelación) · operaciones admin |
| `tests/lote7-pagos-edge.test.mjs` (20, las Edge Functions reales contra PostgreSQL con la migración; MP/Resend/Twilio simulados) | 4 importe manipulado · 5 tarifas especiales · 6 no verificables · 7 doble envío (secuencial y simultáneo) · 8 notificación duplicada y pago en dos reservas · 9 aprobado/rechazado/pendiente · 10 cancelada/vencida · 11 pago tardío (con y sin fechas libres) · 12 fallo al generar el enlace · 13–14 exportación iCal de una reserva manual · 15 medición de intentos conservada |

| `tests/lote7b-cierre-pagos.test.mjs` (24, Lote 7B; concurrencia real de hasta 12 conexiones y funciones Edge reales) | ver §7.4 |

**Resultados (tras el 7B):** `npm test` 593/593 · `npm run build` OK · Playwright 238/238 · `deno check --no-config` OK en `create-payment`, `process-payment`, `confirm-payment` y `whatsapp-bot` (el error de tipos previo de `process-payment` quedó corregido solo con tipado).

**Contrapruebas:** con `LOTE7_SIN_MIGRACION=1` las pruebas SQL fallan 11/12 (la única que pasa es «unidades distintas», que no depende de la protección); las de Edge con las 3 funciones originales de `main` y sin migración fallan 16/20; las que pasan son justamente las protecciones que ya existían (webhook rechazado/pendiente, cancelada, monto distinto).
Contrapruebas del 7B en §7.4.

## 4. Secuencia segura de despliegue (nada de esto se ejecutó) — vigente con el 7B
1. **Pre-verificación (solo lectura)**: las dos consultas del encabezado de la migración deben dar 0 filas (verificado en remoto el 07-12-2026: 0 y 0). Repetirla justo antes de aplicar.
2. **Respaldo SIN crear tablas en `public`**: backup/PITR de Supabase **y** un volcado privado de `core_reservations`, `core_guests` y `core_payment_attempts` hecho desde la CLI (`pg_dump -t ... > archivo local`, fuera del repositorio). **No** usar `create table ..._bak as table core_reservations`: una tabla nueva en `public` hereda permisos para `anon` en Supabase y expondría datos personales de huéspedes. Las dos tablas nuevas de la migración llevan RLS activa y `revoke` explícito para `anon`/`authenticated`, y no contienen datos personales.
3. **Aplicar la migración** (SQL Editor, una sola transacción), en horario de baja demanda. Es aditiva y compatible hacia atrás: las funciones y el sitio actuales siguen funcionando.
4. **Desplegar inmediatamente después, en este orden y sin pausas**: `process-payment` → `create-payment` → `confirm-payment` → `whatsapp-bot` (todas incluyen `_shared/reservas-pago.ts`).
5. **Desplegar el sitio** (Vercel) justo después.
6. **Humo sin pagos reales**: (a) consulta web de prueba en fechas libres; (b) repetirla ⇒ rechazada por fechas ocupadas; (c) reserva manual de prueba con pago externo en el panel, revisar el `.ics` y cancelarla; (d) vigilar logs `PAGO APROBADO EN REVISIÓN`, `INCIDENCIA DE PAGO` y `RESERVA_CONFLICTO`; (e) `select * from core_payment_incidents` debe estar vacía tras las pruebas.

**Compatibilidad de la secuencia (análisis del 7B):**
- *Funciones nuevas antes que la migración* → **fallan cerrado**: `create-payment` y `process-payment` responden 503 (`payment_unavailable`) porque no existe el bloqueo de cobro; no cobran. Por eso el orden obligatorio es migración → funciones.
- *Migración aplicada y funciones antiguas aún activas* (minutos): se comportan como hoy (sin bloqueo de cobro); no es un retroceso, pero es la única ventana sin las protecciones nuevas. Se minimiza haciendo el paso 4 de corrido, y no hay cobros reales que simular. Durante un despliegue progresivo, una instancia antigua y una nueva podrían coincidir segundos: hacerlo fuera de horas de reserva.
- *Sitio antiguo con trigger nuevo*: el sitio antiguo envía el total que calculó; si difiere del vigente la base rechaza la consulta (`PRECIO_CAMBIADO`) y se muestra un error genérico, **sin crear reserva ni cobrar**. Con el sitio nuevo el mensaje es claro.
- Enlaces de pago emitidos **antes** del 7B no tienen vencimiento ni bloqueo asociado: siguen siendo pagables hasta que MP los venza; si se pagan dos veces, el 7B lo detecta como `segundo_pago_aprobado`.

**Rollback**: funciones → versión anterior (historial de Supabase); sitio → deploy previo en Vercel; base → `supabase/ops/lote7_rollback.sql` (quita trigger, funciones, índice y la tabla de bloqueos; **conserva** `core_payment_incidents` hasta exportarla y resolver las incidencias abiertas). Los datos guardados con `paid_conflict` o `externo_*` siguen siendo válidos sin las defensas.

## 5. Riesgos residuales
| Gravedad | Riesgo |
|---|---|
| **Alta** (fuera de alcance) | La política `rls_anon_select_reservations` expone a anónimos todas las columnas de reservas activas (incl. `quoted_total`, `payment_url`, `notes`). Conviene restringir columnas/vista en un lote propio. |
| Media | Firma `x-signature` de MP en modo `off` por defecto (`MP_SIGNATURE_MODE`); el webhook es seguro igualmente porque consulta el pago a MP, pero conviene `enforce`. |
| Media | Un solape iCal–reserva interna (overbooking de otra plataforma) se registra pero no se rechaza: requiere decisión humana (la alerta existente del sync no cambia). |
| Baja | Dos envíos exactamente simultáneos con la misma tarjeta pueden producir dos correos al huésped (el cobro, la confirmación y el aviso a Karina sí son únicos). |
| Baja | Un pago «pendiente» que nunca se resuelve bloquea nuevos intentos de esa reserva (`payment_in_progress`) hasta que el webhook lo actualice o venza la consulta. Un enlace vigente impide cobrar con tarjeta esa misma reserva hasta que venza (incompatibilidad deliberada). |
| Baja | Si Supabase está caído al momento de un pago aprobado, no se puede registrar la incidencia en la base: queda el aviso por correo (Resend, independiente) y el pago en Mercado Pago con `external_reference` = id de la reserva; el webhook reintenta (responde 500). |
| Baja | Si el sitio muestra un total desactualizado, la consulta se rechaza (`PRECIO_CAMBIADO`) hasta que el huésped vuelva a seleccionar las fechas o recargue la página. |
| Info | El alta anónima masiva de consultas puede retener fechas hasta 4 h (comportamiento previo, no cambia). |
| Baja | Una reserva creada desde el panel con un precio distinto al de tarifas no puede pagarse con tarjeta (`price_changed`); los pagos externos se registran sin pasar por MP. |
| Baja | Mensaje de «fechas ocupadas» del bot solo en español (como los demás textos fijos del bot). |
| Info | Las pruebas de concurrencia usan PostgreSQL 17 local, no el Postgres gestionado de Supabase. |

## 6. Instrucciones para Karina — reserva cerrada fuera de la web (ej. enlace SumUp por WhatsApp)
1. Entra al **panel** → **Reservas** → pestaña **Gantt**, y haz clic en la celda del día de **entrada** de la unidad (se abre «Nueva reserva»).
2. Elige **Reserva directa**. Completa check-in, check-out, nombre, teléfono y **Canal = WhatsApp**.
3. En **Pago recibido fuera de la web** elige **SumUp** e ingresa el **monto pagado en pesos** (solo números). Agrega una nota (ej. «cerrada por WhatsApp»).
4. Pulsa **Crear reserva**. Las fechas quedan bloqueadas **al instante** (la web, el chatbot y los calendarios exportados a Booking/Airbnb las ven; estas plataformas las actualizan según su propia frecuencia).
5. Si aparece «**Esas fechas ya están ocupadas**», revisa el calendario: hay otra reserva, una consulta vigente o un bloqueo. No se guarda nada.
6. Para solo **bloquear fechas** sin huésped, usa **Bloqueo manual**.
7. Si un cliente pagó por la web y la reserva aparece con pago **en revisión** (`paid_conflict`) o recibes el correo «Pago aprobado que requiere resolución manual», **no confirmes ni reembolses a mano sin avisar a José**: las fechas ya estaban tomadas por otra reserva y hay que reubicar o reembolsar.

## 7. Lote 7B — Cierre de integridad de pagos

### 7.1 Qué faltaba tras el Lote 7
1. **Cobros simultáneos** (crítico): comprobar el estado de la reserva antes de llamar a Mercado Pago no es atómico; dos tarjetas distintas podían cobrarse a la vez (la clave de idempotencia solo protegía la misma tarjeta), igual que tarjeta + enlace o dos enlaces.
2. **Pago aprobado sin confirmación efectiva** (crítico): ante un error de base `process-payment` aún podía responder `approved` y enviar el correo de confirmación.
3. **Pagos distintos sobre una misma reserva** (crítico): `confirm-payment` trataba igual el aviso repetido y un segundo pago; las alertas dependían solo del correo.

### 7.2 Qué se hizo (todo en la migración ya preparada, **no aplicada**)
- **Derecho de cobro persistente y atómico** (`core_payment_locks`, funciones `core_pago_adquirir` / `core_pago_marcar`): una fila por reserva, protegida con el bloqueo de la fila de la reserva. Estados: `en_curso`, `incierto`, `pendiente`, `enlace`, `aprobado`, `liberado`. Lo usan `process-payment` (tarjeta) y `create-payment` (enlace), de modo que tarjeta/enlace/otra tarjeta/otro enlace son mutuamente excluyentes. No depende del token ni del frontend. **Falla cerrado** (503) si la base no responde.
- **Rechazo definitivo vs. incierto**: 4xx de MP o pago `rejected` → `liberado` (se puede reintentar). Timeout, corte, respuesta ilegible o 5xx → `incierto`: el siguiente intento consulta primero a MP (búsqueda por `external_reference`): si hay pago aprobado lo reconoce **sin cobrar**; si hay uno pendiente lo bloquea; si no hay nada, **el bloqueo se mantiene** (ver §7.5): que la búsqueda no devuelva resultados, por mucho tiempo que pase, no autoriza otro cobro.
- **Enlaces**: la preferencia lleva `expires` con vencimiento = fin de la retención de la reserva (4 h / 2 h último momento); el enlace emitido se reutiliza (una sola preferencia aunque lleguen 6 solicitudes a la vez).
- **`process-payment`**: «approved» y el correo salen solo si, tras actualizar, se **lee** la reserva y se comprueba `confirmed` + `paid` + el mismo `payment_id`. Ante error de base, conflicto de fechas, pago repetido, estado inesperado, verificación fallida o datos incoherentes (importe, moneda `CLP`, `external_reference`), la reserva queda `paid_conflict`, se responde `pending` + `in_review`, no se envía correo de confirmación ni aviso de «confirmada», no se autoriza otro cobro y se registra la incidencia. Corregido el error de tipos previo (solo tipado).
- **Evidencia persistente** (`core_payment_incidents`, `core_incidente_registrar`): payment_id, reserva, motivo, monto y moneda; **sin datos personales**; RLS activa y sin acceso para `anon`; única por (pago, motivo) → la alerta sale una sola vez aunque el aviso se repita. No hay reembolsos automáticos.
- **`confirm-payment`**: mismo `payment_id` → silencioso; **otro** `payment_id` aprobado (aunque el importe sea igual) → incidencia `segundo_pago_aprobado`; pago sobre reserva cancelada/bloqueada → incidencia sin ocupar nada; pago tardío con fechas ocupadas → `paid_conflict` + incidencia; tardío con fechas libres → se confirma y queda constancia informativa. Los avisos antiguos o de otro intento (rechazado/pendiente) ya no degradan un pago aprobado, en revisión ni un cobro en vuelo (decide el estado del bloqueo y el `payment_id`).
- **Trigger**: si el navegador informa el total que el huésped aceptó y difiere del vigente → se rechaza (`PRECIO_CAMBIADO:<total>`), sin crear reserva ni cobrar; el widget lo informa en 4 idiomas. El anónimo ya no controla `created_at`/`updated_at` ni la marca `[ULTIMO_MOMENTO]` (no puede alargar ni acortar la retención). Una reserva con `paid_conflict` retiene sus fechas hasta resolverse.

### 7.3 Estados de pago (revisados en conjunto)
`none` → `pending` (MP acreditando) → `paid` (confirmada) | `failed` (rechazo; reintento permitido) · `paid_conflict` (aprobado sin confirmar: conciliar) · `amount_mismatch` / `missing_quote` (retención en `blocked`, existente) · `cancelled_by_user`, `unknown`. Estados del bloqueo: ver 7.2. Un pago aprobado siempre deja el bloqueo en `aprobado`.

### 7.4 Pruebas del 7B (`tests/lote7b-cierre-pagos.test.mjs`, 24)
1 (2 y 8 cobros simultáneos con tokens distintos) · 2 y 2b (enlaces simultáneos; tarjeta⇄enlace) · 3 pendiente + otro intento · 4 y 4b (timeout → incierto, verificación, reintento único; cobro incierto que sí ocurrió) · 10 rechazo definitivo → nuevo intento · A y A2 y A3 (falla cerrado; sin acceso anónimo; 12 conexiones SQL) · 5, 5b, 5c (fallo de base, verificación fallida, incoherencias) · B2 · 6 webhook duplicado · 7 y 7b (dos pagos distintos) · 8 avisos antiguos · 9 y 9b y C2 (pago tardío con fechas ocupadas; cancelada) · 11 (cambio de tarifa) · 12 (vigencia anónima) · 13 (iCal, mediciones).
**Contrapruebas:** neutralizando el derecho de cobro fallan 11/24 (`LOTE7B_SIN_BLOQUEO=1`); con las funciones del commit `71b33e9` fallan 17/24 (`LOTE7B_FUNCIONES=<carpeta>`); las que pasan son las que no dependen del defecto.

### 7.5 Cierre puntual del 7B (revisión independiente)

1. **Cobro incierto sin autorización automática.** Se eliminó el «reclamo» a los 60 s. Un cobro incierto solo deja de bloquear con un resultado **definitivo verificable**: (a) pago aprobado en Mercado Pago → se concilia sin cobrar; (b) pago pendiente → `pendiente`; (c) pago `rejected`/`cancelled` creado dentro de la ventana de ese intento (desde `iniciado_at`) → se libera con el intento propietario y se vuelve a adquirir de forma atómica (un solo solicitante); o (d) **resolución administrativa**: `select core_pago_liberar_admin('<reserva>', '<nota>')`, solo tras comprobar en el panel de Mercado Pago (búsqueda por `external_reference` = id de la reserva) que no hay cobro. Si no hay resultado verificable pasado el margen de 60 s, se registra una incidencia `cobro_incierto_sin_resolver` y se alerta **una sola vez**. Un rechazo anterior al intento, o un aviso (webhook) de rechazo, **no** libera un cobro incierto. El bloqueo termina de todos modos cuando vence la retención de la reserva.
2. **Intento propietario.** `core_payment_locks.intento` (uuid nuevo en cada adquisición). `core_pago_marcar` en modo `propio` exige ese identificador: una respuesta antigua (otro intento, sin identificador, o con el pago ya aprobado) recibe `obsoleto` y no cambia nada. `aprobado` se registra siempre (es dinero cobrado), salvo `otro_pago` si ya hay otro aprobado distinto. Esta función cambió de firma (6.º parámetro `p_intento`); el modo `reclamar` ya no existe.
3. **`create-payment`.** Red, respuesta ilegible, 5xx o campos faltantes ya no liberan el derecho: quedan `incierto` con incidencia `enlace_incierto` (el bloqueo se mantiene hasta resolución o vencimiento de la reserva). Solo un 4xx, o un fallo previo a llamar al proveedor, libera. La llamada tiene plazo de 25 s.
4. **Efecto operativo:** un fallo transitorio del proveedor al crear el enlace bloquea nuevos enlaces/cobros de esa reserva hasta resolución administrativa o hasta que venza la consulta (≤ 4 h). Es el costo deliberado de no autorizar un segundo cobro a ciegas.
5. Pruebas nuevas/ajustadas: 4 (sin autorización automática, 0 s / 5 min / 3 h, una sola alerta, liberación administrativa), 4c (rechazo definitivo propio vs. anterior), 4d (webhook no libera), 14 (intento propietario), 15 (`create-payment` incierto vs. 4xx).
