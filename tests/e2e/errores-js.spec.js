import { test, expect } from './helpers/test.js'

// El `test` extendido ya falla ante cualquier error JavaScript no controlado (pageerror) o
// desbordamiento/recursión en consola. Aquí se recorre el sitio público para provocarlos.
const RUTAS = [
    ['/', /Arte Brisa/i],
    ['/cabanas', /Arte Brisa/i],
    ['/departamentos', /Arte Brisa/i],
    ['/en', /Arte Brisa/i],
    ['/de', /Arte Brisa/i],
    ['/en/trek', /Arte Brisa/i],
    ['/unidad/cab-lupino', /Cabaña Lupino/],
]

test.describe('Errores JavaScript no controlados', () => {
    for (const [ruta, texto] of RUTAS) {
        test(`sin errores en ${ruta}`, async ({ page }) => {
            await page.goto(ruta)
            await expect(page.locator('main')).toContainText(texto)
            // Deja pasar el montaje diferido del chat (requestIdleCallback ≤ 2,5 s).
            await expect(page.getByRole('button', { name: 'Abrir chat' })).toBeVisible({ timeout: 15_000 })
        })
    }
})
