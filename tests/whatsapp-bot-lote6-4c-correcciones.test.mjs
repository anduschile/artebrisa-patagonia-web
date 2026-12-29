// Lote 6.4C — correcciones de la revisión independiente del código del commit ff7a868:
//   A. integridad de las lecturas de disponibilidad y tarifas (filtros de solapamiento en el servidor, paginación, conteo exacto)
//   B. los resultados comerciales los redacta SIEMPRE el servidor (sin segunda llamada al modelo)
//   C. plazo REAL (con cancelación) para las lecturas intervenidas y para el único reintento
//   D. desglose incompleto de huéspedes
// Corre el index.ts REAL en Node con Anthropic/Twilio/Resend/Supabase simulados (nada sale a la red).
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday, pedirConfirmacion } from './helpers/bot-harness.mjs'
import * as VC from '../supabase/functions/whatsapp-bot/verificacion-comercial.ts'
// (import dinámico y tolerante: contra el commit ff7a868, que no tiene lectura-completa.ts, cada prueba falla por separado en vez de romper el archivo)
const LC = await import('../supabase/functions/whatsapp-bot/lectura-completa.ts').catch(() => ({}))
const faltante = nombre => () => { throw new Error(`${nombre} no existe en esta versión`) }
const leerPaginasCompletas = LC.leerPaginasCompletas ?? faltante('leerPaginasCompletas')
const conPlazo = LC.conPlazo ?? faltante('conPlazo')
const esErrorTransitorio = LC.esErrorTransitorio ?? faltante('esErrorTransitorio')
const { T, totalPersonas } = VC

const IN = ymdFromToday(30), OUT = ymdFromToday(32) // 2 noches
const OUT3 = ymdFromToday(33)                       // 3 noches
const marker = (name, obj) => `##${name}##${JSON.stringify(obj)}`
const cotizar = o => marker('COTIZAR', { check_in: IN, check_out: OUT, personas: 2, ...o })
const verificar = o => marker('VERIFICAR_DISPONIBILIDAD', { check_in: IN, check_out: OUT, personas: 2, ...o })
const listar = o => marker('LISTAR_PRECIOS', { check_in: IN, check_out: OUT, personas: 2, ...o })
const RESERVA = (o = {}) => marker('RESERVA_LISTA', { nombre: 'Ana Prueba', check_in: IN, check_out: OUT, personas: 2, unidad_codigo: 'CAB1', ...o })
const fila = (unit_id, check_in, check_out, status = 'confirmed', created_at = new Date().toISOString()) => ({ unit_id, check_in, check_out, status, created_at, notes: null })
const createPayments = bot => bot.sent.other.filter(u => /create-payment/.test(u))
const dinero = n => '$' + String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
const esAdisp = q => q.table === 'core_reservations' && q.action === 'select' && q.countExact && q.filters.some(f => f[0] === 'lt' && f[1] === 'check_in')
const deUnidad = (q, id) => q.filters.some(f => f[0] === 'eq' && f[1] === 'unit_id' && f[2] === id)
const sinDinero = msg => assert.doesNotMatch(msg, /\$\s?\d/)

function relojSimulado() {
    const realNow = Date.now
    const reloj = { offset: 0, restore: () => { Date.now = realNow } }
    Date.now = () => realNow() + reloj.offset
    return reloj
}

// ═══ A. Integridad de lecturas ═══════════════════════════════════════════════════════════════════════════════════

// constructor de consulta simulado (orden estable, rango, límite de filas del servidor, conteo exacto)
const crearConsulta = (filas, { maxRows = Infinity, count = filas.length, ignorarRango = false, onPagina = null } = {}) => () => {
    const q = { r: [0, 499] }
    q.order = () => q
    q.range = (a, b) => { q.r = [a, b]; return q }
    q.abortSignal = s => { q.s = s; return q }
    q.then = (res, rej) => {
        onPagina?.(q)
        const desde = ignorarRango ? 0 : q.r[0]
        return Promise.resolve({ data: filas.slice(desde, q.r[1] + 1).slice(0, maxRows), error: null, count }).then(res, rej)
    }
    return q
}
const filasId = n => Array.from({ length: n }, (_, i) => ({ id: `id-${String(i).padStart(5, '0')}`, v: i }))

test('A1 lector paginado: con un servidor que recorta cada respuesta (más de 1.000 filas) se leen TODAS las páginas', async () => {
    for (const total of [0, 1, 7, 1001, 2500]) {
        const filas = filasId(total)
        const leidas = await leerPaginasCompletas(crearConsulta(filas, { maxRows: 1000 }))
        assert.equal(leidas.length, total)
        assert.deepEqual(leidas.map(f => f.id), filas.map(f => f.id))
    }
})

test('A2 lector paginado: si no se puede confirmar que la lectura está completa lanza error (nunca devuelve datos parciales)', async () => {
    const casos = {
        'página repetida (el servidor ignora el rango)': { filas: filasId(10), opts: { maxRows: 3, ignorarRango: true }, motivo: 'pagina_invalida_o_repetida' },
        'sin total exacto': { filas: filasId(3), opts: { count: null }, motivo: 'sin_total_exacto' },
        'total negativo': { filas: filasId(3), opts: { count: -1 }, motivo: 'sin_total_exacto' },
        'más filas que el total': { filas: filasId(5), opts: { count: 2 }, motivo: 'respuesta_inconsistente_con_el_total' },
        'servidor sin más filas aunque el total es mayor': { filas: filasId(3), opts: { count: 9 }, motivo: 'lectura_incompleta' },
    }
    for (const [nombre, c] of Object.entries(casos)) {
        await assert.rejects(() => leerPaginasCompletas(crearConsulta(c.filas, c.opts)), e => e.name === 'ErrorLectura' && e.message === c.motivo, nombre)
    }
    // el total cambia entre páginas (alguien escribió mientras se leía)
    let n = 0
    const filas = filasId(8)
    const consulta = () => { const q = crearConsulta(filas, { maxRows: 3, count: 8 })(); const then = q.then; q.then = (res, rej) => then((r) => res(++n === 2 ? { ...r, count: 9 } : r), rej); return q }
    await assert.rejects(() => leerPaginasCompletas(consulta), e => e.message === 'total_cambio' && e.transitorio === true)
    // fila sin clave
    await assert.rejects(() => leerPaginasCompletas(crearConsulta([{ v: 1 }])), e => e.message === 'pagina_invalida_o_repetida')
    // error del cliente: transitorio sólo según su causa
    const conError = error => () => { const q = crearConsulta([])(); q.then = (res, rej) => Promise.resolve({ data: null, error, count: null }).then(res, rej); return q }
    await assert.rejects(() => leerPaginasCompletas(conError({ message: 'x', status: 503 })), e => e.transitorio === true && e.causa.status === 503)
    await assert.rejects(() => leerPaginasCompletas(conError({ message: 'x', code: '42501' })), e => e.transitorio === false)
})

