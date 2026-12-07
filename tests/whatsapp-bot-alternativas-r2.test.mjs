// Lote 5 — segunda revisión independiente: prioridad de las fechas originales, capacidad combinada con disponibilidad,
// mensaje 100 % determinístico (sin llamada extra al modelo) y diferencia entre «error de verificación» y «sin disponibilidad».
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'

const IN = ymdFromToday(30), OUT = ymdFromToday(32)
const verificar = obj => `##VERIFICAR_DISPONIBILIDAD##${JSON.stringify(obj)}`
const cotizar = obj => `##COTIZAR##${JSON.stringify(obj)}`
const listar = obj => `##LISTAR_PRECIOS##${JSON.stringify(obj)}`
const ocupar = (bot, unitId, ci = IN, co = OUT) => bot.db.reservations.push({ unit_id: unitId, check_in: ci, check_out: co, status: 'confirmed', created_at: new Date().toISOString(), notes: null })
const mk = (id, code, name, type, cap, price = 50000) => ({ id, code, name, unit_type: type, capacity_total: cap, base_price: price, property_id: 'p1', is_active: true })
const lineas = msg => msg.split('\n').filter(l => l.startsWith('- '))

function sinEfectos(bot, antes) {
    assert.equal(bot.db.reservations.length, antes.reservas, 'ninguna alternativa crea reservas, bloqueos ni solicitudes')
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.joseAlerts().length, 0)
    assert.equal(bot.karinaNotices().length, 0)
}

test('1) LISTAR con las unidades consultadas ocupadas y otra unidad apta libre: se ofrece ESA unidad en las MISMAS fechas, no fechas cercanas', async () => {
    const bot = await loadBot()
    bot.db.units = [mk('u1', 'CAB1', 'Cabaña 1', 'cabana', 6), mk('u2', 'CAB2', 'Cabaña 2', 'cabana', 4), mk('u4', 'CAB3', 'Cabaña 3', 'cabana', 5, 90000)]
    ocupar(bot, 'u1'); ocupar(bot, 'u2')
    const antes = { reservas: bot.db.reservations.length }
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: ['CAB1', 'CAB2'], personas: 4, idioma: 'es' })))
    await bot.send('Quiero la cabaña 1 o la 2 para 4 personas')
    assert.equal(bot.claude.calls.length, 1, 'sin llamada adicional al modelo')
    const msg = bot.guestMessages()[0]
    const l = lineas(msg)
    assert.equal(l.length, 1)
    assert.match(l[0], /^- Cabaña 3: .*\(2 noches, mismas fechas\) · hasta 5 personas · \$180\.000 CLP en total$/)
    assert.match(msg, /Estas otras unidades están libres en las mismas fechas/)
    assert.doesNotMatch(msg, /d días? (antes|después)/, 'no se ofrecen fechas cercanas habiendo otra unidad en las fechas originales')
    sinEfectos(bot, antes)
    bot.restore()
})

test('1) LISTAR lista vacía y todo ocupado salvo una unidad apta fuera de las consultadas: igual se prioriza las fechas originales', async () => {
    const bot = await loadBot()
    bot.db.units = [mk('u1', 'CAB1', 'Cabaña 1', 'cabana', 6), mk('u2', 'CAB2', 'Cabaña 2', 'cabana', 4)]
    ocupar(bot, 'u1')
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: ['CAB1'], personas: 3, idioma: 'es' })))
    await bot.send('cabaña 1 para 3')
    const l = lineas(bot.guestMessages()[0])
    assert.equal(l.length, 1)
    assert.match(l[0], /^- Cabaña 2: .*mismas fechas/)
    bot.restore()
})

test('2) LISTAR: hay unidades libres pero ninguna tiene capacidad suficiente → se buscan alternativas (otras fechas), sin ofrecer unidades que no caben ni combinar', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u1') // CAB1 (6) ocupada; libres: CAB2 (4) y TINY1 (2)
    const antes = { reservas: bot.db.reservations.length }
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 6, idioma: 'es' })))
    await bot.send('Somos 6 personas')
    assert.equal(bot.claude.calls.length, 1, 'sin precios por modelo ni llamada extra')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /^Lamentablemente no tenemos una unidad libre con capacidad para tu grupo/)
    const l = lineas(msg)
    assert.ok(l.length >= 1)
    for (const x of l) { assert.match(x, /^- Cabaña 1: .*hasta 6 personas/); assert.match(x, /\(2 noches, [1-5] días (antes|después)\)/) }
    assert.doesNotMatch(msg, /Cabaña 2:|Tiny House/)
    sinEfectos(bot, antes)
    bot.restore()
})

test('2) mismo caso con unidades pedidas explícitamente y grupo de 4 que no cabe en las libres (2 personas)', async () => {
    const bot = await loadBot()
    bot.db.units = [mk('u1', 'CAB1', 'Cabaña 1', 'cabana', 6), mk('u3', 'TINY1', 'Tiny House 1', 'tiny_house', 2)]
    ocupar(bot, 'u1')
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: ['TINY1'], personas: 4, idioma: 'es' })))
    await bot.send('Tiny para 4')
    assert.equal(bot.claude.calls.length, 1)
    const l = lineas(bot.guestMessages()[0])
    assert.ok(l.length >= 1 && l.every(x => x.startsWith('- Cabaña 1:')))
    bot.restore()
})

