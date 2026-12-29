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
        test(`sin errores en ${ruta}`, async ({ page }, testInfo) => {
            await page.goto(ruta)
            await expect(page.locator('main')).toContainText(texto)
            // Deja pasar el montaje diferido del chat (requestIdleCallback ≤ 2,5 s).
            const chatBtn = page.getByRole('button', { name: 'Abrir chat' })
            const ocultoEnMovil = testInfo.project.name === 'movil' && (/\/trek\/?$/.test(ruta) || /\/unidad\//.test(ruta))
            if (ocultoEnMovil) {
                // AB-COM-004 (H-02): en móvil se oculta la burbuja en /trek y /unidad/ para no tapar controles.
                await expect(chatBtn).toBeAttached({ timeout: 15_000 })
                await expect(chatBtn).toBeHidden()
            } else {
                await expect(chatBtn).toBeVisible({ timeout: 15_000 })
            }
        })
    }
})
