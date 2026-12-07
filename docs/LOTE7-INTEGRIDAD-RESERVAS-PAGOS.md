# Lote 7 — Integridad de reservas y pagos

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

**Resultados:** `npm test` 569/569 · `npm run build` OK · Playwright 238/238 · `deno check --no-config` OK en `create-payment`, `confirm-payment` y `whatsapp-bot`;
`process-payment` conserva **1 error de tipos ya existente en `main`** (`core_units?.code`, no introducido por este lote).

**Contrapruebas:** con `LOTE7_SIN_MIGRACION=1` las pruebas SQL fallan 11/12 (la única que pasa es «unidades distintas», que no depende de la protección); las de Edge con las 3 funciones originales de `main` y sin migración fallan 16/20; las que pasan son justamente las protecciones que ya existían (webhook rechazado/pendiente, cancelada, monto distinto).

## 4. Secuencia segura de despliegue (nada de esto se ejecutó)
1. **Pre-verificación (solo lectura)**: las dos consultas del encabezado de la migración deben dar 0 filas (verificado hoy en remoto: 0 y 0).
2. **Respaldo**: backup/PITR de Supabase y `create table core_reservations_bak_20261207 as table core_reservations;` antes de aplicar.
3. **Aplicar la migración** (SQL Editor, una sola transacción). Es compatible hacia atrás: las funciones y el sitio actuales siguen funcionando.
4. **Desplegar Edge Functions**: `create-payment`, `process-payment`, `confirm-payment`, `whatsapp-bot` (incluye `_shared/reservas-pago.ts`).
5. **Desplegar el sitio** (Vercel).
6. **Humo sin pagos reales**: (a) una consulta web de prueba en fechas libres; (b) repetirla ⇒ debe rechazarse por fechas ocupadas; (c) reserva manual de prueba con pago externo en el panel, verificar el `.ics` y luego cancelarla; (d) vigilar logs `PAGO APROBADO EN REVISIÓN` y `RESERVA_CONFLICTO`.

**Rollback**: funciones → versión anterior (historial de Supabase); sitio → deploy previo en Vercel; base → `supabase/ops/lote7_rollback.sql` (quita trigger, funciones e índice; no toca datos). Los datos guardados con `paid_conflict` o `externo_*` siguen siendo válidos sin las defensas.

## 5. Riesgos residuales
| Gravedad | Riesgo |
|---|---|
| **Alta** (fuera de alcance) | La política `rls_anon_select_reservations` expone a anónimos todas las columnas de reservas activas (incl. `quoted_total`, `payment_url`, `notes`). Conviene restringir columnas/vista en un lote propio. |
| Media | Firma `x-signature` de MP en modo `off` por defecto (`MP_SIGNATURE_MODE`); el webhook es seguro igualmente porque consulta el pago a MP, pero conviene `enforce`. |
| Media | Un solape iCal–reserva interna (overbooking de otra plataforma) se registra pero no se rechaza: requiere decisión humana (la alerta existente del sync no cambia). |
| Baja | Dos envíos exactamente simultáneos con la misma tarjeta pueden producir dos correos al huésped (el cobro, la confirmación y el aviso a Karina sí son únicos). |
| Baja | Un pago «pendiente» que nunca se resuelve bloquea nuevos intentos de esa reserva (`payment_in_progress`) hasta que el webhook lo actualice o venza la consulta. |
| Baja | Una reserva creada desde el panel con un precio distinto al de tarifas no puede pagarse con tarjeta (`price_changed`); los pagos externos se registran sin pasar por MP. |
| Baja | Mensaje de «fechas ocupadas» del bot solo en español (como los demás textos fijos del bot). |
| Info | `process-payment` conserva 1 error de tipos previo a este lote. Las pruebas de concurrencia usan PostgreSQL 17 local, no el Postgres gestionado de Supabase. |

## 6. Instrucciones para Karina — reserva cerrada fuera de la web (ej. enlace SumUp por WhatsApp)
1. Entra al **panel** → **Reservas** → pestaña **Gantt**, y haz clic en la celda del día de **entrada** de la unidad (se abre «Nueva reserva»).
2. Elige **Reserva directa**. Completa check-in, check-out, nombre, teléfono y **Canal = WhatsApp**.
3. En **Pago recibido fuera de la web** elige **SumUp** e ingresa el **monto pagado en pesos** (solo números). Agrega una nota (ej. «cerrada por WhatsApp»).
4. Pulsa **Crear reserva**. Las fechas quedan bloqueadas **al instante** (la web, el chatbot y los calendarios exportados a Booking/Airbnb las ven; estas plataformas las actualizan según su propia frecuencia).
5. Si aparece «**Esas fechas ya están ocupadas**», revisa el calendario: hay otra reserva, una consulta vigente o un bloqueo. No se guarda nada.
6. Para solo **bloquear fechas** sin huésped, usa **Bloqueo manual**.
7. Si un cliente pagó por la web y la reserva aparece con pago **en revisión** (`paid_conflict`) o recibes el correo «Pago aprobado que requiere resolución manual», **no confirmes ni reembolses a mano sin avisar a José**: las fechas ya estaban tomadas por otra reserva y hay que reubicar o reembolsar.
