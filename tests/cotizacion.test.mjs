// Lote 3 — cotización común (buscador y ficha), tarifas leídas con verificación y continuidad por URL.
// Datos SIMULADOS: nada se lee ni se escribe en producción.
import test from 'node:test'
import assert from 'node:assert/strict'
import { crearClienteFalso } from './helpers/postgrest-fake.mjs'
import { leerTarifas, cotizar, cotizarUnidades, TarifasError } from '../src/data/cotizacion.js'
import { approxUsd } from '../src/data/usdDisplay.js'
import { validateFx } from '../src/data/fxRules.js'
import { leerParametrosEstadia, armarParametrosEstadia } from '../src/data/estadiaUrl.js'
import { sumarDias } from '../src/lib/fechaLocal.js'

const tarifa = (n, unit_id, date, price) => ({ id: `t-${String(n).padStart(6, '0')}`, unit_id, date, price })
const U = { chilco: { id: 'u-chilco', base_price: 100000 }, tiny: { id: 'u-tiny', base_price: 70000 }, dep3: { id: 'u-dep3', base_price: 75000 }, dep2: { id: 'u-dep2', base_price: 65000 } }
const UNIDADES = Object.values(U)

// Caso histórico del 4 de diciembre (Florida, 29–31 de enero de 2027, 2 noches). Tarifas simuladas con los valores
// verificados en lectura el 2026-12-05 (Chilco 110.000, Tiny House 77.000, Departamento 3 80.000 por noche).
const FLORIDA = [
    ...['2027-01-29', '2027-01-30'].flatMap((d, i) => [
        tarifa(i * 3 + 1, U.chilco.id, d, 110000), tarifa(i * 3 + 2, U.tiny.id, d, 77000), tarifa(i * 3 + 3, U.dep3.id, d, 80000),
    ]),
]

test('regresión histórica Florida: Chilco $220.000, Tiny House $154.000, Departamento 3 $160.000', async () => {
    const c = crearClienteFalso({ core_unit_daily_rates: FLORIDA })
    const q = await cotizarUnidades(c, UNIDADES, { check_in: '2027-01-29', check_out: '2027-01-31' })
    assert.equal(q.get(U.chilco.id).total, 220000)
    assert.equal(q.get(U.tiny.id).total, 154000)
    assert.equal(q.get(U.dep3.id).total, 160000)
    assert.equal(q.get(U.chilco.id).nights, 2)
    assert.equal(q.get(U.chilco.id).avg, 110000)
})

test('sin tarifa especial una noche usa la tarifa base (no es un error); con tarifa especial usa la del día', async () => {
    const c = crearClienteFalso({ core_unit_daily_rates: [tarifa(1, U.chilco.id, '2027-03-02', 120000)] })
    const q = await cotizarUnidades(c, [U.chilco, U.dep2], { check_in: '2027-03-01', check_out: '2027-03-04' })
    assert.deepEqual(q.get(U.chilco.id).perNight, [100000, 120000, 100000])
    assert.equal(q.get(U.chilco.id).total, 320000)
    assert.equal(q.get(U.dep2.id).total, 195000) // 3 × base
})

test('temporada alta y baja, y estadías que mezclan tarifas diarias', async () => {
    const alta = ['2027-01-30', '2027-01-31'].map((d, i) => tarifa(i + 1, U.chilco.id, d, 110000))
    const c = crearClienteFalso({ core_unit_daily_rates: alta })
    const soloAlta = await cotizarUnidades(c, [U.chilco], { check_in: '2027-01-30', check_out: '2027-02-01' })
    const soloBaja = await cotizarUnidades(c, [U.chilco], { check_in: '2027-05-10', check_out: '2027-05-12' })
    const mixta = await cotizarUnidades(c, [U.chilco], { check_in: '2027-01-31', check_out: '2027-02-02' }) // 31 ene alta, 1 feb base
    assert.equal(soloAlta.get(U.chilco.id).total, 220000)
    assert.equal(soloBaja.get(U.chilco.id).total, 200000)
    assert.deepEqual(mixta.get(U.chilco.id).perNight, [110000, 100000])
    assert.equal(mixta.get(U.chilco.id).avg, 105000)
})

