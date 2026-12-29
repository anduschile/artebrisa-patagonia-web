// AB-COM-008 — el huésped recibe el WhatsApp de Karina cuando el bot lo deriva. Números ficticios.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, claudeErr, ymdFromToday } from './helpers/bot-harness.mjs'
import { numeroContactoPasajeros, bloqueContacto, LIMITE_WHATSAPP } from '../supabase/functions/whatsapp-bot/contacto-karina.ts'

const NUM = '+56 9 3333 4444'
const ENLACE = 'https://wa.me/56933334444'
const ENV = { KARINA_CONTACTO_PASAJEROS: NUM }
const IN = ymdFromToday(30), OUT = ymdFromToday(33)

const CASOS = [
    ['es', 'Hola, tengo un problema con mi reserva y necesito ayuda por favor', 'Entiendo, lo reviso con el equipo.', /derivada a Karina, encargada de reservas/],
    ['en', 'Hello, I have a problem with my booking and I need help please', 'I understand, we will check it.', /passed on to Karina, who is in charge of reservations/],
    ['de', 'Hallo, ich habe ein Problem mit meiner Buchung und brauche bitte Hilfe', 'Ich verstehe, wir prüfen das.', /an Karina weitergeleitet/],
    ['pt', 'Olá, tenho um problema com a minha reserva e preciso de ajuda por favor', 'Entendo, vamos verificar.', /encaminhada para Karina, responsável pelas reservas/],
]

const derivar = texto => claudeOk(`${texto} ##DERIVAR##{"resumen":"consulta especial"}`)
const correos = bot => bot.sent.resend.filter(r => r.to?.[0] === 'reservasartebrisa@gmail.com')

for (const [idioma, entrada, respuesta, esperado] of CASOS) {
    test(`${idioma}: ##DERIVAR## entrega rol, número y enlace en un solo mensaje, con las notificaciones de siempre`, async () => {
        const bot = await loadBot(ENV)
        bot.claude.queue.push(derivar(respuesta))
        await bot.send(entrada)
        const msgs = bot.guestMessages()
        assert.equal(msgs.length, 1)
        assert.match(msgs[0], esperado)
        assert.ok(msgs[0].startsWith(respuesta), 'se conserva la respuesta')
        assert.ok(msgs[0].includes(NUM) && msgs[0].includes(ENLACE))
        assert.equal(msgs[0].split(ENLACE).length, 2, 'enlace una sola vez')
        assert.equal(bot.conv().status, 'human')
        assert.equal(bot.karinaNotices().length, 1, 'WhatsApp interno al número de siempre')
        assert.equal(correos(bot).length, 1)
        assert.ok(bot.db.messages.some(m => m.role === 'assistant' && m.content === msgs[0]), 'el panel guarda lo enviado')
        assert.ok(!bot.logs.join('\n').includes('56933334444'), 'el número no va a los logs')
        bot.restore()
    })

    test(`${idioma}: falla de la API de Claude entrega el contacto en el idioma`, async () => {
        const bot = await loadBot(ENV)
        bot.claude.queue.push(claudeErr(400, '{"type":"error","error":{"type":"invalid_request_error","message":"x"}}'))
        await bot.send(entrada)
        const msgs = bot.guestMessages()
        assert.equal(msgs.length, 1)
        assert.match(msgs[0], esperado)
        assert.ok(msgs[0].includes(ENLACE))
        assert.equal(bot.karinaNotices().length, 1)
        bot.restore()
    })
}

test('##DERIVAR## sin texto: el aviso fijo sale en el idioma del huésped', async () => {
    const bot = await loadBot(ENV)
    bot.claude.queue.push(claudeOk('##DERIVAR##'))
    await bot.send(CASOS[1][1])
    assert.match(bot.guestMessages()[0], /^Someone from the Arte Brisa team/)
    assert.ok(bot.guestMessages()[0].includes(ENLACE))
    bot.restore()
})

