// Lote 5 — interruptor de emergencia del sitio: VITE_ALTERNATIVAS=false desactiva la búsqueda de alternativas (cero lecturas)
// y el control sin la variable demuestra que, sin interruptor, sí se consulta. Se carga el código real con Vite (SSR).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { crearClienteFalso } from './helpers/postgrest-fake.mjs'

const U = [
    { id: 'A', code: 'A', name: 'A', unit_type: 'cabana', capacity_total: 4, base_price: 80000, is_active: true },
    { id: 'B', code: 'B', name: 'B', unit_type: 'cabana', capacity_total: 4, base_price: 90000, is_active: true },
]
const RES = [{ id: 'r-0001', unit_id: 'A', check_in: '2026-12-17', check_out: '2026-12-19', status: 'confirmed', created_at: '2026-01-01T00:00:00Z', notes: null }]
const P = { checkIn: '2026-12-17', checkOut: '2026-12-19', guests: 2, hoy: '2026-12-06', unidadSolicitadaId: 'A', ahoraMs: Date.parse('2026-12-06T15:00:00Z') }

async function conInterruptor(valor, fn) {
    const saved = process.env.VITE_ALTERNATIVAS
    if (valor === undefined) delete process.env.VITE_ALTERNATIVAS; else process.env.VITE_ALTERNATIVAS = valor
    const server = await createServer({ configFile: false, envDir: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true } })
    try { return await fn(await server.ssrLoadModule('/src/data/alternativas.js')) } finally {
        await server.close()
        if (saved === undefined) delete process.env.VITE_ALTERNATIVAS; else process.env.VITE_ALTERNATIVAS = saved
    }
}

test('VITE_ALTERNATIVAS=false: estado desactivado, sin ninguna lectura, widgets no buscan', async () => {
    await conInterruptor('false', async m => {
        const c = crearClienteFalso({ core_units: U, core_reservations: RES, core_unit_daily_rates: [] })
        const r = await m.buscarAlternativasAlojamiento(c, P)
        assert.equal(r.estado, 'desactivado')
        assert.deepEqual(r.alternativas, [])
        assert.equal(c.llamadas.length, 0, 'no se consulta nada')
        assert.equal(m.alternativasActivas(), false)
    })
})

test('control: sin la variable (o con otro valor) las alternativas siguen activas y consultan', async () => {
    for (const v of [undefined, 'true']) await conInterruptor(v, async m => {
        const c = crearClienteFalso({ core_units: U, core_reservations: RES, core_unit_daily_rates: [] })
        const r = await m.buscarAlternativasAlojamiento(c, P)
        assert.equal(r.estado, 'ok')
        assert.equal(r.etapa, 'otras_unidades')
        assert.ok(c.llamadas.length >= 2)
        assert.equal(m.alternativasActivas(), true)
    })
})
