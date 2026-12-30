// whatsapp-bot — PASO 2: ##LISTAR_PRECIOS## con unit_codes vacío.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'

const IN = ymdFromToday(30), OUT = ymdFromToday(33)
const listar = (obj) => `##LISTAR_PRECIOS##${JSON.stringify(obj)}`
import { preguntaPersonas } from '../supabase/functions/whatsapp-bot/alternativas.ts'
const SIN_DISPO = 'Lamentablemente no tenemos disponibilidad en esas fechas. Si tienes flexibilidad, dime otras fechas y las reviso.'
const SIN_DISPO_PREGUNTA = `${SIN_DISPO}

${preguntaPersonas('es')}`
const occupy = (bot, unitId) => bot.db.reservations.push({ unit_id: unitId, check_in: IN, check_out: OUT, status: 'confirmed', created_at: new Date().toISOString(), notes: null })

test('lista vacía y TODAS las unidades ocupadas: texto fijo, sin segunda llamada, sin derivar ni alertar', async () => {
    const bot = await loadBot()
    ;['u1', 'u2', 'u3'].forEach(u => occupy(bot, u))
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [] })))
    await bot.send('¿Qué tienen libre?')
    assert.equal(bot.claude.calls.length, 1)
    assert.deepEqual(bot.guestMessages(), [SIN_DISPO_PREGUNTA]) // Lote 5: sin "personas" se pide el dato con naturalidad
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.joseAlerts().length, 0)
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
})

test('lista vacía con unidades libres: ignora al modelo, cotiza las libres; sin total de personas el servidor arma la lista y pregunta cuántos son', async () => {
    const bot = await loadBot()
    occupy(bot, 'u1') // CAB1 ocupada; CAB2 y TINY1 libres
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [] })), claudeOk('Tenemos la Cabaña 2 libre.'))
    await bot.send('¿Qué tienen libre?')
    // Lote 6.4B: el marcador no trae el total confiable → no se afirma que alguna unidad sirva: lista determinística (libres + capacidad + valor) y pregunta.
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /- Cabaña 2 \(hasta 4 personas\): \$/)
    assert.match(msg, /- Tiny House 1 \(hasta 2 personas\): \$/)
    assert.doesNotMatch(msg, /Cabaña 1/)
    assert.match(msg, /cuántas personas son en total/)
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.joseAlerts().length, 0)
    bot.restore()
})

// AB-COM-007 R6: la cantidad que el huésped ya dijo vale aunque el marcador no la traiga (no se vuelve a preguntar).
test('lista vacía sin «personas» en el marcador: usa la cantidad dicha y filtra por capacidad', async () => {
    const bot = await loadBot()
    occupy(bot, 'u1')
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [] })))
    await bot.send('Somos 4 personas')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /Cabaña 2/)
    assert.doesNotMatch(msg, /Tiny House 1 \(hasta|cuántas personas/)
    bot.restore()
})

test('sin «personas» en el marcador, un grupo mayor que toda unidad ya informado sigue la derivación de grupo grande', async () => {
    const bot = await loadBot()
    ;['u1', 'u2', 'u3'].forEach(u => occupy(bot, u))
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [] })))
    await bot.send('Somos 8 personas')
    assert.match(bot.guestMessages()[0], /grupo de 8 personas/)
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.db.reservations.length, 3)
    bot.restore()
})

test('lista vacía con unidades libres y total de personas: filtra por capacidad, el modelo sólo comunica las que caben', async () => {
    const bot = await loadBot()
    occupy(bot, 'u1')
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 4 })))
    await bot.send('Somos 4 personas')
    // Lote 6.4C: sin segunda llamada; el servidor lista sólo la unidad libre que cabe (Cabaña 2); Cabaña 1 está ocupada y la Tiny House no cabe
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /- Cabaña 2 \(hasta 4 personas\): \$/)
    assert.doesNotMatch(msg, /Tiny House 1|- Cabaña 1/)
    bot.restore()
})

test('lista NO vacía: sin nota de capacidad y comportamiento previo (filtra ocupadas)', async () => {
    const bot = await loadBot()
    occupy(bot, 'u1')
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: ['CAB1', 'CAB2'], personas: 2 })))
    await bot.send('hola')
    // Lote 6.4C: sin segunda llamada; la lista del servidor sólo trae la Cabaña 2 y avisa que la Cabaña 1 no está disponible
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /- Cabaña 2 \(hasta 4 personas\): \$/)
    assert.match(msg, /La Cabaña 1 no está disponible/)
    assert.doesNotMatch(msg, /Tiny House 1|- Cabaña 1/)
    bot.restore()
})

test('lista vacía con fechas pasadas: se piden las fechas (validación intacta)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ check_in: ymdFromToday(-10), check_out: ymdFromToday(-7), unit_codes: [] })))
    await bot.send('hola')
    assert.equal(bot.claude.calls.length, 1)
    assert.match(bot.guestMessages()[0], /La fecha de llegada que tengo ya pasó[\s\S]*¿Para qué día es la llegada\?/) // AB-COM-009: pregunta según el motivo
    assert.equal(bot.conv().status, 'bot')
    bot.restore()
})

test('unit_code desconocido: sigue derivando a humano con alerta (validación intacta)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: ['NOEXISTE'] })))
    await bot.send('hola')
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.joseAlerts().length, 1)
    bot.restore()
})

test('formas inválidas se siguen rechazando (marcador crudo → Guard 12b deriva a humano)', async () => {
    for (const bad of [
        '##LISTAR_PRECIOS##{"check_in":"%IN%","check_out":"%OUT%"}',               // falta unit_codes
        '##LISTAR_PRECIOS##{"check_in":"%IN%","unit_codes":[]}',                    // falta check_out
        '##LISTAR_PRECIOS##{"check_in":"%IN%","check_out":"%OUT%","unit_codes":"CAB1"}', // tipo incorrecto
        '##LISTAR_PRECIOS##{"check_in":"%IN%","check_out":"%OUT%","unit_codes":[1,2]}',  // elementos no string
        '##LISTAR_PRECIOS##{"check_in":20260101,"check_out":"%OUT%","unit_codes":[]}',   // fecha no string
    ]) {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(bad.replace('%IN%', IN).replace('%OUT%', OUT)))
        await bot.send('hola')
        assert.equal(bot.claude.calls.length, 1, bad)
        assert.equal(bot.conv().status, 'human', bad)
        bot.restore()
    }
})

test('Guard 12b: marcador LISTAR_PRECIOS vacío filtrado en una segunda llamada se reprocesa con la misma lógica', async () => {
    const bot = await loadBot()
    ;['u2', 'u3'].forEach(u => occupy(bot, u)) // sólo CAB1 queda libre
    // Lote 6.4C: la «segunda llamada» de VERIFICAR ya no existe, así que la fuga del marcador se reproduce en otra llamada correctiva real: la
    // primera respuesta promete verificar sin marcador y la llamada correctiva devuelve un LISTAR_PRECIOS vacío crudo, que se reprocesa con la
    // misma lógica del servidor (unidades libres reales + precios reales) y su redacción verificada.
    bot.claude.queue.push(
        claudeOk('Déjame verificar eso un momento'),
        claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 2 })),
    )
    await bot.send('hola')
    assert.equal(bot.claude.calls.length, 2)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /- Cabaña 1 \(hasta 6 personas\): \$/)
    assert.doesNotMatch(msg, /Cabaña 2|Tiny House/)
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.joseAlerts().length, 0)
    bot.restore()
})
