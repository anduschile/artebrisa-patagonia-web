// Lote 5 — chatbot: alternativas verificadas por el servidor, presentadas con una PLANTILLA determinística en 4 idiomas.
// El modelo NO redacta ni introduce las alternativas: no hay llamada adicional (los casos de la segunda revisión están en
// whatsapp-bot-alternativas-r2.test.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, claudeErr, ymdFromToday } from './helpers/bot-harness.mjs'
import { idiomaDelMarcador, preguntaPersonas, NOTA_PEDIR_PERSONAS, textoAlternativas, introFallback } from '../supabase/functions/whatsapp-bot/alternativas.ts'

const IN = ymdFromToday(30), OUT = ymdFromToday(32) // 2 noches
const verificar = obj => `##VERIFICAR_DISPONIBILIDAD##${JSON.stringify(obj)}`
const cotizar = obj => `##COTIZAR##${JSON.stringify(obj)}`
const listar = obj => `##LISTAR_PRECIOS##${JSON.stringify(obj)}`
const ocupar = (bot, unitId, ci = IN, co = OUT) => bot.db.reservations.push({ unit_id: unitId, check_in: ci, check_out: co, status: 'confirmed', created_at: new Date().toISOString(), notes: null })

test('unidad ocupada + personas: el servidor arma TODO el mensaje (plantilla) sin llamada adicional al modelo; sin reservar ni alertar', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2') // CAB2 (4) ocupada
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4, idioma: 'es' })))
    const antes = bot.db.reservations.length
    await bot.send('Quiero la cabaña 2 para 4 personas')
    assert.equal(bot.claude.calls.length, 1, 'no hay segunda llamada para redactar la introducción')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /^Lamentablemente Cabaña 2 no está disponible del .*\. Estas otras unidades están libres en las mismas fechas:\n\n- Cabaña 1: /)
    assert.match(msg, /- Cabaña 1: del \d+ de \w+ de \d{4} al \d+ de \w+ de \d{4} \(2 noches, mismas fechas\) · hasta 6 personas · \$100\.000 CLP en total/)
    assert.doesNotMatch(msg, /Tiny House 1/, 'TINY1 (2 personas) no cabe un grupo de 4')
    assert.doesNotMatch(msg, /Cabaña 2:/)
    assert.match(msg, /Son opciones sujetas a confirmación/)
    assert.equal(bot.db.reservations.length, antes, 'ninguna alternativa crea reservas')
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.joseAlerts().length, 0)
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
})

test('sin otras unidades: fechas cercanas con las mismas noches; la plantilla indica el desplazamiento y nunca fechas pasadas', async () => {
    const bot = await loadBot()
    for (const u of ['u1', 'u2', 'u3']) ocupar(bot, u)
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 2 })))
    await bot.send('Somos 2')
    const msg = bot.guestMessages()[0]
    const lineas = msg.split('\n').filter(l => l.startsWith('- '))
    assert.ok(lineas.length >= 1 && lineas.length <= 3)
    for (const l of lineas) assert.match(l, /\(2 noches, [1-5] días (antes|después)\)/)
    assert.ok(lineas[0].includes('(2 noches, 2 días'), 'menor desplazamiento libre primero (±1 aún choca con las reservas de 2 noches)')
    assert.equal(bot.db.reservations.length, 3)
    bot.restore()
})

test('caso histórico México: 11 personas, todo ocupado → derivación a Karina para evaluar una combinación (sin alternativas ni segunda llamada)', async () => {
    const bot = await loadBot()
    for (const u of ['u1', 'u2', 'u3']) ocupar(bot, u)
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 11 })))
    await bot.send('Somos 11 personas, necesitamos 4 departamentos')
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /11 personas.*equipo de Arte Brisa/)
    assert.doesNotMatch(msg, /alternativas verificadas|fechas/)
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(msg.split('\n').filter(l => l.startsWith('- ')).length, 0)
    assert.equal(bot.conv().status, 'human')
    bot.restore()
})

