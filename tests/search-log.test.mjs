// Lote 4 — registro de búsquedas: validación estricta, Edge Function (handler), cliente web y parámetros de GA4.
// Datos ficticios; ninguna llamada de red real.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'vite'
import { validarEvento, fechaUtc } from '../supabase/functions/_shared/search-log.ts'
import { manejarSolicitud } from '../supabase/functions/log-search/handler.ts'
import {
    armarEventoBusqueda, enviarEvento, registrarBusqueda, confirmarPresentacion, telemetriaHabilitada, tramoAnticipacion, mesEntrada,
} from '../src/lib/searchLog.js'

const dia = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10)
const HOY = dia(0)
const base = (o = {}) => ({
    type: 'log', id: randomUUID(), source: 'web_home', scope: 'general', lang: 'es', check_in: dia(30), check_out: dia(33), guests: 2, nights: 3,
    result: 'available', none_reason: null, result_count: 2, unit_codes: ['CAB-LUPINO', 'TINY-VIOLETA'], totals: { 'CAB-LUPINO': 270000, 'TINY-VIOLETA': 210000 },
    rates_status: 'ok', error_code: null, client_version: 'abc123def456', ...o,
})
// Códigos REALES de alojamiento (core_units de producción) + los ficticios que usan estas pruebas.
const REALES = ['CAB-1', 'CAB-2', 'CAB-CHILCO', 'CAB-CIRUELILLO', 'CAB-FLOR-DE-NOTRO', 'CAB-LUPINO', 'DEP-1', 'DEP-2', 'DEP-3', 'DEP-4', 'TINY-CALAFATE', 'TINY-MARGARITA', 'TINY-NIRRE', 'TINY-VIOLETA']
const CODIGOS_TEST = new Set([...REALES, 'CAB1', 'TINY1', 'A1', 'B2'])
const val = (b, origen = 'publico', codigosUnidad = CODIGOS_TEST) => validarEvento(b, { hoy: HOY, origen, codigosUnidad })
const ninguna = o => base({ result: 'none', none_reason: 'occupied', result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested', ...o })

// ── Validación ───────────────────────────────────────────────────────────────
test('validación: eventos legítimos de cada tipo se aceptan y se normalizan', () => {
    for (const b of [
        base(), ninguna(), ninguna({ none_reason: 'capacity', guests: 40 }),
        base({ result: 'error', error_code: 'availability_error', none_reason: null, result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested' }),
        base({ rates_status: 'error', error_code: 'rates_error', totals: {} }),                                   // disponibilidad válida, tarifas fallidas
        base({ rates_status: 'partial', totals: { 'CAB-LUPINO': 270000 } }),
        base({ source: 'web_unit', scope: 'unit', result_count: 1, unit_codes: ['CAB-LUPINO'], totals: { 'CAB-LUPINO': 270000 } }),
        base({ source: 'web_trek', lang: null, guests: null }),
        base({ source: 'smoke_test' }),
    ]) {
        const r = val(b)
        assert.equal(r.ok, true, JSON.stringify(b) + JSON.stringify(r))
        assert.equal(r.tipo, 'log')
    }
    assert.deepEqual(val({ type: 'rendered', id: randomUUID() }).tipo, 'rendered')
})

test('validación: el endpoint público NO puede suplantar al chatbot; el bot solo registra chatbot', () => {
    const bot = base({ source: 'chatbot', scope: 'unit', lang: null, guests: null, result_count: 1, unit_codes: ['CAB1'], totals: { CAB1: 270000 } })
    assert.equal(val(bot, 'publico').motivo, 'fuente_invalida')
    assert.equal(val(bot, 'bot').ok, true)
    assert.equal(val(base(), 'bot').motivo, 'fuente_invalida')
    assert.equal(val({ type: 'rendered', id: randomUUID() }, 'bot').ok, false) // el chatbot no marca presentaciones por este camino
    for (const f of ['Chatbot', 'CHATBOT', 'chatbot ', 'chat bot', 'web_home;chatbot']) assert.equal(val(base({ source: f })).ok, false, f)
})

test('validación: se rechazan cuerpos malformados y campos no permitidos (lista permitida)', () => {
    for (const mal of [null, undefined, 'x', 5, [], [base()], true]) assert.equal(val(mal).ok, false)
    const extras = {
        ip: '1.2.3.4', user_agent: 'Mozilla', session_id: 'abc', visitor_id: 'v', device_id: 'd', conversation_id: 'c', phone: '+56911111111',
        email: 'a@b.c', name: 'Ana', message: 'hola', prompt: 'p', response: 'r', error_message: 'boom', card: '4111', payment: 'x', whatsapp_id: 'w',
        rendered_at: new Date().toISOString(), created_at: new Date().toISOString(), __proto__x: 1,
    }
    for (const [k, v] of Object.entries(extras)) {
        const r = val({ ...base(), [k]: v })
        assert.equal(r.ok, false, `campo ${k} debía rechazarse`)
        assert.equal(r.motivo, 'campo_no_permitido')
    }
    assert.equal(val({ ...base(), type: 'otro' }).ok, false)
    assert.equal(val({ type: 'rendered', id: randomUUID(), extra: 1 }).ok, false)
})

test('validación: identificador, fechas, noches, huéspedes e idioma', () => {
    const casos = {
        id_invalido: [{ id: 'no-es-uuid' }, { id: '00000000-0000-0000-0000-000000000000' }, { id: 5 }, { id: randomUUID().toUpperCase() }],
        fecha_invalida: [{ check_in: '2027-02-30' }, { check_in: '30-01-2027' }, { check_out: 'mañana' }, { check_in: null }],
        fechas_invertidas: [{ check_in: dia(33), check_out: dia(30) }, { check_out: dia(30) }],
        fecha_pasada: [{ check_in: dia(-5), check_out: dia(-2) }],
        fecha_lejana: [{ check_in: dia(2000), check_out: dia(2003) }],
        estadia_larga: [{ check_out: dia(100), nights: 70 }],
        noches_incoherentes: [{ nights: 2 }, { nights: 3.5 }, { nights: '3' }, { nights: null }],
        huespedes_invalidos: [{ guests: 0 }, { guests: 100 }, { guests: -1 }, { guests: 2.5 }, { guests: '2' }],
        idioma_invalido: [{ lang: 'fr' }, { lang: 'ES' }, { lang: 5 }],
        alcance_invalido: [{ scope: 'otro' }, { scope: null }],
        alcance_incoherente: [{ source: 'web_unit' }, { source: 'web_home', scope: 'unit' }],
    }
    for (const [motivo, lista] of Object.entries(casos)) for (const o of lista) {
        const r = val(base(o))
        assert.equal(r.ok, false, `${motivo}: ${JSON.stringify(o)}`)
        assert.equal(r.motivo, motivo, JSON.stringify(o))
    }
    assert.equal(val(base({ check_in: dia(-1), check_out: dia(2) })).ok, true) // holgura de un día por la zona horaria
    assert.ok(Number.isNaN(fechaUtc('2027-13-01')))
})

test('validación: coherencia de resultado, unidades, tarifas e importes', () => {
    const malos = {
        'disponible sin unidades': base({ unit_codes: [], result_count: 0, totals: {} }),
        'cantidad distinta de unidades': base({ result_count: 5 }),
        'unidad repetida': base({ unit_codes: ['A', 'A'], result_count: 2, totals: { A: 270000 } }),
        'código con símbolos': base({ unit_codes: ['A B'], result_count: 1, totals: {} }),
        'más de una unidad en alcance unit': base({ source: 'web_unit', scope: 'unit' }),
        'importe de unidad que no está': base({ totals: { OTRA: 270000 } }),
        'importe cero': base({ totals: { 'CAB-LUPINO': 0 } }),
        'importe negativo': base({ totals: { 'CAB-LUPINO': -270000 } }),
        'importe decimal': base({ totals: { 'CAB-LUPINO': 270000.5 } }),
        'importe texto': base({ totals: { 'CAB-LUPINO': '270000' } }),
        'importe inverosímil por noche (muy bajo)': base({ totals: { 'CAB-LUPINO': 500 } }),
        'importe inverosímil por noche (muy alto)': base({ totals: { 'CAB-LUPINO': 9_999_999_999 } }),
        'importes con tarifas en error': base({ rates_status: 'error', error_code: 'rates_error' }),
        'tarifas en error sin código': base({ rates_status: 'error', totals: {} }),
        'tarifas ok con código de error': base({ error_code: 'rates_error' }),
        'sin disponibilidad con importes': ninguna({ totals: { A: 100000 } }),
        'sin disponibilidad sin motivo': ninguna({ none_reason: null }),
        'sin disponibilidad con motivo inválido': ninguna({ none_reason: 'otro' }),
        'motivo en un resultado disponible': base({ none_reason: 'occupied' }),
        'exceso de capacidad sin huéspedes': ninguna({ none_reason: 'capacity', guests: null }),
        'sin disponibilidad con tarifas': ninguna({ rates_status: 'ok' }),
        'error sin código': base({ result: 'error', result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested' }),
        'error con código libre (texto)': base({ result: 'error', error_code: 'connect ECONNREFUSED 10.0.0.1:5432', result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested' }),
        'resultado inválido': base({ result: 'maybe' }),
        'unidad scope unit con tarifas ok sin importe': base({ source: 'web_unit', scope: 'unit', result_count: 1, unit_codes: ['CAB-LUPINO'], totals: {} }),
        'demasiadas unidades': base({ unit_codes: Array.from({ length: 21 }, (_, i) => `U${i}`), result_count: 21, totals: {} }),
    }
    for (const [n, b] of Object.entries(malos)) assert.equal(val(b).ok, false, n)
})

test('validación: la fila resultante contiene SOLO los campos del esquema', () => {
    const r = val(base())
    assert.deepEqual(Object.keys(r.fila).sort(), ['check_in', 'check_out', 'client_version', 'error_code', 'guests', 'id', 'lang', 'nights', 'none_reason', 'rates_status', 'result', 'result_count', 'scope', 'source', 'totals', 'unit_codes'])
})

// ── Edge Function (handler) ──────────────────────────────────────────────────
function entorno({ registrar, marcar, codigos } = {}) {
    const llamadas = { registrar: [], marcar: [] }
    const deps = {
        hoy: () => HOY,
        codigosUnidad: codigos ?? (async () => CODIGOS_TEST),
        registrar: registrar ?? (async fila => { llamadas.registrar.push(fila); return 'inserted' }),
        marcarPresentada: marcar ?? (async id => { llamadas.marcar.push(id); return 'marked' }),
    }
    const post = (cuerpo, headers = {}) => manejarSolicitud(new Request('https://x.supabase.co/functions/v1/log-search', {
        method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://artebrisapatagonia.com', ...headers },
        body: typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo),
    }), deps)
    return { llamadas, deps, post }
}

test('handler: una búsqueda válida registra UNA fila; los campos de la fila son solo los permitidos', async () => {
    const { llamadas, post } = entorno()
    const b = base()
    const res = await post(b)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, status: 'inserted' })
    assert.equal(llamadas.registrar.length, 1)
    assert.equal(llamadas.registrar[0].id, b.id)
    assert.equal('type' in llamadas.registrar[0], false)
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://artebrisapatagonia.com')
})

test('handler: payloads malformados, campos extra y suplantación del chatbot se rechazan SIN tocar la base', async () => {
    const { llamadas, post } = entorno()
    for (const cuerpo of ['{no json', '[]', 'null', '"texto"', JSON.stringify({ ...base(), ip: '1.1.1.1' }), JSON.stringify(base({ source: 'chatbot' })),
        JSON.stringify({ ...base(), user_agent: 'x' }), JSON.stringify(base({ nights: 99 })), '']) {
        const res = await post(cuerpo)
        assert.equal(res.status, 400, cuerpo.slice(0, 60))
        const j = await res.json()
        assert.equal(j.ok, false)
        assert.equal(j.error, 'invalid')
    }
    assert.equal(llamadas.registrar.length + llamadas.marcar.length, 0)
})

test('handler: método, tipo de contenido y tamaño', async () => {
    const { llamadas, deps, post } = entorno()
    assert.equal((await manejarSolicitud(new Request('https://x/f', { method: 'GET' }), deps)).status, 405)
    assert.equal((await manejarSolicitud(new Request('https://x/f', { method: 'PUT', body: '{}' }), deps)).status, 405)
    const pre = await manejarSolicitud(new Request('https://x/f', { method: 'OPTIONS', headers: { origin: 'https://artebrisapatagonia.com' } }), deps)
    assert.equal(pre.status, 204)
    assert.equal((await post(JSON.stringify(base()), { 'content-type': 'text/plain' })).status, 415)
    assert.equal((await post(JSON.stringify({ ...base(), relleno: 'x'.repeat(5000) }))).status, 413)
    assert.equal(llamadas.registrar.length, 0)
})

test('handler: límite diario → 429; duplicado → 200; error interno → 500 sin filtrar detalles', async () => {
    const lim = entorno({ registrar: async () => 'limit' })
    assert.equal((await lim.post(base())).status, 429)
    const dup = entorno({ registrar: async () => 'duplicate' })
    const r = await dup.post(base()); assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: true, status: 'duplicate' })
    const fallo = entorno({ registrar: async () => { throw new Error('password authentication failed for user "postgres" host 10.1.2.3') } })
    const res = await fallo.post(base())
    assert.equal(res.status, 500)
    const txt = await res.text()
    assert.doesNotMatch(txt, /password|postgres|10\.1/)
})

test('handler: la confirmación de presentación se valida y se reenvía una vez; el CORS no es autenticación', async () => {
    const { llamadas, post } = entorno()
    const id = randomUUID()
    const res = await post({ type: 'rendered', id })
    assert.equal(res.status, 200)
    assert.deepEqual(llamadas.marcar, [id])
    assert.equal((await post({ type: 'rendered', id: 'x' })).status, 400)
    // Un origen ajeno no se rechaza (CORS solo es política del navegador), pero no recibe permiso CORS.
    const ajeno = await post(base(), { origin: 'https://evil.example' })
    assert.equal(ajeno.status, 200)
    assert.equal(ajeno.headers.get('access-control-allow-origin'), 'https://artebrisapatagonia.com')
})

// ── Cliente web ──────────────────────────────────────────────────────────────
const CFG = { url: 'https://abc.supabase.co', anonKey: 'anon-ficticia' }
const datos = (o = {}) => ({ id: randomUUID(), source: 'web_home', scope: 'general', lang: 'es', checkIn: dia(30), checkOut: dia(33), guests: 2,
    resultado: { tipo: 'disponible', unidades: [{ code: 'CAB-LUPINO', total: 270000 }, { code: 'TINY-VIOLETA', total: 210000 }] }, ...o })

test('cliente: todo evento armado desde un resultado real pasa la validación del servidor', () => {
    const resultados = [
        { tipo: 'disponible', unidades: [{ code: 'A1', total: 270000 }, { code: 'B2', total: 210000 }] },
        { tipo: 'disponible', unidades: [{ code: 'A1', total: 270000 }, { code: 'B2', total: null }] },     // parcial
        { tipo: 'disponible', unidades: [{ code: 'A1', total: null }] },                                      // tarifas no verificables
        { tipo: 'disponible', unidades: [{ code: 'A1', total: 0 }, { code: 'B2', total: NaN }] },
        { tipo: 'disponible', unidades: [{ code: 'A1', total: null }], tarifas: 'no_calculadas' },
        { tipo: 'ninguna', motivo: 'occupied' }, { tipo: 'ninguna', motivo: 'capacity' },
        { tipo: 'error', codigo: 'availability_error' }, { tipo: 'error', codigo: 'unexpected_error' },
    ]
    for (const resultado of resultados) {
        const ev = armarEventoBusqueda(datos({ resultado }))
        const v = val(ev)
        assert.equal(v.ok, true, JSON.stringify(resultado) + JSON.stringify(v))
    }
})

test('cliente: precios y disponibilidad coinciden con el resultado; lo no verificado no se registra como válido', () => {
    const ok = armarEventoBusqueda(datos())
    assert.deepEqual(ok.unit_codes, ['CAB-LUPINO', 'TINY-VIOLETA'])
    assert.deepEqual(ok.totals, { 'CAB-LUPINO': 270000, 'TINY-VIOLETA': 210000 })
    assert.equal(ok.rates_status, 'ok'); assert.equal(ok.result_count, 2); assert.equal(ok.nights, 3)
    const falla = armarEventoBusqueda(datos({ resultado: { tipo: 'disponible', unidades: [{ code: 'A1', total: null }, { code: 'B2', total: null }] } }))
    assert.deepEqual(falla.totals, {}); assert.equal(falla.rates_status, 'error'); assert.equal(falla.error_code, 'rates_error'); assert.equal(falla.result, 'available')
    const parcial = armarEventoBusqueda(datos({ resultado: { tipo: 'disponible', unidades: [{ code: 'A1', total: 100000 }, { code: 'B2', total: null }] } }))
    assert.deepEqual(parcial.totals, { A1: 100000 }); assert.equal(parcial.rates_status, 'partial')
    const cap = armarEventoBusqueda(datos({ guests: 30, resultado: { tipo: 'ninguna', motivo: 'capacity' } }))
    const occ = armarEventoBusqueda(datos({ resultado: { tipo: 'ninguna', motivo: 'occupied' } }))
    assert.deepEqual([cap.result, cap.none_reason, cap.error_code], ['none', 'capacity', null])
    assert.deepEqual([occ.result, occ.none_reason, occ.error_code], ['none', 'occupied', null])
    assert.equal(armarEventoBusqueda(datos({ checkOut: dia(30) })), null)  // búsqueda inválida: no se registra
    assert.equal(armarEventoBusqueda(datos({ resultado: { tipo: 'disponible', unidades: [] } })), null)
})

test('cliente: telemetría apagada por defecto, nunca en vista previa de solo lectura', () => {
    assert.equal(telemetriaHabilitada({ flag: undefined, readOnly: undefined, url: CFG.url }), false)
    assert.equal(telemetriaHabilitada({ flag: 'false', readOnly: undefined, url: CFG.url }), false)
    assert.equal(telemetriaHabilitada({ flag: 'true', readOnly: 'true', url: CFG.url }), false)
    assert.equal(telemetriaHabilitada({ flag: 'true', readOnly: undefined, url: undefined }), false)
    assert.equal(telemetriaHabilitada({ flag: 'true', readOnly: undefined, url: 'javascript:alert(1)' }), false)
    assert.equal(telemetriaHabilitada({ flag: 'true', readOnly: undefined, url: CFG.url }), true)
    // Sin configuración inyectada (build de pruebas sin flag), registrarBusqueda NO toca la red.
    const antes = globalThis.fetch; let llamadas = 0
    globalThis.fetch = async () => { llamadas++; return new Response('{}') }
    return registrarBusqueda(datos()).then(r => { globalThis.fetch = antes; assert.equal(r, false); assert.equal(llamadas, 0) })
})

test('cliente: el fallo del registro no bloquea ni lanza (error de red, 500, timeout) y no reintenta', async () => {
    let n = 0
    const rechaza = async () => { n++; throw new TypeError('Failed to fetch') }
    assert.equal(await enviarEvento(armarEventoBusqueda(datos()), { ...CFG, fetchImpl: rechaza }), false)
    assert.equal(n, 1)
    n = 0
    assert.equal(await enviarEvento({}, { ...CFG, fetchImpl: async () => { n++; return new Response('{}', { status: 500 }) } }), false)
    assert.equal(n, 1)
    // Colgado: el timeout acotado lo corta.
    const colgado = (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new DOMException('abort', 'AbortError'))))
    const t0 = Date.now()
    assert.equal(await enviarEvento({}, { ...CFG, fetchImpl: colgado, timeoutMs: 60 }), false)
    assert.ok(Date.now() - t0 < 1500)
})

test('cliente: la misma búsqueda (mismo UUID) se envía una sola vez; la presentación se confirma una vez y solo si hubo registro', async () => {
    const enviadas = []
    const fetchImpl = async (url, init) => { enviadas.push(JSON.parse(init.body)); return new Response('{"ok":true}', { status: 200 }) }
    const d = datos()
    const [a, b, c] = await Promise.all([registrarBusqueda(d, { ...CFG, fetchImpl }), registrarBusqueda(d, { ...CFG, fetchImpl }), registrarBusqueda({ ...d }, { ...CFG, fetchImpl })])
    assert.deepEqual([a, b, c], [true, false, false])
    assert.equal(enviadas.filter(e => e.type === 'log').length, 1)

    const reg = Promise.resolve(true)
    assert.equal(await confirmarPresentacion(d.id, reg, { ...CFG, fetchImpl }), true)
    assert.equal(await confirmarPresentacion(d.id, reg, { ...CFG, fetchImpl }), false)
    assert.deepEqual(enviadas.filter(e => e.type === 'rendered'), [{ type: 'rendered', id: d.id }])

    // Si el registro falló, no se confirma nada.
    const e2 = datos(); const enviadas2 = []
    const f2 = async (u, init) => { enviadas2.push(init.body); return new Response('{}', { status: 500 }) }
    const r2 = registrarBusqueda(e2, { ...CFG, fetchImpl: f2 })
    assert.equal(await confirmarPresentacion(e2.id, r2, { ...CFG, fetchImpl: f2 }), false)
    assert.equal(enviadas2.length, 1) // solo el intento de registro
})

test('cliente: el payload enviado no incluye nada del visitante', async () => {
    let cuerpo
    await registrarBusqueda(datos(), { ...CFG, fetchImpl: async (u, init) => { cuerpo = init; return new Response('{}', { status: 200 }) } })
    const ev = JSON.parse(cuerpo.body)
    assert.deepEqual(Object.keys(ev).sort(), ['check_in', 'check_out', 'client_version', 'error_code', 'guests', 'id', 'lang', 'nights', 'none_reason', 'rates_status', 'result', 'result_count', 'scope', 'source', 'totals', 'type', 'unit_codes'])
    assert.equal(cuerpo.credentials, undefined) // sin cookies
    assert.deepEqual(Object.keys(cuerpo.headers).sort(), ['Authorization', 'Content-Type', 'apikey'])
})

// ── GA4 ──────────────────────────────────────────────────────────────────────
test('GA4: tramos y mes de entrada', () => {
    const hoy = '2026-12-05'
    assert.equal(tramoAnticipacion('2026-12-05', hoy), '0-7'); assert.equal(tramoAnticipacion('2026-12-12', hoy), '0-7')
    assert.equal(tramoAnticipacion('2026-12-13', hoy), '8-30'); assert.equal(tramoAnticipacion('2027-01-04', hoy), '8-30')
    assert.equal(tramoAnticipacion('2027-01-05', hoy), '31-90'); assert.equal(tramoAnticipacion('2027-03-05', hoy), '31-90')
    assert.equal(tramoAnticipacion('2027-03-06', hoy), '91-180'); assert.equal(tramoAnticipacion('2027-06-03', hoy), '91-180')
    assert.equal(tramoAnticipacion('2027-06-04', hoy), '181+'); assert.equal(tramoAnticipacion('2026-12-04', hoy), null)
    assert.equal(mesEntrada('2027-01-29'), 1); assert.equal(mesEntrada('2027-12-01'), 12); assert.equal(mesEntrada('x'), null)
})

test('GA4: check_availability conserva sus parámetros y suma los nuevos sin fechas, ids, unidades ni importes', async () => {
    const guardado = { id: process.env.VITE_GA4_ID, dbg: process.env.VITE_ANALYTICS_DEBUG }
    process.env.VITE_GA4_ID = 'G-TEST000'; process.env.VITE_ANALYTICS_DEBUG = 'true'
    const dl = []; const logOrig = console.log
    globalThis.window = { dataLayer: dl }
    globalThis.document = { getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}) }
    globalThis.localStorage = { getItem: () => null, setItem() {} }
    const server = await createServer({ configFile: false, envDir: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true } })
    console.log = () => {}
    try {
        const a = await server.ssrLoadModule('/src/lib/analytics.js')
        a.trackCheckAvailability({ guests: 2, nights: 3, available: true, resultCount: 2, pageType: 'home_search', checkInMonth: 1, leadTimeBucket: '31-90', searchSource: 'web_home' })
        a.trackCheckAvailability({ unitId: 'u-1', unitName: 'Cabaña Lupino', guests: 2, nights: 3, available: false, pageType: 'unit_detail' }) // llamada antigua, sin parámetros nuevos
        const eventos = dl.map(x => Array.from(x)).filter(x => x[0] === 'event' && x[1] === 'check_availability').map(x => x[2])
        assert.equal(eventos.length, 2)
        assert.deepEqual(eventos[0], { guests: 2, available: true, page_type: 'home_search', nights: 3, result_count: 2, checkin_month: 1, lead_time_bucket: '31-90', search_source: 'web_home' })
        assert.deepEqual(eventos[1], { guests: 2, available: false, page_type: 'unit_detail', unit_id: 'u-1', unit_name: 'Cabaña Lupino', nights: 3 })
        const texto = JSON.stringify(eventos[0])
        assert.doesNotMatch(texto, /\d{4}-\d{2}-\d{2}|[0-9a-f]{8}-[0-9a-f]{4}|CAB|\b270000\b/)
    } finally {
        console.log = logOrig
        await server.close()
        delete globalThis.window; delete globalThis.document; delete globalThis.localStorage
        for (const [k, v] of [['VITE_GA4_ID', guardado.id], ['VITE_ANALYTICS_DEBUG', guardado.dbg]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    }
})


