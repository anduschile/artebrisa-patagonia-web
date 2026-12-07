// Lote 6.5 (continuidad de la conversación) y 6.6 (resumen automático de atención humana).
// Casos de aceptación con datos ficticios. Parte unitaria (extracción de ficha y plantilla del resumen) + parte de integración: corre el
// index.ts REAL en Node con Anthropic/Twilio/Resend/Supabase simulados (nada sale a la red).
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'
import { extraerFicha, bloqueContinuidad, fechasDelMensaje, sumarDias, pendientesDeFicha } from '../supabase/functions/whatsapp-bot/continuidad.ts'
import { construirResumen } from '../supabase/functions/whatsapp-bot/resumen-derivacion.ts'

const HOY = ymdFromToday(0)
const IN = ymdFromToday(30), OUT = ymdFromToday(32)
const MES_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']
const MES_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const MES_DE = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember']
const MES_PT = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
const dia = f => Number(f.slice(8)), mes = f => Number(f.slice(5, 7)) - 1
const rangoEs = (a, b) => `del ${dia(a)} al ${dia(b)} de ${MES_ES[mes(b)]}`
const U = [{ code: 'CAB1', name: 'Cabaña 1' }, { code: 'CAB2', name: 'Cabaña 2' }, { code: 'TINY1', name: 'Tiny House 1' }]
const u = c => ({ role: 'user', content: c })
const a = c => ({ role: 'assistant', content: c })
const ficha = ms => extraerFicha(ms, HOY, U)
const marker = (n, o) => `##${n}##${JSON.stringify(o)}`
const emailsKarina = bot => bot.sent.resend.filter(r => r.subject === 'Chat requiere atención humana')
const resumenes = bot => bot.db.messages.filter(m => m.role === 'system')
const prompt = bot => bot.claude.calls[0].body.system

// ═══ 6.5 — extracción de la ficha ═══════════════════════════════════════════════════════════════════════════

test('1. nombre, fechas y personas en un único mensaje', () => {
    const f = ficha([u(`Hola, me llamo Ana Pérez, quiero ${rangoEs(IN, OUT)} para 2 adultos`)])
    assert.equal(f.nombre, 'Ana Pérez')
    assert.equal(f.checkIn, IN)
    assert.equal(f.checkOut, OUT)
    assert.equal(f.adultos, 2)
    assert.equal(f.fechasOrigen, 'explicito')
    assert.equal(f.idioma, 'es')
    assert.deepEqual(pendientesDeFicha(f), ['si viajan niños (adultos ya informados)'])
})

test('2. antecedentes en mensajes separados (incluida la respuesta directa a «¿a nombre de quién?»)', () => {
    const f = ficha([
        u(`Hola, necesito alojamiento ${rangoEs(IN, OUT)}`),
        a('¡Hola! ¿Cuántas personas son?'),
        u('Somos 3'),
        a('Perfecto. ¿A nombre de quién dejo la consulta?'),
        u('juan soto'),
    ])
    assert.equal(f.checkIn, IN)
    assert.equal(f.checkOut, OUT)
    assert.equal(f.total, 3)
    assert.equal(f.nombre, 'Juan Soto')
    assert.deepEqual(pendientesDeFicha(f), [])
})

test('3. el cliente modifica las fechas: vale el dato más reciente y se registra el cambio', () => {
    const f = ficha([u(`Quiero ${rangoEs(IN, OUT)}`), a('Reviso.'), u(`Mejor ${rangoEs(sumarDias(IN, 7), sumarDias(OUT, 9))}`)])
    assert.equal(f.checkIn, sumarDias(IN, 7))
    assert.equal(f.checkOut, sumarDias(OUT, 9))
    assert.equal(f.cambios.fechas, true)
    assert.match(bloqueContinuidad(f), /ya no es vigente|YA NO es vigente/)
})

