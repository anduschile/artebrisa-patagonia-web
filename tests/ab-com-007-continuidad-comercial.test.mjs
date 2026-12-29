// AB-COM-007: cierre natural, fechas ordinales en inglés y pregunta de edades garantizada por el servidor. Sin servicios reales; datos ficticios.
import test from 'node:test'
import assert from 'node:assert/strict'
import { detectarCierre, mensajeCierre } from '../supabase/functions/whatsapp-bot/cierre-conversacion.ts'
import { extraerFicha, fechasDelMensaje, pendientesDeFicha, pideEdades, preguntaEdadesFaltantes } from '../supabase/functions/whatsapp-bot/continuidad.ts'
import { auditarTextoComercial } from '../supabase/functions/whatsapp-bot/verificacion-comercial.ts'
import { validarRespuesta } from '../supabase/functions/whatsapp-bot/response-validator.ts'
import { loadBot, claudeOk, makeUnits, ymdFromToday } from './helpers/bot-harness.mjs'

const HOY = '2026-12-28'
const u = content => ({ role: 'user', content }), a = content => ({ role: 'assistant', content })
const DESPEDIDA = 'Thank you for the information. We are still organizing our trip and will contact you later. Please do not create a reservation yet.'
const CON_ALGO = 'Those dates are available for you, but I will not book anything yet.' // activa la guarda sin marcador
const FEB = { checkIn: '2027-02-07', checkOut: '2027-02-13' }
const auditar = t => auditarTextoComercial(t, { unidades: makeUnits(), consultas: [], importesVerificados: [] })
const sinEfectos = b => {
    assert.equal(b.karinaNotices().length, 0); assert.equal(b.sent.resend.length, 0); assert.equal(b.conv().status, 'bot')
    assert.equal(b.db.reservations.length, 0); assert.equal(b.sent.other.length, 0)
}

// ═══ 1. Cierre natural ═══

const CIERRES = [
    [DESPEDIDA, 'en', true], ['Thank you very much, goodbye!', 'en', false], ["Thanks! We'll let you know soon. Have a nice day 😊", 'en', false], ["That's all for now, thank you.", 'en', false], ["Please don't book anything yet.", 'en', true],
    ['Muchas gracias por la información. Todavía estamos organizando el viaje, les escribiremos más adelante. Por favor no hagan una reserva todavía.', 'es', true], ['Gracias, hasta luego!', 'es', false], ['Perfecto, muchas gracias. Lo vamos a conversar y te aviso.', 'es', false],
    ['Vielen Dank für die Informationen. Wir melden uns später.', 'de', false], ['Danke, bitte noch keine Reservierung. Auf Wiedersehen!', 'de', true],
    ['Muito obrigado pelas informações! Entraremos em contato mais tarde. Por favor, não faça a reserva ainda.', 'pt', true], ['Obrigada, até logo!', 'pt', false],
]
test('cierre: reconoce despedidas y la petición de no reservar en los cuatro idiomas, aunque el bot haya preguntado algo', () => {
    for (const [t, idioma, sinReserva] of CIERRES) {
        const c = detectarCierre(t, '¿Quieres que lo revise?')
        assert.ok(c, t); assert.equal(c.sinReserva, sinReserva, t)
        if (t.split(' ').length > 5) assert.equal(c.idioma, idioma, t)
    }
})

test('cierre: un agradecimiento simple sólo cierra si el bot no dejó una pregunta', () => {
    for (const t of ['Thanks!', 'Gracias 🙏', 'Ok, thank you', 'Perfecto, gracias', 'Vielen Dank', 'Obrigado!']) {
        assert.ok(detectarCierre(t, 'Here is the address.'), t)
        assert.equal(detectarCierre(t, 'Shall I check Cabaña 1 for you?'), null, t)
    }
    for (const t of ['ok', 'yes', 'hola', 'Hello!', '👍', 'perfect', '', 'Yes, thank you']) assert.equal(detectarCierre(t, 'Listo.'), null, t)
})

