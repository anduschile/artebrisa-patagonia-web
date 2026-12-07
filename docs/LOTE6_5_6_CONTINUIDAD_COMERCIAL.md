# Lotes 6.5 y 6.6 — Continuidad de la conversación y resumen de atención humana

Rama: `feat/lote6-5-6-continuidad-comercial` (desde `origin/main` = `c61a506`, Lote 6.4 / v96). Sin migraciones, sin cambios de configuración
externa, sin despliegue. Las alternativas del Lote 5 no se tocaron.

## 1. Qué se resolvió

| Problema | Solución |
|---|---|
| El bot volvía a pedir lo que el cliente ya había dicho | **6.5**: el servidor extrae una «ficha» determinística de los mensajes de la sesión y la agrega al prompt (`continuidad.ts`) |
| Karina debía releer el historial al recibir una derivación | **6.6**: resumen estructurado con plantilla determinística (`resumen-derivacion.ts`), en correo, panel y WhatsApp |

**Sin llamadas adicionales a Claude** en ningún caso (el camino normal sigue siendo 1 llamada). Costo de CPU: dos pasadas de expresiones regulares
sobre ≤ 20 mensajes (< 1 ms). Sin consultas nuevas a la base, salvo **un `INSERT`** del resumen en el panel, sólo cuando hay derivación.

## 2. Lote 6.5 — Continuidad

### Diseño (sin migraciones ni estructuras persistentes)
La ficha se **recalcula en cada turno** desde el historial que el bot ya carga (`sessionMessages`: hasta 20 mensajes, corte por silencio > 2 h).
Nada se persiste. Extrae: nombre, fechas de entrada/salida, noches, adultos, niños, total, alojamiento mencionado, preferencias (mascota, cuna,
estacionamiento, vista, tina, accesibilidad, cocina, wifi, N dormitorios), idioma, y si hubo **cambios** de fechas / personas / alojamiento.

Idiomas: español, inglés, alemán y portugués (fechas con nombres de mes, «del 10 al 12», `d/m`, ISO, «mañana / tomorrow / morgen / amanhã»,
«pasado mañana», «N noches», números en palabras; nombres con «me llamo / my name is / ich heiße / meu nome é…»).

### Reglas implementadas
1. Lo extraído se entrega al modelo bajo «NO vuelvas a preguntar…» y se lista aparte **lo que falta, es ambiguo o contradictorio** («pregunta ÚNICAMENTE esto»).
2. **Dato más reciente gana**; el cambio queda registrado (`cambios`) y el bloque avisa: *cualquier disponibilidad, capacidad o precio dicho antes YA NO es vigente: vuelve a verificar*.
3. **Explícito vs interpretado**: «mañana», «una noche», «N noches» se marcan como interpretados (el modelo puede confirmarlos con una frase corta).
4. **Ambigüedad**: dos rangos de fechas distintos o cifras contradictorias en el mismo mensaje (p. ej. «2 adultos y 1 niño, 5 personas») no se eligen: quedan pendientes.
5. Respuestas de un solo dato (`«3»` tras «¿cuántas personas?», `«Juan Pérez»` tras «¿a nombre de quién?»): sólo se interpretan si la pregunta del bot los precede.
6. Adultos sin información de niños → el total queda **desconocido** (criterio del Lote 6.4: no se supone cero); niños sin edades → se pide la edad (instrucción 6b).
7. La ficha **no verifica ni autoriza**: el bloque lo dice expresamente; las consultas de disponibilidad/precio no son una orden de reservar; antes de `##RESERVA_LISTA##` el bot repite nombre, fechas, personas y alojamiento para confirmación explícita (el nombre se extrae automáticamente y puede ser inexacto). No se tocó `processReservaLista` ni ninguna guardia.
8. La ficha es mejor esfuerzo: si la extracción falla, el turno sigue sin el bloque (log `continuidad_fallo`, sin datos).

### Seguridad del prompt
Lo único que proviene de texto libre del huésped es el nombre (1–4 palabras alfabéticas con inicial mayúscula, tras un prefijo explícito o como respuesta directa) y valores
numéricos/fechas validados; las preferencias son etiquetas fijas y la unidad sale del catálogo. No se inserta texto libre del cliente en el prompt.

## 3. Lote 6.6 — Resumen de atención humana

