import { test, expect } from './helpers/test.js'
import { abrirHome, buscar } from './helpers/pages.js'
import { isoInDays, blockingReservation } from './helpers/fixtures.js'

const checkIn = isoInDays(60)
const checkOut = isoInDays(63)

test.describe('Ficha de alojamiento', () => {
    test('navegar desde los resultados hasta la ficha', async ({ page }) => {
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 4 })

        await page.locator('#search-results').getByRole('link', { name: /ver y reservar/i }).first().click()
        await expect(page).toHaveURL(/\/unidad\/cab-lupino\?/)
        await expect(page.getByRole('heading', { name: 'Cabaña Lupino', level: 1 })).toBeVisible()
        await expect(page.locator('form:has(input[type="date"]):visible').first()).toBeVisible()
    })

    test('consulta de disponibilidad desde la ficha avanza al paso de datos (sin enviar nada)', async ({ page }) => {
        await page.goto('/unidad/cab-lupino')
        await expect(page.getByRole('heading', { name: 'Cabaña Lupino', level: 1 })).toBeVisible()

        const dates = page.locator('form:has(input[type="date"]):visible').first().locator('input[type="date"]')
        await dates.nth(0).fill(checkIn)
        await dates.nth(1).fill(checkOut)
        await page.getByRole('button', { name: /verificar disponibilidad/i }).click()

        // Paso 2: datos del huésped. No se completan ni se envían (sería crear un huésped y una reserva).
        await expect(page.getByText('Nombre completo *')).toBeVisible()
    })

    test('consulta desde la ficha con fechas ocupadas informa que no hay disponibilidad', async ({ page, net }) => {
        net.reservations = [blockingReservation('u-cab-lupino', isoInDays(58), isoInDays(65))]
        await page.goto('/unidad/cab-lupino')

        const dates = page.locator('form:has(input[type="date"]):visible').first().locator('input[type="date"]')
        await dates.nth(0).fill(checkIn)
        await dates.nth(1).fill(checkOut)
        await page.getByRole('button', { name: /verificar disponibilidad/i }).click()

        await expect(page.getByText(/esas fechas no están disponibles/i)).toBeVisible()
        await expect(page.getByText('Nombre completo *')).toHaveCount(0)
    })
})