test('4. el cliente cambia la cantidad de huéspedes', () => {
    const f = ficha([u('Somos 2 adultos y 1 niño'), a('ok'), u('Perdón, ahora seremos 5')])
    assert.equal(f.total, 5)
    assert.equal(f.adultos, undefined)
    assert.equal(f.cambios.personas, true)
    assert.match(bloqueContinuidad(f), /cambió la cantidad de personas/)
})

test('5. el cliente responde sólo con el dato que faltaba', () => {
    const base = [u(`Quiero ${rangoEs(IN, OUT)}`), a('¿Cuántas personas son?')]
    assert.equal(ficha([...base, u('4')]).total, 4)
    assert.equal(ficha([...base, u('cuatro')]).total, 4)
    const f = ficha([...base, u('4'), a('¿Y tu nombre?'), u('Marta Díaz')])
    assert.equal(f.nombre, 'Marta Díaz')
    assert.equal(f.checkIn, IN) // lo anterior se conserva
    // sin una pregunta previa, un número suelto NO se interpreta
    assert.equal(ficha([u('4')]).total, undefined)
})

test('6. un adulto y dos niños, una noche, desde mañana', () => {
    const f = ficha([u('Somos 1 adulto y 2 niños, desde mañana, una noche')])
    assert.equal(f.adultos, 1)
    assert.equal(f.ninos, 2)
    assert.equal(f.total, 3)
    assert.equal(f.checkIn, sumarDias(HOY, 1))
    assert.equal(f.checkOut, sumarDias(HOY, 2))
    assert.equal(f.fechasOrigen, 'interpretado')
    assert.ok(pendientesDeFicha(f).includes('edades de los niños'))
})

test('7. fechas relativas: «mañana» solo deja la salida pendiente; «pasado mañana» y «N noches»', () => {
    let f = ficha([u('Quiero llegar mañana')])
    assert.equal(f.checkIn, sumarDias(HOY, 1))
    assert.equal(f.checkOut, undefined)
    assert.deepEqual(pendientesDeFicha(f).slice(0, 1), ['fecha de salida (o número de noches)'])
    f = ficha([u('Quiero llegar mañana'), a('¿Cuántas noches?'), u('3 noches')])
    assert.equal(f.checkOut, sumarDias(HOY, 4))
    assert.equal(fechasDelMensaje('pasado mañana por 2 noches', HOY)?.checkIn, sumarDias(HOY, 2))
})

test('8. cliente extranjero (inglés, alemán, portugués)', () => {
    const en = ficha([u(`Hi, my name is John Smith. We are 2 adults and 1 child, from ${MES_EN[mes(IN)]} ${dia(IN)} to ${dia(OUT)}`)])
    assert.equal(en.nombre, 'John Smith')
    assert.equal(en.idioma, 'en')
    assert.equal(en.checkIn, IN)
    assert.equal(en.checkOut, OUT)
    assert.equal(en.total, 3)
    assert.match(bloqueContinuidad(en), /inglés/)
    const tomorrow = ficha([u('Hello, we would like a room tomorrow for 2 nights, 2 people')])
    assert.equal(tomorrow.checkIn, sumarDias(HOY, 1))
    assert.equal(tomorrow.checkOut, sumarDias(HOY, 3))
    assert.equal(tomorrow.total, 2)
    const de = ficha([u(`Hallo, ich heiße Karina Beispiel. Wir sind 2 Erwachsene und 2 Kinder vom ${dia(IN)}. bis ${dia(OUT)}. ${MES_DE[mes(OUT)]}`)])
    assert.equal(de.nombre, 'Karina Beispiel')
    assert.equal(de.checkIn, IN)
    assert.equal(de.total, 4)
    const pt = ficha([u(`Olá, meu nome é Paulo Souza, de ${dia(IN)} a ${dia(OUT)} de ${MES_PT[mes(OUT)]}, 2 adultos e 1 criança`)])
    assert.equal(pt.nombre, 'Paulo Souza')
    assert.equal(pt.checkOut, OUT)
    assert.equal(pt.total, 3)
})

