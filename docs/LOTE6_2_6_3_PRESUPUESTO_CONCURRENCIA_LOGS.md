# Cierre Lotes 6.2 y 6.3 — Presupuesto de tiempo, concurrencia e higiene de logs

> **Superado en parte por `LOTE6_2B_CORRECCIONES_REVISION.md`** (revisión independiente del commit `4db746a`): el comportamiento «fail-open» y «un lock expirado sin competidor no invalida el turno» de las secciones 2.2–2.3 ya **no** rige; ahora la propiedad y la vigencia del lock son fail-closed y se comprueban antes de cada efecto. La sección 3 (logs) se completó allí.

Rama local `fix/lote6-confiabilidad-chatbot` (continúa desde `b23cc4e` y `c2de852`). Sin push, sin despliegue, sin migraciones, sin cambios de variables de entorno. Complementa `LOTE6_CONFIABILIDAD_CHATBOT.md` (cuya sección D queda **superada** por la sección 3 de este documento).

## 1. Presupuesto de tiempo compartido

### 1.1 Inventario de llamadas a Claude en un turno

| # | Etiqueta (log) | Cuándo ocurre | Plazo antes | Plazo ahora |
|---|---|---|---|---|
| 1 | `primera` | siempre | **sin límite** | máx. 25 s |
| 2 | `primera_reintento_http` | primera falló con 429/5xx; espera 1,5 s | **sin límite** | máx. 15 s y solo si restan ≥ 8 s |
| 3 | `recuperacion` | respuesta inicial inválida (Lote 6.1) | 15 s | máx. 15 s, ≥ 8 s restantes, **y solo si no se gastó el reintento 2** |
| 4 | `guardian_promesa` | guardián 8b | 15 s propios | máx. 15 s, ≥ 6 s restantes |
| 5 | `cotizar` / `listar_precios` / `verificar_disponibilidad` | segunda llamada por marcador (la guardia 12b puede reprocesar un marcador crudo con la misma función) | 15 s propios cada una | máx. 15 s, ≥ 6 s restantes |

Antes, cada llamada tenía su propio temporizador (o ninguno) y no se sumaban: en el peor caso el turno podía pasar de 100 s, muy por encima del lock de 45 s. Ahora **todas** pasan por una sola función (`callClaudeTurno`) que pide el plazo a un presupuesto común (`turn-budget.ts`, módulo puro con reloj inyectable). Si una llamada no cabe, **no se hace** y el punto usa su respuesta determinística existente (o el flujo de falla, para la primera llamada).

### 1.2 Límites efectivos revisados

- **Twilio (webhook):** espera ~15 s la respuesta HTTP. El bot procesa de forma síncrona y envía por la API REST, así que una primera llamada lenta ya hace que Twilio marque timeout (11200) aunque el bot siga y responda por REST. Es un comportamiento previo; el reintento de Twilio del mismo mensaje lo absorbe la deduplicación por `MessageSid` (probado). El límite de 15 s **no** es compatible con el presupuesto de 33 s y no se puede cambiar desde el código (exigiría responder de inmediato y procesar en segundo plano: otro lote).
- **Lock de conversación:** 45 s (`CONVERSATION_LOCK_SECONDS`), sin renovación.
- **Edge Function (tiempo máximo por invocación de Supabase):** no pude verificarlo desde aquí (depende del plan del proyecto); el diseño no depende de él porque el trabajo con el modelo termina a los 33 s. **Pendiente de confirmar en el panel de Supabase.**
- Los 40 s del Lote 6.1 **no** eran compatibles con los 45 s del lock una vez sumados fotos, guardado y envío. Se reemplazaron.

### 1.3 Presupuesto adoptado

`45 s (lock) − 12 s (reserva final) = 33 s` para trabajo con el modelo, contados desde que se toma el lock. La reserva cubre: relectura de estado, lectura de propiedad del lock, guardado, envío por Twilio y liberación del lock. Constantes en `index.ts`: `TURN_RESERVA_FINAL_MS`, `CLAUDE_PRIMERA_LLAMADA_MAX_MS` (25 s), `CLAUDE_LLAMADA_MIN_MS` (6 s), `RECOVERY_MIN_REMAINING_MS` (8 s).