test('la noche de salida no se cobra: el rango es [entrada, salida)', async () => {
    const c = crearClienteFalso({ core_unit_daily_rates: [tarifa(1, U.chilco.id, '2027-02-01', 999999)] })
    const q = await cotizarUnidades(c, [U.chilco], { check_in: '2027-01-31', check_out: '2027-02-01' })
    assert.equal(q.get(U.chilco.id).total, 100000)
})

test('buscador y ficha obtienen EXACTAMENTE el mismo total (una unidad sola o dentro de una lista)', async () => {
    const c = crearClienteFalso({ core_unit_daily_rates: FLORIDA })
    const rango = { check_in: '2027-01-28', check_out: '2027-02-01' }
    const lista = await cotizarUnidades(c, UNIDADES, rango)
    for (const u of UNIDADES) {
        const sola = await cotizarUnidades(c, [u], rango)
        assert.deepEqual(sola.get(u.id), lista.get(u.id), u.id)
    }
})

test('el buscador cotiza todas las unidades con UNA sola lectura de tarifas', async () => {
    const c = crearClienteFalso({ core_unit_daily_rates: FLORIDA })
    await cotizarUnidades(c, UNIDADES, { check_in: '2027-01-29', check_out: '2027-01-31' })
    assert.equal(c.llamadas.filter(l => l.tabla === 'core_unit_daily_rates').length, 1)
})

test('lecturas idénticas simultáneas comparten la consulta (widget móvil + escritorio)', async () => {
    const c = crearClienteFalso({ core_unit_daily_rates: FLORIDA })
    const r = { unitIds: [U.chilco.id], check_in: '2027-01-29', check_out: '2027-01-31' }
    await Promise.all([leerTarifas(c, r), leerTarifas(c, r)])
    assert.equal(c.llamadas.length, 1)
    await leerTarifas(c, r) // ya terminó: se consulta de nuevo (sin caché que muestre precios viejos)
    assert.equal(c.llamadas.length, 2)
})

test('la lectura filtra en el servidor por unidades y noches (no trae el historial completo)', async () => {
    const historial = Array.from({ length: 3400 }, (_, i) => tarifa(i, 'u-historial', sumarDias('2026-01-01', i % 480), 100000 + i)).map((t, i) => ({ ...t, id: `h-${String(i).padStart(6, '0')}` }))
    const c = crearClienteFalso({ core_unit_daily_rates: [...historial, ...FLORIDA] }, { maxRows: 1000 })
    await leerTarifas(c, { unitIds: [U.chilco.id], check_in: '2027-01-29', check_out: '2027-01-31' })
    const l = c.llamadas[0]
    assert.deepEqual(l.f.map(f => f[0] + ':' + f[1]).sort(), ['gte:date', 'in:unit_id', 'lt:date'])
})

test('con límite de filas del servidor la lectura sigue paginando hasta confirmar el total', async () => {
    const filas = Array.from({ length: 60 }, (_, i) => ({ id: `t-${String(i).padStart(6, '0')}`, unit_id: U.chilco.id, date: sumarDias('2027-01-01', i), price: 1 + i }))
    const c = crearClienteFalso({ core_unit_daily_rates: filas }, { maxRows: 25 }) // el servidor entrega solo 25 por respuesta
    const t = await leerTarifas(c, { unitIds: [U.chilco.id], check_in: '2027-01-01', check_out: '2027-03-01' })
    assert.equal(Object.keys(t.get(U.chilco.id)).length, 59) // 31 + 28 noches
    assert.ok(c.llamadas.length >= 3)
})

test('un fallo de lectura de tarifas lanza TarifasError (no se sustituye por la tarifa base) y se distingue de "sin tarifa especial"', async () => {
    const roto = crearClienteFalso({ core_unit_daily_rates: [] }, { fallar: 'timeout' })
    await assert.rejects(() => cotizarUnidades(roto, [U.chilco], { check_in: '2027-01-29', check_out: '2027-01-31' }), e => e instanceof TarifasError && /timeout/.test(e.message))
    const sinConteo = crearClienteFalso({ core_unit_daily_rates: FLORIDA }, { sinConteo: true })
    await assert.rejects(() => cotizarUnidades(sinConteo, [U.chilco], { check_in: '2027-01-29', check_out: '2027-01-31' }), TarifasError)
    // Ausencia legítima de tarifas especiales: respuesta válida y vacía → base.
    const vacio = crearClienteFalso({ core_unit_daily_rates: [] })
    const q = await cotizarUnidades(vacio, [U.chilco], { check_in: '2027-01-29', check_out: '2027-01-31' })
    assert.equal(q.get(U.chilco.id).total, 200000)
})

