// whatsapp-bot — PASO 4: falla de la primera llamada a la API de Claude.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeErr, claudeOk } from './helpers/bot-harness.mjs'

const AVISO = 'Gracias por escribirnos. Tuvimos un inconveniente técnico y el equipo de Arte Brisa revisará tu mensaje y te responderá directamente.'
const CREDITOS = '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}'

async function fallaCon(respuesta) {
    const bot = await loadBot()
    bot.claude.queue.push(respuesta)
    const out = await bot.send('Hola, quiero reservar')
    return { bot, out }
}

function verificarDerivacionCompleta(bot) {
    assert.deepEqual(bot.guestMessages(), [AVISO], 'el huésped recibe el aviso fijo')
    assert.equal(bot.db.messages.filter(m => m.role === 'assistant').length, 1)
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1, 'Karina notificada por WhatsApp (plantilla)')
    assert.ok(bot.sent.resend.some(r => r.to?.[0] === 'reservasartebrisa@gmail.com'), 'Karina notificada por correo')
    assert.equal(bot.conv().processing_lock_until, null, 'lock liberado')
}

test('HTTP 500: aviso al huésped, humano, Karina y alerta a José con asunto "Fallo de la API de Claude"', async () => {
    const { bot } = await fallaCon(claudeErr(500, '{"type":"error","error":{"type":"api_error","message":"Internal server error"}}'))
    verificarDerivacionCompleta(bot)
    const [alerta] = bot.joseAlerts()
    assert.equal(bot.joseAlerts().length, 1)
    assert.equal(alerta.subject, '⚠️ Fallo de la API de Claude')
    assert.match(alerta.text, /Fallo de la API de Claude/)
    assert.match(alerta.text, /HTTP 500/)
    assert.match(alerta.text, /Internal server error/)
    assert.doesNotMatch(JSON.stringify(alerta), /sk-ant|x-api-key|ANTHROPIC_API_KEY/i, 'nunca la llave ni headers')
    bot.restore()
})

test('"credit balance": asunto "SIN CREDITOS en la API de Claude - recargar"', async () => {
    const { bot } = await fallaCon(claudeErr(400, CREDITOS))
    verificarDerivacionCompleta(bot)
    const [alerta] = bot.joseAlerts()
    assert.equal(alerta.subject, '⚠️ SIN CREDITOS en la API de Claude - recargar')
    assert.match(alerta.text, /HTTP 400/)
    assert.match(alerta.text, /credit balance is too low/)
    bot.restore()
})

test('el detalle del error se corta en 200 caracteres', async () => {
    const { bot } = await fallaCon(claudeErr(529, 'x'.repeat(5000)))
    const [alerta] = bot.joseAlerts()
    const motivo = alerta.text.split('\n').find(l => l.startsWith('Motivo:'))
    assert.ok(motivo.length <= 'Motivo: HTTP 529: '.length + 200)
    bot.restore()
})

test('error de red / timeout: mismo tratamiento (aviso, humano, Karina, alerta)', async () => {
    for (const err of [new TypeError('fetch failed'), Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })]) {
        const { bot } = await fallaCon({ throw: err })
        verificarDerivacionCompleta(bot)
        assert.equal(bot.joseAlerts().length, 1)
        assert.equal(bot.joseAlerts()[0].subject, '⚠️ Fallo de la API de Claude')
        bot.restore()
    }
})

test('ráfaga: tras la falla la conversación queda en humano y los mensajes siguientes no llaman a Claude ni alertan', async () => {
    const { bot } = await fallaCon(claudeErr(500, 'boom'))
    for (let i = 0; i < 5; i++) await bot.send(`mensaje ${i}`)
    assert.equal(bot.claude.calls.length, 1)
    assert.equal(bot.joseAlerts().length, 1)
    assert.equal(bot.guestMessages().length, 1)
    bot.restore()
})

test('límite de 10 minutos: si la conversación vuelve a fallar enseguida, no se repite la alerta', async () => {
    const { bot } = await fallaCon(claudeErr(500, 'boom'))
    bot.conv().status = 'bot' // el equipo la devolvió al bot y vuelve a fallar
    bot.claude.queue.push(claudeErr(500, 'boom'))
    await bot.send('otra vez')
    assert.equal(bot.claude.calls.length, 2)
    assert.equal(bot.joseAlerts().length, 1, 'una sola alerta en 10 min')
    assert.ok(bot.logs.some(l => l.includes('Alerta técnica por falla de Claude omitida')))
    bot.restore()
})

test('control: sin falla no hay aviso ni alerta', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Hola'))
    await bot.send('hola')
    assert.deepEqual(bot.guestMessages(), ['Hola'])
    assert.equal(bot.joseAlerts().length, 0)
    assert.equal(bot.conv().status, 'bot')
    bot.restore()
})
