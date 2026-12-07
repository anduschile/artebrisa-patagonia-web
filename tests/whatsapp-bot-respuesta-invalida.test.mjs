// Lote 6.1/6.2 — el bot nunca envía una respuesta degenerada: validación, un único reintento, respaldo localizado y derivación única.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'
import { textoRespaldo } from '../supabase/functions/whatsapp-bot/response-validator.ts'

const IN = ymdFromToday(30), OUT = ymdFromToday(33)
const marker = (name, obj) => `##${name}##${JSON.stringify(obj)}`
const emailsKarina = bot => bot.sent.resend.filter(r => r.subject === 'Chat requiere atención humana')
const GRIEGO = 'ΒΏ'
const conTruncado = (text) => ({ status: 200, body: { content: [{ type: 'text', text }], stop_reason: 'max_tokens' } })

function derivadoUnaVez(bot) {
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1, 'un solo aviso por WhatsApp a Karina')
    assert.equal(emailsKarina(bot).length, 1, 'un solo correo a Karina')
}

test('incidente 6/dic: «ΒΏ» → un reintento controlado recupera la respuesta; el huésped no ve el texto degenerado', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), claudeOk('¡Hola! ¿Para qué fechas te gustaría reservar?'))
    await bot.send('Hola, quiero reservar')
    assert.deepEqual(bot.guestMessages(), ['¡Hola! ¿Para qué fechas te gustaría reservar?'])
    assert.equal(bot.claude.calls.length, 2, 'exactamente una llamada adicional')
    assert.match(bot.claude.calls[1].body.system, /salió vacía, ilegible o cortada/)
    assert.ok(bot.claude.calls[1].signal, 'el reintento lleva timeout')
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.karinaNotices().length, 0)
    assert.equal(bot.joseAlerts().length, 0)
    bot.restore()
})

test('el reintento NO cambia el cuerpo de la primera llamada (solo el system, con la nota)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), claudeOk('Hola 😊'))
    await bot.send('Hola')
    const [a, b] = bot.claude.calls.map(c => c.body)
    assert.deepEqual({ ...b, system: a.system }, a)
    assert.ok(b.system.startsWith(a.system))
    bot.restore()
})

test('falla del reintento (también degenerado): respaldo localizado, derivación única, ninguna acción repetida', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), claudeOk(GRIEGO))
    await bot.send('Hola, quiero reservar')
    assert.deepEqual(bot.guestMessages(), [textoRespaldo('es')])
    assert.equal(bot.claude.calls.length, 2, 'nunca un tercer intento')
    derivadoUnaVez(bot)
    assert.equal(bot.joseAlerts().length, 1)
    assert.equal(bot.db.reservations.length, 0)
    assert.equal(bot.sent.other.length, 0)
    assert.match(bot.karinaNotices()[0].params.get('ContentVariables'), /códigos: ALFABETO_AJENO/)
    // El mensaje guardado en la base es el de respaldo, no el degenerado
    assert.equal(bot.db.messages.filter(m => m.role === 'assistant').map(m => m.content).join('|'), textoRespaldo('es'))
    bot.restore()
})

test('respaldo en el idioma del huésped (en / de / pt)', async () => {
    for (const [msg, idioma] of [['Hello, do you have availability for 2 nights?', 'en'], ['Hallo, haben Sie ein Zimmer frei? Danke', 'de'], ['Olá, gostaria de reservar um quarto, obrigado', 'pt']]) {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(''), claudeOk('\uFFFD\uFFFD'))
        await bot.send(msg)
        assert.deepEqual(bot.guestMessages(), [textoRespaldo(idioma)], idioma)
        derivadoUnaVez(bot)
        bot.restore()
    }
})

test('respuestas vacías o corruptas se tratan igual', async () => {
    for (const mala of ['', '   ', '¿', 'Hola \uFFFD', 'Reserva Ã¡', 'ja ja ja ja ja ja ja ja ja', 'Tenemos disponibilidad, ']) {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(mala), claudeOk('Con gusto te ayudo 😊'))
        await bot.send('Hola')
        assert.deepEqual(bot.guestMessages(), ['Con gusto te ayudo 😊'], JSON.stringify(mala))
        bot.restore()
    }
})

test('respuesta truncada por max_tokens se reintenta', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(conTruncado('Tenemos disponibilidad y el precio es'), claudeOk('Claro, cuéntame qué fechas te interesan 😊'))
    await bot.send('Hola')
    assert.deepEqual(bot.guestMessages(), ['Claro, cuéntame qué fechas te interesan 😊']) // Lote 6.4B: «Tenemos libre esas fechas» sería una afirmación sin verificar y ya no pasa
    bot.restore()
})