// ── Lote 4 · correcciones de la revisión independiente ────────────────────────────────────────────────────────
test('validación: unit_codes solo admite códigos REALES de alojamiento (no basta una expresión regular)', () => {
    assert.equal(val(base(), 'publico', new Set(REALES)).ok, true)
    for (const falso of ['NOEXISTE', 'CAB-999', 'cab-lupino', 'Juan-Perez', 'ANA_SOTO_1', 'AAA', '56911111111', 'x@y.cl']) {
        const r = val(base({ result_count: 1, unit_codes: [falso], totals: { [falso]: 270000 } }), 'publico', new Set(REALES))
        assert.equal(r.ok, false, falso)
        assert.match(r.motivo, /unidad_desconocida|unidades_invalidas/)
    }
    // Sin conjunto de códigos verificable NO se acepta ninguna unidad (cierra por defecto).
    assert.equal(validarEvento(base(), { hoy: HOY, origen: 'publico' }).motivo, 'unidad_desconocida')
    // Los resultados sin unidades no necesitan el conjunto.
    assert.equal(validarEvento(ninguna(), { hoy: HOY, origen: 'publico' }).ok, true)
})

test('validación: client_version NUNCA se almacena: cualquier valor del navegador (teléfono, documento, versión) se ignora y la fila guarda null', () => {
    const valores = ['5691234567', '912345678', '+56912345678', '123456789', '0123456789', 'abc1234', '5e25fba0cf911ed3beb0e32ab8ce5d1d0743a149', 'v1.2.3', '1.0.0', 'local',
        '12345678', '12.345.678-5', '123456785', 'Ana Pérez', 'jurra@correo.cl', '<script>', 'a'.repeat(500), 123, 912345678, {}, [], true, '', null, undefined]
    for (const v of valores) {
        const r = val(base({ client_version: v }))
        assert.equal(r.ok, true, JSON.stringify(v))       // el registro funciona aunque la versión no pueda acreditarse
        assert.equal(r.fila.client_version, null, JSON.stringify(v))
        assert.doesNotMatch(JSON.stringify(r.fila), /912345678|5691234567|123456785|Ana|correo/)
    }
    assert.equal(val(base({ client_version: undefined })).fila.client_version, null)
})

