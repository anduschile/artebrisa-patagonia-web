// Lote 5 · medición de alternativas en GA4. Build aparte con un ID de GA4 ficticio (ver playwright.config.js): los eventos se leen de
// window.dataLayer; el script de Google y cualquier envío real están bloqueados por el aislamiento de red.
// Se comprueba: un solo `view_alternatives` por búsqueda (también con los dos widgets de la ficha montados y tras re-renderizar),
// `select_alternative` por clic, y que ningún parámetro lleve datos personales, fechas exactas, unidades ni importes.
import { test, expect } from './helpers/test.js'
import { cerrarAvisoCookies } from './helpers/pages.js'
import { UNITS, isoInDays, blockingReservation } from './helpers/fixtures.js'

const checkIn = isoInDays(60)
const checkOut = isoInDays(62)
const [LUPINO, DEP2, TINY] = UNITS
const sumar = (iso, d) => { const f = new Date(`${iso}T00:00:00Z`); f.setUTCDate(f.getUTCDate() + d); return f.toISOString().slice(0, 10) }
const eventos = (page, nombre) => page.evaluate(n => (window.dataLayer || []).map(a => Array.from(a)).filter(a => a[0] === 'event' && a[1] === n).map(a => a[2]), nombre)
const PERMITIDOS = { view_alternatives: ['search_source', 'alt_stage', 'alt_count'], select_alternative: ['search_source', 'alt_stage', 'alt_position', 'alt_shift_days', 'alt_same_unit'] }
const sinDatos = (params, nombre) => {
    expect(Object.keys(params).sort()).toEqual([...PERMITIDOS[nombre]].sort())
    const texto = JSON.stringify(params)
    expect(texto).not.toMatch(/\d{4}-\d{2}-\d{2}/)       // sin fechas exactas
    expect(texto).not.toMatch(/CAB-|DEP-|TINY-|u-/)       // sin unidades
    expect(texto).not.toMatch(/\d{5,}/)                    // sin importes ni identificadores
}
async function buscar(page, guests = 2) {
    const form = page.locator('form:has(input[type="date"]):has(input[type="number"])').first()
    await expect(form).toBeVisible()
    const d = form.locator('input[type="date"]')
    await d.nth(0).fill(checkIn); await d.nth(1).fill(checkOut)
    const g = form.locator('input[type="number"]'); await g.fill(String(guests)); await g.press('Enter')
}
const ocupar = (units = UNITS) => units.map(u => blockingReservation(u.id, checkIn, checkOut))

test.describe('Lote 5 · medición de alternativas', () => {
    test('buscador: una presentación = un view_alternatives (aunque se vuelva a renderizar) y un select_alternative por clic; sin datos personales', async ({ page, net }) => {
        net.reservations = ocupar()
        await page.goto('/')
        await cerrarAvisoCookies(page)
        await buscar(page)
        await expect(page.locator('[data-testid="alternativa"]:visible').first()).toBeVisible()
        // Re-render sin cambiar la búsqueda: no debe volver a medir.
        await page.getByRole('heading', { name: 'Sin disponibilidad para esas fechas' }).click()
        await page.waitForTimeout(500)

        const vistas = await eventos(page, 'view_alternatives')
        expect(vistas).toHaveLength(1)
        expect(vistas[0]).toMatchObject({ search_source: 'web_home', alt_stage: 'nearby_dates', alt_count: 3 })
        sinDatos(vistas[0], 'view_alternatives')
        expect(await eventos(page, 'select_alternative')).toHaveLength(0)

        // Cambiar los huéspedes invalida las alternativas (no se muestran ni se miden); una búsqueda nueva las presenta de nuevo (nueva medición).
        const numero = page.locator('form:has(input[type="date"]):has(input[type="number"])').first().locator('input[type="number"]')
        await numero.fill('3')
        await expect(page.locator('[data-testid="alternativa"]:visible')).toHaveCount(0)
        await page.waitForTimeout(300)
        expect(await eventos(page, 'view_alternatives')).toHaveLength(1)
        await numero.press('Enter')
        await expect(page.locator('[data-testid="alternativa"]:visible').first()).toBeVisible()
        await expect.poll(async () => (await eventos(page, 'view_alternatives')).length).toBe(2)
        expect(await eventos(page, 'select_alternative')).toHaveLength(0)

        await page.locator('[data-testid="alternativa-seleccionar"]:visible').first().click()
        await expect(page.getByText(/alojamientos? disponibles?/)).toBeVisible()
        const elegidas = await eventos(page, 'select_alternative')
        expect(elegidas).toHaveLength(1)
        expect(elegidas[0]).toMatchObject({ search_source: 'web_home', alt_stage: 'nearby_dates', alt_position: 1, alt_same_unit: false })
        expect(elegidas[0].alt_shift_days).toBeGreaterThanOrEqual(1)
        sinDatos(elegidas[0], 'select_alternative')
        // La búsqueda verificada con disponibilidad no vuelve a presentar alternativas.
        expect(await eventos(page, 'view_alternatives')).toHaveLength(2)
    })

    test('búsqueda con disponibilidad o con capacidad insuficiente: ningún evento de alternativas', async ({ page, net }) => {
        await page.goto('/')
        await cerrarAvisoCookies(page)
        await buscar(page)
        await expect(page.getByText(/alojamientos? disponibles?/)).toBeVisible()
        await buscar(page, 11)
        await expect(page.getByTestId('exceso-capacidad')).toBeVisible()
        expect(await eventos(page, 'view_alternatives')).toHaveLength(0)
        expect(await eventos(page, 'select_alternative')).toHaveLength(0)
    })

    for (const [nombre, viewport] of [['escritorio', { width: 1280, height: 900 }], ['móvil', { width: 390, height: 844 }]]) {
        test(`ficha (${nombre}): con dos widgets montados se mide UNA sola presentación; el enlace a otra unidad mide la selección`, async ({ page, net }) => {
            await page.setViewportSize(viewport)
            net.reservations = [blockingReservation(DEP2.id, checkIn, checkOut)]
            await page.goto(`/unidad/dep-2?checkIn=${checkIn}&checkOut=${checkOut}&guests=2`)
            await cerrarAvisoCookies(page)
            await expect(page.locator('[data-testid="alternativa"]:visible').first()).toBeVisible()
            await page.waitForTimeout(400)
            const vistas = await eventos(page, 'view_alternatives')
            expect(vistas).toHaveLength(1)
            expect(vistas[0]).toMatchObject({ search_source: 'web_unit', alt_stage: 'other_units', alt_count: 2 })
            sinDatos(vistas[0], 'view_alternatives')

            await page.locator('[data-testid="alternativa-ver"]:visible').first().click()
            await expect(page).toHaveURL(/\/unidad\/tiny-violeta\?/)
            const elegidas = await eventos(page, 'select_alternative')
            expect(elegidas).toHaveLength(1)
            expect(elegidas[0]).toMatchObject({ search_source: 'web_unit', alt_stage: 'other_units', alt_position: 1, alt_shift_days: 0, alt_same_unit: false })
            sinDatos(elegidas[0], 'select_alternative')
        })
    }
})