Reglas:
- Un solo reintento de la primera llamada, sea HTTP **o** respuesta inválida (no ambos).
- Sin presupuesto: segunda llamada → respuesta determinística; guardián 8b → derivación existente; recuperación → respaldo localizado + derivación única.
- Camino normal: **cero llamadas nuevas**.

## 2. Concurrencia y estado de la conversación

### 2.1 Hallazgo

El lock se libera con `UPDATE … SET processing_lock_until = NULL WHERE id = …` **sin comprobar que sigue siendo nuestro**. Si el lock expira (turno > 45 s) y otra invocación toma uno nuevo, el primer turno (a) seguía enviando su respuesta antigua y ejecutando efectos, y (b) al terminar **liberaba el lock del turno vigente**, abriendo la puerta a un tercer turno paralelo.

### 2.2 Corrección sin migración

`acquire_chat_conversation_lock` solo devuelve un booleano, pero deja en la columna existente `processing_lock_until` un valor único por adquisición (`now() + 45 s`, con microsegundos). El turno lo lee justo después de adquirir (`lockToken`) y lo usa como «ficha» de propiedad:

- **Compuertas** (`turnoObsoleto`) antes de los efectos secundarios: envío de fotos, `##RESERVA_LISTA##` (reserva y enlace de pago), `##DERIVAR##`, derivación determinística (marcar humano + aviso a Karina) y, siempre, justo antes de guardar/enviar (paso 12d). Si el valor cambió, el turno se descarta: no guarda, no envía, no notifica, no crea reservas.
- **Liberación condicionada** (`… AND processing_lock_until = lockToken`): solo libera su propio lock.
- Un lock que expiró **sin** que nadie lo tomara no invalida el turno (el valor sigue igual): responde con normalidad.
- Fail-open: si la lectura del token falla, se conserva el comportamiento anterior (sin comprobación de propiedad), y se usa solo el tiempo transcurrido.
- Costo: 2 lecturas de una columna por turno normal (después del lock y antes de enviar), más una por cada compuerta con efectos.

### 2.3 Escenarios revisados

| Escenario | Resultado | Prueba |
|---|---|---|
| Dos mensajes simultáneos | el segundo no obtiene lock, queda guardado, no llama a Claude; el primero responde | sí |
| Expiración del lock con llamada en curso y otra invocación vigente | turno descartado, sin efectos, no pisa el lock ajeno | sí (5 variantes: respuesta, fotos, reserva, derivar, 2.ª llamada) |
| Lock expirado sin competidor | responde y libera el suyo | sí |
| Reintento del webhook (mismo `MessageSid`) | una respuesta, una llamada | sí |
| Operador toma/cierra durante una llamada (inicial, reintento o 2.ª) | respuesta descartada, sin aviso | sí |
| Derivaciones/notificaciones duplicadas (`##DERIVAR##` + promesa de equipo; respaldo + derivación) | un solo aviso y un solo correo | sí |
| Respuesta antigua tras un turno posterior | descartada por propiedad del lock | sí |

### 2.4 Límite que **requiere revisión (no se implementó)**

Entre la comprobación de propiedad y el efecto (p. ej. el `fetch` a Twilio) queda una ventana de milisegundos: la comprobación no es atómica con la acción. Cerrarla del todo exige una garantía en la base (acción condicionada al lock en la misma transacción, o una función SQL que compare y actúe) → **migración**, fuera de alcance. Con las compuertas la ventana pasa de «hasta decenas de segundos» a «milisegundos». Sin renovación (heartbeat) del lock; tampoco se añadió porque exige escritura periódica y/o migración.

## 3. Higiene de logs (6.3) — implementado en local

Se eliminó de `whatsapp-bot/index.ts`:

