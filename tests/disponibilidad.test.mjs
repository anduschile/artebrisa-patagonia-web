// Lote 2 — disponibilidad: solapamiento, límite de filas, paginación, errores y comparación antes/después.
import test from 'node:test'
import assert from 'node:assert/strict'
import { crearClienteFalso } from './helpers/postgrest-fake.mjs'
import { leerConflictos, leerReservasSolapadas, TAMANO_PAGINA } from '../src/data/disponibilidad.js'
import { buscarUnidades } from '../src/data/busqueda.js'

const hoyMs = Date.parse('2026-12-05T12:00:00Z')
const ID = n => `r-${String(n).padStart(6, '0')}`
const res = (n, unit_id, check_in, check_out, status = 'confirmed') => ({ id: ID(n), unit_id, check_in, check_out, status, created_at: '2026-01-01T00:00:00Z' })

// Catálogo real (capacidades verificadas en producción el 2026-12-05).
const CAPS = { 'CAB-CHILCO': 5, 'CAB-CIRUELILLO': 6, 'CAB-FLOR-DE-NOTRO': 4, 'CAB-LUPINO': 5, 'DEP-1': 5, 'DEP-2': 3, 'DEP-3': 4, 'DEP-4': 5, 'TINY-CALAFATE': 2, 'TINY-MARGARITA': 2, 'TINY-NIRRE': 2, 'TINY-VIOLETA': 2 }
const UNIDADES = Object.entries(CAPS).map(([code, capacity_total]) => ({ id: code, code, name: code, unit_type: 'cabana', capacity_total, is_active: true }))

// Réplica del comportamiento ANTERIOR (sin filtro check_out, sin paginación) para comparar.
async function conflictosLegacy(client, { unit_id = null, check_in, check_out }) {
    let q = client.from('core_reservations').select('unit_id, check_in, check_out, status, created_at').in('status', ['inquiry', 'confirmed', 'blocked']).lt('check_in', check_out)
    if (unit_id) q = q.eq('unit_id', unit_id)
    const { data, error } = await q
    if (error) throw new Error(error.message)
    const hace4h = hoyMs - 4 * 3600 * 1000
    return (data || []).filter(r => !(r.status === 'inquiry' && new Date(r.created_at).getTime() < hace4h) && r.check_out > check_in)
}

/** 1.200 reservas antiguas (2024–2025, ya terminadas) repartidas entre las unidades + algunas futuras. */
function datasetGrande() {
    const filas = []
    const codes = Object.keys(CAPS)
    for (let i = 0; i < 1200; i++) {
        const dia = (i % 28) + 1, mes = (i % 12) + 1, anio = i % 2 ? 2024 : 2025
        const ci = `${anio}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`
        const co = `${anio}-${String(mes).padStart(2, '0')}-${String(Math.min(dia + 2, 28)).padStart(2, '0')}`
        filas.push(res(i, codes[i % 12], ci, co, i % 5 ? 'confirmed' : 'blocked'))
    }
    // Futuras (se insertan al final: un servidor que recorta a 1000 las dejaría fuera).
    filas.push(res(5000, 'CAB-CHILCO', '2027-01-10', '2027-01-15'))
    filas.push(res(5001, 'DEP-2', '2027-01-12', '2027-01-14', 'blocked'))
    return filas
}

test('1.200 reservas antiguas no alteran la disponibilidad futura (con límite de filas de 1.000)', async () => {
    const client = crearClienteFalso({ core_reservations: datasetGrande() }, { maxRows: 1000 })
    const conflictos = await leerConflictos(client, { check_in: '2027-01-11', check_out: '2027-01-13' }, hoyMs)
    assert.deepEqual(conflictos.map(r => r.unit_id).sort(), ['CAB-CHILCO', 'DEP-2'])
    // Las antiguas no aparecen: el servidor ya las descartó con check_out > entrada solicitada.
    assert.ok(conflictos.every(r => r.check_out > '2027-01-11'))
})

