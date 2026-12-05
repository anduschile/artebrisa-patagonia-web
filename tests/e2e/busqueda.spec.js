import { test, expect } from './helpers/test.js'
import { abrirHome, buscar } from './helpers/pages.js'
import { UNITS, isoInDays, blockingReservation } from './helpers/fixtures.js'

const checkIn = isoInDays(60)
const checkOut = isoInDays(63)
const resultados = page => page.locator('#search-results')

test.describe('Búsqueda general (home)', () => {
    test('con disponibilidad muestra las unidades que caben, con el total real de la estadía (Lote 3)', async ({ page }) => {
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })

        await expect(resultados(page).getByText(/3 alojamientos disponibles/)).toBeVisible()
        for (const u of UNITS) await expect(resultados(page).getByRole('heading', { name: u.name })).toBeVisible()
        // 3 noches × tarifa base (sin tarifas especiales simuladas): ya no se muestra la tarifa por noche con "Desde".
        await expect(resultados(page).getByText(/\$\s?270\.000/)).toBeVisible()
        await expect(resultados(page).getByText('Total de la estadía').first()).toBeVisible()
    })

    test('filtra por capacidad: 4 personas solo caben en la cabaña de 4', async ({ page }) => {
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 4 })

        await expect(resultados(page).getByText(/1 alojamiento disponible/)).toBeVisible()
        await expect(resultados(page).getByRole('heading', { name: 'Cabaña Lupino' })).toBeVisible()
    })

    test('sin disponibilidad: todas las unidades ocupadas en esas fechas', async ({ page, net }) => {
        net.reservations = UNITS.map(u => blockingReservation(u.id, isoInDays(58), isoInDays(65)))
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })

        await expect(resultados(page).getByRole('heading', { name: 'Sin disponibilidad para esas fechas' })).toBeVisible()
        await expect(resultados(page).getByRole('link', { name: /ver y reservar/i })).toHaveCount(0)
    })

    test('exceso de capacidad (20 personas): mensaje específico, no "sin disponibilidad"', async ({ page }) => {
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 20 })

        await expect(resultados(page).getByRole('heading', { name: /más grande que nuestros alojamientos individuales/ })).toBeVisible()
        await expect(resultados(page).getByText(/admiten hasta 4 huéspedes/)).toBeVisible()
        await expect(resultados(page).getByRole('heading', { name: 'Sin disponibilidad para esas fechas' })).toHaveCount(0)
        await expect(resultados(page).getByRole('link', { name: /ver y reservar/i })).toHaveCount(0)
    })

    test('una reserva solo bloquea su unidad: el resto sigue disponible', async ({ page, net }) => {
        net.reservations = [blockingReservation('u-cab-lupino', isoInDays(58), isoInDays(65))]
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })

        await expect(resultados(page).getByText(/2 alojamientos disponibles/)).toBeVisible()
        await expect(resultados(page).getByRole('heading', { name: 'Cabaña Lupino' })).toHaveCount(0)
    })
})