test('A3 lector paginado: una señal abortada corta la lectura entre páginas y se pasa a cada consulta', async () => {
    const ac = new AbortController()
    const señales = []
    const consulta = crearConsulta(filasId(10), { maxRows: 3, onPagina: q => { señales.push(q.s); ac.abort() } })
    await assert.rejects(() => leerPaginasCompletas(consulta, { signal: ac.signal }), e => e.vencida === true && e.transitorio === true)
    assert.equal(señales.length, 1, 'no se pidió ninguna página más tras abortar')
    assert.equal(señales[0], ac.signal, 'la señal llega a la consulta (abortSignal del cliente)')
})

test('A4 clasificación de errores transitorios (ErrorLectura hereda su clasificación)', () => {
    assert.equal(esErrorTransitorio({ status: 503 }), true)
    assert.equal(esErrorTransitorio({ status: 429 }), true)
    assert.equal(esErrorTransitorio({ status: 400 }), false)
    assert.equal(esErrorTransitorio({ code: '08006' }), true)
    assert.equal(esErrorTransitorio({ code: '42501' }), false)
    assert.equal(esErrorTransitorio(new Error('fetch failed')), true)
})

test('A5 más de 1.000 reservas históricas: el filtro de solapamiento va al servidor (ambos extremos) y el conflicto real se detecta', async () => {
    const bot = await loadBot()
    bot.db.maxRows = 1000
    bot.db.maxRowsTables = ['core_reservations'] // el servidor recorta SIEMPRE a 1.000 filas
    // 1.200 reservas históricas de la Cabaña 2 (todas terminadas antes de la llegada) y UNA reserva que cruza la estadía
    for (let i = 0; i < 1200; i++) bot.db.reservations.push(fila('u2', ymdFromToday(-800 + i), ymdFromToday(-799 + i)))
    bot.db.reservations.push(fila('u2', ymdFromToday(29), ymdFromToday(31)))
    const consultas = []
    bot.db.hooks.onQuery = q => { if (esAdisp(q)) consultas.push(q.filters.map(f => f.join(':'))) }
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2' })))
    await bot.send('cabaña 2')
    assert.match(bot.guestMessages()[0], /Cabaña 2 no está disponible/)
    // (con las alternativas activas también hay lecturas de otras fechas: lo que importa es que TODA lectura de las fechas pedidas lleve ambos filtros)
    const pedidas = consultas.filter(f => f.includes(`lt:check_in:${OUT}`))
    assert.ok(pedidas.length >= 1)
    for (const filtros of pedidas) assert.ok(filtros.includes(`gt:check_out:${IN}`), 'check_out > entrada pedida, en el servidor (antes sólo se filtraba un extremo)')
    for (const filtros of consultas) assert.ok(filtros.some(x => x.startsWith('lt:check_in:')) && filtros.some(x => x.startsWith('gt:check_out:')), 'ninguna lectura con un solo extremo')
    bot.restore()
})

test('A6 el conflicto está en una página posterior (el servidor entrega pocas filas por respuesta): se pagina y se detecta', async () => {
    const bot = await loadBot()
    bot.db.maxRows = 3
    // cinco consultas vencidas (no bloquean) que solapan la estadía, y la reserva confirmada vigente al final (página 2)
    for (let i = 0; i < 5; i++) bot.db.reservations.push(fila('u2', IN, OUT, 'inquiry', new Date(Date.now() - 6 * 3600e3).toISOString()))
    bot.db.reservations.push(fila('u2', IN, OUT, 'confirmed'))
    const paginas = []
    bot.db.hooks.onQuery = q => { if (esAdisp(q)) paginas.push(q.range) }
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2' })))
    await bot.send('cabaña 2')
    assert.match(bot.guestMessages()[0], /Cabaña 2 no está disponible/)
    assert.ok(paginas.filter(Boolean).length >= 2, `se leyeron varias páginas: ${JSON.stringify(paginas)}`)
    bot.restore()

    // control: sin la reserva vigente la unidad está libre (las vencidas no bloquean aunque ocupen toda la primera página)
    const libre = await loadBot()
    libre.db.maxRows = 3
    for (let i = 0; i < 5; i++) libre.db.reservations.push(fila('u2', IN, OUT, 'inquiry', new Date(Date.now() - 6 * 3600e3).toISOString()))
    libre.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2' })))
    await libre.send('cabaña 2')
    assert.match(libre.guestMessages()[0], /Cabaña 2 \(hasta 4 personas\) está disponible/)
    libre.restore()
})

test('A7 lectura general (todas las unidades) paginada: ninguna unidad ocupada queda fuera por el recorte', async () => {
    const bot = await loadBot()
    bot.db.maxRows = 2
    for (let i = 0; i < 3; i++) bot.db.reservations.push(fila('u3', IN, OUT, 'inquiry', new Date(Date.now() - 6 * 3600e3).toISOString())) // vencidas
    bot.db.reservations.push(fila('u1', IN, OUT), fila('u2', IN, OUT))                                                                      // vigentes (páginas 2 y 3)
    bot.claude.queue.push(claudeOk(listar({ unit_codes: [] })))
    await bot.send('qué tienen')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /- Tiny House 1 \(hasta 2 personas\)/)
    assert.doesNotMatch(msg, /- Cabaña 1|- Cabaña 2/, 'las dos ocupadas no se ofrecen aunque sus filas llegaran en páginas posteriores')
    bot.restore()
})