test('rango inválido, fila ajena o tarifa duplicada: error, no precio', async () => {
    const c = crearClienteFalso({ core_unit_daily_rates: [] })
    await assert.rejects(() => leerTarifas(c, { unitIds: ['x'], check_in: '2027-02-01', check_out: '2027-01-01' }), TarifasError)
    await assert.rejects(() => leerTarifas(c, { unitIds: ['x'], check_in: '2027-02-30', check_out: '2027-03-02' }), TarifasError)
    const dup = crearClienteFalso({ core_unit_daily_rates: [tarifa(1, U.chilco.id, '2027-01-29', 1), tarifa(2, U.chilco.id, '2027-01-29', 2)] })
    await assert.rejects(() => leerTarifas(dup, { unitIds: [U.chilco.id], check_in: '2027-01-29', check_out: '2027-01-31' }), TarifasError)
})

test('el promedio por noche es un entero (se muestra igual en buscador y ficha)', () => {
    const q = cotizar({ overrides: { '2027-01-30': 110000 }, basePrice: 90000, checkIn: '2027-01-29', checkOut: '2027-02-01' }) // 90.000 + 110.000 + 90.000
    assert.equal(q.total, 290000)
    assert.equal(q.avg, 96667)
})

test('una noche sin ningún precio válido deja la estadía sin cotizar (null), nunca en $0', () => {
    assert.equal(cotizar({ overrides: {}, basePrice: 0, checkIn: '2027-01-29', checkOut: '2027-01-31' }), null)
    assert.equal(cotizar({ overrides: { '2027-01-29': 0 }, basePrice: null, checkIn: '2027-01-29', checkOut: '2027-01-31' }), null)
    assert.equal(cotizar({ overrides: {}, basePrice: 1000, checkIn: '2027-01-31', checkOut: '2027-01-31' }), null)
})

const NOW = Date.parse('2026-12-05T12:00:00Z')
const FX = validateFx({ rate: 950.5, asOf: '2026-12-04', source: 'mindicador.cl' }, NOW)

test('USD referencial: mismo valor en resultados y ficha, solo en en/de/pt', () => {
    const total = 220000
    const buscador = approxUsd('en', total, FX), ficha = approxUsd('en', total, FX)
    assert.equal(buscador, 231)
    assert.equal(buscador, ficha)
    assert.equal(approxUsd('de', total, FX), 231)
    assert.equal(approxUsd('pt', total, FX), 231)
    assert.equal(approxUsd('es', total, FX), null)
})

test('sin tipo de cambio válido (ausente, vencido, absurdo) no hay USD', () => {
    for (const raw of [null, { rate: 950, asOf: '2026-11-01', source: 'x' }, { rate: 12, asOf: '2026-12-04' }, { rate: 'abc', asOf: '2026-12-04' }]) {
        assert.equal(approxUsd('en', 220000, validateFx(raw, NOW)), null)
    }
})

test('URL: sin parámetros no hay prefill', () => {
    assert.equal(leerParametrosEstadia('', '2026-12-05'), null)
    assert.equal(leerParametrosEstadia('?otra=1&lang=en', '2026-12-05'), null)
})

test('URL válida: fechas, huéspedes y total cotizado', () => {
    const r = leerParametrosEstadia('?checkIn=2027-01-29&checkOut=2027-01-31&guests=2&quoted=220000', '2026-12-05')
    assert.deepEqual(r, { ok: true, checkIn: '2027-01-29', checkOut: '2027-01-31', guests: 2, quoted: 220000 })
    assert.equal(leerParametrosEstadia('?checkIn=2026-12-05&checkOut=2026-12-06&guests=1', '2026-12-05').ok, true) // hoy es válido
})