test('cierre: con una consulta, un dato o cualquier resto desconocido no es cierre', () => {
    const colas = ['Is it available?', 'is Cabaña 1 available', 'how much is it', 'Please send me the price', 'please create a reservation', 'we want to book', 'my name is John Test', 'We arrive on February 7th', 'for 5 people', 'what about breakfast', 'cuánto cuesta', 'tienen disponibilidad', 'quiero reservar', 'cancel my reservation', 'and the payment link', 'before Friday', 'zzz']
    for (const [t] of CIERRES) for (const q of colas) for (const x of [`${t} ${q}`, `${q}. ${t}`]) assert.equal(detectarCierre(x), null, x)
    for (const x of ['Thank you, please create a reservation', 'Thanks for the information about availability', 'We will let you know the dates', 'Please do not create a reservation for Cabaña 1, but for Cabaña 2', 'no quiero reservar esa, quiero la otra', 'Thank you, we will contact you tomorrow to pay', 'Do not cancel the reservation yet', 'Thanks. I still need the address', 'Gracias, te confirmo', 'Te confirmo la reserva, gracias', 'Thank you, please confirm', 'Thank you, please book', 'Gracias, resérvala por favor', 'Gracias, por favor hagan una reserva', 'Danke, bitte buchen Sie', 'Obrigado, pode fazer a reserva', 'Thanks, we will take it', 'Bye, see you February 7th', 'We will write to you when we pay', 'Do not make a reservation yet, first tell me the price', 'Gracias pero necesito otra']) assert.equal(detectarCierre(x), null, x)
    assert.ok(detectarCierre('Gracias, te confirmo más tarde'))
})