test('el comportamiento ANTERIOR sí fallaba: el límite de filas dejaba fuera reservas futuras (falsa disponibilidad)', async () => {
    const client = crearClienteFalso({ core_reservations: datasetGrande() }, { maxRows: 1000 })
    const antes = await conflictosLegacy(client, { check_in: '2027-01-11', check_out: '2027-01-13' })
    assert.equal(antes.length, 0, 'sin el filtro, 1.202 filas con check_in < salida se recortan a 1.000 y las futuras desaparecen')
    const despues = await leerConflictos(client, { check_in: '2027-01-11', check_out: '2027-01-13' }, hoyMs)
    assert.equal(despues.length, 2)
})

test('la consulta incorpora los filtros esperados y pide solo columnas no personales', async () => {
    const client = crearClienteFalso({ core_reservations: [] })
    await leerReservasSolapadas(client, { unit_id: 'U1', check_in: '2027-02-01', check_out: '2027-02-05' })
    const f = client.llamadas[0].f
    assert.deepEqual(f.find(x => x[0] === 'gt'), ['gt', 'check_out', '2027-02-01'])
    assert.deepEqual(f.find(x => x[0] === 'lt'), ['lt', 'check_in', '2027-02-05'])
    assert.deepEqual(f.find(x => x[0] === 'in'), ['in', 'status', ['inquiry', 'confirmed', 'blocked']])
    assert.deepEqual(f.find(x => x[0] === 'eq'), ['eq', 'unit_id', 'U1'])
    assert.deepEqual(client.llamadas[0].orden, ['id', true])
})

test('paginación: con un límite de servidor menor que la página se leen todas las filas', async () => {
    const filas = Array.from({ length: 1234 }, (_, i) => res(i, `U${i % 3}`, '2027-03-01', '2027-03-09'))
    for (const maxRows of [1000, 500, 137, 7]) {
        const client = crearClienteFalso({ core_reservations: filas }, { maxRows })
        const out = await leerReservasSolapadas(client, { check_in: '2027-03-02', check_out: '2027-03-05' })
        assert.equal(out.length, 1234, `maxRows=${maxRows}`)
        assert.equal(new Set(out.map(r => r.id)).size, 1234, 'sin duplicados')
    }
    assert.ok(TAMANO_PAGINA <= 1000)
})

test('errores de consulta o lecturas incompletas lanzan error: nunca disponibilidad', async () => {
    const filas = [res(1, 'U1', '2027-03-01', '2027-03-09')]
    await assert.rejects(leerConflictos(crearClienteFalso({ core_reservations: filas }, { fallar: 'timeout' }), { check_in: '2027-03-02', check_out: '2027-03-05' }), /timeout/)
    await assert.rejects(leerConflictos(crearClienteFalso({ core_reservations: filas }, { sinConteo: true }), { check_in: '2027-03-02', check_out: '2027-03-05' }), /total/)
    await assert.rejects(leerConflictos(crearClienteFalso({ core_reservations: filas }, { maxRows: 0 }), { check_in: '2027-03-02', check_out: '2027-03-05' }), /incompleta/)
    const sinData = { from: () => ({ select() { return this }, in() { return this }, lt() { return this }, gt() { return this }, order() { return this }, range() { return this }, eq() { return this }, then: ok => Promise.resolve({ data: null, error: null, count: 1 }).then(ok) }) }
    await assert.rejects(leerConflictos(sinData, { check_in: '2027-03-02', check_out: '2027-03-05' }), /inválida/)
})

test('buscarUnidades: un error de reservas no devuelve unidades como disponibles', async () => {
    const client = crearClienteFalso({ core_units: UNIDADES, core_reservations: [] })
    const roto = { from: t => t === 'core_reservations' ? crearClienteFalso({}, { fallar: 'caído' }).from(t) : client.from(t) }
    await assert.rejects(buscarUnidades(roto, { check_in: '2027-03-02', check_out: '2027-03-05', guests: 2 }), /caído/)
    const sinUnidades = { from: () => crearClienteFalso({}, { fallar: 'caído' }).from('x') }
    await assert.rejects(buscarUnidades(sinUnidades, { check_in: '2027-03-02', check_out: '2027-03-05', guests: 2 }), /caído/)
})

