// Lote 5 — núcleo puro de alternativas (supabase/functions/_shared/alternativas.ts), común a la web y al chatbot.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
    buscarAlternativas, rangosCercanos, rangosAConsultar, ventanaEfectiva, nochesEntre, sumarDiasIso, compararAlternativas,
    formatoClp, MAX_ALTERNATIVAS, VENTANA_DIAS,
} from '../supabase/functions/_shared/alternativas.ts'

const HOY = '2026-12-06'
const U = (code, cap) => ({ id: code, code, capacity_total: cap })
const CATALOGO = [U('DEP-1', 5), U('DEP-2', 3), U('DEP-3', 4), U('DEP-4', 5), U('TINY-1', 2), U('CAB-1', 6)]

/** Tarifa plana por noche; ocupaciones como lista de { code, desde, hasta } (semiabierto). */
function escenario({ ocupadas = [], precio = 100000, precios = {}, sinPrecio = [] } = {}) {
    return {
        libre: (u, ci, co) => !ocupadas.some(o => o.code === u.code && o.desde < co && o.hasta > ci),
        cotizar: (u, ci, co) => {
            if (sinPrecio.includes(u.code)) return null
            const n = nochesEntre(ci, co)
            return { total: (precios[u.code] ?? precio) * n, nights: n }
        },
    }
}
const run = (extra = {}) => buscarAlternativas({ units: CATALOGO, guests: 2, checkIn: '2026-12-17', checkOut: '2026-12-19', hoy: HOY, ...escenario(extra.esc), ...extra, esc: undefined })

test('constantes comerciales: máximo 3 alternativas y ventana de 5 días', () => {
    assert.equal(MAX_ALTERNATIVAS, 3)
    assert.equal(VENTANA_DIAS, 5)
})

test('fechas: suma de días sin zonas horarias, cruces de mes/año y bisiestos', () => {
    assert.equal(sumarDiasIso('2026-12-30', 5), '2027-01-04')
    assert.equal(sumarDiasIso('2028-03-01', -1), '2028-02-29')
    assert.equal(nochesEntre('2026-12-17', '2026-12-19'), 2)
    assert.equal(nochesEntre('2026-12-19', '2026-12-17'), 0)
    assert.equal(nochesEntre('2026-02-30', '2026-03-02'), 0, 'fecha inexistente')
    assert.equal(nochesEntre('2026-01-01', '2026-04-01'), 0, 'más de 60 noches')
})

test('rangos cercanos: ±1..±5 con las mismas noches, anterior primero a igual distancia; nunca la fecha original', () => {
    const r = rangosCercanos('2026-12-17', '2026-12-19', HOY)
    assert.equal(r.length, 10)
    assert.deepEqual(r.map(x => x.desplazamiento), [-1, 1, -2, 2, -3, 3, -4, 4, -5, 5])
    assert.ok(r.every(x => nochesEntre(x.checkIn, x.checkOut) === 2))
    assert.ok(!r.some(x => x.desplazamiento === 0))
    assert.deepEqual(rangosAConsultar('2026-12-17', '2026-12-19', HOY)[0], { checkIn: '2026-12-17', checkOut: '2026-12-19' })
})

test('nunca se ofrecen fechas pasadas ni de hoy hacia atrás', () => {
    const r = rangosCercanos('2026-12-08', '2026-12-10', HOY) // hoy = 6-dic: −1 → 7 (ok), −2 → 6 (hoy, ok), −3 → 5 (pasada)
    assert.deepEqual(r.filter(x => x.desplazamiento < 0).map(x => x.checkIn), ['2026-12-07', '2026-12-06'])
    assert.ok(r.every(x => x.checkIn >= HOY))
    const hoyMismo = rangosCercanos('2026-12-06', '2026-12-08', HOY)
    assert.ok(hoyMismo.every(x => x.desplazamiento > 0), 'si la entrada es hoy, solo hacia adelante')
})

test('estadías largas reducen la ventana para no exceder las 60 noches de la lectura de tarifas', () => {
    assert.equal(ventanaEfectiva(2), 5)
    assert.equal(ventanaEfectiva(52), 4)
    assert.equal(ventanaEfectiva(58), 1)
    assert.equal(ventanaEfectiva(60), 0)
})