### Contenido (plantilla determinística)
`PROPORCIONADO POR EL CLIENTE` · `INTERPRETADO POR EL BOT` (si aplica) · `VERIFICADO POR EL SISTEMA EN ESTE TURNO` · `MOTIVO DE DERIVACIÓN` · `PENDIENTE` · `PRÓXIMA ACCIÓN SUGERIDA` · último mensaje.
Incluye nombre, idioma, fechas, noches, adultos/niños/total, unidad, preferencias, disponibilidad, precio total verificado y moneda (CLP).

### Reglas de honestidad
- **Disponibilidad y precio** salen sólo de las consultas que el **servidor** hizo *en ese turno* (`busquedasDelTurno`). Si no hubo, el resumen dice «NO verificados en este turno; cualquier verificación anterior puede no estar vigente». Nunca se arrastra una verificación de un turno previo.
- **Reserva y pago**: sólo se informa si el sistema lo sabe con certeza (reserva creada en este turno → «pago PENDIENTE, no hay pago confirmado»). En cualquier otro caso: «No verificado por el sistema (no afirmar que hay reserva ni pago confirmados)». El bot no tiene hoy una lectura confiable del estado de pago de turnos anteriores sin consultas nuevas, por eso no se inventa.
- Si el cliente cambió fechas/personas/alojamiento: «AVISO: … las cifras previas no son vigentes» y la acción sugerida es re-verificar.
- Motivos: `solicitud_modelo` (la nota del asistente se rotula «no verificada»), `grupo_grande`, `no_verificable`, `respuesta_invalida`, `falla_servicio`, `reserva_incompleta`, `promesa_equipo`. Los marcadores `##DERIVAR##` fabricados por el servidor llevan un campo `tipo` (conjunto cerrado; un valor ajeno se ignora).
- El detalle del motivo que ya recibía Karina (códigos de validación, nota del modelo) **se conserva** (contrato previo; 6 pruebas anteriores lo exigen).

### Canales (mecanismos existentes, sin cambios externos)
- **Correo** (Resend, mismo asunto y destinatario): cuerpo con el resumen completo, HTML escapado.
- **WhatsApp** (plantilla aprobada `derivacion_humano_v1`, variables 1, 2, 3 sin cambios): la variable 3 lleva la **versión corta** (una línea, sin saltos ni tabuladores, ≤ 700 caracteres, bajo el límite de 1024). No se modificó ninguna plantilla de Twilio.
- **Panel**: el resumen se guarda como mensaje `role='system'` en `core_chat_messages` (el `CHECK` remoto ya admite `'system'`: verificado en modo lectura; **sin migración**). El historial del bot sólo lee `user`/`assistant`, así que **nunca vuelve al modelo**. El panel lo muestra como tarjeta «Nota interna · no enviada al cliente» (`ChatMessageView.jsx`) y se excluye de la vista previa de la lista (`data/admin/chat.js`).
- **Alertas técnicas a José**: sin cambios y separadas (siguen usando `enviarAlertaTecnicaAJose`). Una derivación comercial legítima no genera alerta técnica.

### No duplicar notificaciones
- `notificarKarina` es ahora el único camino: el paso 11 (`##DERIVAR##`) ya no tiene una copia inline del envío. **Un aviso por turno**; llamadas posteriores del mismo turno se omiten (log `aviso a Karina omitido`).
- Entre turnos: tras derivar, la conversación pasa a `human` y el bot deja de procesar; los reintentos de Twilio (mismo `MessageSid`) se descartan antes.
- Un turno obsoleto (Karina/otra invocación tomó la conversación mientras tanto) no marca humano, no guarda resumen y no notifica (`puedoActuar`, intacto).

### Privacidad de logs
Los logs nuevos sólo llevan contadores y banderas (`continuidad: fechas=true/true personas=true …`, `resumen_derivacion motivo=… chars=…`), nunca nombre, teléfono, fechas, mensajes ni texto del resumen (verificado por prueba).

## 4. Casos de aceptación

Archivo: `tests/whatsapp-bot-lote6-5-6-continuidad.test.mjs` (27 pruebas).