test('consultas (inquiry) vencidas no bloquean; las vigentes sí; confirmed/blocked siempre', async () => {
    const vieja = { ...res(1, 'A', '2027-04-01', '2027-04-05', 'inquiry'), created_at: '2026-12-05T07:00:00Z' } // 5 h
    const vigente = { ...res(2, 'B', '2027-04-01', '2027-04-05', 'inquiry'), created_at: '2026-12-05T10:00:00Z' } // 2 h
    const fija = res(3, 'C', '2027-04-01', '2027-04-05', 'blocked')
    const c = await leerConflictos(crearClienteFalso({ core_reservations: [vieja, vigente, fija] }), { check_in: '2027-04-02', check_out: '2027-04-03' }, hoyMs)
    assert.deepEqual(c.map(r => r.unit_id).sort(), ['B', 'C'])
})

// ── 24 rangos de fechas: antes (legacy) vs después ──
test('24 rangos: mismo resultado que antes sin truncamiento, y casos límite correctos', async () => {
    const reservas = [res(1, 'U1', '2027-05-10', '2027-05-15'), res(2, 'U2', '2027-05-20', '2027-05-22'), res(3, 'U1', '2027-06-01', '2027-06-08', 'blocked'), res(4, 'U3', '2026-01-01', '2026-01-05')]
    const client = crearClienteFalso({ core_reservations: reservas }, { maxRows: 100000 })
    const rangos = [
        ['2027-05-05', '2027-05-10', false], // sale el día que entra otra: sin conflicto
        ['2027-05-15', '2027-05-18', false], // entra el día que sale otra: sin conflicto
        ['2027-05-09', '2027-05-11', true], ['2027-05-14', '2027-05-16', true], ['2027-05-10', '2027-05-15', true],
        ['2027-05-11', '2027-05-12', true], ['2027-05-01', '2027-05-30', true], ['2027-05-01', '2027-05-05', false],
        ['2027-05-16', '2027-05-19', false], ['2027-05-19', '2027-05-21', true], ['2027-05-22', '2027-05-25', false],
        ['2027-05-21', '2027-05-23', true], ['2027-05-31', '2027-06-01', false], ['2027-05-31', '2027-06-02', true],
        ['2027-06-07', '2027-06-09', true], ['2027-06-08', '2027-06-12', false], ['2027-07-01', '2027-07-05', false],
        ['2026-01-04', '2026-01-06', true], ['2026-01-05', '2026-01-07', false], ['2025-12-30', '2026-01-02', true],
        ['2027-05-14', '2027-05-21', true], ['2027-05-15', '2027-05-20', false], ['2027-05-22', '2027-06-01', false], ['2027-05-09', '2027-05-10', false],
    ]
    assert.equal(rangos.length, 24)
    for (const [ci, co, esperado] of rangos) {
        const antes = await conflictosLegacy(client, { check_in: ci, check_out: co })
        const despues = await leerConflictos(client, { check_in: ci, check_out: co }, hoyMs)
        assert.equal(despues.length > 0, esperado, `${ci}→${co}`)
        assert.deepEqual(despues.map(r => r.id).sort(), antes.map(r => r.id).sort(), `igual que antes: ${ci}→${co}`)
    }
})

test('búsqueda: exceso de capacidad usa la capacidad real del catálogo (máx. 6) y no consulta reservas', async () => {
    const client = crearClienteFalso({ core_units: UNIDADES, core_reservations: [] })
    const r7 = await buscarUnidades(client, { check_in: '2027-03-02', check_out: '2027-03-05', guests: 7 })
    assert.deepEqual({ over: r7.overCapacity, max: r7.maxCapacity, n: r7.available.length }, { over: true, max: 6, n: 0 })
    assert.ok(!client.llamadas.some(l => l.tabla === 'core_reservations'))
    const r12 = await buscarUnidades(client, { check_in: '2027-03-02', check_out: '2027-03-05', guests: 12 })
    assert.equal(r12.overCapacity, true)
})

