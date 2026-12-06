// Lote 5 — chatbot: alternativas verificadas por el servidor. El modelo solo las comunica.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, claudeErr, ymdFromToday } from './helpers/bot-harness.mjs'
import { montosDelTexto, respuestaRespetaAlternativas } from '../supabase/functions/whatsapp-bot/alternativas.ts'

const IN = ymdFromToday(30), OUT = ymdFromToday(32) // 2 noches
const verificar = obj => `##VERIFICAR_DISPONIBILIDAD##${JSON.stringify(obj)}`
const cotizar = obj => `##COTIZAR##${JSON.stringify(obj)}`
const listar = obj => `##LISTAR_PRECIOS##${JSON.stringify(obj)}`
const ocupar = (bot, unitId, ci = IN, co = OUT) => bot.db.reservations.push({ unit_id: unitId, check_in: ci, check_out: co, status: 'confirmed', created_at: new Date().toISOString(), notes: null })
const BLOQUE = /ALTERNATIVAS VERIFICADAS POR EL SISTEMA \(consulta real/

test('unidad ocupada + personas: el servidor entrega otras unidades libres y el modelo las comunica (sin reservar ni alertar)', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2') // CAB2 (4) ocupada
    bot.claude.queue.push(
        claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })),
        claudeOk('La Cabaña 2 no está disponible, pero la Cabaña 1 sí: $100.000 en total ($50.000/noche).'),
    )
    const antes = bot.db.reservations.length
    await bot.send('Quiero la cabaña 2 para 4 personas')
    assert.equal(bot.claude.calls.length, 2)
    const sys = bot.claude.calls[1].body.system
    assert.match(sys, BLOQUE)
    assert.match(sys, /Otras unidades libres en las MISMAS fechas|OTRAS unidades libres en las MISMAS fechas/)
    assert.match(sys, new RegExp(`Cabaña 1 \\[CAB1\\] — del ${IN} al ${OUT} \\(2 noches; mismas fechas\\) — capacidad máxima 6 personas — total \\$100\\.000 CLP \\(\\$50\\.000/noche\\)`))
    assert.doesNotMatch(sys, /\[TINY1\]/, 'TINY1 (2 personas) no cabe un grupo de 4')
    assert.doesNotMatch(sys, /\[CAB2\] —/)
    assert.deepEqual(bot.claude.calls[1].body.stop_sequences, ['##'])
    assert.deepEqual(bot.guestMessages(), ['La Cabaña 2 no está disponible, pero la Cabaña 1 sí: $100.000 en total ($50.000/noche).'])
    assert.equal(bot.db.reservations.length, antes, 'ninguna alternativa crea reservas')
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.joseAlerts().length, 0)
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
})

test('sin otras unidades: fechas cercanas con las mismas noches; nunca pasadas; el bloque indica el desplazamiento', async () => {
    const bot = await loadBot()
    for (const u of ['u1', 'u2', 'u3']) ocupar(bot, u)
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 2 })), claudeOk('Tengo otras fechas.'))
    await bot.send('Somos 2')
    const sys = bot.claude.calls[1].body.system
    assert.match(sys, BLOQUE)
    assert.match(sys, /fechas cercanas \(hasta 5 días antes o después\)/)
    const lineas = sys.split('\n').filter(l => /^\d\. .* \[(CAB1|CAB2|TINY1)\] — del /.test(l))
    assert.ok(lineas.length >= 1 && lineas.length <= 3)
    for (const l of lineas) {
        const [, ci, co] = l.match(/del (\d{4}-\d{2}-\d{2}) al (\d{4}-\d{2}-\d{2})/)
        assert.equal((Date.parse(co) - Date.parse(ci)) / 86400000, 2, 'misma cantidad de noches')
        assert.ok(ci >= ymdFromToday(0))
        assert.match(l, /(1|2|3|4|5) (día|días) (antes|después)/)
    }
    assert.ok(lineas[0].includes('(2 noches; 2 días'), 'menor desplazamiento libre primero (±1 aún choca con las reservas de 2 noches)')
    assert.equal(bot.db.reservations.length, 3)
    bot.restore()
})