test('A8 una entrada el día de la salida de otra reserva (y viceversa) no es conflicto', async () => {
    const bot = await loadBot()
    bot.db.reservations.push(fila('u2', ymdFromToday(27), IN))        // termina el día de la llegada
    bot.db.reservations.push(fila('u2', OUT, ymdFromToday(35)))        // empieza el día de la salida
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2' })))
    await bot.send('cabaña 2')
    assert.match(bot.guestMessages()[0], /Cabaña 2 \(hasta 4 personas\) está disponible/)
    bot.restore()
    const b2 = await loadBot()
    b2.db.reservations.push(fila('u2', ymdFromToday(27), IN), fila('u2', OUT, ymdFromToday(35)))
    b2.claude.queue.push(claudeOk(listar({ unit_codes: ['CAB2'] })))
    await b2.send('precios cabaña 2')
    assert.match(b2.guestMessages()[0], /- Cabaña 2/)
    b2.restore()
})

for (const [nombre, respuesta] of [
    ['sin conteo exacto', { data: [], error: null }],
    ['página repetida con total mayor', { data: [{ id: 'fijo', unit_id: 'u2', check_in: IN, check_out: OUT, status: 'confirmed', created_at: new Date().toISOString(), notes: null }], error: null, count: 5 }],
]) {
    test(`A9 lectura de disponibilidad que no se puede confirmar completa (${nombre}): error de verificación, nunca «libre»; sin reserva ni pago`, async () => {
        for (const marcador of [verificar({ unit_code: 'CAB2' }), cotizar({ unit_code: 'CAB2' }), listar({ unit_codes: ['CAB1', 'CAB2'] }), RESERVA({ unidad_codigo: 'CAB2' })]) {
            const bot = await loadBot()
            bot.db.hooks.onQuery = q => (esAdisp(q) ? respuesta : undefined)
            bot.claude.queue.push(claudeOk(marcador))
            await bot.send('consulta')
            const msg = bot.guestMessages().join('\n')
            assert.doesNotMatch(msg, /está disponible|disponibles?:|Reserva confirmada/, marcador.slice(0, 20))
            assert.equal(bot.db.reservations.length, 0, 'ninguna reserva')
            assert.equal(createPayments(bot).length, 0, 'ningún enlace de pago')
            assert.equal(bot.karinaNotices().length, 1, 'una sola notificación')
            bot.restore()
        }
    })
}

test('A10 tarifas especiales omitidas por truncamiento: se paginan y el total incluye TODAS las noches especiales', async () => {
    const bot = await loadBot()
    bot.db.maxRows = 2
    bot.db.maxRowsTables = ['core_unit_daily_rates']
    // 3 noches, las 3 con tarifa especial; el servidor sólo entrega 2 por respuesta
    ;[70000, 80000, 90000].forEach((price, i) => bot.db.rates.push({ unit_id: 'u2', date: ymdFromToday(30 + i), price }))
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', check_out: OUT3 })))
    await bot.send('precio cabaña 2')
    const msg = bot.guestMessages()[0]
    assert.match(msg, new RegExp(`valor total es ${dinero(240000).replace(/\$/g, '\\$')}`.replace(/\./g, '\\.')), msg)
    assert.doesNotMatch(msg, /200\.000/, 'no se mezcla la tarifa base con la especial de la noche omitida')
    bot.restore()
})

test('A11 tarifas: una noche SIN tarifa especial no es lectura incompleta (usa la base); una lectura incompleta sí deja el total sin verificar', async () => {
    let bot = await loadBot()
    bot.db.rates.push({ unit_id: 'u2', date: IN, price: 70000 }) // 1 especial de 3 noches
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', check_out: OUT3 })))
    await bot.send('precio')
    assert.match(bot.guestMessages()[0], /valor total es \$170\.000/) // 70.000 + 50.000 + 50.000
    assert.equal(bot.conv().status, 'bot')
    bot.restore()

    // sin ninguna tarifa especial y conteo exacto 0: tarifa base × noches, verificada
    bot = await loadBot()
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', check_out: OUT3 })))
    await bot.send('precio')
    assert.match(bot.guestMessages()[0], /valor total es \$150\.000/)
    bot.restore()

    // total mayor al de las filas entregadas (lectura incompleta): sin importe y con derivación
    bot = await loadBot()
    bot.db.hooks.onQuery = q => (q.table === 'core_unit_daily_rates' ? { data: [{ id: 'r1', unit_id: 'u2', date: IN, price: 70000 }], error: null, count: 3 } : undefined)
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', check_out: OUT3 })))
    await bot.send('precio')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /no pude calcular el valor exacto/)
    sinDinero(msg)
    assert.equal(bot.conv().status, 'human')
    bot.restore()

    // fila de tarifa fuera del rango pedido o repetida: lectura inconsistente
    for (const filas of [
        [{ id: 'r1', unit_id: 'u2', date: ymdFromToday(60), price: 10000 }],
        [{ id: 'r1', unit_id: 'u2', date: IN, price: 10000 }, { id: 'r2', unit_id: 'u2', date: IN, price: 20000 }],
    ]) {
        bot = await loadBot()
        bot.db.hooks.onQuery = q => (q.table === 'core_unit_daily_rates' ? { data: filas, error: null, count: filas.length } : undefined)
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', check_out: OUT3 })))
        await bot.send('precio')
        sinDinero(bot.guestMessages()[0])
        assert.equal(bot.conv().status, 'human')
        bot.restore()
    }
})

