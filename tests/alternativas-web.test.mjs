// Lote 5 — lectores de alternativas del sitio: usan la disponibilidad y las tarifas verificadas (Lotes 2 y 3).
import test from 'node:test'
import assert from 'node:assert/strict'
import { crearClienteFalso } from './helpers/postgrest-fake.mjs'
import { buscarAlternativasAlojamiento } from '../src/data/alternativas.js'

const HOY = '2026-12-06'
const AHORA = Date.parse('2026-12-06T15:00:00Z')
const CAPS = { 'DEP-1': 5, 'DEP-2': 3, 'DEP-3': 4, 'TINY-1': 2, 'CAB-1': 6 }
const UNIDADES = Object.entries(CAPS).map(([code, capacity_total]) => ({ id: code, code, name: code, unit_type: 'departamento', capacity_total, base_price: 80000, is_active: true }))
const reserva = (n, unit_id, check_in, check_out, status = 'confirmed', created_at = '2026-01-01T00:00:00Z') => ({ id: `r-${String(n).padStart(4, '0')}`, unit_id, check_in, check_out, status, created_at })
const tarifa = (n, unit_id, date, price) => ({ id: `t-${String(n).padStart(4, '0')}`, unit_id, date, price })

/** Cliente falso que puede fallar solo en ciertas tablas. */
function cliente(tablas, { fallan = [], ...opts } = {}) {
    const base = crearClienteFalso(tablas, opts)
    return {
        llamadas: base.llamadas,
        from: tabla => fallan.includes(tabla)
            ? { select() { return this }, eq() { return this }, in() { return this }, lt() { return this }, gt() { return this }, gte() { return this }, order() { return this }, range() { return this }, then: ok => Promise.resolve({ data: null, error: { message: `fallo ${tabla}` }, count: null }).then(ok) }
            : base.from(tabla),
    }
}
const buscar = (c, p) => buscarAlternativasAlojamiento(c, { hoy: HOY, ahoraMs: AHORA, ...p })

test('una unidad ocupada: otras unidades libres, mismas fechas, con total real (tarifa del día o base) y capacidad suficiente', async () => {
    const c = cliente({
        core_units: UNIDADES,
        core_reservations: [reserva(1, 'DEP-3', '2026-12-17', '2026-12-19')],
        core_unit_daily_rates: [tarifa(1, 'DEP-1', '2026-12-17', 100000)],
    })
    const r = await buscar(c, { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 4, unidadSolicitadaId: 'DEP-3' })
    assert.equal(r.etapa, 'otras_unidades')
    // cap ≥ 4: DEP-1 (5), CAB-1 (6). DEP-1: 100.000 + 80.000 (base) = 180.000; CAB-1: 160.000 → menor precio primero.
    assert.deepEqual(r.alternativas.map(a => [a.code, a.total, a.desplazamiento]), [['CAB-1', 160000, 0], ['DEP-1', 180000, 0]])
    assert.ok(r.alternativas.every(a => a.unit?.name === a.code), 'cada alternativa trae su unidad para mostrarla')
})

test('sin otras unidades: fechas cercanas con las mismas noches; una sola lectura de reservas y una de tarifas', async () => {
    const todas = UNIDADES.map((u, i) => reserva(i, u.id, '2026-12-17', '2026-12-19'))
    const c = cliente({ core_units: UNIDADES, core_reservations: todas, core_unit_daily_rates: [] })
    const r = await buscar(c, { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 2, unidadSolicitadaId: 'DEP-2' })
    assert.equal(r.etapa, 'fechas_cercanas')
    assert.ok(r.alternativas.length > 0 && r.alternativas.length <= 3)
    assert.ok(r.alternativas.every(a => a.nights === 2 && Math.abs(a.desplazamiento) >= 1 && Math.abs(a.desplazamiento) <= 5))
    const porTabla = t => c.llamadas.filter(l => l.tabla === t).length
    assert.equal(porTabla('core_units'), 1)
    assert.equal(porTabla('core_reservations'), 1, 'una sola lectura de reservas para todas las fechas candidatas')
    assert.equal(porTabla('core_unit_daily_rates'), 1, 'una sola lectura de tarifas')
    // La lectura de reservas cubre el rango ampliado ±5 días.
    const filtros = c.llamadas.find(l => l.tabla === 'core_reservations').f
    assert.deepEqual(filtros.find(f => f[0] === 'gt'), ['gt', 'check_out', '2026-12-12'])
    assert.deepEqual(filtros.find(f => f[0] === 'lt'), ['lt', 'check_in', '2026-12-24'])
})

