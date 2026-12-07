# Lote 6.2b — Correcciones de la revisión independiente (commit `4db746a`)

Rama local `fix/lote6-confiabilidad-chatbot`. Sin push, PR, merge, despliegue ni migraciones; sin cambios de variables de entorno, GA4, Google Ads ni Mercado Pago. **Reemplaza** lo que dicen sobre el lock las secciones 2.2 y 2.3 de `LOTE6_2_6_3_PRESUPUESTO_CONCURRENCIA_LOGS.md` (en particular «fail-open» y «un lock expirado sin competidor no invalida el turno»). Propuesta de migración (no aplicada): `LOTE6_PROPUESTA_LOCK_TOKEN.md`.

## A. Propiedad y vigencia del lock (fail-closed)

| Hallazgo | Corrección |
|---|---|
| Sin token legible se seguía sin comprobar propiedad y se liberaba a ciegas | Lectura del token con **un** reintento; si no se obtiene, el turno **no llama al modelo, no ejecuta nada y no libera el lock** (expira solo en 45 s); alerta técnica a José (`lock_no_verificable`) porque un huésped queda sin respuesta |
| Error de lectura en las comprobaciones posteriores = «no obsoleto» | Ahora es **«no se puede actuar»** (tras un reintento). Una vez descartado, el turno queda descartado |
| Un lock vencido sin reemplazo seguía autorizando acciones | `puedoActuar` exige además **no vencido** según reloj local, con margen de 2 s (se considera vencido a los 43 s). El reloj arranca **antes** de pedir el lock, por lo que el lock real (que nace después) vence siempre más tarde que el cálculo: es conservador y no depende del reloj de la base |
| Posible captura del token de otra invocación entre la adquisición y la lectura | Solo ocurriría si esa lectura se retrasara ~45 s (única forma de que otro tome el lock). Si la lectura termina con el lock ya vencido según el reloj local, el token **se rechaza** (turno no verificable) |
| Liberación a ciegas | La liberación solo ocurre con token verificado y es `UPDATE … WHERE processing_lock_until = token` (comparar-y-liberar atómico). Sin token no se libera nunca (`lock_sin_liberar`) |

Limitación que sigue vigente: la RPC `acquire_chat_conversation_lock` solo devuelve un booleano, así que el token se lee en una consulta aparte. Con la comprobación de tiempo local el riesgo práctico es muy bajo, pero **no es una garantía atómica**: eso exige que la RPC devuelva el valor (ver propuesta). No se simuló ninguna garantía que la base no da.

## B. Compuertas antes de cada efecto comercial

Una sola función reutilizable, `puedoActuar(punto)`, comprueba en cada llamada: turno no descartado antes · token presente · lock no vencido (margen 2 s) · fila con **nuestro** token · conversación **no** `closed` ni `human` puesta por otro (la derivación propia confirmada sí se permite) · y vuelve a mirar el vencimiento tras la lectura. Ante cualquier duda devuelve `false`.

| Ruta | Antes | Ahora |
|---|---|---|
| `manejarFallaApiClaude` (aviso al huésped, humano, Karina) | sin comprobación | aviso con doble compuerta; humano y Karina solo si el turno sigue vigente |
| `marcarConversacionHumana` | sin comprobar resultado; marcaba `humanSetByThisTurn` de antemano | comprueba antes; `UPDATE` **condicionado** al token y a `status <> 'closed'` con `.select('id')`; devuelve `ok` / `obsoleto` / `error`; solo `ok` marca `humanSetByThisTurn` |
| `derivarAHumanoDeterministico`, `derivarGrupoGrande`, `##DERIVAR##`, Guard 12b, ramas de fallo de `##RESERVA_LISTA##` | una compuerta parcial o ninguna | todas pasan por `marcarConversacionHumana`; con `obsoleto` no se notifica a Karina ni se envía correo |
| Fotos | una comprobación antes del caption | antes del caption **y antes de cada foto** (se corta el resto) |
| `processReservaLista` | una comprobación previa a la llamada | además, **antes de crear el huésped, de insertar la reserva, de pedir el enlace de pago y de avisar a Karina** (`reason: 'turno_obsoleto'`) |
| Envío final | una comprobación y luego 4 operaciones asíncronas | `guardarYEnviarAlHuesped`: comprueba → guarda → **comprueba otra vez inmediatamente antes del `fetch` a Twilio**; si el turno se perdió en medio, **borra el mensaje recién guardado** (no se envió). `last_message_at` se actualiza después |

Si la marcación a humano falla por error de la base (no por obsolescencia), **igual se avisa a Karina** (alguien debe enterarse), una sola vez (`derivacionNotificadaEnTurno` evita duplicados de 12c-bis/12c-ter), y se alerta a José.

**Excepción deliberada:** la alerta técnica a José por falla de la API de Claude (créditos agotados, caída) **no** depende de la propiedad del turno: informa la salud del servicio, no actúa sobre la conversación, y ya tiene un máximo de una cada 10 min. Las demás alertas técnicas tampoco se condicionan (no son acciones comerciales). Los canales de aviso a Karina no cambiaron.