test('caso histórico fin de año: 4 adultos, 31-dic → 2-ene; alternativas 30-dic → 1-ene: Chilco $200.000, Lupino $200.000, Ciruelillo $240.000 (datos simulados)', async () => {
    const bot = await loadBot()
    const mk = (id, code, name, cap, price) => ({ id, code, name, unit_type: 'cabana', capacity_total: cap, base_price: price, property_id: 'p1', is_active: true })
    bot.db.units = [mk('c1', 'CHILCO', 'Chilco', 4, 100000), mk('c2', 'LUPINO', 'Lupino', 4, 100000), mk('c3', 'CIRUELILLO', 'Ciruelillo', 6, 120000), mk('c4', 'TINY', 'Tiny House', 2, 60000)]
    const NOCHE_VIEJO = ymdFromToday(41) // 31-dic equivalente: IN = 40 días, 1-ene = 41; la noche del 1-ene ya está tomada en todas
    const IN_H = ymdFromToday(40), OUT_H = ymdFromToday(42)
    for (const u of ['c1', 'c2', 'c3', 'c4']) ocupar(bot, u, NOCHE_VIEJO, ymdFromToday(42))
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CHILCO', check_in: IN_H, check_out: OUT_H, personas: 4, idioma: 'es' })))
    await bot.send('Somos 4 adultos, queremos Chilco del 31 de diciembre al 2 de enero')
    const msg = bot.guestMessages()[0]
    const lineas = msg.split('\n').filter(l => l.startsWith('- '))
    assert.equal(lineas.length, 3)
    const esperado = [['Chilco', '$200.000'], ['Lupino', '$200.000'], ['Ciruelillo', '$240.000']]
    esperado.forEach(([n, t], i) => {
        assert.ok(lineas[i].startsWith(`- ${n}:`), lineas[i])
        assert.match(lineas[i], new RegExp(`\\(2 noches, 1 día antes\\) · hasta \\d personas · \\${t} CLP en total$`))
    })
    assert.ok(!msg.includes('Tiny House'), 'capacidad 2 no cabe 4 adultos')
    assert.equal(bot.db.reservations.length, 4, 'nada se reserva')
    bot.restore()
})

test('capacidad insuficiente con una unidad concreta (VERIFICAR, 11 personas): derivación a Karina, sin ofrecer nada ni combinar', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u1')
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 11 })))
    await bot.send('Somos 11')
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /equipo de Arte Brisa/)
    assert.doesNotMatch(msg, /alternativas verificadas/)
    assert.equal(bot.conv().status, 'human')
    assert.equal(msg.split('\n').filter(l => l.startsWith('- ')).length, 0)
    bot.restore()
})

test('sin "personas" (o inválido) y hace falta: el modelo lo pide con naturalidad, no inventa alternativas ni deriva', async () => {
    for (const personas of [undefined, 0, -2, 2.5, 'cuatro', 100, null]) {
        const b = await loadBot()
        ocupar(b, 'u2')
        b.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, ...(personas === undefined ? {} : { personas }) })), claudeOk('Esa cabaña está ocupada esas fechas. ¿Cuántas personas son?'))
        await b.send('Quiero la cabaña 2')
        // Lote 6.4B: el resultado negativo lo redacta el servidor (una sola llamada). Sin cantidad se pregunta el total; con una cantidad inválida
        // (0, negativa, fraccionaria, texto, fuera de rango) se pide únicamente aclararla. No se inventan alternativas ni se deriva.
        assert.equal(b.claude.calls.length, 1, `personas=${JSON.stringify(personas)}`)
        const msg = b.guestMessages()[0]
        assert.ok(!msg.includes('Son opciones sujetas a confirmación'), `personas=${JSON.stringify(personas)}`)
        if (personas === undefined || personas === null) assert.match(msg, /no está disponible[^]*cuántas personas son/, `personas=${JSON.stringify(personas)}`)
        else assert.match(msg, /confirmas cuántas personas viajan en total/, `personas=${JSON.stringify(personas)}`)
        assert.equal(b.conv().status, 'bot')
        assert.equal(b.joseAlerts().length, 0)
        b.restore()
    }
})

