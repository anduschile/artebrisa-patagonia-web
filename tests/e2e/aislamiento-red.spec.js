// Demuestra, con servidores locales simulados, que las escrituras NO llegan al servidor.
// No se hace ninguna escritura real: los "servidores" son procesos de prueba que solo cuentan peticiones.
import http from 'node:http'
import { test as base, expect } from '@playwright/test'
import { installNetworkGuard } from './helpers/network.js'

function servidor() {
    const hits = []
    const srv = http.createServer((req, res) => {
        hits.push(`${req.method} ${req.url}`)
        res.setHeader('access-control-allow-origin', '*')
        res.setHeader('content-type', 'text/html')
        res.end('<!doctype html><title>simulado</title><form id="f" method="post" action="/enviar"><button>x</button></form>')
    })
    return new Promise(resolve => srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address()
        resolve({ hits, origin: `http://127.0.0.1:${port}`, close: () => new Promise(r => srv.close(r)) })
    }))
}

const test = base.extend({
    propio: async ({}, use) => { const s = await servidor(); await use(s); await s.close() },
    ajeno: async ({}, use) => { const s = await servidor(); await use(s); await s.close() },
})

test('las escrituras al propio origen no llegan al servidor; la lectura sí', async ({ page, propio }) => {
    const net = await installNetworkGuard(page, propio.origin)
    await page.goto(propio.origin + '/')
    expect(propio.hits).toEqual(['GET /'])

    const resultados = await page.evaluate(async () => {
        const intentos = []
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
            for (const path of ['/api/reservas', '/rest/v1/core_reservations', '/functions/v1/process-payment', '/auth/v1/signup', '/storage/v1/object/x'])
                intentos.push(fetch(path, { method, body: '{}' }).then(() => 'llegó', () => 'bloqueada'))
        intentos.push(Promise.resolve(navigator.sendBeacon('/beacon', 'x') ? 'encolada' : 'rechazada'))
        return Promise.all(intentos)
    })
    expect(resultados.filter(r => r === 'llegó')).toEqual([])

    // Envío de formulario HTML (POST de navegación) al propio origen.
    await page.locator('#f button').click().catch(() => {})
    await page.waitForTimeout(300)

    // El servidor simulado solo vio la carga inicial: ninguna escritura.
    expect(propio.hits).toEqual(['GET /'])
    expect(net.writes.length).toBeGreaterThanOrEqual(20)
    expect(net.writes.every(w => !w.startsWith('GET'))).toBe(true)
})

test('lecturas de backend en el propio origen y todo lo ajeno (incluso localhost) tampoco llegan', async ({ page, propio, ajeno }) => {
    const net = await installNetworkGuard(page, propio.origin)
    await page.goto(propio.origin + '/')
    await page.evaluate(async ({ ajeno }) => {
        const ignorar = p => p.then(() => 0, () => 0)
        await Promise.all([
            ignorar(fetch('/functions/v1/whatsapp-bot')),
            ignorar(fetch('/rest/v1/core_guests')),
            ignorar(fetch('/api/reservas')),
            ignorar(fetch('/api/', { method: 'HEAD' })),
            ignorar(fetch(ajeno + '/', { mode: 'no-cors' })),
            ignorar(fetch(ajeno + '/datos', { method: 'POST', mode: 'no-cors', body: 'x' })),
        ])
    }, { ajeno: ajeno.origin })
    expect(propio.hits).toEqual(['GET /'])
    expect(ajeno.hits).toEqual([])
    expect(net.writes.length).toBeGreaterThanOrEqual(4)
    expect(net.external.length).toBe(2)
})