### Duplicación de reservas y enlaces de pago (examen de lo existente; sin cambios en Mercado Pago)
- Existe deduplicación: antes de insertar, `processReservaLista` busca una reserva `inquiry` del mismo huésped/unidad/fechas de los últimos 30 min y la **reutiliza**; además re-verifica conflictos.
- Es **lectura-luego-inserción, no atómica**: dos turnos simultáneos podrían crear dos reservas. Con las compuertas ya no pueden coexistir turnos «vigentes», pero entre la comprobación y el `INSERT` queda una ventana de milisegundos.
- Al reutilizar una reserva existente se vuelve a invocar `create-payment`; si ya tenía enlace, se puede generar otro. No se tocó (es la Edge Function de pago).
- Si el turno se pierde **después** de insertar la reserva y antes/durante el enlace de pago, la reserva `inquiry` queda sin avisar a Karina y expira sola (4 h; 2 h en último momento) o la reutiliza el turno vigente (probado en B5b/B5c).
- Cerrar esto del todo requiere persistencia: restricción de unicidad/exclusión en la base o una función SQL que inserte comprobando el lock en la misma transacción, e idempotencia por clave en `create-payment`. **No implementado** (migración / otra función).

### Garantías obtenidas vs. carreras residuales
| Obtenido | Residual (requiere transacción, idempotencia persistente o migración) |
|---|---|
| Ningún efecto comercial se **inicia** desde un turno cuya propiedad/vigencia no pudo comprobarse un instante antes | Ventana de ms entre la comprobación y el efecto (no atómica) |
| Marcación a humano comparada-y-actuada en la propia fila (token + no cerrada) | Reservas/pagos: inserción no atómica (arriba) |
| Se detiene el envío de fotos y de la respuesta si el turno se pierde en medio | Una foto/respuesta ya aceptada por Twilio no se puede retirar |
| El mensaje guardado y no enviado se retira | Si el `delete` falla, queda en el historial (se registra) |

## C. Higiene de logs (revisión de los 138 `console.*` de la función)
- Nueva lista permitida en `log-seguro.ts`: `errorSeguro` (tipo de la lista permitida + `code` de ≤12 caracteres alfanuméricos + estado HTTP; **nunca** `message`, `details`, `hint` ni traza), `motivoSeguro` (códigos internos conocidos), `unidadSegura`/`unidadesSeguras` (solo unidades del catálogo; el resto `[unidad_desconocida]`), `fechaSegura` (solo `AAAA-MM-DD`), `marcadorSeguro` (solo marcadores conocidos). `errorTecnico` pasó a ser alias de `errorSeguro`: antes dejaba texto libre (el mensaje de `JSON.parse` cita el JSON recibido).
- Eliminado: JSON/candidatos de `parseListarPrecios`, `parseEnviarFotos`, `parseVerificarDisponibilidad`, `parseDerivar` (ahora solo largo); 27 `console.error(texto, objeto)` de errores de Supabase/excepciones; `error.message` de lock, relectura y liberación; códigos de unidad y fechas del modelo sin validar (COTIZAR, LISTAR, VERIFICAR, FOTOS); razones de excepción en guardián, 2.ª llamadas y fallo de reserva; nombre de marcador crudo; `alternativas.ts`.
- Se conservan: códigos controlados, etapas, duraciones, estados HTTP, contadores y `conversation_id`. Sin cambios: validación criptográfica de Twilio y los avisos a Karina/José (con teléfono, nombre y resumen).
- Quedan en logs, a propósito: `MessageSid`/ids de mensajes (identificadores del proveedor/base, no texto libre) y los códigos de unidad **válidos**.

## D. Pruebas
`npm test`: **392/392** (antes 355). Nuevas: `tests/whatsapp-bot-lote6-2b-lock-efectos-logs.test.mjs` (37). Se ajustaron: la prueba de «lock expirado sin competidor» (6.2 aceptaba responder tras el vencimiento: ahora exige no responder), 2 aserciones de texto de log en `whatsapp-bot-estado-conversacion` (ahora `turno_obsoleto … motivo=estado_*`) y la de `errorTecnico`. El arnés se extendió (`neq`, `update().select()`, `delete()`, hooks `onQuery`/`onTwilio`/`onOther`, `find_or_create_guest`, respuesta de `create-payment`, fallas inyectables) sin cambiar el comportamiento previo.