test('validación: coherencia entre rates_status, unidades e importes cotizados', () => {
    const dos = { result_count: 2, unit_codes: ['CAB-LUPINO', 'TINY-VIOLETA'] }
    const t1 = { 'CAB-LUPINO': 270000 }, t2 = { ...t1, 'TINY-VIOLETA': 210000 }
    const casos = [
        [{ ...dos, rates_status: 'ok', totals: t2 }, true],
        [{ ...dos, rates_status: 'ok', totals: t1 }, false],            // ok pero falta una unidad
        [{ ...dos, rates_status: 'ok', totals: {} }, false],
        [{ ...dos, rates_status: 'partial', totals: t1 }, true],
        [{ ...dos, rates_status: 'partial', totals: t2 }, false],       // partial pero están todas
        [{ ...dos, rates_status: 'partial', totals: {} }, false],
        [{ ...dos, rates_status: 'not_requested', totals: t1 }, false],
        [{ ...dos, rates_status: 'not_requested', totals: {} }, true],
        [{ ...dos, rates_status: 'error', error_code: 'rates_error', totals: t1 }, false],
        [{ ...dos, rates_status: 'error', error_code: 'rates_error', totals: {} }, true],
        [{ ...dos, rates_status: 'invalid', error_code: 'quote_invalid', totals: {} }, false], // available no puede tener cotización inválida
    ]
    for (const [o, ok] of casos) assert.equal(val(base(o)).ok, ok, JSON.stringify(o))
})

