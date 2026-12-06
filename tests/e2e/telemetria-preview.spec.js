// Lote 4 · el preview (compilación de solo lectura) y las pruebas contra producción NO envían telemetría de búsquedas real.
//  - Compilación local de pruebas (VITE_READ_ONLY=true, sin VITE_SEARCH_LOG): la telemetría no se intenta en absoluto.
//  - Contra un sitio desplegado (BASE_URL): si estuviera activa, la red de pruebas la intercepta; jamás llega a log-search real.
import { test, expect } from './helpers/test.js'
import { abrirHome, buscar } from './helpers/pages.js'
import { isoInDays } from './helpers/fixtures.js'

const checkIn = isoInDays(60), checkOut = isoInDays(63)
const REMOTO = !!process.env.BASE_URL

test.describe('Lote 4 · sin telemetría real', () => {
    test('buscador de la home: ninguna escritura ni telemetría sale del navegador', async ({ page, net }) => {
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(page.locator('#search-results')).toContainText(/alojamientos? disponibles?/i)
        await page.waitForTimeout(800)
        expect(net.writes).toEqual([])
        if (REMOTO) expect(net.telemetry.every(t => t.cuerpo?.type === 'log' || t.cuerpo?.type === 'rendered')).toBe(true) // solo interceptada localmente
        else expect(net.telemetry).toHaveLength(0)
    })

    test('ficha: «Verificar disponibilidad» tampoco envía telemetría real', async ({ page, net }) => {
        await page.goto(`/unidad/cab-lupino?checkIn=${checkIn}&checkOut=${checkOut}&guests=2`)
        await expect(page.locator('[data-testid="total-estimado"]:visible').first()).toBeVisible()
        await page.getByRole('button', { name: /verificar disponibilidad/i }).click()
        await expect(page.getByText('Nombre completo *')).toBeVisible()
        await page.waitForTimeout(800)
        expect(net.writes).toEqual([])
        if (!REMOTO) expect(net.telemetry).toHaveLength(0)
    })
})