test('búsqueda: un grupo válido (6) no se rechaza; solo cabe en la unidad de 6', async () => {
    const client = crearClienteFalso({ core_units: UNIDADES, core_reservations: [] })
    const r = await buscarUnidades(client, { check_in: '2027-03-02', check_out: '2027-03-05', guests: 6 })
    assert.equal(r.overCapacity, false)
    assert.deepEqual(r.available.map(u => u.code), ['CAB-CIRUELILLO'])
    const r5 = await buscarUnidades(client, { check_in: '2027-03-02', check_out: '2027-03-05', guests: 5 })
    assert.deepEqual(r5.available.map(u => u.code).sort(), ['CAB-CHILCO', 'CAB-CIRUELILLO', 'CAB-LUPINO', 'DEP-1', 'DEP-4'])
})

test('búsqueda: sin disponibilidad por fechas es distinto de exceso de capacidad', async () => {
    const ocupadas = UNIDADES.map((u, i) => res(i, u.id, '2027-03-01', '2027-03-09'))
    const client = crearClienteFalso({ core_units: UNIDADES, core_reservations: ocupadas })
    const r = await buscarUnidades(client, { check_in: '2027-03-02', check_out: '2027-03-05', guests: 2 }, hoyMs)
    assert.deepEqual({ over: r.overCapacity, n: r.available.length }, { over: false, n: 0 })
})

test('catálogo con capacidad desconocida: error técnico, nunca un máximo inventado', async () => {
    const units = [{ id: 'X', code: 'X', capacity_total: null, is_active: true }, { id: 'Y', code: 'Y', capacity_total: 3, is_active: true }]
    for (const guests of [2, 50]) {
        const client = crearClienteFalso({ core_units: units, core_reservations: [] })
        await assert.rejects(buscarUnidades(client, { check_in: '2027-03-02', check_out: '2027-03-05', guests }), /capacidad/)
        assert.equal(client.llamadas.filter(l => l.tabla === 'core_reservations').length, 0)
    }
})

test('paginación: total cambiante, páginas repetidas y conteos inválidos nunca confirman disponibilidad', async () => {
    const params = { check_in: '2027-03-02', check_out: '2027-03-05' }
    const a = res(1, 'U1', '2027-03-01', '2027-03-09')
    const b = res(2, 'U2', '2027-03-01', '2027-03-09')
    function respuestas(pages) {
        let n = 0
        return { from() {
            const q = { select() { return q }, in() { return q }, lt() { return q }, gt() { return q },
                order() { return q }, range() { return q }, eq() { return q },
                then(resolve, reject) { return Promise.resolve(pages[n++]).then(resolve, reject) } }
            return q
        } }
    }
    await assert.rejects(leerReservasSolapadas(respuestas([
        { data: [a], count: 2 }, { data: [b], count: 1 },
    ]), params), /total cambió/)
    await assert.rejects(leerReservasSolapadas(respuestas([
        { data: [a], count: 2 }, { data: [a], count: 2 },
    ]), params), /repetida/)
    for (const count of [NaN, Infinity, -1, 1.5, '2']) {
        await assert.rejects(leerReservasSolapadas(respuestas([{ data: [], count }]), params), /total válido/)
    }
    await assert.rejects(leerReservasSolapadas(respuestas([{ data: [a, b], count: 1 }]), params), /inconsistente/)
    await assert.rejects(leerReservasSolapadas(respuestas([
        { data: [a], count: 2 }, { data: [], count: 2 },
    ]), params), /incompleta/)
})

test('el máximo requiere el catálogo completo incluso si el servidor solo entrega 7 unidades por página', async () => {
    const units = Array.from({ length: 25 }, (_, i) => ({
        id: 'U-' + String(i).padStart(3, '0'), code: 'U-' + i, capacity_total: 2, is_active: true,
    }))
    units.push({ id: 'Z-ULTIMA', code: 'GRANDE', capacity_total: 6, is_active: true })
    const client = crearClienteFalso({ core_units: units, core_reservations: [] }, { maxRows: 7 })
    const r = await buscarUnidades(client, { check_in: '2027-03-02', check_out: '2027-03-05', guests: 6 })
    assert.equal(r.overCapacity, false)
    assert.equal(r.maxCapacity, 6)
    assert.deepEqual(r.available.map(u => u.code), ['GRANDE'])
    assert.equal(client.llamadas.filter(q => q.tabla === 'core_units').length, 4)
})