test('derivación determinística y promesa de equipo también entregan el contacto, una vez', async () => {
    for (const salida of [`##LISTAR_PRECIOS##${JSON.stringify({ check_in: IN, check_out: OUT, unit_codes: ['NOEXISTE'] })}`, 'Karina te escribirá hoy mismo.']) {
        const bot = await loadBot(ENV)
        bot.claude.queue.push(claudeOk(salida))
        await bot.send(CASOS[0][1])
        assert.equal(bot.guestMessages().length, 1)
        assert.equal(bot.guestMessages()[0].split(ENLACE).length, 2)
        assert.equal(bot.karinaNotices().length, 1)
        bot.restore()
    }
})

test('respuesta sin derivación: no se agrega nada', async () => {
    const bot = await loadBot(ENV)
    bot.claude.queue.push(claudeOk('La Cabaña 2 tiene capacidad para 4 personas.'))
    await bot.send('Hola, ¿cuántas personas caben en la cabaña 2?')
    assert.deepEqual(bot.guestMessages(), ['La Cabaña 2 tiene capacidad para 4 personas.'])
    bot.restore()
})

test('tras derivar, el siguiente mensaje no genera respuesta, aviso ni contacto repetido', async () => {
    const bot = await loadBot(ENV)
    bot.claude.queue.push(derivar('Lo reviso.'))
    await bot.send(CASOS[0][1])
    await bot.send('¿Sigues ahí?')
    assert.equal(bot.guestMessages().length, 1)
    assert.equal(bot.karinaNotices().length, 1)
    bot.restore()
})

test('si el enlace ya se entregó en la sesión, no se repite', async () => {
    const bot = await loadBot(ENV)
    bot.db.messages.push({ id: 'prev', conversation_id: 'conv1', role: 'assistant', content: `Escríbele: ${ENLACE}`, created_at: bot.db.ts() })
    bot.claude.queue.push(derivar('Lo reviso.'))
    await bot.send(CASOS[0][1])
    assert.deepEqual(bot.guestMessages(), ['Lo reviso.'])
    assert.equal(bot.karinaNotices().length, 1)
    bot.restore()
})

test('respuesta larga: el contacto va en un segundo mensaje dentro del límite', async () => {
    const bot = await loadBot(ENV)
    const largo = Array.from({ length: 60 }, (_, i) => `Punto ${i + 1} revisado sin novedad.`).join(' ').slice(0, 1500).trim()
    bot.claude.queue.push(derivar(largo))
    await bot.send(CASOS[0][1])
    const msgs = bot.guestMessages()
    assert.equal(msgs.length, 2)
    assert.equal(msgs[0], largo)
    assert.ok(msgs[1].includes(ENLACE))
    assert.ok(msgs.every(m => m.length <= LIMITE_WHATSAPP))
    bot.restore()
})

for (const [nombre, valor] of [['ausente', undefined], ['vacío', ''], ['no válido', 'consultar'], ['igual al del bot', '+10000000000']]) {
    test(`secreto ${nombre}: mensajes y notificaciones como antes`, async () => {
        const bot = await loadBot({ KARINA_CONTACTO_PASAJEROS: valor })
        bot.claude.queue.push(derivar('I understand, we will check it.'))
        await bot.send(CASOS[1][1])
        assert.deepEqual(bot.guestMessages(), ['I understand, we will check it.'])
        assert.equal(bot.karinaNotices().length, 1)
        assert.equal(correos(bot).length, 1)
        bot.restore()
        const falla = await loadBot({ KARINA_CONTACTO_PASAJEROS: valor })
        falla.claude.queue.push(claudeErr(400, 'x'))
        await falla.send(CASOS[1][1])
        assert.match(falla.guestMessages()[0], /^Gracias por escribirnos\. Tuvimos/)
        falla.restore()
    })
}

test('validación del número y bloque', () => {
    assert.equal(numeroContactoPasajeros('+56 9 3333-4444'), '56933334444')
    for (const v of [undefined, '', '933334444', '0056933334444', 'wa.me/56933334444']) assert.equal(numeroContactoPasajeros(v), null, String(v))
    assert.equal(numeroContactoPasajeros('+56933334444', 'whatsapp:+56933334444'), null)
    for (const i of ['es', 'en', 'de', 'pt']) assert.ok(bloqueContacto(i, '56933334444', NUM).endsWith(`${NUM}\n${ENLACE}`))
})