test('validación: errores de la ficha — tarifas, cotización inválida y disponibilidad sin verificar; nunca se afirma disponibilidad', () => {
    const err = o => base({ source: 'web_unit', scope: 'unit', result: 'error', none_reason: null, result_count: 0, unit_codes: [], totals: {}, ...o })
    const buenos = [
        err({ rates_status: 'error', error_code: 'rates_error' }),
        err({ rates_status: 'invalid', error_code: 'quote_invalid' }),
        err({ rates_status: 'not_requested', error_code: 'availability_unverified' }),
        err({ rates_status: 'not_requested', error_code: 'availability_error' }),
    ]
    for (const b of buenos) assert.equal(val(b).ok, true, JSON.stringify(b))
    const malos = [
        err({ rates_status: 'not_requested', error_code: 'rates_error' }),
        err({ rates_status: 'error', error_code: 'quote_invalid' }),
        err({ rates_status: 'invalid', error_code: 'availability_error' }),
        err({ rates_status: 'ok', error_code: 'availability_unverified' }),
        err({ rates_status: 'error', error_code: null }),
        err({ rates_status: 'not_requested', error_code: null }),
        err({ rates_status: 'error', error_code: 'rates_error', result_count: 1, unit_codes: ['CAB-LUPINO'] }), // error con unidades = afirmaría disponibilidad
        err({ rates_status: 'error', error_code: 'rates_error', totals: { 'CAB-LUPINO': 270000 } }),         // importe inventado
    ]
    for (const b of malos) assert.equal(val(b).ok, false, JSON.stringify(b))
})