test('ambigüedad: dos rangos o cifras contradictorias en un mismo mensaje no se eligen; unidad y preferencias', () => {
    let f = ficha([u(`${rangoEs(IN, OUT)} o ${rangoEs(sumarDias(IN, 10), sumarDias(OUT, 10))}`)])
    assert.equal(f.checkIn, undefined)
    assert.equal(f.fechasAmbiguas, true)
    assert.match(pendientesDeFicha(f)[0], /más de un rango/)
    f = ficha([u('somos 2 adultos y 1 niño, 5 personas')])
    assert.equal(f.personasAmbiguas, true)
    f = ficha([u('Me interesa la Cabaña 2, vamos con un perro y necesitamos cuna')])
    assert.equal(f.unidad?.code, 'CAB2')
    assert.deepEqual(f.preferencias.sort(), ['necesita cuna', 'viaja con mascota'])
    // nada de esto es una verificación ni una autorización
    assert.match(bloqueContinuidad(f), /NO verifica disponibilidad/)
    assert.match(bloqueContinuidad(f), /NO autoriza a reservar/)
})

// ═══ 6.5 — integración con el bot ═══════════════════════════════════════════════════════════════════════════

test('integración 6.5: el prompt lleva lo ya dicho, sin llamadas extra al modelo y sin crear reservas ni pagos', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('¡Hola Ana! Cuéntame si prefieres cabaña o tiny house 😊'))
    await bot.send(`Hola, me llamo Ana Pérez, quiero ${rangoEs(IN, OUT)} para 2 adultos y 1 niño de 5 años`)
    assert.equal(bot.claude.calls.length, 1, 'ninguna llamada adicional a Claude')
    const p = prompt(bot)
    assert.match(p, /CONTINUIDAD DE LA CONVERSACIÓN/)
    assert.match(p, /Nombre: Ana Pérez/)
    assert.match(p, new RegExp(`entrada ${IN}, salida ${OUT} \\(2 noches\\)`))
    assert.match(p, /2 adultos \+ 1 niño = 3 en total/)
    assert.match(p, /No falta ningún dato de estadía/)
    assert.match(p, /NO vuelvas a preguntar/)
    assert.equal(bot.db.reservations.length, 0)
    assert.equal(bot.sent.other.length, 0, 'sin create-payment ni otros servicios')
    assert.equal(resumenes(bot).length, 0, 'sin derivación no hay resumen')
    bot.restore()
})

test('integración 6.5: mensajes separados → el 2.º turno ya sabe las fechas y pide sólo lo que falta', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('¡Hola! ¿Cuántas personas son?'), claudeOk('Gracias, un momento 🙂'))
    await bot.send(`Hola, busco ${rangoEs(IN, OUT)}`)
    await bot.send('Somos 4')
    assert.equal(bot.claude.calls.length, 2)
    const p2 = bot.claude.calls[1].body.system
    assert.match(p2, new RegExp(`entrada ${IN}, salida ${OUT}`))
    assert.match(p2, /4 en total/)
    assert.doesNotMatch(p2, /Falta, es ambiguo/)
    assert.doesNotMatch(bot.claude.calls[0].body.system, /Personas:/)
    assert.match(bot.claude.calls[0].body.system, /Falta, es ambiguo[^\n]*número de personas/)
    bot.restore()
})

test('integración 6.5: un cambio de fechas avisa que cualquier verificación anterior ya no es vigente', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Un segundo, reviso ##VERIFICAR_DISPONIBILIDAD##' + JSON.stringify({ unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2, idioma: 'es' })), claudeOk('Mmm, ¿y para cuándo exactamente?'))
    await bot.send(`¿Hay la Cabaña 1 ${rangoEs(IN, OUT)} para 2 personas?`)
    await bot.send(`Mejor ${rangoEs(sumarDias(IN, 5), sumarDias(OUT, 6))}`)
    const ultima = bot.claude.calls.at(-1).body.system
    assert.match(ultima, new RegExp(`entrada ${sumarDias(IN, 5)}`))
    assert.match(ultima, /cambió las fechas/)
    assert.match(ultima, /YA NO es vigente/)
    assert.equal(bot.db.reservations.length, 0, 'consultar disponibilidad no reserva nada')
    assert.equal(bot.sent.other.filter(x => /create-payment/.test(x)).length, 0)
    bot.restore()
})

