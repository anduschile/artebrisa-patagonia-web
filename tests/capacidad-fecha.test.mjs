// Lote 2 — capacidad (adultos + niños) y fecha local del establecimiento.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { capacidadUnidad, capacidadMaximaCatalogo, enteroDesde, validarHuespedes } from '../src/data/capacidad.js'
import { hoyLocal, mananaLocal, sumarDias } from '../src/lib/fechaLocal.js'

const CHILCO = 5
const v = (adults, children, capacidad = CHILCO) => validarHuespedes({ adults, children, capacidad })

test('Chilco (capacidad total 5): escenarios de aceptación', () => {
    assert.equal(v(5, 0).ok, true, '5 huéspedes')
    assert.deepEqual(v(6, 0), { ok: false, motivo: 'excede', max: 5 }, '6 huéspedes')
    assert.deepEqual(v(4, 2), { ok: false, motivo: 'excede', max: 5 }, '4 adultos + 2 niños')
    assert.deepEqual(v(3, 2), { ok: true, total: 5 }, '3 adultos + 2 niños')
    assert.deepEqual(v(1, 4), { ok: true, total: 5 })
    assert.equal(v(1, 5).ok, false)
})

test('valores inválidos: negativos, cero adultos, decimales, vacíos, NaN', () => {
    assert.equal(v(0, 2).motivo, 'adultos')
    assert.equal(v(-1, 0).motivo, 'adultos')
    assert.equal(v(2, -1).motivo, 'ninos')
    for (const malo of [1.5, NaN, '', 'abc', null, undefined, '2.5', Infinity]) assert.equal(v(malo, 0).ok, false, String(malo))
    assert.equal(v(2, 1.2).ok, false)
    assert.deepEqual(v('3', '2'), { ok: true, total: 5 }, 'texto numérico entero')
})

test('capacidad desconocida no se inventa ni se confirma como apta', () => {
    assert.equal(capacidadUnidad({ capacity_total: null }), null)
    assert.equal(capacidadUnidad({ capacity_total: 0 }), null)
    assert.equal(capacidadUnidad({ capacity_total: -3 }), null)
    assert.equal(capacidadUnidad({ capacity_total: '5' }), null)
    assert.equal(capacidadUnidad({ capacidad_total: 9 }), null, 'solo capacity_total')
    assert.deepEqual(validarHuespedes({ adults: 40, children: 0, capacidad: null }), { ok: false, motivo: 'desconocida' })
    assert.equal(capacidadMaximaCatalogo([{ capacity_total: 2 }, { capacity_total: 6 }, { capacity_total: null }]), 6)
    assert.equal(capacidadMaximaCatalogo([]), null)
})

test('enteroDesde sanea lo que escribe el usuario', () => {
    assert.equal(enteroDesde('', 1), 1); assert.equal(enteroDesde('-4', 0), 0); assert.equal(enteroDesde('3.9', 1), 3)
    assert.equal(enteroDesde('abc', 0), 0); assert.equal(enteroDesde('7', 1), 7)
})

// ── Zona horaria: Puerto Natales (America/Punta_Arenas, UTC−3 todo el año) ──
test('22:00 en Puerto Natales sigue siendo el mismo día (UTC ya es el siguiente)', () => {
    const ahora = new Date('2026-12-06T01:00:00Z') // 22:00 del 5 dic en Natales
    assert.equal(ahora.toISOString().slice(0, 10), '2026-12-06', 'el truncamiento UTC antiguo daba el día siguiente')
    assert.equal(hoyLocal(ahora), '2026-12-05')
    assert.equal(mananaLocal(ahora), '2026-12-06')
})

test('ambos lados de la medianoche local', () => {
    assert.equal(hoyLocal(new Date('2026-12-06T02:59:59Z')), '2026-12-05') // 23:59:59 locales
    assert.equal(hoyLocal(new Date('2026-12-06T03:00:00Z')), '2026-12-06') // 00:00:00 locales
    assert.equal(hoyLocal(new Date('2026-12-06T03:00:01Z')), '2026-12-06')
    assert.equal(hoyLocal(new Date('2026-06-30T02:59:59Z')), '2026-06-29') // invierno: misma regla (sin DST)
    assert.equal(hoyLocal(new Date('2026-06-30T03:00:00Z')), '2026-06-30')
})

test('sumarDias son fechas de calendario (fin de mes/año/bisiesto), sin desplazamientos', () => {
    assert.equal(sumarDias('2026-12-31', 1), '2027-01-01'); assert.equal(sumarDias('2028-02-28', 1), '2028-02-29')
    assert.equal(sumarDias('2027-03-01', -1), '2027-02-28'); assert.equal(sumarDias('2026-12-05', 0), '2026-12-05')
})

test('resultado idéntico sin importar la zona horaria del navegador/proceso', () => {
    const prog = `import { hoyLocal, mananaLocal } from './src/lib/fechaLocal.js'
        const a = new Date('2026-12-06T01:00:00Z'), b = new Date('2026-12-06T02:59:59Z'), c = new Date('2026-12-06T03:00:00Z')
        console.log([hoyLocal(a), mananaLocal(a), hoyLocal(b), hoyLocal(c)].join(','))`
    const salidas = new Set()
    for (const TZ of ['UTC', 'America/Punta_Arenas', 'America/Los_Angeles', 'Pacific/Auckland', 'Pacific/Kiritimati', 'Asia/Kolkata', 'Pacific/Pago_Pago']) {
        salidas.add(execFileSync(process.execPath, ['--input-type=module', '-e', prog], { env: { ...process.env, TZ }, encoding: 'utf8' }).trim())
    }
    assert.deepEqual([...salidas], ['2026-12-05,2026-12-06,2026-12-05,2026-12-06'])
})