| # | Caso | Prueba |
|---|---|---|
| 1 | Nombre, fechas y personas en un mensaje | `1.` + integración 6.5 |
| 2 | En mensajes separados | `2.` + «mensajes separados» |
| 3 | Modifica fechas | `3.` + «un cambio de fechas avisa…» |
| 4 | Cambia cantidad de huéspedes | `4.` |
| 5 | Responde sólo con el dato faltante | `5.` |
| 6 | 1 adulto + 2 niños, una noche | `6.` |
| 7 | Fechas relativas («mañana») | `7.` |
| 8 | Extranjero (inglés; también alemán y portugués) | `8.` |
| 9 | Derivación con todos los antecedentes | `9.` y `9/15.` |
| 10 | Derivación incompleta | `10.` (unitaria e integración) |
| 11 | Grupo > capacidad individual | `11.` |
| 12 | Disponibilidad/tarifas no verificadas | `12.` |
| 13 | Cambio de condiciones antes de derivar | `13.` (unitaria e integración) |
| 14 | Intervención humana durante el procesamiento | `14.` |
| 15 | Sin notificaciones duplicadas | `15.` (reintento de Twilio, conversación ya humana, dos derivaciones en un turno) |
| 16 | Sin reservas ni pagos involuntarios | `16.` + integración 6.5 (`db.reservations` vacío, sin `create-payment`) |
| 17 | Guardias de los Lotes 5 y 6 | `17.` + las 505 pruebas previas, sin modificar |

## 5. Resultados de verificación

- `npm test`: **532 pruebas aprobadas** (505 previas sin modificar + 27 nuevas), 0 fallos.
- `deno check --no-config supabase/functions/whatsapp-bot/index.ts` (Deno 2.9.6 vía `npx`): sin errores. Con el `deno.json` del repo (sin la librería `dom`) aparecen errores de `console`/`crypto`/`AbortController` en archivos ya existentes y ajenos a este lote; no se modificó esa configuración.
- `npm run build`: correcto. `npx playwright test`: **238 aprobadas** (se modificó el panel administrativo; las pruebas E2E existentes cubren el sitio público, no el panel: la tarjeta del resumen se probó sólo a nivel de datos —ver riesgos).
- Escaneo del diff en busca de credenciales/datos personales: sin credenciales ni datos personales reales (sólo el teléfono ficticio `+56911111111` del arnés de pruebas).

## 6. Impacto en latencia y llamadas a Claude
- Llamadas a Claude: **sin cambio** (0 adicionales; el resumen es una plantilla).
- Latencia del turno normal: despreciable (regex, < 1 ms). El tamaño del prompt crece ≈ 0,5–1 KB cuando la conversación ya tiene datos.
- Turno con derivación: +1 `INSERT` (panel), esperado antes del envío del aviso a Karina (que ya se esperaba). Si falla, se registra y el aviso sigue.

## 7. Riesgos y limitaciones
1. **Extracción heurística**: es determinística y acotada, no un analizador de lenguaje. Ante ambigüedad prefiere dejar el dato pendiente; formatos poco habituales (p. ej. «el finde largo», edades como texto libre) no se reconocen y el bot los pregunta como antes. El nombre se confirma explícitamente antes de reservar.
2. **Historial limitado**: la ficha usa los últimos 20 mensajes de la sesión (corte por silencio > 2 h): datos dados antes de esa ventana no se recuerdan. Ampliarlo implicaría persistir la ficha (requiere migración; no se hizo).
3. **Estado de reserva/pago de turnos anteriores** no se consulta (haría falta una lectura adicional por derivación y reglas de correlación huésped↔reserva); el resumen lo declara «no verificado».
4. **Mensaje `role='system'` y otros lectores**: `send-whatsapp-template` sólo lee `role='user'`; el panel quedó adaptado. Cualquier herramienta externa que liste todos los mensajes verá la nota interna.
5. **Sin prueba E2E del panel** (Playwright cubre sólo el sitio público); el cambio de UI es una rama de renderizado y se validó con build.
6. El resumen de WhatsApp (variable 3 de la plantilla) se trunca a 700 caracteres: el detalle completo está en el correo y el panel.

## 8. Correcciones de la revisión independiente
1. **Fechas relativas del historial**: «mañana», «pasado mañana», «hoy» se interpretan con la fecha comercial en que se *escribió* cada mensaje (`created_at`, misma zona que `getTodayInChile`, `America/Santiago`), no la del turno actual. Sin `created_at` válido se usa la fecha del turno (comportamiento anterior). Pruebas R1 y R1b (conversación que cruza la medianoche).
2. **Concurrencia (Lote 6.2B)**: `notificarKarina` verifica la vigencia del turno (`puedoActuar`) antes de guardar la nota interna y de nuevo antes de enviar el aviso; si el turno ya no es vigente, omite ese efecto y los siguientes. Pruebas R2a–R2c.