test('respuestas breves y válidas: ninguna llamada extra', async () => {
    for (const ok of ['Sí', 'Ok 😊', '👍', 'No', 'Listo ✅']) {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(ok))
        await bot.send('Hola')
        assert.deepEqual(bot.guestMessages(), [ok])
        assert.equal(bot.claude.calls.length, 1)
        bot.restore()
    }
})

test('idiomas válidos (es/en/de/pt) y alfabetos no latinos coherentes con el huésped pasan sin reintento', async () => {
    const casos = [
        ['Hola', '¡Hola! Con gusto te ayudo con tu reserva 😊'],
        ['Hello', 'Hello! Happy to help with your booking.'],
        ['Hallo', 'Hallo! Gerne helfe ich Ihnen bei der Buchung. Größe: 6 Personen.'],
        ['Olá', 'Olá! Será um prazer ajudar com a sua reserva.'],
        ['Здравствуйте, хочу забронировать', 'Здравствуйте! С радостью помогу с бронированием.'],
        ['你好，我想预订', '你好！很高兴为您预订。'],
    ]
    for (const [msg, resp] of casos) {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(resp))
        await bot.send(msg)
        assert.deepEqual(bot.guestMessages(), [resp])
        assert.equal(bot.claude.calls.length, 1)
        bot.restore()
    }
})

test('marcador válido antes del procesamiento: se ejecuta normal, sin reintento', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })))
    await bot.send('Cuánto cuesta la cabaña 1')
    // Lote 6.4C: el resultado lo redacta el servidor; una sola llamada al modelo
    assert.equal(bot.guestMessages().length, 1)
    assert.match(bot.guestMessages()[0], /valor total es \$150\.000/)
    assert.equal(bot.claude.calls.length, 1)
    bot.restore()
})

test('marcador prohibido después: un marcador sin JSON en una llamada correctiva nunca llega al huésped (Guard 12b + derivación única)', async () => {
    const bot = await loadBot()
    // Lote 6.4C: COTIZAR ya no tiene segunda llamada; la fuga se reproduce en la llamada correctiva del guardián de promesas
    bot.claude.queue.push(claudeOk('Déjame verificar eso un momento'), claudeOk('Son $150.000 ##COTIZAR##'))
    await bot.send('Cuánto cuesta la cabaña 1')
    const msgs = bot.guestMessages()
    assert.equal(msgs.length, 1)
    assert.doesNotMatch(msgs[0], /##/)
    assert.equal(bot.claude.calls.length, 2, 'sin tercera llamada')
    derivadoUnaVez(bot)
    bot.restore()
})

test('COTIZAR con una respuesta degenerada («ΒΏ») en cola: el servidor responde con el precio verificado, sin llamar de nuevo al modelo', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })), claudeOk(GRIEGO))
    await bot.send('Cuánto cuesta la cabaña 1')
    assert.equal(bot.guestMessages().length, 1)
    assert.doesNotMatch(bot.guestMessages()[0], /ΒΏ/)
    assert.match(bot.guestMessages()[0], /\$/)
    assert.equal(bot.claude.calls.length, 1) // Lote 6.4C: ya no hay segunda llamada que pudiera degenerar
    bot.restore()
})

test('texto final inválido tras procesar marcadores («¿##DERIVAR##» deja «¿»): respaldo y derivación única', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('¿##DERIVAR##'))
    await bot.send('Quiero hablar con alguien')
    assert.deepEqual(bot.guestMessages(), [textoRespaldo('es')])
    assert.equal(bot.claude.calls.length, 1)
    derivadoUnaVez(bot)
    bot.restore()
})

test('timeout del reintento → respaldo y derivación única', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), { throw: Object.assign(new Error('aborted'), { name: 'AbortError' }) })
    await bot.send('Hola')
    assert.deepEqual(bot.guestMessages(), [textoRespaldo('es')])
    assert.equal(bot.claude.calls.length, 2)
    derivadoUnaVez(bot)
    assert.match(bot.karinaNotices()[0].params.get('ContentVariables'), /REINTENTO_TIMEOUT/)
    bot.restore()
})

test('error HTTP del reintento → respaldo, sin reintentos en cadena', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), { status: 529, text: 'overloaded' })
    await bot.send('Hola')
    assert.deepEqual(bot.guestMessages(), [textoRespaldo('es')])
    assert.equal(bot.claude.calls.length, 2)
    derivadoUnaVez(bot)
    bot.restore()
})