| Antes | Ahora |
|---|---|
| `[TWILIO-SIG-DEBUG]` firma, `From` | `firma_twilio valida=… omitida_por_configuracion=…` y `firma_twilio invalida: … 403` (la **validación no cambió**; probado que sigue dando 403) |
| Teléfono en 14 logs (`phone=…`, `From:`) | quitado; la correlación es `conversation_id` |
| System prompt completo (3 líneas) | solo `prompt_stats` (ya existía) |
| `Claude response:` + JSON completo (incluye razonamiento) | `claude_respuesta bloques=text:123 stop_reason=… chars_texto=…` |
| Texto del huésped / respuestas en guardianes, 12b, 12c-bis, 12d, `segunda_respuesta` | solo largos (`chars_*`) |
| JSON de marcadores en errores de parseo (`match[1]`, `rawText`, `parseResult.data`) | largo + `errorTecnico` (recorta teléfonos/tokens) |
| Cuerpos de error de Twilio / create-payment y URL de fotos | `HTTP <estado> twilio_code=<código>` |
| Detalle de error de Claude en el log | `HTTP <estado>: <tipo_de_error>`; el detalle de 200 caracteres sigue yendo **solo** a la alerta técnica a José |
| Mensajes tardíos con contenido (`Carrera residual`) | solo ids |

Se **conserva** (y se prueba): código/etapa de incidente (`respuesta_invalida etapa=… codigos=…`), duración y resultado por llamada (`turno_resumen elapsed_ms llamadas_claude detalle=etiqueta:ms:resultado obsoleto`), estados HTTP, reintentos, `claude_sin_presupuesto`, `turno_obsoleto`, `conversation_id` como correlación.

Se **mantiene intencionalmente**: correos y plantillas a Karina y alertas a José con teléfono, nombre y resumen (es el canal comercial/operativo, no un log de diagnóstico). Probado.

### Fuera de este cambio (documentado)
- Objetos de error de Supabase/PostgREST (`console.error(…, err)`): pueden traer mensajes de la base; no se alteraron.
- Otras funciones (`create-payment`, `confirm-payment`, etc.): se detectaron ~12 `console.*` con teléfono/correo/cuerpo; no se tocaron (otro alcance).
- Los logs **históricos** ya escritos en Supabase (firma, teléfonos, prompt) siguen en su retención; decisión de José si purgar/limitar acceso. La firma de Twilio es un HMAC de la solicitud, no la credencial; no hay evidencia de que exponga el token, pero Twilio recomienda no registrarla.

## 4. Pruebas

`npm test`: **355/355** (antes 319; +30 de `whatsapp-bot-lote6-presupuesto-concurrencia.test.mjs` y +6 de `turn-budget-log-seguro.test.mjs`). Se ajustaron 2 pruebas previas que exigían que el log trajera el texto de la respuesta descartada (justo lo que se elimina) y se extendió el arnés (token de lock único, tabla `unit_photos`, cuerpo de error de Twilio, cabeceras de la solicitud) sin cambiar su comportamiento anterior. `deno check` pasa sobre `index.ts`, `response-validator.ts`, `turn-budget.ts` y `log-seguro.ts`. Verificación de sensibilidad: al desactivar la detección de turno obsoleto, fallan exactamente las 5 pruebas correspondientes. No se ejecutó Playwright (front intacto).

Cubren: presupuesto agotado; primera llamada lenta; reintento HTTP seguido de respuesta inválida; segunda llamada demasiado lenta o con timeout; ausencia de reintentos acumulados (cadena de llamadas lentas); intervención humana durante una llamada; procesamiento obsoleto con cada efecto; concurrencia y expiración de lock hasta donde permite el arnés (el lock real es de Postgres: el arnés simula adquisición denegada y cambio de valor); ausencia de PII/firmas/secretos en logs; conservación de registros técnicos y de los avisos a Karina.

## 5. Diagnóstico de `deno check` con la configuración propia