test('A12 ##RESERVA_LISTA##: con tarifas no confirmadas completas o disponibilidad dudosa no se crea la reserva ni el enlace; con lecturas completas sí', async () => {
    // conflicto vigente en una página posterior: no se reserva
    let bot = await loadBot()
    bot.db.maxRows = 3
    for (let i = 0; i < 5; i++) bot.db.reservations.push(fila('u1', IN, OUT, 'inquiry', new Date(Date.now() - 6 * 3600e3).toISOString()))
    bot.db.reservations.push(fila('u1', IN, OUT, 'confirmed'))
    const previas = bot.db.reservations.length
    bot.claude.queue.push(claudeOk(`Perfecto. ${RESERVA()}`))
    await bot.send('Confirmo')
    assert.equal(bot.db.reservations.length, previas, 'ninguna reserva nueva')
    assert.equal(createPayments(bot).length, 0)
    bot.restore()

    // tarifas incompletas (total mayor que las filas): no se crea
    bot = await loadBot()
    bot.db.hooks.onQuery = q => (q.table === 'core_unit_daily_rates' ? { data: [], error: null, count: 2 } : undefined)
    bot.claude.queue.push(claudeOk(`Perfecto. ${RESERVA()}`))
    await bot.send('Confirmo')
    assert.equal(bot.db.reservations.length, 0)
    assert.equal(createPayments(bot).length, 0)
    bot.restore()

    // control: lecturas completas (con el servidor recortando respuestas) → reserva y enlace de pago, con el total real
    bot = await loadBot()
    await pedirConfirmacion(bot, RESERVA())
    bot.db.maxRows = 2
    bot.db.maxRowsTables = ['core_reservations', 'core_unit_daily_rates']
    for (let i = 0; i < 6; i++) bot.db.reservations.push(fila('u1', ymdFromToday(-300 + i), ymdFromToday(-299 + i)))
    bot.claude.queue.push(claudeOk(`Perfecto. ${RESERVA()}`))
    await bot.send('Confirmo')
    assert.equal(bot.db.reservations.filter(r => r.status === 'inquiry').length, 1)
    assert.equal(bot.db.reservations.find(r => r.status === 'inquiry').quoted_total, 100000)
    assert.equal(createPayments(bot).length, 1)
    bot.restore()
})

test('A13 las lecturas fallidas jamás generan reservas ni enlaces de pago (todas las rutas de marcadores)', async () => {
    const errores = [{ data: null, error: { message: 'boom', code: 'XX000' } }, { data: null, error: { message: 'fetch failed' } }]
    for (const error of errores) {
        for (const tabla of ['core_reservations', 'core_unit_daily_rates']) {
            for (const marcador of [cotizar({ unit_code: 'CAB1' }), verificar({ unit_code: 'CAB1' }), listar({ unit_codes: ['CAB1', 'CAB2'] }), RESERVA()]) {
                const bot = await loadBot()
                bot.db.hooks.onQuery = q => (q.table === tabla && q.action === 'select' && (tabla !== 'core_reservations' || q.countExact) ? error : undefined)
                bot.claude.queue.push(claudeOk(marcador))
                await bot.send('consulta')
                assert.equal(bot.db.reservations.filter(r => r.status === 'inquiry').length, 0, `${tabla} ${marcador.slice(0, 22)}`)
                assert.equal(createPayments(bot).length, 0)
                assert.doesNotMatch(bot.guestMessages().join('\n'), /pago\.test|Reserva confirmada/)
                bot.restore()
            }
        }
    }
})

// ═══ B. Resultados comerciales construidos por el servidor ═══════════════════════════════════════════════════════

const conTarifas = bot => {
    // CAB1: 3 noches a 200.000 / noche (total 400.000 en 2 noches), CAB2: base 50.000 (total 100.000)
    ;[IN, ymdFromToday(31)].forEach(d => bot.db.rates.push({ unit_id: 'u1', date: d, price: 200000 }))
}

test('B1 LISTAR_PRECIOS con dos unidades de precio distinto: cada unidad lleva SU total y SU promedio aunque el modelo intente intercambiarlos', async () => {
    const bot = await loadBot()
    conTarifas(bot)
    // el «modelo» respondería con los precios intercambiados; ya no interviene
    bot.claude.queue.push(claudeOk(listar({ unit_codes: ['CAB1', 'CAB2'] })), claudeOk('Cabaña 1 por $100.000 y Cabaña 2 por $400.000.'))
    await bot.send('precios')
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    const lineas = msg.split('\n').filter(l => l.startsWith('- '))
    assert.equal(lineas.length, 2)
    assert.equal(lineas[0], '- Cabaña 1 (hasta 6 personas): $400.000 en total (promedio $200.000 por noche)')
    assert.equal(lineas[1], '- Cabaña 2 (hasta 4 personas): $100.000 en total (promedio $50.000 por noche)')
    assert.match(msg, /\(2 noches\)/)
    bot.restore()
})

test('B2 el total y el precio por noche nunca se confunden: el promedio se deriva del total verificado', async () => {
    const bot = await loadBot()
    conTarifas(bot)
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB1' })), claudeOk('La Cabaña 1 cuesta $400.000 por noche.')) // total tomado como precio por noche
    await bot.send('precio cabaña 1')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /valor total es \$400\.000 \(impuestos incluidos\), un promedio de \$200\.000 por noche/)
    assert.doesNotMatch(msg, /por noche\.? .*400\.000|400\.000 por noche/)
    bot.restore()
})

test('B3 el precio de catálogo (base) jamás se usa como cotización definitiva cuando la lectura de tarifas no se verificó', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => (q.table === 'core_unit_daily_rates' ? { data: null, error: { message: 'boom', code: 'XX000' } } : undefined)
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
    await bot.send('precio')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /está disponible/)
    assert.match(msg, /no pude calcular el valor exacto/)
    assert.doesNotMatch(msg, /50\.000|100\.000/, 'ni la tarifa base ni base × noches')
    bot.restore()
})

test('B4 unidad con disponibilidad verificada pero tarifa no verificable: se nombra libre SIN importe y se deriva, en los 4 idiomas', async () => {
    for (const idioma of ['es', 'en', 'de', 'pt']) {
        const bot = await loadBot()
        bot.db.hooks.onQuery = q => (q.table === 'core_unit_daily_rates' && deUnidad(q, 'u2') ? { data: null, error: { message: 'boom', code: 'XX000' } } : undefined)
        bot.claude.queue.push(claudeOk(listar({ unit_codes: ['CAB1', 'CAB2'], idioma })))
        await bot.send('x')
        const msg = bot.guestMessages()[0]
        const [antes, despues] = msg.split(/\n\n/)
        assert.ok(antes.includes('Cabaña 1'), idioma)
        assert.ok(/Cabaña 2/.test(msg) && !/- Cabaña 2/.test(msg), `${idioma}: Cabaña 2 sin línea de precio`)
        assert.equal((msg.match(/\$\s?\d/g) ?? []).length, 2, `${idioma}: sólo los dos importes de la Cabaña 1`) // total y promedio
        assert.ok(despues.length > 0)
        assert.equal(bot.conv().status, 'human', idioma)
        assert.equal(bot.karinaNotices().length, 1, idioma)
        bot.restore()
    }
})