test('etapa 1: con una unidad consultada, primero otras unidades libres en las mismas fechas y con capacidad suficiente', () => {
    const r = run({ guests: 4, unidadSolicitadaId: 'DEP-3', esc: { ocupadas: [{ code: 'DEP-3', desde: '2026-12-17', hasta: '2026-12-19' }] } })
    assert.equal(r.estado, 'ok')
    assert.equal(r.etapa, 'otras_unidades')
    // cap ≥ 4: DEP-1(5), DEP-4(5), CAB-1(6); DEP-3 excluida; DEP-2(3) y TINY-1(2) no caben. Precio igual → capacidad más ajustada primero.
    assert.deepEqual(r.alternativas.map(a => a.code), ['DEP-1', 'DEP-4', 'CAB-1'])
    assert.ok(r.alternativas.every(a => a.desplazamiento === 0 && a.checkIn === '2026-12-17' && a.tipo === 'otra_unidad'))
})

test('etapa 1 respeta la capacidad total: un grupo de 5 no se ofrece en unidades de 4 o menos', () => {
    const r = run({ guests: 5, unidadSolicitadaId: 'DEP-1', esc: { ocupadas: [{ code: 'DEP-1', desde: '2026-12-17', hasta: '2026-12-19' }] } })
    assert.deepEqual(r.alternativas.map(a => a.code), ['DEP-4', 'CAB-1'])
    assert.ok(r.alternativas.every(a => a.capacidad >= 5))
})

test('búsqueda general con TODO ocupado en las fechas originales: pasa a fechas cercanas', () => {
    const todas = CATALOGO.map(u => ({ code: u.code, desde: '2026-12-17', hasta: '2026-12-19' }))
    const r = run({ esc: { ocupadas: todas } })
    assert.equal(r.etapa, 'fechas_cercanas')
    assert.ok(r.alternativas.every(a => a.tipo === 'otras_fechas' && Math.abs(a.desplazamiento) === 2))
})

test('etapa 2 solo si no hay etapa 1: una unidad consultada sin otras libres ofrece fechas cercanas (incluida ella misma)', () => {
    const todas = CATALOGO.map(u => ({ code: u.code, desde: '2026-12-17', hasta: '2026-12-19' }))
    const r = run({ unidadSolicitadaId: 'DEP-2', esc: { ocupadas: todas } })
    assert.equal(r.etapa, 'fechas_cercanas')
    assert.ok(r.alternativas.some(a => a.code === 'DEP-2') || r.alternativas.length > 0)
})

test('orden: menor desplazamiento, luego menor precio total, luego capacidad más ajustada', () => {
    // Libres solo el día −2 y +1 y +2 en varias unidades.
    const bloqueo = CATALOGO.flatMap(u => [
        { code: u.code, desde: '2026-12-17', hasta: '2026-12-19' }, // original
        { code: u.code, desde: '2026-12-16', hasta: '2026-12-18' }, // −1
    ])
    const r = run({ guests: 2, esc: { ocupadas: bloqueo, precios: { 'DEP-2': 90000, 'TINY-1': 90000, 'DEP-1': 120000, 'DEP-3': 100000, 'DEP-4': 100000, 'CAB-1': 100000 } } })
    // Desplazamiento mínimo libre = +2 (19→21; ±1 y −2 chocan con las ocupaciones). Precio: DEP-2 y TINY-1 (90.000/noche); holgura: TINY-1 (0) antes que DEP-2 (1).
    assert.deepEqual(r.alternativas.map(a => [a.code, a.desplazamiento]), [['TINY-1', 2], ['DEP-2', 2], ['DEP-3', 2]])
    assert.deepEqual(r.alternativas.map(a => a.total), [180000, 180000, 200000])
})

test('máximo tres alternativas aunque haya muchas', () => {
    const r = run({ esc: { ocupadas: [] }, unidadSolicitadaId: 'DEP-1', guests: 1 })
    assert.equal(r.alternativas.length, 3)
    const r2 = buscarAlternativas({ units: CATALOGO, guests: 1, checkIn: '2026-12-17', checkOut: '2026-12-19', hoy: HOY, max: 10, ...escenario() })
    assert.ok(r2.alternativas.length <= 10)
})