`supabase/functions/whatsapp-bot/deno.json` declara `"lib": ["ES2022", "Deno.ns"]` y `"types": []`: **omite `deno.window`**, que es donde Deno define `console`, `crypto`, `fetch`/`Response`/`Request`, `URLSearchParams` y `AbortController`. Resultado: 194 errores, todos del tipo «no encuentro el nombre / no existe la propiedad» sobre globales web (141 `console`, 1 `crypto`, resto `Response`/`Request`/`URLSearchParams`), más dos de combinación `module`/`moduleResolution` (TS5095/5109). **Es una configuración de tipos incompleta, no una incompatibilidad real de ejecución**: con `"lib": ["ES2022", "deno.window"]` el mismo código pasa limpio (comprobado con una configuración temporal fuera del repositorio) y el despliegue de Supabase no usa ese archivo para tipar. El archivo viene del primer commit de la función y no está en el flujo de despliegue. **No se modificó**; propuesta para revisión: cambiar la `lib` a `["ES2022", "deno.window"]` y quitar `module`/`moduleResolution`/`target` (Deno los ignora con aviso).

## 6. Riesgos residuales y limitaciones

1. **Primera llamada con tope de 25 s (nuevo).** Antes no tenía límite. Una API lenta que antes terminaba a los 30 s ahora produce el aviso honesto + derivación. Recomendado calibrar con `turno_resumen` tras el despliegue (la mediana esperada es muy inferior).
2. **Twilio REST sin timeout propio** (envío final, caption y fotos de `##ENVIAR_FOTOS##`, hasta 4 envíos secuenciales): pueden consumir la reserva de 12 s. No se añadió un tope para no abortar envíos que Twilio podría haber aceptado.
3. **Ventana milisegundos** entre la comprobación de propiedad y el efecto (sección 2.4): cierre completo exige migración.
4. **Webhook de 15 s de Twilio** (sección 1.2): sin cambio; requiere responder antes y procesar en segundo plano.
5. El validador comprueba integridad, no veracidad: los incidentes 2 (disponibilidad contradicha), 3 (datos repetidos), 4 (resumen estructurado) y 5 (reservas externas) siguen para etapas posteriores (6.4 en adelante).
6. Texto de respaldo en 4 idiomas: pendiente de aprobación de Karina.
7. Límite de tiempo de la Edge Function sin verificar contra el plan.

## 7. Impacto en latencia y consumo de API

- **Camino normal:** 0 llamadas nuevas a Claude; +2 lecturas de una columna en Supabase (~ms) y +1 línea de log de resumen.
- **Incidente:** como en 6.1 (máx. 1 llamada extra ≤ 15 s), ahora además acotada por el presupuesto común; el reintento HTTP y la recuperación no se acumulan.
- **Peor caso del turno:** trabajo con el modelo ≤ 33 s (antes sin tope). 

## 8. Archivos

Nuevos: `supabase/functions/whatsapp-bot/turn-budget.ts`, `supabase/functions/whatsapp-bot/log-seguro.ts`, `tests/whatsapp-bot-lote6-presupuesto-concurrencia.test.mjs`, `tests/turn-budget-log-seguro.test.mjs`, este documento.
Modificados: `supabase/functions/whatsapp-bot/index.ts`, `tests/helpers/bot-harness.mjs`, `tests/whatsapp-bot-estado-conversacion.test.mjs`.

## 9. Rollback

- Antes de desplegar: descartar la rama (no hay migraciones ni variables nuevas).
- Después de desplegar: volver a desplegar la versión anterior de `whatsapp-bot` (la v94 actual / `main` en `7f9b393`). No hay cambios de esquema que revertir; la liberación condicionada del lock usa la columna existente.
- Rollback parcial: las compuertas de propiedad y la liberación condicionada están aisladas (`lockToken`, `turnoObsoleto`); el presupuesto, en `callClaudeTurno`. Un revert de los commits de este lote devuelve el comportamiento del Lote 6.1.