test('integración 6.5: conversación sin datos → sin bloque; el prompt base se conserva', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('¡Hola! ¿En qué te ayudo?'))
    await bot.send('Hola')
    assert.doesNotMatch(prompt(bot), /CONTINUIDAD DE LA CONVERSACIÓN/)
    assert.match(prompt(bot), /Arte Brisa Patagonia/)
    bot.restore()
})

// ═══ 6.6 — resumen (plantilla) ══════════════════════════════════════════════════════════════════════════════

const busquedaLibre = { scope: 'unit', checkIn: IN, checkOut: OUT, resultado: { tipo: 'disponible', unidades: [{ code: 'CAB1', total: 180000 }] } }

test('9. derivación con todos los antecedentes: separa proporcionado, interpretado, verificado y pendiente', () => {
    const f = ficha([u(`Soy Ana Pérez, ${rangoEs(IN, OUT)}, 2 adultos y 1 niño de 4 años, Cabaña 1, vamos con perro`)])
    const r = construirResumen({ ficha: f, busquedas: [busquedaLibre], motivo: { tipo: 'solicitud_modelo', detalle: 'Pide factura a nombre de empresa' }, ultimoMensaje: 'Necesito factura', perfil: 'Ana', telefono: '+56911111111' })
    const t = r.texto
    for (const re of [/RESUMEN PARA ATENCIÓN HUMANA/, /Cliente: Ana Pérez/, /Idioma: español/, /PROPORCIONADO POR EL CLIENTE/, /Adultos: 2/, /Niños: 1/, /Total de huéspedes: 3/, /Unidad de interés: Cabaña 1/, /viaja con mascota/,
        /VERIFICADO POR EL SISTEMA EN ESTE TURNO/, /CAB1 libre \(verificado ahora\); precio total \$180\.000 CLP/, /Reserva y pago: No verificado por el sistema/, /MOTIVO DE DERIVACIÓN/, /Nota del asistente \(no verificada\): Pide factura/, /PENDIENTE/, /PRÓXIMA ACCIÓN SUGERIDA/, /Último mensaje del cliente: "Necesito factura"/]) assert.match(t, re)
    assert.doesNotMatch(t, /INTERPRETADO POR EL BOT/)
    assert.doesNotMatch(r.corto, /[\n\t]/)
    assert.ok(r.corto.length <= 700)
})

test('10. derivación con información incompleta: no inventa nada y lo pide', () => {
    const r = construirResumen({ ficha: ficha([u('Hola, quiero cotizar algo para mi familia')]), busquedas: [], motivo: { tipo: 'solicitud_modelo' }, ultimoMensaje: 'Hola' })
    assert.match(r.texto, /nombre no informado/)
    assert.match(r.texto, /sin datos de estadía/)
    assert.match(r.texto, /NO verificados en este turno/)
    assert.match(r.texto, /Pedir al cliente: fecha de entrada y de salida; número de personas/)
    assert.doesNotMatch(r.texto, /\$\d/)
    assert.doesNotMatch(r.texto, /libre/)
})

test('fechas interpretadas se marcan como tales; reserva/pago sólo con certeza del sistema', () => {
    const f = ficha([u('Somos 2 adultos, mañana una noche')])
    const r = construirResumen({ ficha: f, busquedas: [], motivo: { tipo: 'no_verificable' }, ultimoMensaje: 'x' })
    assert.match(r.texto, /INTERPRETADO POR EL BOT \(confirmar con el cliente\)\n- Fechas:/)
    assert.match(r.texto, /Reserva y pago: No verificado por el sistema/)
    const r2 = construirResumen({ ficha: f, busquedas: [], motivo: { tipo: 'otro' }, ultimoMensaje: 'x', reservaPago: 'solicitud_creada_pago_pendiente' })
    assert.match(r2.texto, /pago PENDIENTE \(no hay pago confirmado\)/)
    assert.doesNotMatch(r.texto, /confirmad[oa]s? en el sistema/)
})

