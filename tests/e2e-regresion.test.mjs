// Pruebas del clasificador de resultados del script de regresión (informes JSON sintéticos).
import test from 'node:test'
import assert from 'node:assert/strict'
import { analizar } from '../scripts/e2e-regresion-recursion.mjs'

const prueba = (titulo, estado, mensaje = '') => ({
    title: titulo,
    tests: [{ status: estado, results: [{ status: estado === 'expected' ? 'passed' : estado === 'skipped' ? 'skipped' : 'failed', errors: mensaje ? [{ message: mensaje }] : [] }] }],
})
const informe = (specs, extra = {}) => ({ suites: [{ title: 'a.spec.js', specs }], stats: {}, errors: [], ...extra })
const treinta = (n = 20) => Array.from({ length: n }, (_, i) => prueba(`prueba ${i}`, 'expected'))
const opt = { exigirRecursion: true }

test('detectada: fallos con la firma y del chat', () => {
    const specs = [...treinta(18), prueba('la burbuja del chat aparece', 'unexpected', 'RangeError: Maximum call stack size exceeded')]
    assert.equal(analizar(informe(specs), opt).codigo, 0)
})
test('no detectada: todo pasa con el defecto', () => assert.equal(analizar(informe(treinta()), opt).codigo, 1))
test('infraestructura: sin informe, sin pruebas o errores globales', () => {
    assert.equal(analizar(null, opt).codigo, 2)
    assert.equal(analizar(informe([]), opt).codigo, 2)
    assert.equal(analizar(informe(treinta(), { errors: [{ message: 'webServer falló' }] }), opt).codigo, 2)
})
test('incompleta: interrumpida, omitidas o pocas pruebas', () => {
    assert.equal(analizar(informe(treinta(), { stats: { interrupted: 1 } }), opt).codigo, 3)
    assert.equal(analizar(informe([...treinta(18), prueba('x', 'skipped')]), opt).codigo, 3)
    assert.equal(analizar(informe(treinta(5)), opt).codigo, 3)
})
test('fallo distinto: falla sin la firma de la recursión', () => {
    const specs = [...treinta(18), prueba('la burbuja del chat aparece', 'unexpected', 'Timeout 10000ms')]
    assert.equal(analizar(informe(specs), opt).codigo, 4)
})
test('firma sin pruebas del chat fallando = fallo distinto', () => {
    const specs = [...treinta(18), prueba('búsqueda', 'unexpected', 'Maximum call stack size exceeded')]
    assert.equal(analizar(informe(specs), opt).codigo, 4)
})
test('control: versión corregida con fallos no es éxito', () => {
    const specs = [...treinta(18), prueba('otra', 'unexpected', 'Timeout')]
    assert.equal(analizar(informe(specs), { exigirRecursion: false }).codigo, 4)
    assert.equal(analizar(informe(treinta()), { exigirRecursion: false }).codigo, 0)
})
