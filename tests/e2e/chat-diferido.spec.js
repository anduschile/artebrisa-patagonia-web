import { test, expect } from './helpers/test.js'

// El chat se descarga aparte y se monta cuando el navegador está ocioso (Layout.jsx › DeferredChat).
// Incidente 10 nov – 3 dic: DeferredChat se renderizaba a sí mismo en vez de ChatWidget y el chat
// nunca aparecía; estas pruebas detectan esa regresión.
test.describe('Chat diferido', () => {
    test('el chat se carga como chunk aparte y la burbuja aparece', async ({ page }) => {
        const chunks = []
        page.on('response', r => { if (/ChatWidget[^/]*\.js/.test(r.url())) chunks.push(r.url()) })

        await page.goto('/')
        await expect(page.getByRole('button', { name: 'Abrir chat' })).toBeVisible({ timeout: 15_000 })
        expect(chunks.length, 'el código del chat debe venir en un chunk propio y diferido').toBeGreaterThan(0)
    })

    test('la burbuja aparece también en otras rutas públicas', async ({ page }) => {
        for (const ruta of ['/cabanas', '/en']) {
            await page.goto(ruta)
            await expect(page.getByRole('button', { name: 'Abrir chat' }), ruta).toBeVisible({ timeout: 15_000 })
        }
    })
})