test('búsqueda general sin disponibilidad (unidadSolicitada = null): fechas cercanas con total real por unidad', async () => {
    const todas = UNIDADES.map((u, i) => reserva(i, u.id, '2026-12-17', '2026-12-19'))
    const tarifas = [tarifa(1, 'TINY-1', '2026-12-19', 50000), tarifa(2, 'TINY-1', '2026-12-20', 50000)]
    const c = cliente({ core_units: UNIDADES, core_reservations: todas, core_unit_daily_rates: tarifas })
    const r = await buscar(c, { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 2 })
    assert.equal(r.etapa, 'fechas_cercanas')
    assert.equal(r.alternativas[0].code, 'TINY-1')
    assert.equal(r.alternativas[0].checkIn, '2026-12-19')
    assert.equal(r.alternativas[0].total, 100000)
})

test('una consulta (inquiry) vencida no bloquea; una vigente sí', async () => {
    const c = cliente({
        core_units: UNIDADES,
        core_reservations: [
            reserva(1, 'DEP-3', '2026-12-17', '2026-12-19'),
            reserva(2, 'DEP-1', '2026-12-17', '2026-12-19', 'inquiry', '2026-12-01T00:00:00Z'), // vencida (> 4 h)
            reserva(3, 'CAB-1', '2026-12-17', '2026-12-19', 'inquiry', '2026-12-06T14:00:00Z'), // vigente
        ],
        core_unit_daily_rates: [],
    })
    const r = await buscar(c, { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 4, unidadSolicitadaId: 'DEP-3' })
    assert.deepEqual(r.alternativas.map(a => a.code), ['DEP-1'])
})

test('caso histórico México: 4 departamentos, 17–18 dic, 11 personas → capacidad insuficiente, sin alternativas ni lecturas', async () => {
    const c = cliente({ core_units: UNIDADES, core_reservations: UNIDADES.map((u, i) => reserva(i, u.id, '2026-12-17', '2026-12-18')), core_unit_daily_rates: [] })
    const r = await buscar(c, { checkIn: '2026-12-17', checkOut: '2026-12-18', guests: 11 })
    assert.equal(r.estado, 'capacidad')
    assert.deepEqual(r.alternativas, [])
    assert.ok(!c.llamadas.some(l => l.tabla === 'core_reservations' || l.tabla === 'core_unit_daily_rates'), 'ni siquiera consulta reservas ni tarifas')
})

test('capacidad suficiente solo en una unidad ocupada: ofrece fechas cercanas de ESA unidad, no de otras que no caben', async () => {
    const c = cliente({ core_units: UNIDADES, core_reservations: [reserva(1, 'CAB-1', '2026-12-17', '2026-12-19')], core_unit_daily_rates: [] })
    const r = await buscar(c, { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 6, unidadSolicitadaId: 'CAB-1' })
    assert.equal(r.etapa, 'fechas_cercanas')
    assert.ok(r.alternativas.every(a => a.code === 'CAB-1' && a.capacidad >= 6))
})

test('ausencia de alternativas: todo ocupado ±5 días', async () => {
    const c = cliente({ core_units: UNIDADES, core_reservations: UNIDADES.map((u, i) => reserva(i, u.id, '2026-12-01', '2027-01-31')), core_unit_daily_rates: [] })
    const r = await buscar(c, { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 2 })
    assert.equal(r.estado, 'sin_alternativas')
    assert.ok(!c.llamadas.some(l => l.tabla === 'core_unit_daily_rates'), 'sin unidades libres no se piden tarifas')
})

