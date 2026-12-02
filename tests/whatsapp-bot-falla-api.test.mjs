// whatsapp-bot — PASO 4: falla de la primera llamada a la API de Claude.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeErr, claudeOk } from './helpers/bot-harness.mjs'

const AVISO = 'Gracias por escribirnos. Tuvimos un inconveniente técnico y el equipo de Arte Brisa revisará tu mensaje y te responderá directamente.'
const CREDITOS = '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}'

async function fallaCon(...respuestas) {
    const bot = await loadBot()
    bot.claude.queue.push(...respuestas)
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
    const e500 = claudeErr(500, '{"type":"error","error":{"type":"api_error","message":"Internal server error"}}')
    const { bot } = await fallaCon(e500, e500) // 5xx se reintenta una vez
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
    const { bot } = await fallaCon(claudeErr(500, 'boom'), claudeErr(500, 'boom'))
    for (let i = 0; i < 5; i++) await bot.send(`mensaje ${i}`)
    assert.equal(bot.claude.calls.length, 2, 'primera llamada + su único reintento; los demás mensajes no llaman')
    assert.equal(bot.joseAlerts().length, 1)
    assert.equal(bot.guestMessages().length, 1)
    bot.restore()
})

test('límite de 10 minutos: si la conversación vuelve a fallar enseguida, no se repite la alerta', async () => {
    const { bot } = await fallaCon(claudeErr(500, 'boom'), claudeErr(500, 'boom'))
    bot.conv().status = 'bot' // el equipo la devolvió al bot y vuelve a fallar
    bot.claude.queue.push(claudeErr(500, 'boom'), claudeErr(500, 'boom'))
    await bot.send('otra vez')
    assert.equal(bot.claude.calls.length, 4)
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

// ── Reintento único ante 429 / 5xx en la primera llamada ───────────────────

test('529 y luego éxito: reintenta una vez, responde normal y no deriva', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeErr(529, '{"error":{"type":"overloaded_error"}}'), claudeOk('Hola, ¿en qué te ayudo?'))
    await bot.send('Hola')
    assert.equal(bot.claude.calls.length, 2)
    assert.deepEqual(bot.claude.calls[1].body, bot.claude.calls[0].body, 'mismo cuerpo en el reintento')
    assert.deepEqual(bot.guestMessages(), ['Hola, ¿en qué te ayudo?'])
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.joseAlerts().length, 0)
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
})

test('529 dos veces: un solo reintento y luego deriva con el flujo de falla', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeErr(529, 'overloaded'), claudeErr(529, 'overloaded'))
    await bot.send('Hola')
    assert.equal(bot.claude.calls.length, 2)
    verificarDerivacionCompleta(bot)
    assert.equal(bot.joseAlerts()[0].subject, '⚠️ Fallo de la API de Claude')
    bot.restore()
})

test('429 también se reintenta una vez', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeErr(429, 'rate limited'), claudeOk('Listo'))
    await bot.send('Hola')
    assert.equal(bot.claude.calls.length, 2)
    assert.deepEqual(bot.guestMessages(), ['Listo'])
    bot.restore()
})

test('400 de créditos: NO reintenta y deriva de inmediato', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeErr(400, CREDITOS), claudeOk('NO DEBE USARSE'))
    await bot.send('Hola')
    assert.equal(bot.claude.calls.length, 1)
    verificarDerivacionCompleta(bot)
    assert.equal(bot.joseAlerts()[0].subject, '⚠️ SIN CREDITOS en la API de Claude - recargar')
    bot.restore()
})

test('error de red y 401: NO se reintentan', async () => {
    for (const r of [{ throw: new TypeError('fetch failed') }, claudeErr(401, 'invalid x-api-key')]) {
        const bot = await loadBot()
        bot.claude.queue.push(r, claudeOk('NO DEBE USARSE'))
        await bot.send('Hola')
        assert.equal(bot.claude.calls.length, 1)
        verificarDerivacionCompleta(bot)
        bot.restore()
    }
})