test('2) si el grupo no cabe en NINGUNA unidad del catálogo: derivación comercial a Karina (no «otras fechas»), mensaje localizado, sin combinar unidades', async () => {
    const bot = await loadBot()
    const antes = { reservas: bot.db.reservations.length }
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 11, idioma: 'en' })))
    await bot.send('We are 11')
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /Arte Brisa team/)
    assert.doesNotMatch(msg, /alternatives|nearby dates/)
    assert.equal(lineas(msg).length, 0)
    assert.equal(bot.db.reservations.length, antes.reservas)
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(bot.joseAlerts().length, 0)
    bot.restore()
})

test('2) si alguna unidad libre SÍ cabe, el flujo normal de precios no cambia (la capacidad no dispara alternativas)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 4 })))
    await bot.send('Somos 4')
    // Lote 6.4C: el listado lo redacta el servidor (sin segunda llamada); sólo figuran las unidades que caben (Cabaña 1 de 6 y Cabaña 2 de 4)
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /- Cabaña 1 \(hasta 6 personas\)/); assert.match(msg, /- Cabaña 2 \(hasta 4 personas\)/)
    assert.doesNotMatch(msg, /Tiny House 1/)
    assert.doesNotMatch(msg, /cuántas personas son/)
    bot.restore()
})

test('2) sin "personas" no se aplica el filtro de capacidad: se mantiene el camino previo', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u1')
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [] })), claudeOk('Precios.'))
    await bot.send('¿qué tienen?')
    // Lote 6.4B: sin «personas» no se filtra por capacidad, pero tampoco se afirma que alguna unidad sirva: lista del servidor + se pregunta cuántos son.
    assert.equal(bot.claude.calls.length, 1)
    assert.match(bot.guestMessages()[0], /cuántas personas son en total/)
    bot.restore()
})

test('4) VERIFICAR/COTIZAR con alternativas: el mensaje es solo la plantilla (UNA llamada al modelo, la del marcador)', async () => {
    for (const marcador of [verificar, cotizar]) {
        const bot = await loadBot()
        ocupar(bot, 'u2')
        bot.claude.queue.push(claudeOk(marcador({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4, idioma: 'pt' })))
        await bot.send('x')
        assert.equal(bot.claude.calls.length, 1, 'el modelo no redacta ni introduce las alternativas')
        const msg = bot.guestMessages()[0]
        assert.match(msg, /^Infelizmente Cabaña 2 não está disponível de /)
        assert.match(msg, /Estas outras unidades estão livres nas mesmas datas:/)
        assert.match(msg, /- Cabaña 1: .*\(2 noites, mesmas datas\) · até 6 pessoas · \$100\.000 CLP no total/)
        assert.match(msg, /sujeitas a confirmação/)
        bot.restore()
    }
})

test('4) fallo al verificar alternativas (tarifas) ≠ ausencia de disponibilidad: aviso localizado de «no pude verificar», sin que el modelo invente nada', async () => {
    for (const [idioma, re] of [['es', /no pude verificar alternativas/], ['en', /couldn't verify alternatives/], ['de', /keine Alternativen überprüfen/], ['pt', /não consegui verificar alternativas/]]) {
        const bot = await loadBot()
        ocupar(bot, 'u2')
        bot.db.fail = { core_unit_daily_rates: true }
        bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4, idioma })))
        await bot.send('x')
        assert.equal(bot.claude.calls.length, 1, idioma)
        const msg = bot.guestMessages()[0]
        assert.match(msg, re, idioma)
        assert.doesNotMatch(msg, /Cabaña 1:|no encontré|couldn't find verified/i, idioma)
        assert.equal(lineas(msg).length, 0)
        assert.equal(bot.conv().status, 'bot')
        bot.restore()
    }
    // Lote 6.4C: una respuesta recortada por el límite de filas ya NO es un fallo: la lectura pagina (orden estable + conteo exacto) y
    // completa el resultado. Lo que sigue siendo fallo de verificación es una lectura que no se puede confirmar completa:
    // el servidor repite siempre la misma página aunque informe más filas (páginas repetidas / incompletas).
    const b = await loadBot()
    ocupar(b, 'u2'); ocupar(b, 'u3')
    let pagina = null
    b.db.hooks.onQuery = q => {
        if (q.table !== 'core_reservations' || !q.countExact || q.filters.some(([, c]) => c === 'unit_id')) return null
        pagina ??= [{ id: 'fijo-1', unit_id: 'u2', check_in: IN, check_out: OUT, status: 'confirmed', created_at: new Date().toISOString(), notes: null }]
        return { data: pagina, error: null, count: 5 }
    }
    b.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4 })))
    await b.send('x')
    assert.equal(b.claude.calls.length, 1)
    assert.match(b.guestMessages()[0], /no pude verificar alternativas/)
    b.restore()
})

test('4) ausencia REAL de alternativas (todo ocupado ±5 días): texto localizado «no encontré alternativas», distinto del error', async () => {
    const bot = await loadBot()
    for (const u of ['u1', 'u2', 'u3']) ocupar(bot, u, ymdFromToday(20), ymdFromToday(45))
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 4, idioma: 'de' })))
    await bot.send('x')
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /^Leider ist Cabaña 2 vom .* bis .* nicht verfügbar\./)
    assert.match(msg, /nachweislich verfügbare Alternativen gefunden/)
    assert.doesNotMatch(msg, /nicht überprüfen/)
    bot.restore()
})

test('4) COTIZAR/LISTAR sin personas: pregunta localizada, no se buscan alternativas ni se inventan', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u2')
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', check_in: IN, check_out: OUT, idioma: 'en' })))
    await bot.send('price')
    assert.match(bot.guestMessages()[0], /how many people are travelling/)
    assert.ok(!bot.logs.some(l => /alternativas:/.test(l)))
    bot.restore()
})