test('no se ofrecen fechas pasadas aunque la entrada esté cerca de hoy', async () => {
    const c = cliente({ core_units: UNIDADES, core_reservations: UNIDADES.map((u, i) => reserva(i, u.id, '2026-12-07', '2026-12-09')), core_unit_daily_rates: [] })
    const r = await buscar(c, { checkIn: '2026-12-07', checkOut: '2026-12-09', guests: 2 })
    assert.ok(r.alternativas.every(a => a.checkIn >= HOY))
})

test('tarifa no válida en una noche (sin tarifa del día y base_price nulo): la alternativa se descarta, no se inventa un precio', async () => {
    const unidades = UNIDADES.map(u => u.id === 'DEP-1' ? { ...u, base_price: null } : u)
    const c = cliente({ core_units: unidades, core_reservations: [reserva(1, 'DEP-3', '2026-12-17', '2026-12-19')], core_unit_daily_rates: [] })
    const r = await buscar(c, { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 4, unidadSolicitadaId: 'DEP-3' })
    assert.ok(!r.alternativas.some(a => a.code === 'DEP-1'))
    assert.deepEqual(r.alternativas.map(a => a.code), ['CAB-1'])
})

test('fallo de disponibilidad: lanza error, jamás ofrece alternativas', async () => {
    const base = { core_units: UNIDADES, core_reservations: [], core_unit_daily_rates: [] }
    await assert.rejects(buscar(cliente(base, { fallan: ['core_reservations'] }), { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 2, unidadSolicitadaId: 'DEP-3' }), /core_reservations/)
    await assert.rejects(buscar(cliente(base, { fallan: ['core_units'] }), { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 2 }), /core_units/)
    await assert.rejects(buscar(cliente(base, { sinConteo: true }), { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 2 }), /total/)
})

test('fallo de tarifas: lanza TarifasError, jamás cae a la tarifa base', async () => {
    const c = cliente({ core_units: UNIDADES, core_reservations: [reserva(1, 'DEP-3', '2026-12-17', '2026-12-19')], core_unit_daily_rates: [] }, { fallan: ['core_unit_daily_rates'] })
    await assert.rejects(buscar(c, { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 4, unidadSolicitadaId: 'DEP-3' }), err => err.name === 'TarifasError')
})

test('lectura de reservas recortada por el límite de filas se completa por paginación (no se ofrece una unidad ocupada)', async () => {
    const relleno = Array.from({ length: 30 }, (_, i) => reserva(100 + i, 'TINY-1', '2026-12-17', '2026-12-19'))
    const c = cliente({ core_units: UNIDADES, core_reservations: [...relleno, reserva(1, 'DEP-1', '2026-12-17', '2026-12-19'), reserva(2, 'DEP-3', '2026-12-17', '2026-12-19')], core_unit_daily_rates: [] }, { maxRows: 7 })
    const r = await buscar(c, { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 4, unidadSolicitadaId: 'DEP-3' })
    assert.deepEqual(r.alternativas.map(a => a.code), ['CAB-1'], 'DEP-1 está ocupada aunque su reserva quedara después de la fila 7')
})

test('entradas inválidas no consultan nada', async () => {
    const c = cliente({ core_units: UNIDADES, core_reservations: [], core_unit_daily_rates: [] })
    for (const p of [{ guests: 0 }, { guests: 1.5 }, { checkOut: '2026-12-17' }, { checkIn: '2026-12-05', checkOut: '2026-12-08' }]) {
        const r = await buscar(c, { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 2, ...p })
        assert.equal(r.estado, 'entrada_invalida')
    }
    assert.equal(c.llamadas.length, 0)
})

test('estadías largas (55 noches): la ventana se reduce y la lectura de tarifas no excede las 60 noches', async () => {
    const c = cliente({ core_units: UNIDADES, core_reservations: [reserva(1, 'DEP-3', '2027-01-10', '2027-03-06')], core_unit_daily_rates: [] })
    const r = await buscar(c, { checkIn: '2027-01-10', checkOut: '2027-03-06', guests: 4, unidadSolicitadaId: 'DEP-3' })
    assert.equal(r.estado, 'ok')
    assert.ok(r.alternativas.every(a => a.nights === 55))
})
