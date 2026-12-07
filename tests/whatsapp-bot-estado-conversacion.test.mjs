// whatsapp-bot — PASO 3: no responder si la conversación pasó a 'human' o 'closed' mientras esta
// invocación esperaba el lock o mientras Claude respondía.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk } from './helpers/bot-harness.mjs'

const userMessages = bot => bot.db.messages.filter(m => m.role === 'user').map(m => m.content)
const assistantMessages = bot => bot.db.messages.filter(m => m.role === 'assistant')

for (const nuevo of ['human', 'closed']) {
    test(`estado '${nuevo}' tras adquirir el lock: no llama a Claude, no responde, libera el lock`, async () => {
        const bot = await loadBot()
        bot.db.hooks.onLock = () => { bot.conv().status = nuevo }
        bot.claude.queue.push(claudeOk('NO DEBE ENVIARSE'))
        const { xml } = await bot.send('Hola, ¿hay cabañas?')
        assert.equal(bot.claude.calls.length, 0)
        assert.deepEqual(bot.guestMessages(), [])
        assert.equal(assistantMessages(bot).length, 0)
        assert.deepEqual(userMessages(bot), ['Hola, ¿hay cabañas?'], 'el mensaje del huésped queda guardado')
        assert.equal(bot.conv().processing_lock_until, null, 'lock liberado')
        assert.match(xml, /<Response\s*\/>|<Response><\/Response>/)
        assert.ok(bot.logs.some(l => l.includes(`pasó a '${nuevo}' mientras esperaba el lock`)), 'log claro')
        bot.restore()
    })

    test(`estado '${nuevo}' durante la llamada a Claude: descarta la respuesta, no guarda ni envía, libera el lock`, async () => {
        const bot = await loadBot()
        bot.claude.queue.push(async () => { bot.conv().status = nuevo; return claudeOk('Respuesta tardía del bot') })
        await bot.send('Hola')
        assert.equal(bot.claude.calls.length, 1)
        assert.deepEqual(bot.guestMessages(), [])
        assert.equal(assistantMessages(bot).length, 0)
        assert.equal(bot.conv().processing_lock_until, null)
        // Lote 6.2b: la comprobación única de vigencia detecta el estado y deja el motivo (sin texto de la respuesta)
        assert.ok(bot.logs.some(l => l.includes('turno_obsoleto punto=antes_de_enviar') && l.includes(`motivo=estado_${nuevo}`)))
        // Lote 6.3: el texto de la respuesta descartada ya no se registra
        assert.ok(!bot.logs.some(l => l.includes('Respuesta tardía del bot')))
        bot.restore()
    })
}

test('control: si el propio turno deriva con ##DERIVAR##, la respuesta SÍ se envía', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Voy a pasar tu consulta al equipo. ##DERIVAR##{"resumen":"queja"}'))
    await bot.send('Tengo un reclamo')
    assert.equal(bot.conv().status, 'human')
    assert.deepEqual(bot.guestMessages(), ['Voy a pasar tu consulta al equipo.'])
    assert.equal(assistantMessages(bot).length, 1)
    bot.restore()
})

test('control: conversación en bot de principio a fin responde normal', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Hola, ¿en qué te ayudo?'))
    await bot.send('Hola')
    assert.deepEqual(bot.guestMessages(), ['Hola, ¿en qué te ayudo?'])
    assert.equal(bot.conv().processing_lock_until, null)
    bot.restore()
})
