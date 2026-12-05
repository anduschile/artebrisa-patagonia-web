// Lote 3 · envío único de la solicitud. Necesita una compilación SIN VITE_READ_ONLY (proyecto `envio-aislado`
// de playwright.config.js): con la guardia de solo lectura el envío falla al instante y no habría "envío en curso".
// Sigue aislado: las llamadas que inicia el envío se RETIENEN en el navegador (nunca salen) y la red de
// tests/e2e/helpers/network.js bloquea cualquier escritura. No se crea huésped, reserva, pago ni mensaje.
import { test, expect } from './helpers/test.js'
import { UNITS, isoInDays } from './helpers/fixtures.js'

const checkIn = isoInDays(60)
const checkOut = isoInDays(63)
const paso2 = page => page.getByText('Nombre completo *')

test.describe('Lote 3 · envío único de la solicitud', () => {
    test('durante el envío no se puede volver atrás ni iniciar otro envío desde el mismo formulario', async ({ page, net }) => {
        // Las llamadas que inicia el envío (canal y huésped) se retienen: así el envío queda "en curso" y se cuentan.
        const retenidas = []
        const contadas = { canal: 0, huesped: 0 }
        await page.route('**/rest/v1/core_channels*', route => { contadas.canal++; retenidas.push(route) })
        await page.route('**/rest/v1/rpc/find_or_create_guest*', route => { contadas.huesped++; retenidas.push(route) })

        await page.goto(`/unidad/cab-lupino?checkIn=${checkIn}&checkOut=${checkOut}&guests=2`)
        await page.getByRole('button', { name: /verificar disponibilidad/i }).click()
        await expect(paso2(page)).toBeVisible()
        const f = page.locator('form:has-text("Nombre completo"):visible').first()
        await f.locator('input[type="text"]').first().fill('Prueba Aislada')
        await f.locator('input[type="tel"]').fill('+56911111111')
        await f.locator('input[type="email"]').fill('prueba@example.invalid')

        const enviar = f.locator('button[type="submit"]')
        await enviar.click()                                               // envío 1 (queda en curso)
        await expect(enviar).toBeDisabled()
        await expect.poll(() => contadas.huesped).toBe(1)

        // Intentos de duplicar: Enter, envíos programáticos del formulario, clics sobre botones deshabilitados.
        await f.locator('input[type="text"]').first().press('Enter')
        await f.evaluate(form => { form.requestSubmit(); form.requestSubmit() })
        await enviar.click({ force: true }).catch(() => {})
        const volver = f.getByRole('button', { name: /volver|atrás/i })
        await expect(volver).toBeDisabled()
        await volver.click({ force: true }).catch(() => {})
        await page.waitForTimeout(600)

        expect(contadas.huesped).toBe(1)                                   // un solo envío
        expect(contadas.canal).toBe(1)
        await expect(paso2(page)).toBeVisible()                            // sigue en el paso 2: no volvió atrás

        for (const r of retenidas) await r.abort().catch(() => {})         // se termina el intento sin escribir nada
        await expect(enviar).toBeEnabled()                                 // al terminar vuelve a poder usarse
        expect(net.writes).toEqual([])
    })
})
