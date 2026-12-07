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
3. **Meses completos / rangos amplios (5c):** el bot ya no responde desde el bloque. *(6.4B: ya no exige fechas exactas; ayuda a definirlas, ver §8.3.)* Cambio comercial a validar con Karina.
4. **Fail-closed:** una falla transitoria de la base ahora produce un mensaje «no pude verificar» + derivación a Karina, en vez de seguir cotizando.
5. **Textos nuevos en en/de/pt** (y el «no pude verificar» en es) requieren la misma aprobación de Karina que el respaldo del Lote 6.1.
6. Se eliminó la plantilla `disponible_sin_precio` en español («¿cuántas personas son para darte el valor exacto?»), que presentaba una falla técnica de tarifas como falta de datos del huésped.

## 7. Riesgos residuales y limitaciones (del Lote 6.4; versión vigente en §10)
- **Detección heurística:** la polaridad («disponible» / «no disponible») se reconoce con palabras de los cuatro idiomas. Frases indirectas («puedes quedarte ahí esas noches», «te la dejo anotada») o importes sin marca de moneda («50 mil», «50k») pueden no detectarse; la garantía dura es la de datos (unidades, importes con moneda, fechas citadas), no la lingüística. Falsos positivos posibles ante frases informativas que mezclen una fecha y «libre/free»; el costo es la plantilla verificada o un reintento.
- **Niños no declarados:** el servidor suma `adultos + ninos`, pero si el modelo omite a los niños o envía solo `personas`, el servidor no puede deducirlo del texto del huésped. Con total de personas desconocido, la disponibilidad se verifica pero no la capacidad (el bot debe preguntarlo; `##RESERVA_LISTA##` sí valida capacidad).
- **No es atómico:** entre «disponible» y la reserva puede entrar otra (Booking/Airbnb, otro canal). `##RESERVA_LISTA##` re-verifica, pero la creación sigue siendo lectura-luego-inserción (ver Lote 6.2B). La verificación refleja lo registrado en el sistema al consultar; **no hay sincronización instantánea** con Booking o Airbnb.
- La edad de los niños no se modela (criterio 6b del prompt; el modelo informa quién ocupa plaza).
- Con un mensaje inicial sin idioma reconocible, el idioma por defecto es español.
- Los textos determinísticos en es usan el formato histórico de fechas; en en/de/pt el importe lleva «CLP».
- Quedan fuera de este lote (6.5/6.6): memoria estructurada y resumen de traspaso a humano.

---

# Lote 6.4B — Correcciones de cierre

Rama `fix/lote6-4-confiabilidad-comercial`, sobre `50b523e`. Sólo se atendieron los cuatro hallazgos de la revisión; no se rehízo el Lote 6.4.

## 8. Qué cambió en 6.4B

### 8.1 A — Afirmaciones comerciales indirectas e importes

**Principio reforzado:** el resultado comercial de una estadía concreta se construye con datos verificados y plantillas del servidor; el modelo ya no redacta los resultados *negativos* ni los resultados con *total de personas desconocido*.

| Situación | Antes (6.4) | Ahora (6.4B) |
|---|---|---|
| `VERIFICAR` y la unidad está **ocupada** | el modelo redactaba (y se auditaba) | **plantilla del servidor**, sin segunda llamada |
| `VERIFICAR` libre **sin total de personas** | el modelo redactaba | plantilla `libreSinGrupo`: «disponible» + pregunta de cuántos son, sin segunda llamada |
| `COTIZAR` sin total de personas | plantilla pedía el nombre para reservar | plantilla con valor verificado + **pregunta de personas** (no pide el nombre), sin segunda llamada |
| `LISTAR_PRECIOS` sin total de personas | el modelo redactaba | lista determinística (unidades libres, capacidad y valor reales) + pregunta de personas, sin segunda llamada |
| Resultado positivo con grupo conocido | modelo + auditoría | modelo + auditoría **más estricta** (abajo); ante cualquier hallazgo, plantilla |