test('caso histórico México: 11 personas, todo ocupado → sin alternativas, sin combinar unidades; el flujo previo sigue igual', async () => {
    const bot = await loadBot()
    for (const u of ['u1', 'u2', 'u3']) ocupar(bot, u)
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 11 })))
    await bot.send('Somos 11 personas, necesitamos 4 departamentos')
    assert.equal(bot.claude.calls.length, 1, 'sin segunda llamada: se mantiene el texto fijo de sin disponibilidad')
    assert.deepEqual(bot.guestMessages(), ['Lamentablemente no tenemos disponibilidad en esas fechas. Si tienes flexibilidad, dime otras fechas y las reviso.'])
    assert.equal(bot.conv().status, 'bot')
    bot.restore()
})

test('capacidad insuficiente con una unidad concreta (VERIFICAR, 11 personas): no se ofrece nada, camino previo', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u1')
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 11 })), claudeOk('No está disponible.'))
    await bot.send('Somos 11')
    assert.doesNotMatch(bot.claude.calls[1].body.system, BLOQUE)
    assert.match(bot.claude.calls[1].body.system, /NO está disponible para el rango/)
    bot.restore()
})

test('sin "personas" en el marcador no se verifica capacidad y no se ofrece nada (comportamiento previo intacto)', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2')
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT })), claudeOk('No disponible.'))
    await bot.send('Quiero la cabaña 2')
    assert.doesNotMatch(bot.claude.calls[1].body.system, BLOQUE)
    for (const personas of [0, -2, 2.5, 'cuatro', 100, null]) {
        const b = await loadBot()
        ocupar(b, 'u2')
        b.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas })), claudeOk('No disponible.'))
        await b.send('hola')
        assert.doesNotMatch(b.claude.calls[1].body.system, BLOQUE, `personas=${JSON.stringify(personas)}`)
        b.restore()
    }
    bot.restore()
})

test('el modelo no puede cambiar los montos: una respuesta con un monto no verificado se reemplaza por el texto determinístico', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2')
    bot.claude.queue.push(
        claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })),
        claudeOk('La Cabaña 1 está disponible por $60.000 en total, una ganga.'),
    )
    await bot.send('cabaña 2 para 4')
    const msg = bot.guestMessages()[0]
    assert.doesNotMatch(msg, /60\.000/)
    assert.match(msg, /Cabaña 1: del .* hasta 6 personas: \$100\.000 en total/)
    assert.match(msg, /Son opciones sujetas a confirmación/)
    assert.ok(bot.logs.some(l => /monto|montos/.test(l) && /no verificados/.test(l)))
    assert.equal(bot.conv().status, 'bot')
    bot.restore()
})

test('si falla la segunda llamada al modelo, el servidor responde con las alternativas verificadas (texto determinístico)', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2')
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })), claudeErr(500, 'boom'))
    await bot.send('cabaña 2 para 4')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /Lamentablemente la Cabaña 2 no está disponible del/)
    assert.match(msg, /- Cabaña 1: del .* \(2 noches, mismas fechas\), hasta 6 personas: \$100\.000 en total/)
    assert.equal(bot.conv().status, 'bot', 'no deriva ni alerta por esto')
    bot.restore()
})

test('COTIZAR con unidad ocupada también ofrece alternativas verificadas', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2')
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 3 })), claudeOk('Opción verificada: $100.000.'))
    await bot.send('precio cabaña 2')
    assert.match(bot.claude.calls[1].body.system, BLOQUE)
    assert.equal(bot.guestMessages()[0], 'Opción verificada: $100.000.')
    bot.restore()
})