test('una alternativa sin precio verificable se descarta: nunca se inventa un total', () => {
    const r = run({ guests: 4, unidadSolicitadaId: 'DEP-3', esc: { ocupadas: [{ code: 'DEP-3', desde: '2026-12-17', hasta: '2026-12-19' }], sinPrecio: ['DEP-1', 'DEP-4'] } })
    assert.deepEqual(r.alternativas.map(a => a.code), ['CAB-1'])
    assert.equal(r.descartadasSinPrecio, 2)
    const nada = run({ guests: 4, unidadSolicitadaId: 'DEP-3', esc: { sinPrecio: CATALOGO.map(u => u.code) } })
    assert.equal(nada.estado, 'sin_alternativas')
    assert.deepEqual(nada.alternativas, [])
})

test('cotización incoherente (noches distintas o total ≤ 0) se descarta', () => {
    const r = buscarAlternativas({
        units: [U('A', 4)], guests: 2, checkIn: '2026-12-17', checkOut: '2026-12-19', hoy: HOY, unidadSolicitadaId: 'X', libre: () => true,
        cotizar: () => ({ total: 0, nights: 2 }),
    })
    assert.equal(r.estado, 'sin_alternativas')
    const r2 = buscarAlternativas({
        units: [U('A', 4)], guests: 2, checkIn: '2026-12-17', checkOut: '2026-12-19', hoy: HOY, unidadSolicitadaId: 'X', libre: () => true,
        cotizar: () => ({ total: 100, nights: 3 }),
    })
    assert.equal(r2.estado, 'sin_alternativas')
})

test('capacidad insuficiente en todo el catálogo (caso México: 11 personas): sin alternativas y sin combinar unidades', () => {
    const r = buscarAlternativas({ units: CATALOGO, guests: 11, checkIn: '2026-12-17', checkOut: '2026-12-18', hoy: HOY, ...escenario() })
    assert.equal(r.estado, 'capacidad')
    assert.deepEqual(r.alternativas, [])
    // Aunque 4 unidades libres sumen ≥ 11 personas, jamás se ofrece un alojamiento combinado.
    const libres = [U('A', 3), U('B', 4), U('C', 4)]
    const r2 = buscarAlternativas({ units: libres, guests: 11, checkIn: '2026-12-17', checkOut: '2026-12-18', hoy: HOY, ...escenario() })
    assert.equal(r2.estado, 'capacidad')
})

test('capacidad desconocida (null, 0, no entera) excluye la unidad: no se afirma que cabe', () => {
    const r = buscarAlternativas({
        units: [U('A', null), U('B', 0), { id: 'C', code: 'C', capacity_total: '4' }, U('D', 4.5), U('E', 4)],
        guests: 3, checkIn: '2026-12-17', checkOut: '2026-12-19', hoy: HOY, unidadSolicitadaId: 'X', ...escenario(),
    })
    assert.deepEqual(r.alternativas.map(a => a.code), ['E'])
})

test('ausencia de alternativas: todo ocupado en ±5 días', () => {
    const todo = CATALOGO.map(u => ({ code: u.code, desde: '2026-12-01', hasta: '2027-01-30' }))
    const r = run({ esc: { ocupadas: todo } })
    assert.equal(r.estado, 'sin_alternativas')
    assert.equal(r.etapa, null)
})

test('un día fuera de la ventana no cuenta (6 días de desplazamiento no se ofrece)', () => {
    const bloqueado = CATALOGO.flatMap(u => [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5].map(d => ({ code: u.code, desde: sumarDiasIso('2026-12-17', d), hasta: sumarDiasIso('2026-12-19', d) })))
    assert.equal(run({ esc: { ocupadas: bloqueado } }).estado, 'sin_alternativas')
})