const IDIOMAS = {
    es: { positivo: /La Cabaña 2 \(hasta 4 personas\) está disponible del .* \(2 noches\)\. El valor total es \$100\.000 \(impuestos incluidos\), un promedio de \$50\.000 por noche/, libre: /La Cabaña 2 \(hasta 4 personas\) está disponible del .* para 2 personas/, negativo: /Cabaña 2 no está disponible/, lista: /- Cabaña 2 \(hasta 4 personas\): \$100\.000 en total \(promedio \$50\.000 por noche\)/ },
    en: { positivo: /Cabaña 2 \(up to 4 guests\) is available .*\(2 nights\)\. The total price is \$100\.000 CLP \(taxes included\), an average of \$50\.000 CLP per night/, libre: /Cabaña 2 \(up to 4 guests\) is available .* for 2 guests/, negativo: /Unfortunately Cabaña 2 is not available/, lista: /- Cabaña 2 \(up to 4 guests\): \$100\.000 CLP total, an average of \$50\.000 CLP per night/ },
    de: { positivo: /Cabaña 2 \(bis zu 4 Personen\) ist .* verfügbar \(2 Nächte\)\. Der Gesamtpreis beträgt \$100\.000 CLP \(inklusive Steuern\), durchschnittlich \$50\.000 CLP pro Nacht/, libre: /Cabaña 2 \(bis zu 4 Personen\) ist .* verfügbar \(2 Nächte\) für 2 Personen/, negativo: /Leider ist Cabaña 2 .* nicht verfügbar/, lista: /- Cabaña 2 \(bis zu 4 Personen\): \$100\.000 CLP insgesamt, durchschnittlich \$50\.000 CLP pro Nacht/ },
    pt: { positivo: /Cabaña 2 \(até 4 pessoas\) está disponível .*\(2 noites\)\. O valor total é \$100\.000 CLP \(impostos incluídos\), em média \$50\.000 CLP por noite/, libre: /Cabaña 2 \(até 4 pessoas\) está disponível .* para 2 pessoas/, negativo: /Infelizmente Cabaña 2 não está disponível/, lista: /- Cabaña 2 \(até 4 pessoas\): \$100\.000 CLP no total, em média \$50\.000 CLP por noite/ },
}
for (const [idioma, c] of Object.entries(IDIOMAS)) {
    test(`B5 resultados positivos y negativos en ${idioma}: plantillas del servidor, una sola llamada al modelo`, async () => {
        const consulta = async (marcador, preparar = () => {}) => {
            const bot = await loadBot()
            preparar(bot)
            bot.claude.queue.push(claudeOk(marcador), claudeOk('texto del modelo que NO debe usarse'))
            await bot.send('consulta')
            assert.equal(bot.claude.calls.length, 1, 'una sola llamada: la del marcador')
            const msg = bot.guestMessages()[0]
            assert.doesNotMatch(msg, /texto del modelo/)
            bot.restore()
            return msg
        }
        assert.match(await consulta(cotizar({ unit_code: 'CAB2', idioma })), c.positivo, 'cotización')
        assert.match(await consulta(verificar({ unit_code: 'CAB2', idioma })), c.libre, 'libre con grupo')
        assert.match(await consulta(listar({ unit_codes: ['CAB2'], idioma })), c.lista, 'listado')
        assert.match(await consulta(verificar({ unit_code: 'CAB2', idioma }), b => b.db.reservations.push(fila('u2', IN, OUT))), c.negativo, 'negativo')
    })
}

test('B6 reducción efectiva de llamadas a Claude: una por resultado comercial (antes dos), también cuando el resultado es negativo o sin grupo', async () => {
    const casos = [
        [cotizar({ unit_code: 'CAB1' }), b => {}],
        [verificar({ unit_code: 'CAB1' }), b => {}],
        [listar({ unit_codes: ['CAB1', 'CAB2'] }), b => {}],
        [cotizar({ unit_code: 'CAB1', personas: undefined }), b => {}],
        [verificar({ unit_code: 'CAB1' }), b => b.db.reservations.push(fila('u1', IN, OUT))],
        [listar({ unit_codes: [] }), b => ['u1', 'u2', 'u3'].forEach(u => b.db.reservations.push(fila(u, IN, OUT)))],
    ]
    let total = 0
    for (const [m, preparar] of casos) {
        const bot = await loadBot()
        preparar(bot)
        bot.claude.queue.push(claudeOk(m), claudeOk('no debería llamarse'))
        await bot.send('consulta')
        assert.equal(bot.claude.calls.length, 1, m.slice(0, 25))
        total += bot.claude.calls.length
        bot.restore()
    }
    assert.equal(total, casos.length)
})

test('B7 una unidad cuya capacidad no es apropiada para el grupo no se comunica como disponible (con y sin ALTERNATIVAS_ENABLED)', async () => {
    for (const interruptor of ['false', 'true']) {
        const bot = await loadBot({ ALTERNATIVAS_ENABLED: interruptor })
        bot.claude.queue.push(claudeOk(listar({ unit_codes: ['CAB1', 'CAB2', 'TINY1'], personas: 5 })))
        await bot.send('somos 5')
        const msg = bot.guestMessages()[0]
        assert.match(msg, /- Cabaña 1 \(hasta 6 personas\)/, interruptor)
        assert.doesNotMatch(msg, /Cabaña 2|Tiny House/, interruptor)
        bot.restore()
        const b2 = await loadBot({ ALTERNATIVAS_ENABLED: interruptor })
        b2.claude.queue.push(claudeOk(verificar({ unit_code: 'TINY1', personas: 5 })))
        await b2.send('somos 5, la tiny')
        assert.doesNotMatch(b2.guestMessages()[0], /Tiny House 1 .*está disponible del/, interruptor)
        b2.restore()
    }
})

