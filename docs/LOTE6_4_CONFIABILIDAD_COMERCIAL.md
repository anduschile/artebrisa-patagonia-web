# Lote 6.4 — Confiabilidad comercial del chatbot de WhatsApp

Rama: `fix/lote6-4-confiabilidad-comercial` (desde `origin/main` = `2bfddf2`, con los Lotes 6.1–6.3 y el PR #13 ya incorporados). Solo local: sin push, PR, merge, despliegue ni migraciones.

**Objetivo.** El chatbot no comunica disponibilidad, ocupación, capacidad ni precios concretos de una estadía sin información verificada por el servidor en ese mismo turno. No se confía solo en el prompt ni en el razonamiento del modelo.

## 1. Diagnóstico

### 1.1 Lo que NO era el problema
La regla de solapamiento del servidor era correcta: `checkUnitAvailability` / `getOccupiedUnitIds` / `processReservaLista` usan `check_in < salida AND check_out > entrada` con comparaciones estrictas. Un bloqueo del 6 al 7 **no** bloquea una entrada el día 7. La prueba 1 (Margarita) pasa también contra el código anterior: el defecto no estaba en la consulta.

### 1.2 Causas confirmadas (cómo podía escapar una afirmación comercial)

| # | Ruta | Causa | Efecto |
|---|------|-------|--------|
| 1 | Primera llamada **sin marcador** | Nada auditaba el texto libre del modelo; la única guarda era el lenguaje de «promesa» (paso 8b). | Cualquier «está disponible / ocupada / cuesta $X» salía tal cual. |
| 2 | Prompt, instrucciones 5, 5b, 5c y 5h | Mandaban al modelo **leer el bloque DISPONIBILIDAD ACTUAL**, aplicar él mismo la fórmula de solapamiento, responder meses completos desde el bloque y «corregirse» según el bloque. | Origen del caso A: el modelo interpretó el bloqueo 6→7 como «ocupada hasta el día de llegada», razonó en voz alta y luego se contradijo. |
| 3 | Segunda llamada (COTIZAR / LISTAR / VERIFICAR) | El texto del modelo no se contrastaba con los datos verificados (importes, unidades, fechas). | Podía cambiar un precio, ofrecer como libre una unidad ocupada o negar una libre. |
| 4 | Fail-open | `COTIZAR` y `LISTAR_PRECIOS` seguían adelante si la lectura de disponibilidad fallaba («se sigue como si no hubiera conflicto»). | Cotización de una unidad no verificada. |
| 5 | Tarifas | Una lectura de tarifas fallida caía a `base_price × noches`: `COTIZAR` lo entregaba al modelo como precio real, `LISTAR_PRECIOS` incluía en `priceLines` los totales con `tarifaLeida=false`, y `processReservaLista` lo guardaba en `quoted_total` (y de ahí al cobro). Una tarifa base `null`/`0`/texto producía `NaN`/0. | Importes no verificados comunicados y cobrados. |
| 6 | Capacidad | `COTIZAR` y `VERIFICAR` nunca comprobaban si la unidad pedida cabía en el grupo; en `LISTAR` el filtro dependía del interruptor `ALTERNATIVAS_ENABLED`; el marcador solo traía un `personas` libre (podía contar solo adultos). | Caso B: una Tiny House para 2 ofrecida a 1 adulto + 2 niños. |
| 7 | Fechas | Solo se validaba el formato por regex: `2027-02-31`, fechas a más de 18 meses o ausentes no se rechazaban en los marcadores. | Verificaciones sobre fechas que el huésped no dijo. |
| 8 | Instrucción 5e | «No lo dispares de nuevo… confía en esa verificación reciente.» | Segunda consulta contestada de memoria aunque entrara una reserva nueva. |
| 9 | Idioma | Los textos fijos de fallo/fechas/derivación eran solo en español. | Huésped en en/de/pt recibía español. |

### 1.3 Caso A, segunda parte (Departamento 3)
No hay evidencia para decidir si estaba libre cuando el bot respondió por primera vez (el bloqueo llegó después por sincronización de calendario). **No se atribuye a un error del bot.** Lo que sí se corrige: la segunda consulta ahora siempre se vuelve a verificar y, si el resultado cambió, el bot se corrige con honestidad (instrucción 5b).

## 2. Solución

### 2.1 Principio
El servidor consulta, valida y registra «hechos verificados» del turno; el modelo solo los comunica. Si el texto del modelo contradice los hechos, se usa una plantilla determinística localizada. **Sin llamadas adicionales en el camino normal.**

### 2.2 Módulo nuevo `supabase/functions/whatsapp-bot/verificacion-comercial.ts` (puro, sin red ni BD)
- `validarEstadia` / `esFechaReal`: fecha de calendario real, orden, no pasada (zona de Puerto Natales, la fecha viene de `getTodayInChile`), no más allá de 18 meses.
- `totalPersonas`: total = `adultos + ninos` (niños que ocupan plaza, criterio 6b) o `personas`; un desglose que no cuadra con `personas` es inconsistente y se vuelve a preguntar; un valor suelto inválido equivale a «no se sabe».
- `T.*`: plantillas en es/en/de/pt (no verificable, no cabe, grupo sin unidad, cotización, disponible sin precio, no disponible, listado, pedir fechas/personas, derivación).
- `auditarTextoComercial`: contrasta el texto del modelo con los hechos del turno **por datos**: importes que el servidor no calculó (la tarifa base «desde» solo vale sin fechas), unidades afirmadas libres que el servidor no verificó libres, unidades verificadas libres negadas, fechas citadas distintas de las consultadas, afirmaciones sin ninguna consulta y razonamiento interno expuesto. Las listas de palabras (4 idiomas) solo reconocen la **polaridad** de una cláusula; la decisión sale siempre de los datos del catálogo y de la consulta.

### 2.3 Cambios en `index.ts`
1. **Compuerta previa a los marcadores (8b-bis).** Una respuesta sin marcador de verificación que afirme/niegue disponibilidad, dé importes no calculados o exponga razonamiento recibe **un** reintento correctivo (dentro del presupuesto compartido) que exige el marcador o preguntar solo lo que falta. Si falla: mensaje honesto localizado + `##DERIVAR##` + alerta técnica. Solo se activa ante la anomalía.
2. **Fail-closed.** Lectura de disponibilidad fallida o incompleta → mensaje «no pude verificar», derivación, ningún precio y ninguna segunda llamada (COTIZAR, LISTAR con y sin lista, VERIFICAR).
3. **Precios.** `calculateReservationPrice` marca el total como no verificado si la lectura falla, una tarifa especial no es un número finito > 0 o hace falta una base inválida. Un total no verificado nunca se comunica ni se cobra: en COTIZAR/VERIFICAR se confirma la disponibilidad sin importe y se deriva; en LISTAR esa unidad se excluye; en `##RESERVA_LISTA##` no se crea la reserva ni el enlace de pago (razón `precio_no_verificado`, derivación y correo existentes). Las noches sin tarifa especial usan la base válida. No se tocaron tarifas ni Mercado Pago.
4. **Capacidad.** Compuerta `compuertaCapacidad` para COTIZAR y VERIFICAR; el filtro de LISTAR y la comprobación «ninguna libre cabe» ya **no dependen** del interruptor (el interruptor sigue gobernando solo la búsqueda de otras unidades/fechas y la derivación de grupos grandes).
5. **Auditoría de la segunda llamada** en los tres procesadores y del texto que acompaña a `##RESERVA_LISTA##`.
6. **Idioma del turno**: el del marcador; sin dato válido, el del último mensaje del huésped (antes: español por defecto).
7. **Prompt**: nueva REGLA DE ORO (instrucción 5), el bloque pasa a «REFERENCIA INTERNA», 5b reescrita (re-verificar ante contradicciones y corregirse con honestidad), 5c (meses completos → pedir fechas exactas), 5h, 5e (re-verificar siempre), 5i (campos `adultos`/`ninos`) y nueva 5j (no repetir datos ya dados, no exponer razonamiento).

## 3. Pruebas

`npm test`: **435/435** (392 previas + 43 nuevas en `tests/whatsapp-bot-lote6-4-verificacion-comercial.test.mjs`). `deno check` (config temporal fuera del repo con `lib: deno.window`, como en 6.2) pasa sobre `index.ts`, `verificacion-comercial.ts`, `response-validator.ts`, `turn-budget.ts`, `log-seguro.ts` y `alternativas.ts`. Playwright se omite: no hay cambios en el frontend (solo la Edge Function, el módulo nuevo, pruebas y docs).

| Requisito | Pruebas |
|---|---|
| 1 Caso Margarita (salida = entrada) | 1, 1b, 2b |
| 2 Solapamiento real | 2 (confirmed y blocked), 5, 5b |
| 3 Reserva entre dos consultas | 3 |
| 4 Afirma sin marcador | 4, 4b, 4c, 4d |
| 5 Unidad ocupada como libre | 2, 5, 5b |
| 6 Modifica un precio verificado | 6, 6b |
| 7 Fallo de lectura de disponibilidad | 7 (×4 rutas) |
| 8 Fallo/lectura incompleta de tarifas | 8, 8b, 8c, 8d |
| 9 Base válida sin tarifa especial | 9 |
| 10 Base inválida | 10, 10b |
| 11 Un adulto y dos niños | 11, 11b, 14c |
| 12 Capacidad insuficiente | 12, 12b |
| 13 Fechas relativas/ambiguas | 13, 13b, 14c |
| 14 Cuatro idiomas | 14 (es/en/de/pt), 14b |
| 15 Consulta informativa | 15, 15b (sin llamadas extra) |
| 16 Concurrencia del Lote 6 | 16, 16b (+ las 392 previas) |
| 17 Operador humano durante la consulta | 17 |
| 18 Alternativas desactivadas | 18, 18b, 12, 12b, 14 (d) |

**Contrapruebas.** Con el `index.ts` de `origin/main` y las mismas 43 pruebas: **33 fallan** y 10 pasan. Las 10 que pasan son controles positivos y casos ya correctos antes: 1 (Margarita: el solapamiento ya era correcto), 2b, 9, 13b, 15, 15b, 16, 16b y las dos de lógica pura (14b, 14c). Luego se restauró el código nuevo (comparación byte a byte).

Cambios en pruebas existentes (intencionales): `whatsapp-bot-prompt` (5h/regla de oro) y `whatsapp-bot-alternativas-r3` («interruptor apagado»: la capacidad ahora se verifica, ver §6).

## 4. Impacto en rendimiento y llamadas a Claude
- Camino normal: **sin cambios** (sin marcador = 1 llamada; con marcador = 2). Verificado en la prueba 15b.
- Camino anómalo: +1 llamada correctiva como máximo (`guardian_verificacion`), dentro del presupuesto compartido del turno y del único reintento ya existente de otras guardas.
- Base de datos: sin lecturas nuevas en el camino normal; `LISTAR_PRECIOS` ya no relee tarifas en su respaldo (reusa las calculadas).
- La auditoría es CPU pura (regex sobre mensajes cortos).

## 5. Procedimiento de rollback
No hay migraciones, variables nuevas ni cambios de datos. Para volver atrás: `git revert <commit del Lote 6.4>` y redeploy de la función, o redeploy de la versión anterior de `whatsapp-bot` (v95). El interruptor `ALTERNATIVAS_ENABLED` no se modificó.

## 6. Desviaciones y decisiones que requieren revisión
1. **Interruptor `ALTERNATIVAS_ENABLED=false`:** la capacidad del grupo ahora se verifica siempre (antes con el interruptor apagado se cotizaban unidades que no caben). Sigue sin buscar alternativas ni derivar grupos grandes. El interruptor no se reactivó.
2. **Campos opcionales `adultos` y `ninos` en los marcadores** (desglose para sumar niños); `personas` sigue funcionando.
3. **Meses completos / rangos amplios (5c):** el bot ya no responde desde el bloque; pide fechas exactas y personas. Cambio comercial a validar con Karina.
4. **Fail-closed:** una falla transitoria de la base ahora produce un mensaje «no pude verificar» + derivación a Karina, en vez de seguir cotizando.
5. **Textos nuevos en en/de/pt** (y el «no pude verificar» en es) requieren la misma aprobación de Karina que el respaldo del Lote 6.1.
6. Se eliminó la plantilla `disponible_sin_precio` en español («¿cuántas personas son para darte el valor exacto?»), que presentaba una falla técnica de tarifas como falta de datos del huésped.

## 7. Riesgos residuales y limitaciones
- **Detección heurística:** la polaridad («disponible» / «no disponible») se reconoce con palabras de los cuatro idiomas. Frases indirectas («puedes quedarte ahí esas noches», «te la dejo anotada») o importes sin marca de moneda («50 mil», «50k») pueden no detectarse; la garantía dura es la de datos (unidades, importes con moneda, fechas citadas), no la lingüística. Falsos positivos posibles ante frases informativas que mezclen una fecha y «libre/free»; el costo es la plantilla verificada o un reintento.
- **Niños no declarados:** el servidor suma `adultos + ninos`, pero si el modelo omite a los niños o envía solo `personas`, el servidor no puede deducirlo del texto del huésped. Con total de personas desconocido, la disponibilidad se verifica pero no la capacidad (el bot debe preguntarlo; `##RESERVA_LISTA##` sí valida capacidad).
- **No es atómico:** entre «disponible» y la reserva puede entrar otra (Booking/Airbnb, otro canal). `##RESERVA_LISTA##` re-verifica, pero la creación sigue siendo lectura-luego-inserción (ver Lote 6.2B). La verificación refleja lo registrado en el sistema al consultar; **no hay sincronización instantánea** con Booking o Airbnb.
- La edad de los niños no se modela (criterio 6b del prompt; el modelo informa quién ocupa plaza).
- Con un mensaje inicial sin idioma reconocible, el idioma por defecto es español.
- Los textos determinísticos en es usan el formato histórico de fechas; en en/de/pt el importe lleva «CLP».
- Quedan fuera de este lote (6.5/6.6): memoria estructurada y resumen de traspaso a humano.