test('COTIZAR / LISTAR sin "personas": el texto fijo se completa con la pregunta natural, en el idioma del marcador', async () => {
    const IDIOMAS = { es: preguntaPersonas('es'), en: preguntaPersonas('en'), de: preguntaPersonas('de'), pt: preguntaPersonas('pt') }
    for (const [idioma, pregunta] of Object.entries(IDIOMAS)) {
        const b = await loadBot()
        ocupar(b, 'u2')
        b.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, idioma })))
        await b.send('precio cabaña 2')
        assert.equal(b.claude.calls.length, 1)
        assert.ok(b.guestMessages()[0].endsWith(`\n\n${pregunta}`), idioma)
        b.restore()
    }
    const b2 = await loadBot()
    for (const u of ['u1', 'u2', 'u3']) ocupar(b2, u)
    b2.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [] })))
    await b2.send('¿qué tienen?')
    assert.equal(b2.guestMessages()[0], `Lamentablemente no tenemos disponibilidad en esas fechas. Si tienes flexibilidad, dime otras fechas y las reviso.\n\n${preguntaPersonas('es')}`)
    assert.equal(b2.conv().status, 'bot')
    b2.restore()
})

test('textos de respaldo en español, inglés, alemán y portugués (respetan el idioma del marcador)', async () => {
    const esperado = {
        es: [/^Lamentablemente Cabaña 2 no está disponible del /, /Estas otras unidades están libres/, /hasta 6 personas/, /\$100\.000 CLP en total/, /Son opciones sujetas a confirmación/],
        en: [/^Unfortunately Cabaña 2 is not available from .* to /, /These other units are free on the same dates/, /up to 6 guests/, /\$100\.000 CLP total/, /subject to confirmation/],
        de: [/^Leider ist Cabaña 2 vom .* bis .* nicht verfügbar/, /Diese anderen Unterkünfte sind zu denselben Daten frei/, /bis zu 6 Personen/, /\$100\.000 CLP insgesamt/, /unverbindliche Optionen/],
        pt: [/^Infelizmente Cabaña 2 não está disponível de .* a /, /Estas outras unidades estão livres nas mesmas datas/, /até 6 pessoas/, /\$100\.000 CLP no total/, /sujeitas a confirmação/],
    }
    for (const [idioma, patrones] of Object.entries(esperado)) {
        const bot = await loadBot()
        ocupar(bot, 'u2')
        bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4, idioma })))
        await bot.send('x')
        const msg = bot.guestMessages()[0]
        for (const re of patrones) assert.match(msg, re, `${idioma}: ${re}`)
        assert.match(msg, idioma === 'en' ? /\(2 nights, same dates\)/ : idioma === 'de' ? /\(2 Nächte, gleiche Daten\)/ : idioma === 'pt' ? /\(2 noites, mesmas datas\)/ : /\(2 noches, mismas fechas\)/)
        bot.restore()
    }
    // fechas cercanas: desplazamiento en cada idioma
    const alt = { estado: 'ok', etapa: 'fechas_cercanas', alternativas: [{ name: 'X', checkIn: '2027-01-01', checkOut: '2027-01-03', nights: 2, desplazamiento: -1, capacidad: 4, total: 200000, promedio: 100000 }] }
    assert.match(textoAlternativas(alt, 'es', 'i'), /2 noches, 1 día antes/)
    assert.match(textoAlternativas(alt, 'en', 'i'), /2 nights, 1 day earlier/)
    assert.match(textoAlternativas(alt, 'de', 'i'), /2 Nächte, 1 Tag früher/)
    assert.match(textoAlternativas(alt, 'pt', 'i'), /2 noites, 1 dia antes/)
    assert.equal(idiomaDelMarcador('EN'), 'en'); assert.equal(idiomaDelMarcador('pt-BR'), 'pt'); assert.equal(idiomaDelMarcador('fr'), 'es'); assert.equal(idiomaDelMarcador(undefined), 'es')
    assert.match(introFallback('en', { tipo: 'ninguna' }, 'fechas_cercanas', '2027-01-01', '2027-01-03'), /nearby dates/)
})

