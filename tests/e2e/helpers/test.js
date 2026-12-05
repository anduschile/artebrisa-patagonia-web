// `test` extendido: instala el aislamiento de red, vigila errores JavaScript no controlados y,
// al terminar cada prueba, exige que no se haya intentado ninguna escritura.
import { test as base, expect } from '@playwright/test'
import { installNetworkGuard } from './network.js'

export const test = base.extend({
    // Errores no controlados de la página (pageerror) y errores de consola de bajo nivel.
    jsErrors: [async ({ page }, use) => {
        const errors = []
        page.on('pageerror', e => errors.push(`pageerror: ${e.message}`))
        page.on('console', m => {
            if (m.type() !== 'error') return
            const t = m.text()
            if (/Maximum call stack|Too many re-renders|Maximum update depth|Minified React error|Uncaught/i.test(t)) errors.push(`console: ${t}`)
        })
        await use(errors)
        expect(errors, 'errores JavaScript no controlados').toEqual([])
    }, { auto: true }],

    // Aislamiento de red (auto): se instala antes de cualquier navegación.
    // net.reservations se puede reasignar dentro de la prueba antes de navegar.
    net: [async ({ page, baseURL }, use) => {
        const state = await installNetworkGuard(page, baseURL)
        await use(state)
        expect(state.writes, 'ninguna escritura, función, pago ni mensaje debe intentarse').toEqual([])
    }, { auto: true }],
})

export { expect }