test('LISTAR con las unidades pedidas ocupadas: alternativas verificadas (idioma: lo decide el modelo, el bloque pide responder en el idioma del turista)', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2'); ocupar(bot, 'u3')
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: ['CAB2', 'TINY1'], personas: 2 })), claudeOk('Option: Cabin 1, $100,000 total.'))
    await bot.send('We are 2 people')
    const sys = bot.claude.calls[1].body.system
    assert.match(sys, BLOQUE)
    assert.match(sys, /MISMO idioma en que te escribe el turista/)
    assert.match(sys, /no inventes dormitorios, camas ni equipamiento, no sugieras combinar unidades y no prometas bloquear ni reservar nada/)
    assert.equal(bot.guestMessages()[0], 'Option: Cabin 1, $100,000 total.')
    bot.restore()
})

test('fallo de tarifas al calcular alternativas: no se ofrece nada (camino previo) y no se usa la tarifa base', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2')
    bot.db.fail = { core_unit_daily_rates: true }
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })), claudeOk('No disponible, ¿otras fechas?'))
    await bot.send('cabaña 2 para 4')
    assert.doesNotMatch(bot.claude.calls[1].body.system, BLOQUE)
    assert.match(bot.claude.calls[1].body.system, /NO está disponible para el rango/)
    assert.equal(bot.guestMessages()[0], 'No disponible, ¿otras fechas?')
    bot.restore()
})

test('lectura de reservas recortada por el límite del servidor: no se ofrece nada que no se pueda verificar', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2'); ocupar(bot, 'u3')
    bot.db.maxRows = 1 // el servidor devuelve menos filas que su propio conteo → lectura incompleta
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })), claudeOk('No disponible.'))
    await bot.send('cabaña 2 para 4')
    assert.doesNotMatch(bot.claude.calls[1].body.system, BLOQUE)
    bot.restore()
})

test('unidad libre: no se calculan alternativas (sin lecturas extra en el camino feliz)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })), claudeOk('Está libre.'))
    await bot.send('cabaña 2 para 4')
    assert.doesNotMatch(bot.claude.calls[1].body.system, BLOQUE)
    assert.ok(!bot.logs.some(l => /alternativas:/.test(l)))
    bot.restore()
})

test('interruptor ALTERNATIVAS_ENABLED=false: el bot vuelve al comportamiento previo', async () => {
    const bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
    ocupar(bot, 'u2')
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })), claudeOk('No disponible.'))
    await bot.send('cabaña 2 para 4')
    assert.doesNotMatch(bot.claude.calls[1].body.system, BLOQUE)
    bot.restore()
})

test('prompt: la instrucción 5i se agrega sin tocar las anteriores', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Hola'))
    await bot.send('hola')
    const sys = bot.claude.calls[0].body.system
    const i5h = sys.indexOf('\n5h. GRUPOS Y UNIDADES LIBRES:'), i5i = sys.indexOf('\n5i. ALTERNATIVAS VERIFICADAS'), i6 = sys.indexOf('\n6. GENERACIÓN DE RESERVA')
    assert.ok(i5h > 0 && i5i > i5h && i5i < i6)
    assert.ok(sys.includes('"personas":4'))
    bot.restore()
})

test('guardia de montos: solo valen el total y el promedio verificados', () => {
    const alt = { estado: 'ok', etapa: 'otras_unidades', alternativas: [{ total: 100000, promedio: 50000 }] }
    assert.deepEqual(montosDelTexto('Son $100.000 ($50.000/noche) o 100.000 CLP o $ 80000'), [100000, 50000, 100000, 80000])
    assert.equal(respuestaRespetaAlternativas('Total $100.000 y $50.000 por noche', alt), true)
    assert.equal(respuestaRespetaAlternativas('Total 100.000 CLP', alt), true)
    assert.equal(respuestaRespetaAlternativas('Total $99.000', alt), false)
    assert.equal(respuestaRespetaAlternativas('Unos 120.000 pesos', alt), false)
    assert.equal(respuestaRespetaAlternativas('Total $100.000 ##RESERVA_LISTA##{}', alt), false)
    assert.equal(respuestaRespetaAlternativas('Sin montos, solo fechas 2026-12-17', alt), true)
})