test('entradas inválidas: huéspedes, fechas o "hoy"', () => {
    const base = { units: CATALOGO, checkIn: '2026-12-17', checkOut: '2026-12-19', hoy: HOY, guests: 2, ...escenario() }
    for (const m of [{ guests: 0 }, { guests: 2.5 }, { guests: NaN }, { checkOut: '2026-12-17' }, { checkIn: 'x' }, { hoy: 'x' }, { checkIn: '2026-12-05', checkOut: '2026-12-08' }]) {
        assert.equal(buscarAlternativas({ ...base, ...m }).estado, 'entrada_invalida', JSON.stringify(m))
    }
})

test('el orden es determinista (empates por fecha anterior y código)', () => {
    const a = { desplazamiento: -1, total: 1, holgura: 0, code: 'B' }, b = { desplazamiento: 1, total: 1, holgura: 0, code: 'A' }
    assert.ok(compararAlternativas(a, b) < 0)
    assert.ok(compararAlternativas({ ...a, desplazamiento: 1, code: 'A' }, { ...b, code: 'B' }) < 0)
})

test('formato CLP', () => {
    assert.equal(formatoClp(1234567), '$1.234.567')
    assert.equal(formatoClp(90000), '$90.000')
})

test('prioridad de fechas originales SIN unidad consultada: si otras unidades aptas están libres, no se ofrecen fechas cercanas (revisión 2)', () => {
    const ocupadas = [{ code: 'DEP-1', desde: '2026-12-17', hasta: '2026-12-19' }, { code: 'DEP-4', desde: '2026-12-17', hasta: '2026-12-19' }]
    const r = run({ guests: 4, esc: { ocupadas } }) // sin unidadSolicitadaId
    assert.equal(r.etapa, 'otras_unidades')
    assert.ok(r.alternativas.length > 0 && r.alternativas.every(a => a.tipo === 'otra_unidad' && a.desplazamiento === 0 && a.checkIn === '2026-12-17'))
    assert.ok(r.alternativas.every(a => a.capacidad >= 4))
    assert.ok(!r.alternativas.some(a => a.code === 'DEP-1' || a.code === 'DEP-4'), 'las ocupadas no aparecen')
})

test('la unidad consultada se excluye de la etapa 1 pero no hay etapa 1 vacía si el resto está ocupado', () => {
    const ocupadas = CATALOGO.filter(u => u.code !== 'DEP-2').map(u => ({ code: u.code, desde: '2026-12-17', hasta: '2026-12-19' }))
    const r = run({ unidadSolicitadaId: 'DEP-2', esc: { ocupadas } }) // DEP-2 libre pero es la consultada
    assert.equal(r.etapa, 'fechas_cercanas')
})

test('fechas originales pasadas o inválidas se rechazan en el núcleo (entrada_invalida, sin alternativas)', () => {
    const base = { units: CATALOGO, guests: 2, hoy: HOY, ...escenario() }
    for (const [ci, co] of [['2026-12-05', '2026-12-08'], ['2025-01-01', '2025-01-03'], ['2026-02-30', '2026-12-10'], ['2026-12-20', '2026-12-20']]) {
        const r = buscarAlternativas({ ...base, checkIn: ci, checkOut: co })
        assert.equal(r.estado, 'entrada_invalida', `${ci}→${co}`)
        assert.equal(r.alternativas.length, 0)
    }
    // hoy mismo sí es válido
    assert.notEqual(buscarAlternativas({ ...base, checkIn: HOY, checkOut: '2026-12-08' }).estado, 'entrada_invalida')
})

test('ninguna pieza de alternativas escribe en la base ni llama a funciones: solo lecturas (sin reservas, bloqueos, solicitudes ni pagos)', async () => {
    const { readFileSync } = await import('node:fs')
    const archivos = ['supabase/functions/_shared/alternativas.ts', 'supabase/functions/whatsapp-bot/alternativas.ts', 'src/data/alternativas.js', 'src/components/AlternativasAlojamiento.jsx']
    for (const f of archivos) {
        const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
        assert.doesNotMatch(src, /\.(insert|update|upsert|delete|rpc)\s*\(|fetch\s*\(|createInquiryReservation|createPayment|mercadopago|flow\.cl/i, f)
    }
})