| # pedido | Prueba(s) |
|---|---|
| 1 error al leer el token | A1 (+ A1b control con reintento) |
| 2 error al verificar después | A2 |
| 3 lock vencido sin otro propietario | A3 (44 s no responde; 40 s sí) y la prueba reescrita (50 s) |
| 4 lock sustituido con Claude en error | B1 |
| 5 operador toma/cierra con Claude en error | B2 (human y closed) |
| 6 pérdida entre caption y foto | B4, B4b |
| 7 pérdida durante la reserva | B5a (antes de insertar), B5b (antes del enlace), B5c (durante el enlace) |
| 8 pérdida tras guardar, antes de enviar | B6 |
| 9 error al marcar humana | B7, B7b (lock cambia entre comprobar y actualizar), B7c (ya cerrada) |
| 10 marcadores malformados con datos personales | C1 (12 variantes) |
| 11 excepciones con correos, teléfonos, URLs con token | C2 (12 escenarios), C3 |
| 12 controles positivos | A1b, B3, B4c, B5, B8, C1b + las 355 previas |

**Contrapruebas:** las mismas pruebas ejecutadas contra el código de `4db746a` (con el arnés nuevo): **26 de 37 fallan** (A1, A2, A3, B1, B2×2, B4, B4b, B5a–c, B6, B7, B7b, B7c, C1×9, C2, C3). Pasan los controles positivos (A1b, B3, B4c, B5, B8, C1b) y los casos que 6.2/6.3 ya cubrían (A4, B9, C1 de `RESERVA_LISTA` truncado, de marcador ajeno y de `COTIZAR` truncado). El código actual fue restaurado después sin diferencias.

`deno check` (configuración temporal `lib: ["ES2022","deno.window"]` fuera del repositorio, como en 6.2): pasa sobre `index.ts`, `response-validator.ts`, `turn-budget.ts`, `log-seguro.ts` y `alternativas.ts`. `deno.json` del repositorio **sigue sin modificarse** (con él fallaría por la `lib` incompleta, ver sección 5 del documento anterior). No se ejecutó Playwright (front intacto).

## E. Presupuesto y webhook (sin cambios de diseño)
Se mantiene el presupuesto compartido (33 s de trabajo con el modelo, reserva final 12 s) y un solo reintento. No hay colas ni procesamiento en segundo plano.

**No se garantiza un tiempo máximo total de ejecución.** Siguen sin timeout propio: el `fetch` final a Twilio, el caption y cada foto (hasta 4 envíos), los avisos a Karina (Resend y Twilio, `await`), el `fetch` a `create-payment` y las consultas a Supabase. Cualquiera de ellos puede consumir la reserva de 12 s (ahora, 10 s efectivos por el margen del lock) y, con el lock vencido, el turno **se descarta** en la siguiente compuerta. Además, el webhook de Twilio espera ~15 s: una primera llamada lenta hace que Twilio marque timeout aunque el bot siga y responda por REST (la deduplicación por `MessageSid` absorbe el reintento). Solucionarlo exige responder de inmediato y procesar en segundo plano (otro lote).

## Riesgos residuales precisos
1. Ventana de milisegundos entre la comprobación y el efecto (no atómica). Cierre completo: RPC que devuelva token + funciones SQL «comparar y actuar» (migración).
2. Token del lock leído en consulta aparte (no atómico con la adquisición); mitigado por el reloj local, no eliminado.
3. **Costo del fail-closed:** un fallo transitorio de la base (o un turno que supera ~43 s) **descarta una respuesta ya generada** y el huésped queda sin respuesta hasta su siguiente mensaje (el mensaje queda guardado; la respuesta descartada no). Solo en el caso de token no obtenible hay alerta a José. Conviene decidir en 6.4 si se quiere un reintento/cola.
4. Reservas y enlaces: inserción no atómica, `create-payment` repetible al reutilizar una reserva, reserva `inquiry` huérfana si el turno se pierde a mitad (arriba).
5. Sin timeout en envíos, avisos y consultas; sin tiempo máximo total garantizado; webhook de 15 s (sección E).
6. Una foto o respuesta que Twilio ya aceptó no puede retirarse si el turno se pierde durante ese `fetch`.
7. El reloj local (`Date.now`) puede saltar (ajustes NTP): afectaría solo a la estimación de vencimiento.
8. Logs históricos ya escritos en Supabase siguen en su retención; otras funciones (`create-payment`, `confirm-payment`…) no se tocaron.
9. Texto de respaldo en 4 idiomas pendiente de aprobación de Karina; límite de tiempo de la Edge Function sin verificar en el panel.

## Archivos
Modificados: `supabase/functions/whatsapp-bot/index.ts`, `log-seguro.ts`, `turn-budget.ts` (`inicioMs`, `lockVencido`), `alternativas.ts` (un log), `tests/helpers/bot-harness.mjs`, `tests/turn-budget-log-seguro.test.mjs`, `tests/whatsapp-bot-estado-conversacion.test.mjs`, `tests/whatsapp-bot-lote6-presupuesto-concurrencia.test.mjs`, `docs/LOTE6_2_6_3_PRESUPUESTO_CONCURRENCIA_LOGS.md` (aviso de superación). Nuevos: `tests/whatsapp-bot-lote6-2b-lock-efectos-logs.test.mjs`, este documento y `docs/LOTE6_PROPUESTA_LOCK_TOKEN.md`.

## Rollback
Revertir este commit devuelve el comportamiento de `4db746a`. Sin migraciones ni variables nuevas.