test('URL inválida: fechas pasadas, invertidas, inexistentes, incompletas, huéspedes dudosos', () => {
    const hoy = '2026-12-05'
    const motivo = s => leerParametrosEstadia(s, hoy)?.motivo
    assert.equal(motivo('?checkIn=2026-12-01&checkOut=2026-12-03&guests=2'), 'pasada')
    assert.equal(motivo('?checkIn=2027-01-31&checkOut=2027-01-29&guests=2'), 'orden')
    assert.equal(motivo('?checkIn=2027-01-29&checkOut=2027-01-29&guests=2'), 'orden')
    assert.equal(motivo('?checkIn=2027-02-30&checkOut=2027-03-02&guests=2'), 'fechas')
    assert.equal(motivo('?checkIn=29-01-2027&checkOut=31-01-2027&guests=2'), 'fechas')
    assert.equal(motivo('?checkIn=2027-01-29&checkOut=2027-06-29&guests=2'), 'fechas') // más de 60 noches
    assert.equal(motivo('?checkIn=2027-01-29&guests=2'), 'incompleto')
    for (const g of ['0', '-3', '2.5', 'abc', '', '1e3', '100', '9999999999']) assert.equal(motivo(`?checkIn=2027-01-29&checkOut=2027-01-31&guests=${g}`), 'huespedes', g)
})

test('URL: el total cotizado inválido simplemente se ignora', () => {
    for (const q of ['abc', '-5', '0', '1.5', '']) {
        assert.equal(leerParametrosEstadia(`?checkIn=2027-01-29&checkOut=2027-01-31&guests=2&quoted=${q}`, '2026-12-05').quoted, null, q)
    }
})

test('el enlace del buscador a la ficha conserva fechas, personas y total; round-trip con la lectura', () => {
    const q = armarParametrosEstadia({ checkIn: '2027-01-29', checkOut: '2027-01-31', guests: 2, total: 220000 })
    assert.equal(q, '?checkIn=2027-01-29&checkOut=2027-01-31&guests=2&quoted=220000')
    assert.deepEqual(leerParametrosEstadia(q, '2026-12-05'), { ok: true, checkIn: '2027-01-29', checkOut: '2027-01-31', guests: 2, quoted: 220000 })
    assert.equal(armarParametrosEstadia({ checkIn: '2027-01-29', checkOut: '2027-01-31', guests: 2 }), '?checkIn=2027-01-29&checkOut=2027-01-31&guests=2') // sin cotización
    assert.equal(armarParametrosEstadia({ checkIn: '2027-02-01', checkOut: '2027-01-31', guests: 2 }), '')
    assert.equal(armarParametrosEstadia({ checkIn: '', checkOut: '', guests: 0 }), '')
})

// ── Correcciones previas a la aprobación (validación integral, aceptación ligada al precio) ──
import { validarCotizacion, aceptacionVigente, cambioDePrecioPendiente } from '../src/data/cotizacion.js'

const vig = { unitId: 'u-1', checkIn: '2027-01-29', checkOut: '2027-01-31' }
const buena = () => ({ unitId: 'u-1', checkIn: '2027-01-29', checkOut: '2027-01-31', total: 220000, nights: 2, perNight: [110000, 110000], avg: 110000 })

test('validarCotizacion: acepta una cotización completa y coherente', () => {
    assert.deepEqual(validarCotizacion(buena(), vig), { ok: true })
})

test('validarCotizacion: rechaza ausente, de otra unidad o de otras fechas', () => {
    assert.equal(validarCotizacion(null, vig).motivo, 'ausente')
    assert.equal(validarCotizacion(undefined, vig).motivo, 'ausente')
    assert.equal(validarCotizacion({ ...buena(), unitId: 'u-2' }, vig).motivo, 'obsoleta')
    assert.equal(validarCotizacion({ ...buena(), checkOut: '2027-01-30' }, vig).motivo, 'obsoleta')
    assert.equal(validarCotizacion({ ...buena(), checkIn: '2027-01-28' }, vig).motivo, 'obsoleta')
})

test('validarCotizacion: rechaza noches que no coinciden con la estadía', () => {
    assert.equal(validarCotizacion({ ...buena(), nights: 3 }, vig).motivo, 'noches')
    assert.equal(validarCotizacion({ ...buena(), perNight: [110000] }, vig).motivo, 'noches')
    assert.equal(validarCotizacion(buena(), { ...vig, checkOut: '2027-01-29' }).motivo, 'obsoleta')
})