test('B8 ALTERNATIVAS_ENABLED=false: ninguna lectura de alternativas; las lecturas de verificación y la capacidad siguen activas', async () => {
    const bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
    const lecturas = []
    bot.db.hooks.onQuery = q => { if (esAdisp(q)) lecturas.push(q.filters.filter(f => f[0] === 'lt' || f[0] === 'gt').map(f => f.join(':')).join(',')) }
    bot.db.reservations.push(fila('u2', IN, OUT))
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2' })))
    await bot.send('cabaña 2')
    assert.match(bot.guestMessages()[0], /Cabaña 2 no está disponible/)
    const pedidas = `lt:check_in:${OUT},gt:check_out:${IN}`
    assert.ok(lecturas.length >= 1 && lecturas.every(l => l === pedidas), 'sólo lecturas de las fechas pedidas')
    bot.restore()
})

test('B9 la auditoría de textos sin marcador sigue activa como defensa adicional (respuesta que afirma disponibilidad sin verificar)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(`¡Claro! La Cabaña 2 está disponible del ${IN} al ${OUT} y cuesta $90.000.`), claudeOk('Insisto: la Cabaña 2 está disponible y cuesta $90.000.'))
    await bot.send('¿tienen la cabaña 2?')
    assert.equal(bot.guestMessages()[0], T.noVerificable('es'))
    assert.equal(bot.db.reservations.length, 0)
    bot.restore()
})

// ═══ C. Plazo real de lectura ════════════════════════════════════════════════════════════════════════════════════

test('C1 conPlazo: al vencer aborta la señal, devuelve el resultado «no verificado» y descarta la respuesta tardía', async () => {
    let disparar = null, limpiado = false
    let seña = null, resolverTarde = null
    const lectura = conPlazo(
        1000,
        signal => { seña = signal; return new Promise(r => { resolverTarde = r }) },
        () => 'VENCIDA',
        (f, ms) => { assert.equal(ms, 1000); disparar = f; return 7 },
        t => { assert.equal(t, 7); limpiado = true },
    )
    assert.equal(seña.aborted, false)
    disparar()
    assert.equal(await lectura, 'VENCIDA')
    assert.equal(seña.aborted, true, 'cancelación efectiva: la señal se abortó')
    assert.equal(limpiado, true)
    resolverTarde('TARDE') // respuesta tardía: ya no importa (no lanza, no cambia el resultado)
    // a tiempo: devuelve la lectura y limpia el temporizador
    let limpio2 = false
    assert.equal(await conPlazo(1000, async () => 'OK', () => 'VENCIDA', () => 1, () => { limpio2 = true }), 'OK')
    assert.equal(limpio2, true)
    // un rechazo tardío tras vencer no queda sin manejar
    let f3 = null, rechazar = null
    const l3 = conPlazo(10, () => new Promise((_, rej) => { rechazar = rej }), () => 'VENCIDA', f => { f3 = f; return 1 }, () => {})
    f3(); assert.equal(await l3, 'VENCIDA'); rechazar(new Error('tardío'))
    await new Promise(r => setTimeout(r, 5))
})

test('C2 consulta que no responde: se cancela con el plazo restante del turno; no verificada, sin reserva ni pago; una sola derivación', async () => {
    const bot = await loadBot()
    const reloj = relojSimulado()
    const señales = []
    try {
        bot.db.hooks.onQuery = q => { if (esAdisp(q)) { señales.push(q); return new Promise(() => {}) } }
        bot.claude.queue.push(async () => { reloj.offset += 31200; return claudeOk(cotizar({ unit_code: 'CAB2' })) }) // quedan ~1,8 s del turno
        await bot.send('cotiza la cabaña 2')
    } finally { reloj.restore() }
    assert.equal(señales.length, 1, 'una sola lectura (sin reintento: ya no queda presupuesto)')
    assert.equal(señales[0].abortada, true, 'la consulta fue cancelada con su señal (abortSignal)')
    assert.ok(bot.logs.some(l => /lectura_vencida punto=disponibilidad_unidad plazo_ms=1[5-9]\d\d/.test(l)), bot.logs.filter(l => /lectura/.test(l)).join('|'))
    assert.deepEqual(bot.guestMessages(), [T.noVerificable('es')])
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(bot.db.reservations.length, 0)
    assert.equal(createPayments(bot).length, 0)
    bot.restore()
})

test('C3 respuesta tardía de la consulta: llega después del plazo y se descarta (no convierte la lectura en «libre»)', async () => {
    const bot = await loadBot()
    const reloj = relojSimulado()
    try {
        bot.db.hooks.onQuery = q => esAdisp(q)
            ? new Promise(res => setTimeout(() => res({ data: [], error: null, count: 0 }), 2600)) // responderá «sin conflictos» demasiado tarde
            : undefined
        bot.claude.queue.push(async () => { reloj.offset += 31200; return claudeOk(verificar({ unit_code: 'CAB2' })) })
        await bot.send('cabaña 2')
    } finally { reloj.restore() }
    assert.deepEqual(bot.guestMessages(), [T.noVerificable('es')])
    assert.doesNotMatch(bot.guestMessages()[0], /disponible\b(?!idad)/)
    assert.ok(bot.logs.some(l => /lectura_vencida/.test(l)))
    bot.restore()
})

test('C4 sin plazo suficiente no se inicia ni la primera lectura (se usa el respaldo localizado)', async () => {
    const bot = await loadBot()
    const reloj = relojSimulado()
    let lecturas = 0
    try {
        bot.db.hooks.onQuery = q => { if (esAdisp(q) || q.table === 'core_unit_daily_rates') lecturas++ }
        bot.claude.queue.push(async () => { reloj.offset += 32000; return claudeOk(cotizar({ unit_code: 'CAB2' })) }) // quedan ~1 s (< 1,5 s)
        await bot.send('cotiza')
    } finally { reloj.restore() }
    assert.equal(lecturas, 0, 'ninguna lectura de disponibilidad ni de tarifas')
    assert.ok(bot.logs.some(l => /lectura_sin_plazo punto=disponibilidad_unidad/.test(l)))
    assert.deepEqual(bot.guestMessages(), [T.noVerificable('es')])
    assert.equal(bot.db.reservations.length, 0)
    bot.restore()
})

