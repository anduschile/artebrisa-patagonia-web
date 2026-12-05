import { test, expect } from './helpers/test.js'
import { cerrarAvisoCookies } from './helpers/pages.js'

test.describe('Chatbot', () => {
    test('se abre y muestra el panel, sin enviar mensajes', async ({ page, net }) => {
        await page.goto('/')
        const burbuja = page.getByRole('button', { name: 'Abrir chat' })
        await expect(burbuja).toBeVisible({ timeout: 15_000 })
        await cerrarAvisoCookies(page)
        await burbuja.click()

        await expect(page.getByText('Consultas rápidas · Siempre disponible')).toBeVisible()
        await expect(page.getByPlaceholder('Escribe tu consulta…')).toBeVisible()
        // El botón Enviar permanece inactivo mientras no se escriba nada.
        await expect(page.getByRole('button', { name: 'Enviar' })).toBeDisabled()

        // Nada salió hacia el servidor al abrirlo (la guardia global lo exige también al terminar).
        expect(net.writes).toEqual([])
    })
})