test('cierre: la respuesta es neutra: pasa la guarda comercial y no promete, reserva ni cotiza', () => {
    for (const i of ['es', 'en', 'de', 'pt']) for (const r of [true, false]) {
        const t = mensajeCierre(i, r)
        assert.deepEqual(auditar(t), { ok: true, motivos: [] }, t)
        assert.equal(validarRespuesta(t, { etapa: 'final', textosHuesped: ['hola'] }).ok, true)
        assert.doesNotMatch(t, /\d|\?|##|\$|equipo|team/i)
    }
})

for (const [t, idioma, sinReserva] of CIERRES) test(`integración: cierre sin modelo, derivación, alerta ni reserva (${t.slice(0, 45)})`, async () => {
    const b = await loadBot()
    try {
        b.claude.queue.push(claudeOk({ es: 'Son tres opciones.', en: 'Those are our options.', de: 'Das sind unsere Optionen.', pt: 'Essas são as opções.' }[idioma]))
        await b.send({ es: 'Hola, gracias, quisiera información de las cabañas', en: 'Hello, could you please tell me about your cabins', de: 'Hallo, ich möchte bitte Informationen', pt: 'Olá, gostaria de informações, por favor' }[idioma])
        const antes = b.claude.calls.length
        await b.send(t)
        assert.equal(b.claude.calls.length, antes, 'no llama al modelo')
        assert.equal(b.guestMessages().at(-1), mensajeCierre(idioma, sinReserva))
        sinEfectos(b)
    } finally { b.restore() }
})

test('integración: despedida + consulta → flujo normal y guarda íntegra', async () => {
    for (const t of [`${DESPEDIDA} By the way, is Cabaña 1 available?`, 'Thank you! How much is Cabaña 1?']) {
        const b = await loadBot()
        try {
            b.claude.queue.push(claudeOk('Yes, Cabaña 1 is available for those dates.'), claudeOk('Yes, Cabaña 1 is available for those dates.'))
            await b.send(t)
            assert.equal(b.claude.calls.length, 2, 'primera + corrección')
            assert.ok(b.logs.some(l => l.includes('correccion=REINCIDENTE')))
            assert.doesNotMatch(b.guestMessages().join('\n'), /Cabaña 1 is available/)
            assert.equal(b.conv().status, 'human'); assert.equal(b.karinaNotices().length, 1)
        } finally { b.restore() }
    }
})

test('integración: una consulta sin responder seguida de «Thanks!» no se cierra', async () => {
    const b = await loadBot()
    try {
        b.db.messages.push({ id: 'x1', conversation_id: 'conv1', role: 'user', content: 'Is Cabaña 1 available in February?', created_at: new Date(Date.now() - 60000).toISOString() })
        b.claude.queue.push(claudeOk('For which dates in February would you like to stay?'))
        await b.send('Thank you, bye!')
        assert.equal(b.claude.calls.length, 1)
        assert.match(b.guestMessages().at(-1), /For which dates/)
    } finally { b.restore() }
})

test('integración: un agradecimiento breve conserva el idioma de la conversación', async () => {
    const b = await loadBot()
    try {
        b.claude.queue.push(claudeOk('We are in Puerto Natales.'), claudeOk('Yes, there is parking.'))
        await b.send('Hello, could you please tell me where you are?'); await b.send('Could you please tell me if there is parking?')
        await b.send('Gracias!')
        assert.equal(b.guestMessages().at(-1), mensajeCierre('en', false))
    } finally { b.restore() }
})

test('integración: si un operador tomó la conversación, el cierre no se envía', async () => {
    const b = await loadBot()
    try {
        b.db.hooks.onStatusRead = n => { if (n >= 2) b.db.conversations[0].status = 'human' }
        await b.send(DESPEDIDA)
        assert.equal(b.guestMessages().length, 0)
    } finally { b.restore() }
})

// ═══ 2. Fechas ordinales en inglés ═══

test('fechas: variantes ordinales habituales', () => {
    for (const t of ['February 7th to February 13th', 'from February 7th to February 13th', 'from February 7th to 13th', 'February 7th to the 13th', 'from the 7th to the 13th of February', '7th to 13th February', '7th - 13th of February', 'February 7th - 13th', 'February 7th–February 13th', 'Feb 7th through Feb 13th', 'Feb. 7th until Feb. 13th',
        'between February 7th and February 13th', 'between February 7th and 13th', 'between the 7th and the 13th of February', '7th of February to 13th of February', 'February 7th, 2027 to February 13th, 2027', 'February 7th to February 13th, 2027', '7th February 2027 to 13th February 2027', 'February the 7th to February the 13th'])
        assert.deepEqual({ ...fechasDelMensaje(`We are coming ${t}.`, HOY) }, { ...FEB, noches: 6, origen: 'explicito', ambiguas: false }, t)
    for (const [t, i, o] of [['March 1st to March 3rd', '2027-03-01', '2027-03-03'], ['January 2nd to January 22nd', '2027-01-02', '2027-01-22'], ['December 30th to January 2nd', '2026-12-30', '2027-01-02'], ['February 27th to March 1st', '2027-02-27', '2027-03-01']]) {
        const f = fechasDelMensaje(t, HOY); assert.deepEqual([f.checkIn, f.checkOut], [i, o], t)
    }
    assert.equal(fechasDelMensaje('arriving February 7th', HOY).checkIn, '2027-02-07')
})

test('fechas: se conservan los controles de ambigüedad y coherencia', () => {
    for (const t of ['February 7th to 13th or March 7th to 13th', 'February 7th or February 13th', 'February 7th, 2026 to February 13th, 2026', 'February 7th, 2028 to February 13th, 2028']) assert.equal(fechasDelMensaje(t, HOY).ambiguas, true, t)
    for (const t of ['our 5th night', 'the 2nd cabin', 'my 7th trip']) assert.equal(fechasDelMensaje(t, HOY), null, t)
    // con ordinal o sin él, el resultado es el mismo
    for (const t of ['February 7X to February 13X', 'February 30X to March 2X', 'February 13X to February 7X', '7X to 13X February', 'February 7X', 'between February 7X and March 2X']) assert.deepEqual(fechasDelMensaje(t.replace(/X/g, 'th'), HOY), fechasDelMensaje(t.replace(/X/g, ''), HOY), t)
})

// ═══ 3. Edades: el servidor garantiza la pregunta ═══

const EDADES_OK = 'How old are the children?'
test('edades: detecta cuándo el texto del bot realmente las pide', () => {
    for (const t of [EDADES_OK, 'Could you tell me how old the three children are?', "What are the children's ages?", 'Please let me know the ages of the kids.', 'Could you confirm the exact age of the youngest?', '¿Qué edades tienen los niños?', '¿Cuántos años tienen?', 'Por favor, indícame la edad de cada niño.', 'Wie alt sind die Kinder?', 'Bitte nennen Sie mir das Alter der Kinder.', 'Quantos anos têm as crianças?', 'Qual é a idade de cada criança?']) assert.equal(pideEdades(t), true, t)
    for (const t of ['Thanks for confirming the ages!', 'Children over 2 years old need their own bed.', 'Whether the youngest is 6 or a bit older, all are over 2 years old. Would you like me to check?', 'Gracias por confirmar las edades.', '¿Te gustaría que revise Cabaña 1?', 'Perfect! 3 children aged 11, 9 and 7.']) assert.equal(pideEdades(t), false, t)
    for (const i of ['es', 'en', 'de', 'pt']) for (const n of [undefined, 1, 3]) {
        const t = preguntaEdadesFaltantes({ idioma: i, ninos: n, edadesAmbiguas: true }, 'Hola.', i)
        assert.equal(pideEdades(t), true, t); assert.deepEqual(auditar(t).motivos, [], t)
    }
})

test('edades: corresponde preguntar sólo si faltan o son ambiguas y no se pidieron ya', () => {
    const q = (ms, texto = 'Sure.') => preguntaEdadesFaltantes(extraerFicha(ms.map(x => x), HOY), texto, 'en')
    assert.ok(q([u('2 adults and 3 children')])); assert.ok(q([u('2 adults and 3 children, ages 11, 9 and at least 6')])); assert.ok(q([u('2 adults and 3 children, ages 11 and 9')]))
    assert.ok(q([u('We travel with children aged 5-6')]), 'sin número de niños')
    assert.equal(q([u('2 adults and 3 children, ages 11, 9 and 7')]), null); assert.equal(q([u('2 adults')]), null); assert.equal(q([u('2 adults and 0 children')]), null); assert.equal(q([u('Hello')]), null)
    assert.equal(q([u('2 adults and 3 children')], EDADES_OK), null, 'el modelo ya la hizo')
    assert.equal(q([u('2 adults and 3 children'), a(EDADES_OK), u('Do you have parking?')]), null, 'no se insiste en cada turno')
    assert.ok(q([u('2 adults and 3 children'), a(EDADES_OK), u('11, 9 and at least 6')]), 'respuesta ambigua: se vuelve a pedir')
    assert.ok(q([u('2 adults and 1 child'), a(EDADES_OK), u('Sorry, 2 adults and 3 children')]), 'cambió el número de niños')
    const f = extraerFicha([u('2 adults and 3 children, ages 11, 9 and 7'), u('What ages do you accept?')], HOY)
    assert.deepEqual(f.edades, [11, 9, 7], 'una pregunta sin números no borra las edades conocidas')
    for (const t of ['Sorry, I made a mistake. The children are actually 11, 9 and 7 years old.', 'As I said, they are 11, 9 and 7', 'Perdón, me equivoqué. Los niños tienen 11, 9 y 7 años', 'Ich habe mich geirrt, die Kinder sind 11, 9 und 7 Jahre alt', 'Desculpe, me enganei. As crianças têm 11, 9 e 7 anos'])
        assert.equal(q([u('2 adults and 3 children, ages 10, 8 and 6'), u(t)]), null, t)
    for (const t of ['Sorry, I made a mistake. The children are at least 11, 9 and 7 years old.', 'As I said, about 11, 9 and 7', 'Me equivoqué, tienen 11, 9 y casi 7 años', 'I made a mistake, not 11, 9 and 7'])
        assert.ok(q([u('2 adults and 3 children, ages 10, 8 and 6'), u(t)]), t)
})

for (const [saludo, ambigua, valida, re, ok] of [
    ['Hello, we are 2 adults and 3 children', "Actually, the children's ages are 11, 9 and at least 6 years old.", '11, 9 and 7', /exactly how old each of the 3 children/, 'Thanks for the details!'],
    ['Hola, somos 2 adultos y 3 niños', 'Los niños tienen 11, 9 y al menos 6 años', '11, 9 y 7', /edad exacta tiene cada uno de los 3 niños/, '¡Gracias por los datos!'],
    ['Hallo, wir sind 2 Erwachsene und 3 Kinder', 'Die Kinder sind 11, 9 und mindestens 6 Jahre alt, danke', '11, 9 und 7', /Wie alt ist jedes der 3 Kinder/, 'Danke für die Angaben!'],
    ['Olá, somos 2 adultos e 3 crianças', 'As crianças têm 11, 9 e pelo menos 6 anos, obrigado', '11, 9 e 7', /idade exata de cada uma das 3 crianças/, 'Obrigado pelos dados!'],
]) test(`integración: si el modelo omite la pregunta, la agrega el servidor (${saludo.slice(0, 5)})`, async () => {
    const b = await loadBot()
    try {
        b.claude.queue.push(claudeOk(ok), claudeOk(ok), claudeOk(ok))
        await b.send(saludo); assert.match(b.guestMessages().at(-1), re)
        await b.send(ambigua); assert.match(b.guestMessages().at(-1), re)
        await b.send(valida); assert.doesNotMatch(b.guestMessages().at(-1), re)
        assert.match(b.claude.calls[2].body.system, /edades de los niños: 11, 9, 7/)
        sinEfectos(b)
    } finally { b.restore() }
})

test('integración: si el modelo ya pregunta, no se duplica; si el turno deriva, no se agrega y Karina lo ve pendiente', async () => {
    const b = await loadBot()
    try {
        b.claude.queue.push(claudeOk(EDADES_OK), claudeOk('I will ask the team. ##DERIVAR##{"resumen":"Please assist","tipo":"solicitud_modelo"}'))
        await b.send('Hello, we are 2 adults and 3 children')
        assert.equal(b.guestMessages().at(-1), EDADES_OK)
        await b.send('They are 11, 9 and at least 6 years old, I need to speak with a person')
        assert.doesNotMatch(b.guestMessages().at(-1), /exactly how old/)
        assert.match(b.db.messages.find(x => x.role === 'system').content, /edades no informadas[\s\S]*PENDIENTE[\s\S]*edades de los niños/)
    } finally { b.restore() }
})

test('integración: si el servidor ya pide un dato previo, las edades se preguntan en el turno siguiente', async () => {
    const b = await loadBot()
    try {
        b.claude.queue.push(claudeOk('##VERIFICAR_DISPONIBILIDAD##{"unit_code":"CAB2","check_in":"2027-02-07","check_out":"2027-02-13","personas":2,"adultos":1,"ninos":2}'), claudeOk('¡Gracias por el dato!'))
        await b.send('Hola, somos 1 adulto y 2 niños')
        assert.doesNotMatch(b.guestMessages().at(-1), /edad/)
        await b.send('Somos 3 en total, 1 adulto y 2 niños, gracias')
        assert.match(b.guestMessages().at(-1), /edad exacta tiene cada uno de los 2 niños/)
    } finally { b.restore() }
})

test('integración: un texto que no deja espacio en WhatsApp lleva la pregunta en un mensaje aparte', async () => {
    const b = await loadBot()
    try {
        const largo = Array.from({ length: 24 }, (_, i) => `Our place number ${i + 1} in town has a warm living area and a garden.`).join(' ')
        assert.ok(largo.length > 1400 && largo.length < 1600)
        b.claude.queue.push(claudeOk(largo))
        await b.send('Hello, we are 2 adults and 3 children')
        const g = b.guestMessages()
        assert.equal(g.length, 2); assert.equal(g[0], largo); assert.match(g[1], /exactly how old/)
        assert.equal(b.db.messages.filter(x => x.role === 'assistant').length, 2)
    } finally { b.restore() }
})

// ═══ 4. Conversación del 28/12/2026 y guarda comercial ═══

test('reproducción de la conversación de validación del 28/12/2026', async () => {
    const b = await loadBot()
    try {
        const turno = async (texto, ...respuestas) => { b.claude.queue.push(...respuestas.map(r => claudeOk(r))); await b.send(texto); return b.guestMessages().at(-1) }
        const system = () => b.claude.calls.at(-1).body.system
        await turno('Hi! We are planning a family trip to Puerto Natales from February 7th to February 13th. We are two adults and three children. Do you have any accommodation available?', 'Welcome! How old are the three children?')
        const y = extraerFicha([u('from February 7th to February 13th')], new Date().toISOString().slice(0, 10))
        assert.match(system(), new RegExp(`entrada ${y.checkIn}, salida ${y.checkOut} \\(6 noches\\)`))
        assert.match(system(), /2 adultos \+ 3 niños = 5/); assert.doesNotMatch(system(), /pregunta ÚNICAMENTE[^\n]*fecha/)
        await turno('Our children are 10, 8 and 6 years old.', 'Thanks! You are 5 people.')
        assert.match(system(), /edades de los niños: 10, 8, 6/)
        await turno("Sorry, I made a mistake. The children are actually 11, 9 and 7 years old.", 'Got it, thank you.')
        assert.match(system(), /edades de los niños: 11, 9, 7/)
        const amb = await turno("Actually, the children's ages are 11, 9 and at least 6 years old.", 'Thanks for the clarification! Whether the youngest is 6 or a bit older, all three children are over 2 years old. Would you like me to check a family cabin?')
        assert.match(amb, /exactly how old each of the 3 children is/)
        assert.doesNotMatch(system(), /edades de los niños: \d/)
        const n = b.claude.calls.length
        const fin = await turno(DESPEDIDA)
        assert.equal(fin, mensajeCierre('en', true)); assert.equal(b.claude.calls.length, n)
        assert.equal(b.logs.some(l => l.includes('REINCIDENTE')), false)
        sinEfectos(b)
        // el contexto sigue disponible si retoma
        await turno('Hello! They are 11, 9 and 7. Do you have parking?', 'Yes, there is parking.')
        assert.match(system(), /edades de los niños: 11, 9, 7/); assert.match(system(), new RegExp(`entrada ${y.checkIn}`))
    } finally { b.restore() }
})

test('guarda comercial intacta: afirmación no verificada → corrección; reincidencia → no se envía y se deriva', async () => {
    const b = await loadBot()
    try {
        assert.deepEqual(auditar(CON_ALGO).motivos, ['afirmacion_sin_verificar'])
        b.claude.queue.push(claudeOk(CON_ALGO), claudeOk('Which dates would you like?'))
        await b.send('Hello, do you have a cabin?')
        assert.equal(b.guestMessages().at(-1), 'Which dates would you like?'); assert.ok(b.logs.some(l => l.includes('correccion=CORREGIDA')))
        b.claude.queue.push(claudeOk(CON_ALGO), claudeOk(CON_ALGO))
        await b.send('And for those dates?')
        assert.ok(b.logs.some(l => l.includes('correccion=REINCIDENTE'))); assert.equal(b.conv().status, 'human'); assert.equal(b.karinaNotices().length, 1)
        assert.equal(b.guestMessages().some(t => t.includes('available for you')), false)
    } finally { b.restore() }
})

test('textos largos u hostiles: el análisis no se degrada', () => {
    for (const t of ['thank you '.repeat(60), 'will contact you later '.repeat(26), 'gracias por la '.repeat(40), 'please do not '.repeat(45), ' '.repeat(600), 'february 7th '.repeat(300), 'between february '.repeat(230), 'the '.repeat(1000)]) {
        const t0 = performance.now(); detectarCierre(t); fechasDelMensaje(t, HOY); pideEdades(t); extraerFicha([u(t)], HOY)
        assert.ok(performance.now() - t0 < 500, t.slice(0, 20))
    }
})

// ── B007-01: negativa expresa a reservar, con marcador de reserva erróneo del modelo ──
const { pideNoReservar } = await import('../supabase/functions/whatsapp-bot/cierre-conversacion.ts')

test('B007-01: reconoce negativas en 4 idiomas y no confunde aceptaciones ni consultas', () => {
    for (const s of [
        'Please do not create a reservation yet.', 'Please do not create a reservation yet, but can you tell me the price for Cabaña 1?',
        'Thank you for explaining everything. Please do not create a reservation yet.', "Don't book it, how much is it?", 'No booking yet please', 'Not yet. What is the price?',
        'No reserves todavía, ¿cuánto sale?', 'Todavía no quiero reservar', 'Por favor no hagan la reserva', 'Aún no', 'Bitte noch nicht buchen', 'Keine Buchung bitte', 'Por favor, ainda não faça a reserva',
    ]) assert.equal(pideNoReservar(s), true, s)
    for (const s of [
        'Yes, please book it', "Don't hesitate to book it", 'No problem, book it', 'No, reserva nomás', 'Sí, haz la reserva', 'No puedo reservar en la web, ¿lo haces tú?',
        'No sé las edades todavía', 'Ja, bitte buchen', 'Sim, pode reservar', 'We have no pets, please go ahead',
    ]) assert.equal(pideNoReservar(s), false, s)
})

async function conMarcadorErroneo(mensaje, respuestas) {
    const b = await loadBot()
    const ci = ymdFromToday(41), co = ymdFromToday(47)
    b.db.messages.push({ id: 'p1', conversation_id: 'conv1', role: 'user', content: `Hello, my name is Ana Prueba. Cabaña 1, ${ci} to ${co}, 2 adults and 3 children aged 11, 9 and 7.`, created_at: new Date(Date.now() - 60000).toISOString() })
    b.db.messages.push({ id: 'p2', conversation_id: 'conv1', role: 'assistant', content: 'Would you like me to make the booking?', created_at: new Date(Date.now() - 30000).toISOString() })
    const marcador = '##RESERVA_LISTA##' + JSON.stringify({ nombre: 'Ana Prueba', check_in: ci, check_out: co, personas: 5, unidad_codigo: 'CAB1' })
    b.claude.queue.push(claudeOk('Your booking is confirmed. ' + marcador), ...respuestas.map(claudeOk))
    await b.send(mensaje)
    return b
}
const pagos = b => b.sent.other.filter(x => x.includes('create-payment')).length

for (const mensaje of [
    'Please do not create a reservation yet, but can you tell me the price for Cabaña 1?',
    'Thank you for explaining everything. Please do not create a reservation yet.',
    "Please don't book it yet. Do you have parking?",
]) {
    test(`B007-01: sin solicitud, enlace ni aviso — ${mensaje}`, async () => {
        const b = await conMarcadorErroneo(mensaje, ['Here is the price for Cabaña 1.'])
        try {
            assert.equal(b.db.reservations.length, 0)
            assert.equal(pagos(b), 0)
            assert.equal(b.karinaNotices().length, 0)
            assert.equal(b.conv().status, 'bot')
            const texto = b.guestMessages().join('\n')
            assert.match(texto, /won't create any reservation/)
            assert.doesNotMatch(texto, /RESERVA_LISTA|confirmed|confirmada|payment link|pago/i)
        } finally { b.restore() }
    })
}

test('B007-01: la confirmación expresa sigue creando la solicitud y el enlace', async () => {
    const b = await conMarcadorErroneo('Yes, please book it', [])
    try {
        // R4: una orden directa produce la propuesta; el efecto llega con el sí a ella.
        assert.equal(b.db.reservations.length, 0)
        assert.match(b.guestMessages().at(-1), /This is the proposal/)
        b.claude.queue.push(claudeOk('Great!'))
        await b.send('Yes, I confirm')
        assert.equal(b.db.reservations.length, 1)
        assert.equal(pagos(b), 1)
    } finally { b.restore() }
})