test('13. cambio de condiciones: el resumen no da por vigente lo anterior', () => {
    const f = ficha([u(`${rangoEs(IN, OUT)}, 2 personas`), u(`Mejor ${rangoEs(sumarDias(IN, 3), sumarDias(OUT, 3))}`)])
    const r = construirResumen({ ficha: f, busquedas: [], motivo: { tipo: 'solicitud_modelo' }, ultimoMensaje: 'x' })
    assert.match(r.texto, /AVISO: el cliente modificó/)
    assert.match(r.texto, /volver a verificar disponibilidad y precio/)
})

test('el resumen escapa HTML del contenido del cliente', () => {
    const r = construirResumen({ ficha: ficha([u('Me llamo Ana')]), busquedas: [], motivo: { tipo: 'solicitud_modelo', detalle: '<script>alert(1)</script>' }, ultimoMensaje: '<img src=x onerror=1>' })
    assert.doesNotMatch(r.html, /<script>|<img/)
})

// ═══ 6.6 — integración ══════════════════════════════════════════════════════════════════════════════════════

test('9/15. derivación completa por el bot: resumen en el panel, correo y WhatsApp; un solo aviso; el historial del bot no lo lee', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Te paso con el equipo 😊 ##DERIVAR##{"resumen":"Quiere factura"}'))
    await bot.send(`Soy Ana Pérez, ${rangoEs(IN, OUT)}, 2 adultos, Cabaña 1. Necesito factura`)
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(emailsKarina(bot).length, 1)
    assert.equal(bot.joseAlerts().length, 0)
    const [panel] = resumenes(bot)
    assert.ok(panel, 'el resumen quedó en el panel (core_chat_messages, role system)')
    assert.equal(resumenes(bot).length, 1)
    assert.match(panel.content, /Cliente: Ana Pérez/)
    assert.match(panel.content, /Unidad de interés: Cabaña 1/)
    assert.match(panel.content, /NO verificados en este turno/)
    assert.match(panel.content, /Nota del asistente \(no verificada\): Quiere factura/)
    const mail = emailsKarina(bot)[0]
    assert.match(mail.text, /RESUMEN PARA ATENCIÓN HUMANA/)
    assert.match(mail.html, /<strong>Huésped Prueba<\/strong>/)
    const vars = JSON.parse(bot.karinaNotices()[0].params.get('ContentVariables'))
    assert.equal(vars['2'], '+56911111111')
    assert.match(vars['3'], /Ana Pérez/)
    assert.doesNotMatch(vars['3'], /[\n\t]/)
    assert.ok(vars['3'].length <= 1024)
    assert.equal(bot.claude.calls.length, 1, 'el resumen no usa una llamada adicional a Claude')
    // el panel del bot nunca vuelve al modelo: devolver al bot y escribir otra vez
    bot.conv().status = 'bot'
    bot.claude.queue.push(claudeOk('Claro, dime.'))
    await bot.send('Hola de nuevo')
    const enviado = JSON.stringify(bot.claude.calls.at(-1).body.messages)
    assert.doesNotMatch(enviado, /RESUMEN PARA ATENCIÓN HUMANA/)
    // y no se re-notifica por la misma derivación
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(resumenes(bot).length, 1)
    // los logs técnicos no llevan datos personales
    const logs = bot.logs.join('\n')
    assert.doesNotMatch(logs, /Ana Pérez|\+56911111111|factura/)
    bot.restore()
})