test('C5 el presupuesto se recalcula DESPUÉS de comprobar la propiedad del lock: si esa comprobación lo agota no hay reintento', async () => {
    const bot = await loadBot()
    const reloj = relojSimulado()
    let lecturas = 0, consumido = false
    try {
        bot.db.hooks.onQuery = q => {
            if (esAdisp(q)) { lecturas++; return { data: null, error: { message: 'fetch failed' } } } // transitorio: pediría reintento
            // la lectura del lock (comprobación de propiedad previa al reintento) tarda 30 s del turno: quedan 3 s (< 4 s)
            if (q.table === 'core_chat_conversations' && q.action === 'select' && q.cols?.includes('processing_lock_until') && lecturas === 1 && !consumido) { consumido = true; reloj.offset += 30000 }
        }
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
        await bot.send('cotiza')
    } finally { reloj.restore() }
    assert.equal(lecturas, 1, 'sin segunda lectura')
    assert.ok(bot.logs.some(l => /lectura_sin_reintento punto=disponibilidad_unidad motivo=sin_presupuesto_tras_propiedad/.test(l)), bot.logs.filter(l => /lectura/.test(l)).join('|'))
    assert.deepEqual(bot.guestMessages(), [T.noVerificable('es')])
    bot.restore()
})

test('C6 pérdida del lock durante la comprobación previa al reintento: no se reintenta, no se responde y no se notifica', async () => {
    const bot = await loadBot()
    let lecturas = 0
    bot.db.hooks.onQuery = q => {
        if (esAdisp(q)) { lecturas++; return { data: null, error: { message: 'fetch failed' } } }
    }
    bot.db.hooks.onStatusRead = () => {}
    bot.claude.queue.push(async () => claudeOk(cotizar({ unit_code: 'CAB2' })))
    const previo = bot.db.hooks.onQuery
    bot.db.hooks.onQuery = q => { const r = previo(q); if (r && esAdisp(q)) bot.conv().processing_lock_until = 'lock-otro-turno'; return r }
    await bot.send('cotiza')
    assert.equal(lecturas, 1)
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(bot.karinaNotices().length, 0)
    assert.equal(bot.conv().processing_lock_until, 'lock-otro-turno')
    bot.restore()
})

test('C7 máximo un reintento por lectura transitoria; las escrituras y la ruta de reserva no se reintentan', async () => {
    // lectura de disponibilidad: dos fallas transitorias → exactamente 2 lecturas
    let bot = await loadBot()
    let n = 0
    bot.db.hooks.onQuery = q => { if (esAdisp(q)) { n++; return { data: null, error: { message: 'fetch failed' } } } }
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
    await bot.send('cotiza')
    assert.equal(n, 2)
    bot.restore()
    // ruta de reserva: una falla transitoria → UNA lectura, sin reintento, sin reserva ni pago
    bot = await loadBot()
    n = 0
    bot.db.hooks.onQuery = q => { if (esAdisp(q)) { n++; return { data: null, error: { message: 'fetch failed' } } } }
    bot.claude.queue.push(claudeOk(`Perfecto. ${RESERVA()}`))
    await bot.send('confirmo')
    assert.equal(n, 1, 'la creación de la reserva no se reintenta')
    assert.equal(bot.db.reservations.length, 0)
    assert.equal(createPayments(bot).length, 0)
    bot.restore()
})

test('C8 camino normal: cada lectura registra su latencia y plazo sin datos personales', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
    await bot.send('Soy Ana Prueba, +56911111111')
    const lineas = bot.logs.filter(l => /\[whatsapp-bot\] lectura punto=/.test(l))
    assert.ok(lineas.length >= 2) // disponibilidad + tarifas
    for (const l of lineas) {
        assert.match(l, /punto=(disponibilidad_unidad|tarifas) ms=\d+ plazo_ms=\d+ resultado=ok conversation_id=/)
        assert.doesNotMatch(l, /Ana|Prueba|\+56|56911111111/)
    }
    bot.restore()
})

// ═══ D. Desglose incompleto de huéspedes ═════════════════════════════════════════════════════════════════════════

test('D1 totalPersonas: total explícito, desglose completo, desglose parcial, contradicción y cantidad desconocida', () => {
    // total explícito
    assert.deepEqual(totalPersonas({ personas: 4 }), { total: 4, estado: 'ok' })
    // desglose completo
    assert.deepEqual(totalPersonas({ adultos: 2, ninos: 2 }), { total: 4, estado: 'ok' })
    assert.deepEqual(totalPersonas({ adultos: 2, ninos: 0 }), { total: 2, estado: 'ok' }) // «sin niños» declarado explícitamente
    assert.deepEqual(totalPersonas({ adultos: 1, ninos: 2, personas: 3 }), { total: 3, estado: 'ok' })
    // desglose parcial sin total: el campo omitido NO es cero
    assert.deepEqual(totalPersonas({ adultos: 2 }), { total: null, estado: 'parcial' })
    assert.deepEqual(totalPersonas({ ninos: 2 }), { total: null, estado: 'parcial' })
    assert.deepEqual(totalPersonas({ adultos: 2, ninos: null }), { total: null, estado: 'parcial' })
    assert.deepEqual(totalPersonas({ adultos: 2, ninos: undefined }), { total: null, estado: 'parcial' })
    // desglose parcial + total explícito coherente: vale el total explícito
    assert.deepEqual(totalPersonas({ adultos: 2, personas: 4 }), { total: 4, estado: 'ok' })
    assert.deepEqual(totalPersonas({ ninos: 2, personas: 4 }), { total: 4, estado: 'ok' })
    // contradicciones
    for (const x of [{ adultos: 5, personas: 4 }, { ninos: 4, personas: 4 }, { adultos: 0 }, { adultos: 1, ninos: 2, personas: 2 }, { adultos: 0, ninos: 2 }, { adultos: -1 }, { ninos: 1.5 }, { adultos: '2.5' }, { adultos: 'dos', ninos: 1 }]) {
        assert.equal(totalPersonas(x).estado, 'inconsistente', JSON.stringify(x))
    }
    // desconocida
    assert.deepEqual(totalPersonas({}), { total: null, estado: 'falta' })
    assert.deepEqual(totalPersonas({ personas: null, adultos: undefined }), { total: null, estado: 'falta' })
})

