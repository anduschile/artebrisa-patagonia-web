// whatsapp-bot — PASO 1: callClaude reemplaza al wrapper de fetch pegado a mano en Supabase.
// Verifica que el cuerpo enviado en CADA una de las 5 llamadas a la API de Claude sea idéntico
// al que producía el wrapper (thinking, output_config, max_tokens >= 2048, stop_sequences y
// signal conservados), y que el texto se arme solo con bloques type === 'text'.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'

// Modelo del wrapper antiguo, según su descripción: reescribe el cuerpo de cada llamada.
const wrapperBody = orig => ({
    ...orig,
    thinking: { type: 'between_tools' },
    output_config: { effort: 'medium' },
    max_tokens: Math.max(orig.max_tokens, 2048),
})

const IN = ymdFromToday(30), OUT = ymdFromToday(33)
const marker = (name, obj) => `##${name}##${JSON.stringify(obj)}`

// Cuerpo que el código ANTERIOR (sin wrapper) construía; el wrapper lo reescribía.
function expectedFor(call, { stop }) {
    const original = { model: 'claude-sonnet-5-5', max_tokens: 1024, system: call.body.system, messages: call.body.messages, ...(stop ? { stop_sequences: ['##'] } : {}) }
    return wrapperBody(original)
}

async function scenario(firstReply, extraReplies) {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(firstReply, { thinking: true }), ...extraReplies)
    await bot.send('Hola, quiero reservar')
    return bot
}

test('llamada 1 (primera): cuerpo idéntico al del wrapper y texto sin bloque de razonamiento', async () => {
    const bot = await scenario('Hola, ¿para qué fechas?', [])
    const [c] = bot.claude.calls
    assert.deepEqual(c.body, expectedFor(c, { stop: false }))
    assert.equal(c.body.max_tokens, 2048)
    assert.deepEqual(c.body.thinking, { type: 'between_tools' })
    assert.deepEqual(c.body.output_config, { effort: 'medium' })
    assert.equal('stop_sequences' in c.body, false)
    assert.equal(c.headers['x-api-key'], 'sk-ant-TEST-NO-REAL')
    // Con el bloque 'thinking' primero, content[0].text sería undefined: igual debe llegar el texto.
    assert.deepEqual(bot.guestMessages(), ['Hola, ¿para qué fechas?'])
    bot.restore()
})

test('llamada 2 (guardián de promesa sin marcador): cuerpo idéntico, sin stop_sequences', async () => {
    const bot = await scenario('Déjame verificar eso un momento', [claudeOk('Claro, ¿qué fechas necesitas?')])
    assert.equal(bot.claude.calls.length, 2)
    const c = bot.claude.calls[1]
    assert.deepEqual(c.body, expectedFor(c, { stop: false }))
    assert.ok(c.signal, 'conserva el signal/timeout')
    bot.restore()
})

// Lote 6.4C: COTIZAR, LISTAR_PRECIOS y VERIFICAR_DISPONIBILIDAD ya NO hacen segunda llamada al modelo: el servidor redacta el resultado verificado.
// Estas pruebas (antes: cuerpo, stop_sequences y signal de esas segundas llamadas) pasan a comprobar que esa llamada no existe.
test('llamada 3 (COTIZAR): sin segunda llamada; el resultado lo redacta el servidor', async () => {
    const bot = await scenario(marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 }), [claudeOk('Son $150.000 en total.')])
    assert.equal(bot.claude.calls.length, 1)
    assert.match(bot.guestMessages()[0], /Cabaña 1.*está disponible.*\$150\.000/s)
    bot.restore()
})

test('llamada 4 (LISTAR_PRECIOS): sin segunda llamada', async () => {
    const bot = await scenario(marker('LISTAR_PRECIOS', { check_in: IN, check_out: OUT, unit_codes: ['CAB1', 'CAB2'], personas: 2 }), [claudeOk('Tenemos dos opciones.')])
    assert.equal(bot.claude.calls.length, 1)
    assert.match(bot.guestMessages()[0], /- Cabaña 1 .*\n- Cabaña 2 /)
    bot.restore()
})

test('llamada 5 (VERIFICAR_DISPONIBILIDAD): sin segunda llamada', async () => {
    const bot = await scenario(marker('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 }), [claudeOk('Sí, está disponible.')])
    assert.equal(bot.claude.calls.length, 1)
    assert.match(bot.guestMessages()[0], /Cabaña 1.*está disponible/s)
    bot.restore()
})

test('el texto une solo bloques text (varios bloques) e ignora thinking', async () => {
    const bot = await loadBot()
    bot.claude.queue.push({ status: 200, body: { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Hola ' }, { type: 'text', text: 'amigo' }] } })
    await bot.send('hola')
    assert.deepEqual(bot.guestMessages(), ['Hola amigo'])
    bot.restore()
})

test('CLAUDE_MODEL se puede fijar por variable de entorno', async () => {
    const bot = await loadBot({ CLAUDE_MODEL: 'claude-otro-modelo' })
    bot.claude.queue.push(claudeOk('ok'))
    await bot.send('hola')
    assert.equal(bot.claude.calls[0].body.model, 'claude-otro-modelo')
    bot.restore()
})