test('validarCotizacion: rechaza totales e importes cero, negativos, no finitos o no numéricos', () => {
    for (const total of [0, -5, NaN, Infinity, '220000', null]) {
        assert.equal(validarCotizacion({ ...buena(), total }, vig).ok, false, `total ${total}`)
    }
    for (const n of [0, -1, NaN, Infinity, '110000', null]) {
        assert.equal(validarCotizacion({ ...buena(), perNight: [110000, n] }, vig).motivo, 'importe', `noche ${n}`)
    }
})

test('validarCotizacion: la suma de las noches debe ser exactamente el total', () => {
    assert.equal(validarCotizacion({ ...buena(), total: 220001 }, vig).motivo, 'suma')
    assert.equal(validarCotizacion({ ...buena(), perNight: [100000, 110000] }, vig).motivo, 'suma')
})

test('tarifa base cero, ausente o inválida y noches sin precio: no hay cotización (null), jamás $0', async () => {
    const rango = { check_in: '2027-01-29', check_out: '2027-01-31' }
    for (const base of [0, null, undefined, -100, 'abc']) {
        const c = crearClienteFalso({ core_unit_daily_rates: [] })
        const m = await cotizarUnidades(c, [{ id: 'u-x', base_price: base }], rango)
        assert.equal(m.get('u-x'), null, `base ${String(base)}`)
    }
    // Una sola noche sin precio válido deja sin cotizar toda la estadía.
    const c = crearClienteFalso({ core_unit_daily_rates: [tarifa(1, 'u-x', '2027-01-29', 90000)] })
    assert.equal((await cotizarUnidades(c, [{ id: 'u-x', base_price: 0 }], rango)).get('u-x'), null)
    // Tarifa especial inválida (0 o negativa) con base válida: esa noche usa la base (no es error).
    const c2 = crearClienteFalso({ core_unit_daily_rates: [tarifa(2, 'u-y', '2027-01-29', 0), tarifa(3, 'u-y', '2027-01-30', -5)] })
    const q = (await cotizarUnidades(c2, [{ id: 'u-y', base_price: 50000 }], rango)).get('u-y')
    assert.equal(q.total, 100000)
})

const base = { quoted: 270000, checkIn: '2027-02-01', checkOut: '2027-02-04' }
const prefill = { checkIn: base.checkIn, checkOut: base.checkOut, quoted: base.quoted }
const en = (checkOut, total) => ({ unitId: 'u-1', checkIn: base.checkIn, checkOut, total })

test('aceptación ligada a unidad, fechas e importe exactos', () => {
    const acep = en('2027-02-04', 300000)
    assert.equal(aceptacionVigente(acep, en('2027-02-04', 300000)), true)
    assert.equal(aceptacionVigente(acep, en('2027-02-04', 310000)), false)   // importe distinto
    assert.equal(aceptacionVigente(acep, en('2027-02-05', 300000)), false)   // fechas distintas
    assert.equal(aceptacionVigente(acep, { ...en('2027-02-04', 300000), unitId: 'u-2' }), false) // otra unidad
    assert.equal(aceptacionVigente(null, en('2027-02-04', 300000)), false)
})

test('cambio de precio: aviso, aceptación, otras fechas, regreso a las originales y segunda modificación', () => {
    let aceptada = null
    const estado = (checkOut, total) => cambioDePrecioPendiente({ prefill, vigente: en(checkOut, total), aceptada })
    assert.equal(estado('2027-02-04', 270000), null)                              // mismo precio: sin aviso
    assert.deepEqual(estado('2027-02-04', 300000), { before: 270000, after: 300000 })
    aceptada = en('2027-02-04', 300000)                                           // acepta 300.000
    assert.equal(estado('2027-02-04', 300000), null)
    assert.equal(estado('2027-02-05', 400000), null)                              // otras fechas: no se compara con la búsqueda
    assert.equal(estado('2027-02-04', 300000), null)                              // vuelve a las originales: sigue aceptado ese importe
    assert.deepEqual(estado('2027-02-04', 330000), { before: 270000, after: 330000 }) // segunda modificación: se vuelve a pedir
    assert.equal(estado('2027-02-04', 0), null)                                   // sin cotización válida no hay "cambio": lo bloquea la validación
})