test('D2 familia con niños: adultos + niños completos se suman y la capacidad se verifica con el total', async () => {
    const casos = [
        { grupo: { adultos: 2, ninos: 2 }, unit: 'CAB2', cabe: true },   // 4 en una cabaña de 4
        { grupo: { adultos: 2, ninos: 3 }, unit: 'CAB2', cabe: false },  // 5 > 4
        { grupo: { adultos: 1, ninos: 2 }, unit: 'TINY1', cabe: false }, // 3 > 2
        { grupo: { adultos: 2, ninos: 0 }, unit: 'TINY1', cabe: true },  // «sin niños»
    ]
    for (const { grupo, unit, cabe } of casos) {
        const bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: unit, personas: undefined, ...grupo })))
        await bot.send('familia')
        const msg = bot.guestMessages()[0]
        if (cabe) assert.match(msg, /está disponible del/, JSON.stringify(grupo))
        else assert.match(msg, /admite hasta \d personas y ustedes son \d/, JSON.stringify(grupo))
        bot.restore()
    }
})

test('D3 desglose parcial: se puede verificar que la unidad está libre, pero NO se afirma que cabe ni se avanza a la reserva; se pregunta el total', async () => {
    for (const idioma of ['es', 'en', 'de', 'pt']) {
        for (const grupo of [{ adultos: 2 }, { ninos: 2 }]) {
            for (const marcador of [verificar, cotizar]) {
                const bot = await loadBot()
                bot.claude.queue.push(claudeOk(marcador({ unit_code: 'CAB2', personas: undefined, idioma, ...grupo })))
                await bot.send('hola')
                const msg = bot.guestMessages()[0]
                assert.ok(msg.includes(T.pedirPersonas(idioma)), `${idioma} ${JSON.stringify(grupo)}`)
                assert.doesNotMatch(msg, /para \d personas|for \d guests|nombre completo|full name|vollständigen Namen|nome completo/i)
                assert.equal(bot.claude.calls.length, 1)
                assert.equal(bot.db.reservations.length, 0)
                assert.equal(createPayments(bot).length, 0)
                bot.restore()
            }
        }
    }
})

test('D4 total explícito válido junto con desglose parcial coherente: vale el total; contradictorio: sólo se pide aclarar', async () => {
    let bot = await loadBot()
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', personas: 4, adultos: 2 })))
    await bot.send('somos 4, 2 adultos')
    assert.match(bot.guestMessages()[0], /Cabaña 2 \(hasta 4 personas\) está disponible.* para 4 personas/s)
    bot.restore()
    for (const grupo of [{ personas: 3, adultos: 5 }, { personas: 3, ninos: 3 }, { personas: 2, adultos: 1, ninos: 2 }]) {
        bot = await loadBot()
        const lecturas = []
        bot.db.hooks.onQuery = q => { if (esAdisp(q) || q.table === 'core_unit_daily_rates') lecturas.push(q.table) }
        bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', ...grupo })))
        await bot.send('somos')
        assert.deepEqual(bot.guestMessages(), [T.aclararPersonas('es')], JSON.stringify(grupo))
        assert.deepEqual(lecturas, [])
        bot.restore()
    }
})

test('D5 LISTAR_PRECIOS con desglose parcial: lista lo libre con su capacidad pero sin afirmar que sirve; pregunta el total', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ unit_codes: ['CAB1', 'CAB2', 'TINY1'], personas: undefined, adultos: 2 })))
    await bot.send('somos 2 adultos')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /- Cabaña 1 \(hasta 6 personas\)/); assert.match(msg, /- Tiny House 1 \(hasta 2 personas\)/)
    assert.ok(msg.includes(T.pedirPersonas('es')))
    assert.doesNotMatch(msg, /¿Cuál te acomoda más\?/)
    bot.restore()
})

test('D6 ##RESERVA_LISTA## con desglose parcial, contradictorio o ausente: no se crea la reserva ni el enlace de pago; se pide aclarar el total', async () => {
    for (const grupo of [{ personas: undefined, adultos: 2 }, { personas: undefined, ninos: 1 }, { personas: 2, adultos: 1, ninos: 2 }, { personas: undefined }, { personas: 'dos' }, { personas: -1 }]) {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(`Perfecto. ${RESERVA(grupo)}`))
        await bot.send('Confirmo')
        assert.equal(bot.db.reservations.length, 0, JSON.stringify(grupo))
        assert.equal(createPayments(bot).length, 0, JSON.stringify(grupo))
        assert.deepEqual(bot.guestMessages(), [T.aclararPersonas('es')], JSON.stringify(grupo))
        assert.equal(bot.conv().status, 'bot', 'no hace falta derivar: sólo se pide el dato')
        bot.restore()
    }
})

test('D7 ##RESERVA_LISTA## con desglose completo o total explícito: se crea con el total correcto y respeta la capacidad', async () => {
    let bot = await loadBot()
    await pedirConfirmacion(bot, RESERVA({ personas: undefined, adultos: 2, ninos: 1, unidad_codigo: 'CAB2' }))
    bot.claude.queue.push(claudeOk(`Perfecto. ${RESERVA({ personas: undefined, adultos: 2, ninos: 1, unidad_codigo: 'CAB2' })}`))
    await bot.send('Confirmo')
    const r = bot.db.reservations.find(x => x.status === 'inquiry')
    assert.ok(r, 'reserva creada')
    assert.equal(r.adults, 3, 'el total que ocupa plaza (política existente: se registra en adults)')
    assert.equal(createPayments(bot).length, 1)
    bot.restore()
    // 2 adultos + 3 niños = 5 > 4 de la Cabaña 2: no se reserva
    bot = await loadBot()
    bot.claude.queue.push(claudeOk(`Perfecto. ${RESERVA({ personas: undefined, adultos: 2, ninos: 3, unidad_codigo: 'CAB2' })}`))
    await bot.send('Confirmo')
    assert.equal(bot.db.reservations.length, 0)
    assert.equal(createPayments(bot).length, 0)
    bot.restore()
})

test('D8 las instrucciones del modelo piden el total explícito o el desglose COMPLETO y prohíben suponer cero', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Hola'))
    await bot.send('hola')
    const sistema = bot.claude.calls[0].body.system
    assert.match(sistema, /Envía SIEMPRE el total explícito \("personas"\) o el desglose COMPLETO/)
    assert.match(sistema, /NO envíes un desglose parcial ni supongas que el dato que falta es cero/)
    assert.match(sistema, /"adultos" y "ninos" JUNTOS/)
    bot.restore()
})