test('validación: valores arbitrarios y datos personales simulados en CUALQUIER campo se rechazan', () => {
    const pii = ['Ana Pérez', 'ana.perez@correo.cl', '+56 9 1234 5678', '12.345.678-5', '4111 1111 1111 1111', 'Calle Falsa 123', '1.2.3.4', 'Mozilla/5.0', 'sess-8f3a9b']
    const campos = ['source', 'scope', 'lang', 'result', 'none_reason', 'rates_status', 'error_code', 'check_in', 'check_out', 'guests', 'nights', 'result_count', 'id']
    for (const dato of pii) for (const campo of campos) {
        const r = val(base({ [campo]: dato }))
        assert.equal(r.ok, false, `${campo}=${dato}`)
    }
    for (const dato of pii) {
        assert.equal(val(base({ unit_codes: [dato, 'TINY-VIOLETA'], totals: { [dato]: 1, 'TINY-VIOLETA': 210000 } })).ok, false, `unit_codes ${dato}`)
        assert.equal(val(base({ totals: { [dato]: 270000 } })).ok, false, `totals ${dato}`)
        assert.equal(val({ ...base(), [dato]: dato }).ok, false, `clave ${dato}`)
        assert.equal(val({ ...base(), notes: { nombre: dato } }).ok, false)
    }
    // Una fila aceptada nunca contiene texto libre: solo valores de las listas cerradas, fechas, números y códigos reales.
    const f = val(base()).fila
    for (const [k, v] of Object.entries(f)) assert.ok(['string', 'number', 'object'].includes(typeof v) || v === null, k)
    assert.match(JSON.stringify(f), /^[\x20-\x7e]*$/)
})

