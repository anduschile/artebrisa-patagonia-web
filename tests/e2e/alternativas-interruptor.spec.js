// Lote 5 · interruptor de emergencia del sitio (build con VITE_ALTERNATIVAS=false): el buscador y la ficha vuelven EXACTAMENTE al
// comportamiento previo: mismo mensaje de «sin disponibilidad», sin tarjetas de alternativas y sin lecturas extra.
import { test, expect } from './helpers/test.js'
import { abrirHome, buscar } from './helpers/pages.js'
import { UNITS, isoInDays, blockingReservation } from './helpers/fixtures.js'

const checkIn = isoInDays(60)
const checkOut = isoInDays(62)
const [, DEP2] = UNITS
const sinAlternativas = page => page.locator('[data-testid^="alternativas"], [data-testid^="alternativa-"]')

test.describe('Lote 5 · interruptor VITE_ALTERNATIVAS=false', () => {
    test('buscador: sin disponibilidad muestra solo el mensaje de siempre, sin alternativas ni lecturas extra', async ({ page, net }) => {
        net.reservations = UNITS.map(u => blockingReservation(u.id, checkIn, checkOut))
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(page.locator('#search-results').getByRole('heading', { name: 'Sin disponibilidad para esas fechas' })).toBeVisible()
        await page.waitForTimeout(600)
        await expect(sinAlternativas(page)).toHaveCount(0)
        expect(net.restReads.filter(r => r.table === 'core_reservations')).toHaveLength(1)
        expect(net.restReads.filter(r => r.table === 'core_unit_daily_rates')).toHaveLength(0)
        expect(net.writes).toEqual([])
    })

    test('ficha: unidad ocupada informa el conflicto de siempre, sin alternativas', async ({ page, net }) => {
        net.reservations = [blockingReservation(DEP2.id, checkIn, checkOut)]
        await page.goto(`/unidad/dep-2?checkIn=${checkIn}&checkOut=${checkOut}&guests=2`)
        await expect(page.getByText(/esas fechas no están disponibles/i).filter({ visible: true }).first()).toBeVisible()
        await page.waitForTimeout(600)
        await expect(sinAlternativas(page)).toHaveCount(0)
        expect(net.writes).toEqual([])
    })
})