test('10. derivación con información incompleta (integración)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Te paso con el equipo. ##DERIVAR##'))
    await bot.send('Hola, tengo una duda')
    assert.equal(bot.karinaNotices().length, 1)
    const [panel] = resumenes(bot)
    assert.match(panel.content, /nombre no informado/)
    assert.match(panel.content, /sin datos de estadía/)
    assert.match(panel.content, /Último mensaje del cliente: "Hola, tengo una duda"/)
    bot.restore()
})

test('11. grupo superior a la capacidad individual: motivo comercial, sin reservas ni pagos, sin alerta técnica', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(marker('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 20, idioma: 'es' })))
    await bot.send(`Somos 20 personas ${rangoEs(IN, OUT)}`)
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(emailsKarina(bot).length, 1)
    assert.equal(bot.joseAlerts().length, 0)
    const [panel] = resumenes(bot)
    assert.match(panel.content, /Grupo mayor a la capacidad de la unidad individual más grande/)
    assert.match(panel.content, /Total de huéspedes: 20/)
    assert.match(panel.content, /Contactar al cliente y armar una combinación de unidades/)
    assert.equal(bot.db.reservations.length, 0)
    assert.equal(bot.sent.other.length, 0)
    bot.restore()
})

test('12. disponibilidad o tarifas no verificadas: el resumen lo dice y no afirma disponibilidad', async () => {
    const bot = await loadBot()
    bot.db.fail.core_reservations = true
    bot.claude.queue.push(claudeOk(marker('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2, idioma: 'es' })))
    await bot.send(`Soy Luis Prueba, ${rangoEs(IN, OUT)}, 2 adultos, Cabaña 1`)
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    const [panel] = resumenes(bot)
    assert.match(panel.content, /NO se pudo verificar|NO verificados en este turno/)
    assert.match(panel.content, /No se pudo verificar automáticamente/)
    assert.doesNotMatch(panel.content, /libre \(verificado/)
    assert.match(panel.content, /verificar disponibilidad y tarifas actuales/)
    assert.equal(bot.db.reservations.length, 0)
    bot.restore()
})

test('13. cambio de condiciones antes de derivar (integración)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Reviso con el equipo. ##DERIVAR##{"resumen":"Quiere cambiar"}'))
    bot.db.messages.push(
        { id: 'm1', conversation_id: 'conv1', role: 'user', content: `Quiero ${rangoEs(IN, OUT)} para 2 personas`, created_at: new Date(Date.now() - 60000).toISOString() },
        { id: 'm2', conversation_id: 'conv1', role: 'assistant', content: 'Reviso.', created_at: new Date(Date.now() - 50000).toISOString() },
    )
    await bot.send(`Mejor ${rangoEs(sumarDias(IN, 4), sumarDias(OUT, 4))}, y ahora somos 3`)
    const [panel] = resumenes(bot)
    assert.match(panel.content, /AVISO: el cliente modificó fechas, personas o alojamiento/)
    assert.match(panel.content, new RegExp(`Fechas: ${dia(sumarDias(IN, 4))} `))
    assert.match(panel.content, /Total de huéspedes: 3/)
    bot.restore()
})

test('14. intervención humana durante el procesamiento: el turno se descarta sin resumen, aviso ni respuesta', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(async () => {
        bot.conv().status = 'human' // Karina toma la conversación mientras el modelo responde
        return claudeOk('Te paso con el equipo. ##DERIVAR##{"resumen":"x"}')
    })
    await bot.send('Quiero reservar, soy Ana Pérez')
    assert.equal(bot.karinaNotices().length, 0)
    assert.equal(emailsKarina(bot).length, 0)
    assert.equal(resumenes(bot).length, 0)
    assert.equal(bot.guestMessages().length, 0)
    bot.restore()
})

test('15. no se duplican avisos: reintento de Twilio, mensajes con la conversación ya en atención humana y varias derivaciones en un turno', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Te paso con el equipo. ##DERIVAR##{"resumen":"a"}'))
    await bot.send('Necesito hablar con alguien', { sid: 'SMdup1' })
    await bot.send('Necesito hablar con alguien', { sid: 'SMdup1' }) // reintento del mismo MessageSid
    await bot.send('¿Hola? ¿Hay alguien?', { sid: 'SMdup2' })        // la conversación ya está en 'human'
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(emailsKarina(bot).length, 1)
    assert.equal(resumenes(bot).length, 1)
    assert.equal(bot.claude.calls.length, 1)
    bot.restore()
    // varias derivaciones dentro de un mismo turno: capacidad (grupo grande) + marcador ##DERIVAR## → un solo aviso
    const bot2 = await loadBot()
    bot2.claude.queue.push(claudeOk(marker('LISTAR_PRECIOS', { check_in: IN, check_out: OUT, unit_codes: ['CAB1'], personas: 20, idioma: 'es' }) + ' ##DERIVAR##{"resumen":"b"}'))
    await bot2.send(`Somos 20 ${rangoEs(IN, OUT)}`)
    assert.equal(bot2.karinaNotices().length, 1)
    assert.equal(emailsKarina(bot2).length, 1)
    assert.equal(resumenes(bot2).length, 1)
    bot2.restore()
})