test('handler: unit_codes se contrastan con los códigos reales; si no pueden leerse, 500 sin registrar; los resultados vacíos no los consultan', async () => {
    const a = entorno({ codigos: async () => new Set(REALES) })
    assert.equal((await a.post(base({ result_count: 1, unit_codes: ['NOEXISTE'], totals: { NOEXISTE: 270000 } }))).status, 400)
    assert.equal(a.llamadas.registrar.length, 0)
    assert.equal((await a.post(base())).status, 200)
    let consultas = 0
    const b = entorno({ codigos: async () => { consultas++; throw new Error('caída') } })
    assert.equal((await b.post(base())).status, 500)
    assert.equal(b.llamadas.registrar.length, 0)
    assert.equal((await b.post(ninguna())).status, 200)
    assert.equal(consultas, 1)                                           // solo la consulta con unidades los pidió
})

test('cliente: errores de ficha armados desde el resultado real pasan el servidor y no inventan disponibilidad ni importes', () => {
    for (const [codigo, tarifas] of [['rates_error', 'error'], ['quote_invalid', 'invalid'], ['availability_unverified', 'not_requested']]) {
        const ev = armarEventoBusqueda(datos({ source: 'web_unit', scope: 'unit', resultado: { tipo: 'error', codigo } }))
        assert.deepEqual([ev.result, ev.error_code, ev.rates_status, ev.result_count, ev.unit_codes, ev.totals], ['error', codigo, tarifas, 0, [], {}])
        assert.equal(val(ev).ok, true, codigo)
    }
})

test('cliente: nuevoIdBusqueda nunca lanza (con la telemetría apagada devuelve null sin tocar crypto)', async () => {
    const { nuevoIdBusqueda } = await import('../src/lib/searchLog.js')
    const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
    try {
        for (const crypto of [undefined, null, {}, { randomUUID() { throw new Error('boom') } }, { get randomUUID() { throw new Error('boom') } }]) {
            Object.defineProperty(globalThis, 'crypto', { value: crypto, configurable: true })
            assert.doesNotThrow(() => nuevoIdBusqueda())
            assert.equal(nuevoIdBusqueda(), null)
        }
    } finally { if (original) Object.defineProperty(globalThis, 'crypto', original) }
})