test('COTIZAR con unidad ocupada también ofrece alternativas verificadas (plantilla, sin llamada extra)', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2')
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 3 })))
    await bot.send('precio cabaña 2')
    assert.equal(bot.claude.calls.length, 1)
    assert.match(bot.guestMessages()[0], /^Lamentablemente Cabaña 2 no está disponible del .*\n\n- Cabaña 1: /)
    bot.restore()
})

test('LISTAR con las unidades pedidas ocupadas: plantilla en el idioma del marcador (inglés), sin llamada extra', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2'); ocupar(bot, 'u3')
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: ['CAB2', 'TINY1'], personas: 2, idioma: 'en' })))
    await bot.send('We are 2 people')
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /^Unfortunately the units you asked about are not available from .* to .*\. These other units are free on the same dates:\n\n- Cabaña 1: from .* to .* \(2 nights, same dates\) · up to 6 guests · \$100\.000 CLP total/)
    bot.restore()
})

test('unidad libre: no se calculan alternativas (sin lecturas extra en el camino feliz)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })), claudeOk('Está libre.'))
    await bot.send('cabaña 2 para 4')
    assert.ok(!bot.logs.some(l => /alternativas:/.test(l)))
    bot.restore()
})

test('interruptor ALTERNATIVAS_ENABLED=false: vuelve exactamente al comportamiento previo en los tres marcadores (sin alternativas ni pregunta de personas)', async () => {
    const SIN_DISPO = 'Lamentablemente no tenemos disponibilidad en esas fechas. Si tienes flexibilidad, dime otras fechas y las reviso.'
    // VERIFICAR
    let bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
    ocupar(bot, 'u2')
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })), claudeOk('No disponible.'))
    await bot.send('cabaña 2 para 4')
    assert.equal(bot.claude.calls.length, 1) // Lote 6.4B: el resultado negativo lo redacta el servidor
    assert.match(bot.guestMessages()[0], /^Lamentablemente Cabaña 2 no está disponible|La Cabaña 2 no está disponible/)
    assert.ok(!bot.logs.some(l => /alternativas:/.test(l)))
    bot.restore()
    // VERIFICAR sin personas: tampoco se pide el dato
    bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
    ocupar(bot, 'u2')
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT })), claudeOk('No disponible.'))
    await bot.send('x')
    assert.equal(bot.claude.calls.length, 1)
    assert.doesNotMatch(bot.guestMessages()[0], /cuántas personas/)
    bot.restore()
    // COTIZAR: una sola llamada, texto previo sin pregunta
    bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
    ocupar(bot, 'u2')
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })))
    await bot.send('precio cabaña 2')
    assert.equal(bot.claude.calls.length, 1)
    assert.match(bot.guestMessages()[0], /^Lamentablemente la Cabaña 2 no está disponible del .* 🙂$/)
    bot.restore()
    // LISTAR vacía: texto fijo previo
    bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
    for (const u of ['u1', 'u2', 'u3']) ocupar(bot, u)
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 2 })))
    await bot.send('somos 2')
    assert.equal(bot.claude.calls.length, 1)
    assert.deepEqual(bot.guestMessages(), [SIN_DISPO])
    bot.restore()
    // Con el interruptor en cualquier otro valor, las alternativas siguen activas
    bot = await loadBot({ ALTERNATIVAS_ENABLED: 'true' })
    ocupar(bot, 'u2')
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })))
    await bot.send('x')
    assert.match(bot.guestMessages()[0], /Estas otras unidades están libres/)
    bot.restore()
})

test('prompt: la instrucción 5i se agrega sin tocar las anteriores', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Hola'))
    await bot.send('hola')
    const sys = bot.claude.calls[0].body.system
    const i5h = sys.indexOf('\n5h. GRUPOS Y UNIDADES LIBRES:'), i5i = sys.indexOf('\n5i. ALTERNATIVAS VERIFICADAS'), i6 = sys.indexOf('\n6. GENERACIÓN DE RESERVA')
    assert.ok(i5h > 0 && i5i > i5h && i5i < i6)
    assert.ok(sys.includes('"personas":4') && sys.includes('"idioma":"en"'))
    bot.restore()
})
