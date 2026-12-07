# Lote 6.1 y 6.2 — Confiabilidad del chatbot de WhatsApp

Rama: `fix/lote6-confiabilidad-chatbot` (desde `origin/main` 7f9b393, PR #12). Solo local: sin push, sin deploy, sin migraciones, sin cambios de variables de entorno.

## A. Diagnóstico

### A.1 Antes y después del Lote 5
Diff `4aa4164..7f9b393` de `whatsapp-bot/index.ts` (+169/−14):
- **No tocó** `callClaude`, la primera llamada, las segundas llamadas, las guardias 8b/12b/12c/12c-bis/12d ni el envío a Twilio.
- Añadió ramas **determinísticas** (alternativas, grupo grande, pregunta de personas) cuyo texto sale de plantillas, no del modelo. No pueden producir «ΒΏ».
- Añadió la instrucción 5i al `SYSTEM_PROMPT_TEMPLATE` (campos `personas` e `idioma` en los marcadores). **El prompt no depende de `ALTERNATIVAS_ENABLED`**: con el interruptor en `false` (v94) el modelo sigue recibiendo 5i y sigue emitiendo esos campos; solo se ignoran en el servidor.
- Conclusión: con la evidencia del repositorio **no se puede atribuir** el incidente «ΒΏ» al Lote 5 (no hay logs del turno). Lo comprobable es que antes y después **ninguna guardia validaba el contenido** del texto del modelo.

### A.2 Inventario de puntos de contacto
**Recepción de texto de Claude** (todo pasa por `callClaude`):
| # | Punto | Validación previa | Validación ahora |
|---|---|---|---|
| 1 | Primera llamada (+ reintento único 429/5xx) | ninguna | `validarRespuesta` etapa `raw` + 1 reintento controlado (8a) |
| 2 | Guardián 8b (promesa sin marcador) | solo `.trim()` | validación; si falla → su derivación existente |
| 3 | 2.ª llamada COTIZAR | solo `.trim()` | validación; si falla → respuesta determinística existente |
| 4 | 2.ª llamada LISTAR_PRECIOS | solo `.trim()` | ídem |
| 5 | 2.ª llamada VERIFICAR_DISPONIBILIDAD | solo `.trim()` | ídem |
| 6 | (nuevo) reintento de recuperación | — | validado; un solo intento |

ENVIAR_FOTOS no tiene 2.ª llamada.

**Envío a Twilio**: respuesta final (paso 15); aviso por falla de Claude; ENVIAR_FOTOS (caption + hasta 3 fotos, secuencial); alerta técnica a José; notificación a Karina (3 sitios: `notificarDerivacionAKarina`, paso 11, `processReservaLista`). Solo el paso 15 envía texto del modelo al huésped; los demás envían texto fijo o plantillas.

### A.3 Dónde podía escapar una respuesta degenerada
1. **Primera respuesta sin marcador ni lenguaje de promesa**: cruzaba 8b, parsers, 11, 12b y 12c; solo el paso 11/12c comprobaba vacío (`!trim()`). «ΒΏ» pasaba. *(Ruta del incidente.)*
2. **Texto de 2.ª llamada** (COTIZAR/LISTAR/VERIFICAR): igual, solo `.trim()`.
3. **Texto corregido por el guardián 8b**: igual.
4. **Restos tras procesar marcadores** (p. ej. `¿##DERIVAR##` → `¿`): 12c solo detecta vacío exacto.
5. **12b** solo reconoce `##NOMBRE##` completo: un `##` suelto, `<!--…` o un placeholder pasaban.
6. Truncado por `max_tokens`: `stop_reason` se descartaba; el texto cortado se enviaba.

### A.4 Guardias existentes (sin cambios de comportamiento)
8b, 12b (con reproceso de marcadores), 12c (vacío), 12c-bis (promesa de equipo), 12d (relectura de estado antes de guardar/enviar) y el camino de fotos se conservan. 12d sigue siendo la última barrera ante toma de control humana.

### A.5 Reintentos acumulados, duplicados y carreras
- Acumulado posible por turno (antes y ahora): 1.ª llamada **sin timeout** + reintento 429/5xx (1,5 s) + 8b (≤15 s) + 2.ª llamada (≤15 s). El lock dura **45 s**: pueden excederlo. Esto es preexistente; el nuevo reintento sí respeta un presupuesto (ver B).
- Duplicados: el reintento de Twilio por mismo `MessageSid` ya lo frena el UNIQUE; los marcadores se procesan una sola vez. La nueva recuperación ocurre **antes** de procesar marcadores, así no repite fotos, pagos, reservas ni notificaciones.
- Carreras: el lock pesimista y 12d siguen siendo la defensa; las pruebas nuevas cubren toma humana antes y durante la recuperación.

## B. Cambios

**`supabase/functions/whatsapp-bot/response-validator.ts`** (nuevo, puro, determinístico, sin red ni reloj). `validarRespuesta(texto, {etapa, textosHuesped, stopReason})` → `{ok, codigos}`. Códigos estables, sin datos personales:
`VACIA`, `CARACTERES_CORRUPTOS` (U+FFFD, controles, mojibake, sustitutos sueltos, homoglifos latino+griego/cirílico en una palabra), `SIN_CONTENIDO` (solo puntuación), `ALFABETO_AJENO` (todas las letras en un alfabeto que no es latino ni el del huésped), `TRUNCADA` (`max_tokens` o construcción abierta), `MARCADOR_RESIDUAL`, `REPETICION`.
- No rechaza alfabetos no latinos: se permiten latino + los alfabetos de los últimos mensajes del huésped. No rechaza respuestas breves (`Sí`, `Ok 😊`, `👍`, `2`).
- Etapa `raw`: marcadores conocidos y `<!--FECHA_MENCIONADA-->` son válidos. Etapa `final`: cualquier marcador/placeholder es residual.
- Incluye `detectarIdiomaHuesped` y `textoRespaldo` (es/en/de/pt).

**`whatsapp-bot/index.ts`**
- `callClaude` devuelve además `stopReason` (campo nuevo; el cuerpo de la petición no cambia).
- **8a** (tras la primera llamada): validar → si falla, leer estado (si humano/cerrada: no reintentar, no responder, no notificar) → **un** reintento con el mismo cuerpo + nota en `system`, con timeout `min(15 s, restante−2 s)` y solo si quedan ≥ 8 s del presupuesto de 40 s (desde el lock). Si recupera, el flujo sigue normal. Si no: texto localizado + `##DERIVAR##{"resumen":…}`, que reutiliza la derivación existente del paso 11 (por eso no puede duplicarse con 12b/12c/12c-bis) y alerta técnica a José.
- **Segundas llamadas y 8b**: `exigirRespuestaValida` lanza `respuesta_invalida` y entra al respaldo determinístico que cada una ya tenía (sin llamada adicional). Se valida como `raw` para no romper el reproceso de marcadores del Guard 12b.
- **12c-ter** (antes de 12d): validación `final` del texto que realmente se enviará. Sin reintento (ya pudo haber efectos). Reemplaza por el respaldo localizado y deriva **solo si** el turno no derivó ya (`shouldDerive`/`humanSetByThisTurn`).
- Logs nuevos: `respuesta_invalida etapa=… codigos=… conversation_id=…` y `recuperación=…`. Sin teléfono, sin texto, sin firma.

## C. Pruebas
- `tests/response-validator.test.mjs` (11): `ΒΏ`, vacías/corruptas, repeticiones, truncadas, marcadores raw/final, breves válidas, es/en/de/pt, alfabetos no latinos (ru, el, ar, zh), detección de idioma.
- `tests/whatsapp-bot-respuesta-invalida.test.mjs` (25, contra el `index.ts` real con el arnés): recuperación exitosa; fallo del reintento con derivación única (1 WhatsApp + 1 correo, 2 llamadas, sin reservas ni pagos); respaldo en en/de/pt; vacías/corruptas/truncada; breves y multilingües sin llamada extra; marcador válido antes / prohibido después; 2.ª llamada degenerada; `¿##DERIVAR##`; timeout y HTTP 529 del reintento; presupuesto agotado (reloj simulado); toma humana antes y durante; conversación cerrada; mensajes sucesivos; marcador del reintento ejecutado una vez; logs sin PII; `ALTERNATIVAS_ENABLED` = `false` / `true` / ausente.
- Concurrencia: el arnés devuelve siempre el lock, así que **no** se prueba contención real del lock; se cubren los efectos observables (toma humana, mensajes sucesivos).
- Resultado: `npm test` **319/319** (baseline 283 + 36 nuevas, 0 regresiones). `deno check index.ts response-validator.ts`: OK. No se ejecutó Playwright (no se tocó el front).
- Nota: `deno check` con el `deno.json` de la carpeta falla (`console`/`crypto` no definidos por su `lib`); ocurre igual en `main` y no es de este cambio.

## D. Higiene de logs (diagnóstico inicial; **implementado en el Lote 6.3**, ver LOTE6_2_6_3_PRESUPUESTO_CONCURRENCIA_LOGS.md)
Líneas de `whatsapp-bot/index.ts` en esta rama:

| Riesgo | Líneas | Qué expone |
|---|---|---|
| **Firma Twilio** | 1834 | cabecera `x-twilio-signature` completa («TEMPORAL — REMOVER») |
| **Prompt completo** | 2115-2117 | `SYSTEM_PROMPT` con tarifas, disponibilidad y reglas, en cada turno |
| **Respuesta completa de Claude** | 2216 | `content` completo (incluido razonamiento) |
| **Teléfono** (`phone=`/`From`) | 1759, 1803, 1835, 1843, 1893, 1950, 2040, 2132, 2286, 2308, 2314, 2320, 2337, 2419, 3199, 3242, 3407, 3435 | número del huésped |
| **Texto del huésped / respuestas** | 2286 (`texto_original`), 3012 (`segunda_respuesta`), 3288 (`Texto original`), 3407, 3435 (`respuesta_descartada`), 3466 (`mensajes=` con contenido) | conversación |
| **JSON de marcadores** (nombres, fechas, datos de reserva) | 457, 480, 513, 519, 544, 550, 578, 584, 628, 634, 3082, 3124 | datos del huésped |
| Cuerpos de error de Twilio | `Twilio send error:` (~3490) y similares | pueden incluir el destinatario |
Otras funciones con `console.*` a revisar con el mismo criterio: `confirm-payment`, `create-payment`, `notify-reservation`, `process-payment`, `send-whatsapp`, `send-whatsapp-template`, `sync-ical`, `test-payment`.

**Propuesta** (requiere ampliar el alcance, por eso no se aplicó): (1) eliminar 1834-1835, 1843 y 2115-2117 y 2216; (2) helper `logSeguro()` con `conversation_id` + códigos y sin `phone`/texto, y mapear todas las líneas de la tabla; (3) sustituir texto por longitud/hash corto o por códigos; (4) de los parsers, registrar solo el nombre del marcador y `longitud`; (5) enmascarar teléfonos (`+56•••••1234`) donde sea imprescindible; (6) test de regresión que falle si un log contiene `+\d{8,}`, `x-twilio-signature` o el prompt; (7) revisar la retención de logs ya emitidos en Supabase.

## E. Riesgos residuales
1. Solo el reintento nuevo respeta el presupuesto: 1.ª llamada sin timeout, 8b y 2.as llamadas pueden seguir superando el lock de 45 s (preexistente). Se recomienda un timeout en la primera llamada (siguiente etapa).
2. La heurística de alfabeto asume que el latino siempre es aceptable y el huésped por defecto es latino; un huésped que cambia de alfabeto sin haber escrito antes en él y recibe respuesta solo en ese alfabeto sería rechazado (caso improbable; fallo seguro = derivación).
3. Detección de idioma del respaldo por palabras clave: ante la duda cae a español.
4. `TRUNCADA` por construcción abierta (`,` `(` `¿` final) puede dar falsos positivos raros; el costo es un reintento.
5. Un fallo válido-pero-incorrecto (p. ej. contradecir disponibilidad) **no** lo detecta este validador: es integridad, no veracidad.
6. Incidentes 2 (contradicción de disponibilidad), 3 (preguntas repetidas), 4 (resumen estructurado en derivación) y 5 (reservas externas sin registrar) **no** se abordan aquí: son de prompt/contexto/proceso y quedan para etapas posteriores. Hipótesis a verificar con logs reales: la ventana de 10 mensajes y el prompt ampliado con 5i.
7. El texto de respaldo no pasa por revisión de redacción del negocio; conviene que Karina lo apruebe.
8. Mensaje > 1600 caracteres (límite de Twilio) no se valida aquí.

## F. Latencia y consumo de API
- **Camino normal: sin cambios** — cero llamadas nuevas, validación local O(n) del texto (microsegundos), una lectura de estado extra solo en el camino de incidente.
- **Incidente (respuesta inválida)**: +1 llamada a Claude, +hasta 15 s (limitado por el presupuesto), y la lectura de estado. Se espera muy infrecuente.
- Segundas llamadas inválidas: **0** llamadas adicionales (usan el respaldo determinístico existente).
- Peor caso de coste por incidente: 2× una llamada de la primera etapa. Ningún bucle: un solo reintento por turno.

## G. Archivos
- Nuevo: `supabase/functions/whatsapp-bot/response-validator.ts`
- Modificado: `supabase/functions/whatsapp-bot/index.ts`
- Nuevos: `tests/response-validator.test.mjs`, `tests/whatsapp-bot-respuesta-invalida.test.mjs`
- Nuevo: `docs/LOTE6_CONFIABILIDAD_CHATBOT.md`

## H. Rollback
- Antes de desplegar: descartar la rama (`git branch -D fix/lote6-confiabilidad-chatbot`); `main` no se tocó.
- Después de desplegar: redeploy de la versión anterior (v94 = `main` 7f9b393) de `whatsapp-bot`; no hay migraciones ni variables nuevas que revertir. El módulo nuevo es un archivo aparte, y los cambios en `index.ts` quedan en un commit único revertible con `git revert`.