test('16. consultas de disponibilidad o precio con todos los datos NO crean reservas ni pagos', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2, idioma: 'es' })))
    await bot.send(`Soy Ana Pérez, ${rangoEs(IN, OUT)}, 2 adultos, ¿cuánto sale la Cabaña 1?`)
    assert.equal(bot.db.reservations.length, 0, 'ninguna reserva ni solicitud')
    assert.equal(bot.sent.other.filter(x => /create-payment/.test(x)).length, 0, 'ningún enlace de pago')
    assert.equal(bot.claude.calls.length, 1)
    assert.match(prompt(bot), /Una consulta de disponibilidad o de precio NO es una orden de reservar/)
    bot.restore()
})

test('17. las guardias previas siguen activas: respuesta inválida deriva con un solo aviso y alerta técnica a José', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('ΒΏ'), claudeOk('ΒΏ'))
    await bot.send('Hola')
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(bot.joseAlerts().length, 1, 'la alerta técnica sigue yendo a José, separada de la comercial')
    assert.match(resumenes(bot)[0].content, /no pudo generar una respuesta confiable/)
    bot.restore()
})

// ───────────────────────── Correcciones de revisión independiente ─────────────────────────

test('R1. «mañana» del historial se interpreta con la fecha comercial en que se escribió (created_at), también al cruzar la medianoche', () => {
    // 2026-07-09 23:30 hora de Chile (invierno, UTC-4) = 2026-07-10T03:30Z; el turno actual ocurre ya el día 10
    const cruza = [
        { role: 'user', content: 'Hola, quiero llegar mañana, somos 2 adultos', created_at: '2026-07-10T03:30:00Z' },
        { role: 'assistant', content: '¿Cuántas noches?', created_at: '2026-07-10T03:31:00Z' },
        { role: 'user', content: '2 noches', created_at: '2026-07-10T04:20:00Z' }, // ya es 00:20 del día 10
    ]
    const f = extraerFicha(cruza, '2026-07-10', U)
    assert.equal(f.checkIn, '2026-07-10', 'mañana respecto del 9, no del 10')
    assert.equal(f.checkOut, '2026-07-12')
    // «pasado mañana» escrito el 9 a las 23:30 → 11
    assert.equal(extraerFicha([{ role: 'user', content: 'pasado mañana por 1 noche', created_at: '2026-07-10T03:30:00Z' }], '2026-07-10', U).checkIn, '2026-07-11')
    // mensaje escrito después de medianoche: se calcula con el día 10
    assert.equal(extraerFicha([{ role: 'user', content: 'llegamos mañana', created_at: '2026-07-10T04:30:00Z' }], '2026-07-10', U).checkIn, '2026-07-11')
    // sin created_at (o inválido) cae a la fecha del turno, como antes
    assert.equal(extraerFicha([{ role: 'user', content: 'llegamos mañana' }, ], '2026-07-10', U).checkIn, '2026-07-11')
    assert.equal(extraerFicha([{ role: 'user', content: 'llegamos mañana', created_at: 'no-es-fecha' }], '2026-07-10', U).checkIn, '2026-07-11')
})