Auditoría reforzada (`verificacion-comercial.ts`), siempre contra datos verificados:
- **Importes:** además de `$50.000`, ahora `50 mil`, `50k`, `50 lucas`, `1,5 millones`, `50 thousand`, `50 tausend`, y los escritos con palabras (`cincuenta mil`, `fifty thousand`, `fünfzigtausend`, `cinquenta mil`: nunca coinciden con un importe verificado). Un importe verificado escrito como «100 mil» sí se acepta.
- **Afirmaciones indirectas** (sin decir «disponible»): «puedes quedarte esas noches», «hay espacio», «te la dejo», «you can stay», «we have room», «Sie können … bleiben», «es klappt», «pode ficar», «temos vaga»… y sus negaciones («no hay espacio», «we're fully booked», «keinen Platz», «lotado»).
- **Referencias a respuestas anteriores** («como te dije», «as I said», «wie gesagt», «como disse») y **deícticos** («esas noches», «those dates», «diese Nächte», «essas datas»): sin consulta del turno se tratan como afirmación sobre una estadía concreta.
- **Predicados de estado** sin unidad ni fechas («está disponible», «is free», «ist verfügbar», «hay disponibilidad»): una promesa de verificar («te confirmo disponibilidad») **no** se marca.
- **Períodos sin día** («en enero», «todo el mes», «that weekend»): no se afirman ni se niegan sin consulta; con consulta, un mes distinto del consultado se rechaza.
- **Contradicción genérica** con el resultado verificado aunque no se nombre la unidad (verificado libre → «esas noches están ocupadas» se rechaza; verificado ocupado → «puedes quedarte» se rechaza).
- **Cantidades:** «N noches» distinto de las noches consultadas y «N personas» distinto del grupo declarado o de la capacidad de la unidad nombrada se rechazan (cifras y palabras 1–12, cuatro idiomas).
- «Sí, …» sólo cuenta con tilde; «Si me dices las fechas…» (condicional) no se marca.

Qué sigue sin poder cerrarse completamente (documentado en §10): una paráfrasis fuera de los léxicos y sin importe, unidad, fecha ni predicado de estado reconocibles puede pasar en una respuesta *sin marcador* (la defensa principal es que el prompt exige el marcador y que cualquier consulta concreta se re-verifica con datos); la detección en estas rutas es un complemento, no una garantía.

### 8.2 B — Capacidad y cantidad de huéspedes
- `totalPersonas` es estricto: negativos, fraccionarios, texto, 0, > 99, adultos + niños ≠ `personas`, niños sin adulto y `adultos` o `ninos` inválidos devuelven `inconsistente`. Un `personas` suelto inválido ya **no** se trata como «no se sabe»: se pide aclarar.
- Nueva plantilla `aclararPersonas` (4 idiomas): se pide **sólo** el total, sin consultar disponibilidad ni tarifas ni cotizar.
- Sin total confiable: se puede verificar que la unidad está libre (y su valor), pero **no se afirma que sirva** ni se avanza hacia la reserva (no se pide el nombre); `##RESERVA_LISTA##` sigue validando `personas ≤ capacidad` en el servidor.
- Cambios de cantidad en la conversación: cada marcador trae el total vigente y se re-verifica (prueba B4: 3 personas → Cabaña 2 sirve; luego 5 → ya no).
- **Separación documentada:** el filtro de capacidad **no depende** de `ALTERNATIVAS_ENABLED`. El interruptor sólo gobierna la *búsqueda de otras unidades o fechas* (alternativas); la verificación de que el grupo cabe está siempre activa (prueba B5, con el interruptor en `false` y `true`).
- No se implementó memoria conversacional: el servidor sólo conoce los campos del marcador del turno.

### 8.3 C — Fechas flexibles
- Sin buscador mensual ni recomendaciones de calendario. Prompt 5c reescrito: ante un mes completo, un rango amplio o «soy flexible», el modelo **no afirma ni niega disponibilidad**, **no exige fechas exactas** como única salida y ayuda a definirlas (noches aproximadas, cuántas personas, principios/mediados/fines de mes), y puede seguir informando en general (tipos, capacidades, precios «desde»).
- La nota del reintento correctivo (`NOTA_VERIFICACION_OBLIGATORIA`) incluye el mismo criterio (c).
- Una respuesta útil que no afirma disponibilidad pasa **intacta** y sin llamadas extra (prueba C1); si el modelo afirma disponibilidad del mes, se corrige (C2).
- **Mejora posterior (fuera de alcance):** búsqueda estructurada de disponibilidad para períodos flexibles (ventanas de N noches dentro de un mes, con datos reales).

### 8.4 D — Reintento acotado de lecturas transitorias
- **Qué se reintenta:** sólo las lecturas de disponibilidad (`checkUnitAvailability`, `getOccupiedUnitIds`) y de tarifas (`calculateReservationPrice`), **una sola vez**.
- **Qué es transitorio** (`esErrorTransitorio`): sin respuesta o excepción de red/timeout, HTTP 408/429/5xx, clases Postgres 08, 53, 57 y 40, `PGRST000–003`. Son **permanentes** (no se reintentan): 4xx, permisos (`42501`), datos/consulta inválidos (`22…`, `XX000`…).
- **Condiciones del reintento:** turno aún vigente, `restanteClaudeMs ≥ 4 s`, lock no vencido y `puedoActuar` (propiedad del lock, estado no `human`/`closed`). Si el turno quedó obsoleto no se hace nada más (ni respuesta ni notificación).
- **Si no hay presupuesto o la segunda lectura falla:** respaldo localizado (`noVerificable` / `disponibleSinPrecio`) y la derivación existente.
- **Sin duplicados:** `derivarAHumanoDeterministico` deriva y notifica a Karina **una sola vez por turno** (`derivacionTurnoHecha`); un segundo intento en el mismo turno registra «derivación omitida».
- **Nunca se reintentan** escrituras, creación de reservas, pagos, mensajes ni notificaciones (prueba D7).
- **Logs sin datos personales:** sólo `punto`, `intento`/`resultado`, `restante_ms` y `conversation_id`.
- **Medición:** camino sin fallas = **0** lecturas y **0** llamadas extra (prueba D8: 1 lectura de disponibilidad + 1 de tarifas + 2 llamadas al modelo en una cotización). Con una falla transitoria: **+1 lectura** (la que falló) y la latencia de una consulta puntual a Supabase (decenas de ms; la primera falla por timeout puede sumar hasta el tiempo de espera del cliente, acotado por el presupuesto restante ≥ 4 s). Sin llamadas adicionales al modelo.

## 9. Pruebas de 6.4B
- `npm test`: **463/463** (435 previas + 27 nuevas en `whatsapp-bot-lote6-4b-cierre.test.mjs` + 1 nueva en `listar-vacio`).
- `deno check` (config temporal fuera del repo): `index.ts` y los cinco módulos auxiliares, sin errores.
- **Contrapruebas contra `50b523e`** (código anterior de `index.ts` y `verificacion-comercial.ts`): **18 de 27** pruebas nuevas fallan. Las 9 que pasan son controles positivos o comportamientos que 6.4 ya cumplía: A3 (conversación normal), B4 (1 adulto + 2 niños), B5 (capacidad con el interruptor apagado), C1 (respuesta útil sobre un mes), D5 (lock ajeno), D7 (escrituras), D8 (camino normal), D9 (logs) y `totalPersonas` puros.
- Pruebas por requisito: A1–A9 (afirmaciones indirectas, períodos, importes, referencias previas, negaciones, cantidades, corrección/derivación, plantilla ante texto inválido, nada de reserva/pago ante respuesta inválida), B1–B5, C1–C3, D1–D9.
- `ALTERNATIVAS_ENABLED=false` sigue sin ofrecer alternativas (B5, 18, 18b de 6.4, r2/r3).
- **Cambios de expectativas en pruebas anteriores (justificados):**
  - Los marcadores de `claude-calls`, `lote6-presupuesto-concurrencia`, `respuesta-invalida` y `search-log` ahora declaran `personas: 2`: esas pruebas verifican otra cosa (cuerpo de las llamadas, presupuesto, locks, guardas) y suponían una segunda redacción del modelo que, sin total de personas, ya no existe por diseño.
  - `alternativas`, `alternativas-r2`, `alternativas-r3` y `listar-vacio` (casos «sin personas»): ahora esperan la respuesta determinística del servidor + pregunta de personas en lugar de una segunda llamada; el caso con personas y el filtro de capacidad se conservan en una prueba nueva.
  - `listar-vacio`/Guard 12b: el escenario con las tres unidades ocupadas no puede llegar a una segunda llamada (un resultado negativo ya no se redacta con el modelo); se reescribió con una unidad libre, conservando lo que prueba (reprocesar un `LISTAR_PRECIOS` vacío filtrado).
  - `respuesta-invalida`: el texto de recuperación «Tenemos libre esas fechas» (que es justo una afirmación sin verificar) se reemplazó por una respuesta neutra; el interruptor ahora produce 2 llamadas con `false` o `true` (el negativo lo redacta el servidor).
  - 6.4 (propias): el helper por defecto declara 2 personas; las pruebas 2, 3, 11b, 14c y 18 se ajustaron a los resultados negativos determinísticos y al `inconsistente` de cantidades inválidas.
- Correcciones colaterales detectadas al probar: el encabezado de `T.listado` repetía la preposición («Para del 6…», «For from…»); ahora «Del 6 de enero… tenemos disponible:», «From January 6…», «Vom 6. Januar…», «De 6 de janeiro…».
- Playwright: omitido (sin cambios de frontend).

## 10. Limitaciones y riesgos residuales (actualizados)
- **Vías no cerradas por completo** (A): una respuesta *sin marcador* con una paráfrasis fuera de los léxicos (cuatro idiomas), sin importe/unidad/fecha/predicado de estado reconocibles, puede pasar. Los resultados con marcador no dependen de esto (plantillas o auditoría de datos). Un falso positivo sólo cambia la respuesta por una plantilla verificada o un reintento.
- Importes en palabras: se rechazan siempre (incluso si coincidieran con el verificado); el resultado es la plantilla con cifras. Números escritos con palabras para noches/personas sólo se reconocen del 1 al 12.
- **Niños omitidos** (B): si el modelo envía `adultos` sin `ninos`, el servidor toma sólo los adultos informados; no puede deducir niños del texto del huésped. `adultos` + `personas` con total distinto sí se detecta.
- Sin total de personas se ve disponibilidad y valor, pero la capacidad no se verifica hasta que el huésped lo indique (decisión B).
- **No es atómico**: entre «disponible» y la reserva puede entrar otra; no hay sincronización instantánea con Booking/Airbnb.
- El reintento (D) mitiga fallas breves, no una caída sostenida (en ese caso: respaldo + derivación).
- Cambios comerciales a validar con Karina: respuestas determinísticas con pregunta de personas en `COTIZAR`/`LISTAR`/`VERIFICAR`, ayuda para definir fechas en consultas mensuales y textos nuevos en en/de/pt.
- Quedan fuera (6.5/6.6/7): memoria estructurada, resumen de traspaso a humano y buscador de períodos flexibles.

## 11. Lote 6.4C — correcciones de la revisión independiente (sobre ff7a868)

### 11.1 Hallazgos y solución

**A. Integridad de lecturas de disponibilidad y tarifas.** `checkUnitAvailability`, `getOccupiedUnitIds` y `calculateReservationPrice` leían sin paginar: PostgREST recorta a `max_rows` (≈1000) sin error, de modo que una reserva en conflicto o una tarifa especial podían quedar fuera y la unidad aparecer «libre» o con precio base.
- Nuevo módulo `supabase/functions/whatsapp-bot/lectura-completa.ts` (`leerPaginasCompletas`, mismo criterio que `src/data/disponibilidad.js`): orden estable por `id`, conteo exacto, ids únicos, filas recibidas === total. Cualquier otra cosa lanza `ErrorLectura` → resultado NO VERIFICADO.
- El solapamiento se aplica en el servidor (`check_in < salida` y `check_out > entrada`); se conservan las reglas de estado y de caducidad de consultas. Una entrada el día de la salida de otra reserva no es conflicto.
- Tarifas: una noche sin tarifa especial usa la base (no es error); una lectura incompleta, repetida o fuera de rango se trata como no verificada.
- La ruta `##RESERVA_LISTA##` reutiliza `checkUnitAvailability` (se eliminó la consulta de conflicto en línea). Pagos y atomicidad (Lote 7) sin tocar.

**B. Correspondencia exacta unidad↔precio.** COTIZAR, LISTAR_PRECIOS y VERIFICAR_DISPONIBILIDAD se redactan ahora en el servidor (nombre, fechas, noches, capacidad, total y promedio derivado por noche) con plantillas es/en/de/pt. Se eliminaron las segundas llamadas a Claude que sólo redactaban esos resultados (una llamada por turno en vez de dos). Las unidades libres con tarifa no verificable se nombran sin importe y se deriva a una persona. Una unidad cuya capacidad no sirve al grupo no se comunica como disponible. La auditoría de textos sin marcador se mantiene como defensa adicional. Alternativas (Lote 5) siguen desactivadas.

**C. Presupuesto efectivo de lecturas y reintentos.** `conPlazo` aborta de verdad (AbortController + `abortSignal` de cada consulta; `Promise.race` sólo evita esperar). Plazo = mín(8 s, restante de Claude, vencimiento del lock − margen). Con menos de 1,5 s no se inicia la lectura; el reintento (máx. 1, sólo lecturas transitorias) exige 4 s y recalcula el presupuesto tras comprobar la propiedad del lock. Una lectura vencida cuenta como no verificada; las respuestas tardías se descartan. Nunca se reintentan escrituras ni operaciones con efecto externo.

**D. Desglose incompleto de personas.** `totalPersonas` distingue total explícito, desglose completo, parcial (nunca toma el campo omitido como 0), contradictorio y desconocido. En RESERVA_LISTA un estado ≠ ok pide aclaración al huésped sin reservar, sin enlace de pago y sin derivar. Política de niños/camas sin cambios. Instrucciones del modelo actualizadas (total explícito o desglose COMPLETO).

### 11.2 Pruebas
- Nuevo `tests/whatsapp-bot-lote6-4c-correcciones.test.mjs` (42 pruebas: A1–A13, B1–B9, C1–C8, D1–D8).
- Suite completa: **505/505** (463 previas + 42). `deno check` limpio en `index.ts`, `lectura-completa.ts` y `verificacion-comercial.ts`.
- Contra-prueba contra `ff7a868` (código anterior con el archivo de pruebas nuevo): **37 de 42 fallan**. Las 5 que pasan (A7, B3, B7, B9, D2) verifican protecciones que ya existían y actúan como controles.
- Escaneo del diff: sin credenciales ni datos personales reales (sólo datos ficticios de prueba).
- ALTERNATIVAS_ENABLED=false: B7, B8 y la prueba 18. Lecturas fallidas nunca generan reservas ni enlaces de pago: A9, A12, A13, C7. Protecciones de concurrencia del Lote 6: pruebas existentes en verde.

### 11.3 Cambios de expectativas en pruebas existentes (justificados)
- Pruebas que esperaban una segunda llamada a Claude para redactar el resultado ahora esperan la plantilla del servidor y `claude.calls.length === 1` (efecto buscado de B).
- `claude-calls` 3–5: ahora afirman que NO hay segunda llamada.
- `listar-vacio` (guardia 12b): se filtra el marcador con una llamada de corrección, porque ya no hay segunda llamada que lo filtre.
- `presupuesto-concurrencia`: los escenarios de «segunda llamada» (lenta, timeout, pérdida de lock, toma de control del operador) usan lecturas o hooks equivalentes.
- `lote6-4-verificacion-comercial` 14c: `{adultos:2}` ahora es `parcial` (antes se sumaba como 2).
- `alternativas-r2` #4: el recorte ya se supera paginando; la falla se simula con página repetida.
- Prueba 18: cuenta dos lecturas de verificación de las fechas pedidas.
- Ninguna aserción se debilitó; los cambios siguen el nuevo comportamiento.

### 11.4 Rendimiento
Una llamada a Claude menos por resultado comercial. Lecturas: 0 consultas extra en el caso de una sola página (se añade el encabezado de conteo exacto); más páginas sólo si una tabla supera 500 filas.

### 11.5 Riesgos residuales
- La búsqueda de alternativas (núcleo del Lote 5, sólo si se activa) no está sujeta al nuevo plazo.
- Las lecturas del propio `puedoActuar` no tienen plazo.
- Sigue sin ser atómico (Lote 7).
- Un desglose parcial en RESERVA_LISTA pide aclaración en lugar de derivar.
- `adults` guarda el total (política existente, sin cambios).
- La cancelación depende de `abortSignal` de supabase-js; `Promise.race` es sólo respaldo.
- Persisten los límites de paráfrasis sin marcador del 6.4B.
- Los textos es/en/de/pt son nuevos y requieren aprobación de Karina.

### 11.6 Rollback
`git revert <commit 6.4C>`; no hay migraciones ni cambios de variables de entorno.