test('presupuesto acumulado agotado: no se intenta el reintento y se deriva', async () => {
    const bot = await loadBot()
    const realNow = Date.now
    let offset = 0
    Date.now = () => realNow() + offset
    try {
        bot.claude.queue.push(async () => { offset += 36000; return claudeOk(GRIEGO) })
        await bot.send('Hola')
    } finally { Date.now = realNow }
    assert.equal(bot.claude.calls.length, 1, 'sin llamada de reintento')
    assert.deepEqual(bot.guestMessages(), [textoRespaldo('es')])
    derivadoUnaVez(bot)
    assert.match(bot.karinaNotices()[0].params.get('ContentVariables'), /PRESUPUESTO_AGOTADO/)
    bot.restore()
})

test('intervención humana ANTES del reintento: no se reintenta, no se responde, no se notifica', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(async () => { bot.conv().status = 'human'; return claudeOk(GRIEGO) })
    await bot.send('Hola')
    assert.equal(bot.claude.calls.length, 1)
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(bot.karinaNotices().length, 0)
    assert.equal(emailsKarina(bot).length, 0)
    bot.restore()
})

test('intervención humana DURANTE el reintento: se descarta la respuesta recuperada', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), async () => { bot.conv().status = 'human'; return claudeOk('Hola, ¿en qué te ayudo?') })
    await bot.send('Hola')
    assert.equal(bot.claude.calls.length, 2)
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
})

test('conversación cerrada durante el turno: no se responde', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), async () => { bot.conv().status = 'closed'; return claudeOk('Hola') })
    await bot.send('Hola')
    assert.deepEqual(bot.guestMessages(), [])
    bot.restore()
})

test('mensajes sucesivos: tras la derivación el segundo mensaje no recibe respuesta ni más avisos', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), claudeOk(GRIEGO))
    await bot.send('Hola, quiero reservar')
    await bot.send('¿Hay alguien?')
    assert.equal(bot.guestMessages().length, 1)
    assert.equal(bot.claude.calls.length, 2)
    derivadoUnaVez(bot)
    bot.restore()
})

test('mensajes sucesivos con recuperación: cada turno recupera por separado, sin acumular estado', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), claudeOk('Respuesta 1 😊'), claudeOk(''), claudeOk('Respuesta 2 😊'))
    await bot.send('Hola')
    await bot.send('¿Y para el fin de semana?')
    assert.deepEqual(bot.guestMessages(), ['Respuesta 1 😊', 'Respuesta 2 😊'])
    assert.equal(bot.claude.calls.length, 4)
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
})

test('el reintento ocurre antes de cualquier acción: un marcador del reintento se ejecuta una sola vez', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), claudeOk(marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })))
    await bot.send('Cuánto cuesta')
    assert.equal(bot.claude.calls.length, 2) // respuesta inválida + reintento con marcador; el resultado lo redacta el servidor (Lote 6.4C)
    assert.equal(bot.guestMessages().length, 1)
    assert.match(bot.guestMessages()[0], /valor total es \$150\.000/)
    assert.equal(bot.karinaNotices().length, 0)
    assert.equal(bot.db.reservations.length, 0)
    bot.restore()
})

test('registro del incidente: solo códigos estructurados, sin teléfono ni texto', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), claudeOk(GRIEGO))
    await bot.send('Hola, quiero reservar')
    const lineas = bot.logs.filter(l => l.includes('respuesta_invalida'))
    assert.ok(lineas.length >= 2)
    assert.ok(lineas.some(l => /etapa=inicial codigos=ALFABETO_AJENO/.test(l)))
    for (const l of lineas) {
        assert.doesNotMatch(l, /\+56|56911111111|Hola, quiero|ΒΏ/)
    }
    bot.restore()
})

for (const interruptor of ['false', 'true', undefined]) {
    test(`con ALTERNATIVAS_ENABLED=${interruptor}: la recuperación funciona igual y el interruptor sigue mandando`, async () => {
        const bot = await loadBot(interruptor === undefined ? {} : { ALTERNATIVAS_ENABLED: interruptor })
        bot.db.reservations.push({ unit_id: 'u1', check_in: IN, check_out: OUT, status: 'confirmed', created_at: new Date().toISOString(), notes: null })
        bot.claude.queue.push(claudeOk(GRIEGO), claudeOk(marker('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 4, idioma: 'es' })), claudeOk('Esa cabaña no está disponible en esas fechas.'))
        await bot.send('¿Está libre la cabaña 1?')
        const msgs = bot.guestMessages()
        assert.equal(msgs.length, 1)
        assert.doesNotMatch(msgs[0], /ΒΏ|##/)
        assert.equal(bot.conv().status, 'bot')
        assert.equal(bot.karinaNotices().length, 0)
        // Con el interruptor encendido (o ausente) hay alternativas determinísticas (sin 3.ª llamada); apagado, la 2.ª llamada redacta.
        assert.equal(bot.claude.calls.length, 2) // Lote 6.4B: el resultado negativo lo redacta siempre el servidor (con el interruptor apagado, sin alternativas)
        bot.restore()
    })
}