test('R1b. integración: el bot pasa created_at; una conversación que cruza la medianoche conserva el día correcto', async () => {
    const bot = await loadBot()
    const RealDate = Date
    let ahora = RealDate.parse('2026-07-10T04:30:00Z') // 00:30 del 10 de julio en Chile
    globalThis.Date = class extends RealDate {
        constructor(...x) { if (x.length === 0) super(ahora); else super(...x) }
        static now() { return ahora }
    }
    try {
        bot.db.messages.push(
            { id: 'h1', conversation_id: 'conv1', role: 'user', content: 'Hola, quiero llegar mañana, somos 2 adultos', created_at: '2026-07-10T03:30:00.000Z' },
            { id: 'h2', conversation_id: 'conv1', role: 'assistant', content: '¡Hola! ¿Cuántas noches?', created_at: '2026-07-10T03:31:00.000Z' },
        )
        bot.claude.queue.push(claudeOk('Perfecto, ¿a nombre de quién?'))
        await bot.send('Serían 2 noches')
        const p = prompt(bot)
        assert.match(p, /entrada 2026-07-10, salida 2026-07-12 \(2 noches\)/)
        assert.doesNotMatch(p, /2026-07-11, salida|entrada 2026-07-11/)
    } finally { globalThis.Date = RealDate }
    bot.restore()
})

const esLecturaLockR = q => q.table === 'core_chat_conversations' && q.action === 'select' && q.cols?.includes('processing_lock_until')
const esUpdateHumanoR = q => q.table === 'core_chat_conversations' && q.action === 'update' && q.payload?.status === 'human'
const esInsertResumen = q => q.table === 'core_chat_messages' && q.action === 'insert' && q.payload?.role === 'system'

test('R2a. 6.2B: si el turno deja de ser vigente tras marcar humano, no se guarda el resumen ni se avisa a Karina', async () => {
    const bot = await loadBot()
    let marcado = false
    bot.db.hooks.onQuery = q => {
        if (esUpdateHumanoR(q)) marcado = true
        else if (marcado && esLecturaLockR(q)) { bot.conv().processing_lock_until = 'lock-otro-turno'; marcado = false }
        return undefined
    }
    bot.claude.queue.push(claudeOk('Te paso con el equipo. ##DERIVAR##{"resumen":"x"}'))
    await bot.send('Necesito hablar con una persona')
    assert.equal(resumenes(bot).length, 0, 'sin nota interna')
    assert.equal(bot.karinaNotices().length, 0, 'sin WhatsApp a Karina')
    assert.equal(emailsKarina(bot).length, 0, 'sin correo a Karina')
    bot.restore()
})

test('R2b. 6.2B: si el turno deja de ser vigente entre la nota interna y el aviso, no se notifica a Karina', async () => {
    const bot = await loadBot()
    let insertado = false
    bot.db.hooks.onQuery = q => {
        if (esInsertResumen(q)) insertado = true
        else if (insertado && esLecturaLockR(q)) { bot.conv().processing_lock_until = 'lock-otro-turno'; insertado = false }
        return undefined
    }
    bot.claude.queue.push(claudeOk('Te paso con el equipo. ##DERIVAR##{"resumen":"x"}'))
    await bot.send('Necesito hablar con una persona')
    assert.equal(resumenes(bot).length, 1)
    assert.equal(bot.karinaNotices().length, 0)
    assert.equal(emailsKarina(bot).length, 0)
    bot.restore()
})

test('R2c. turno vigente: una derivación sigue guardando el resumen y avisando una sola vez', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Te paso con el equipo. ##DERIVAR##{"resumen":"x"}'))
    await bot.send('Necesito hablar con una persona')
    assert.equal(resumenes(bot).length, 1)
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(emailsKarina(bot).length, 1)
    bot.restore()
})
