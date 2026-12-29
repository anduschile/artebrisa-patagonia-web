// Lote 4 · registro de búsquedas. Compilación SIN READ_ONLY y con VITE_SEARCH_LOG='true' (proyecto `envio-aislado`).
// La función log-search NUNCA se llama de verdad: la red de tests/e2e/helpers/network.js intercepta ese POST, guarda el
// cuerpo (net.telemetry) y responde localmente. No se crea ninguna reserva, huésped, pago ni mensaje.
import { test, expect } from './helpers/test.js'
import { UNITS, isoInDays, blockingReservation } from './helpers/fixtures.js'
import { validarEvento } from '../../supabase/functions/_shared/search-log.ts'

const checkIn = isoInDays(60), checkOut = isoInDays(63) // 3 noches
const HOY = new Date().toISOString().slice(0, 10)
const LUPINO = UNITS[0], DEP2 = UNITS[1], TINY = UNITS[2]
const sumar = (iso, d) => { const f = new Date(`${iso}T00:00:00Z`); f.setUTCDate(f.getUTCDate() + d); return f.toISOString().slice(0, 10) }
const formBuscador = page => page.locator('form:has(input[type="date"]):has(input[type="number"])').first()
const resultados = page => page.locator('#search-results')
const logs = net => net.telemetry.map(t => t.cuerpo).filter(c => c?.type === 'log')
const presentados = net => net.telemetry.map(t => t.cuerpo).filter(c => c?.type === 'rendered')
const CODIGOS = new Set(UNITS.map(u => u.code)) // códigos reales de la ficha de pruebas (core_units)
const valido = ev => { const v = validarEvento(ev, { hoy: HOY, origen: 'publico', codigosUnidad: CODIGOS }); expect(v.ok, JSON.stringify(v)).toBe(true) }
const clp = v => new RegExp(`\\$\\s?${String(v).replace(/\B(?=(\d{3})+(?!\d))/g, '\\.')}`)

async function buscarEn(page, ruta, { guests = 2, ini = checkIn, fin = checkOut } = {}) {
    await page.goto(ruta)
    const f = formBuscador(page)
    await expect(f).toBeVisible()
    await f.locator('input[type="date"]').nth(0).fill(ini)
    await f.locator('input[type="date"]').nth(1).fill(fin)
    await f.locator('input[type="number"]').fill(String(guests))
    await f.locator('button[type="submit"]').click()
}

const ficha = (page, qs = '') => page.goto(`/unidad/cab-lupino${qs}`)
const formFicha = page => page.locator('form:has(input[type="date"]):visible').first()
const verificar = page => page.getByRole('button', { name: /verificar disponibilidad/i })
const paso2 = page => page.getByText('Nombre completo *')

test.describe('Lote 4 · búsquedas del sitio (Home, Trek, ficha)', () => {
    test('Home: una búsqueda válida genera UN registro y UNA confirmación, con disponibilidad y precios reales', async ({ page, net }) => {
        net.rates = [{ id: 't-000001', unit_id: LUPINO.id, date: sumar(checkIn, 1), price: 110000 }]
        await buscarEn(page, '/')
        await expect(resultados(page).getByText(clp(290000))).toBeVisible() // Lupino: 90.000 + 110.000 + 90.000
        await expect.poll(() => presentados(net).length).toBe(1)
        const [ev] = logs(net)
        expect(logs(net)).toHaveLength(1)
        valido(ev)
        expect(ev).toMatchObject({ source: 'web_home', scope: 'general', lang: 'es', check_in: checkIn, check_out: checkOut, guests: 2, nights: 3, result: 'available', result_count: 3, rates_status: 'ok', error_code: null })
        expect([...ev.unit_codes].sort()).toEqual(['CAB-LUPINO', 'DEP-2', 'TINY-VIOLETA'])
        expect(ev.totals).toEqual({ 'CAB-LUPINO': 290000, 'DEP-2': 180000, 'TINY-VIOLETA': 210000 }) // los mismos importes que ve el visitante
        expect(presentados(net)[0]).toEqual({ type: 'rendered', id: ev.id })
        expect(net.telemetry.map(t => t.cuerpo.type)).toEqual(['log', 'rendered']) // la confirmación llega DESPUÉS del registro
        expect(net.writes).toEqual([])
    })

    test('Trek: la fuente es web_trek y el idioma el de la página', async ({ page, net }) => {
        await buscarEn(page, '/en/trek')
        await expect.poll(() => presentados(net).length).toBe(1)
        valido(logs(net)[0])
        expect(logs(net)[0]).toMatchObject({ source: 'web_trek', scope: 'general', lang: 'en', result: 'available' })
    })

    test('sin disponibilidad por ocupación: none/occupied, presentado como estado vacío', async ({ page, net }) => {
        net.reservations = UNITS.map(u => blockingReservation(u.id, sumar(checkIn, -1), sumar(checkOut, 1)))
        await buscarEn(page, '/')
        await expect(resultados(page).getByText(/no hay disponibilidad|sin disponibilidad|no tenemos/i).first()).toBeVisible()
        await expect.poll(() => presentados(net).length).toBe(1)
        expect(logs(net)[0]).toMatchObject({ result: 'none', none_reason: 'occupied', result_count: 0, unit_codes: [], totals: {} })
        valido(logs(net)[0])
    })

    test('exceso de capacidad del grupo: none/capacity, distinto de ocupación y de error técnico', async ({ page, net }) => {
        await buscarEn(page, '/', { guests: 30 })
        await expect(page.getByTestId('exceso-capacidad')).toBeVisible()
        await expect.poll(() => presentados(net).length).toBe(1)
        expect(logs(net)[0]).toMatchObject({ result: 'none', none_reason: 'capacity', guests: 30, error_code: null })
        valido(logs(net)[0])
    })

    test('error de disponibilidad: result error / availability_error y se presenta el aviso de error', async ({ page, net }) => {
        net.failReservations = true
        await buscarEn(page, '/')
        await expect(resultados(page).getByText(/no pudimos|error|inténtalo/i).first()).toBeVisible()
        await expect.poll(() => presentados(net).length).toBe(1)
        expect(logs(net)[0]).toMatchObject({ result: 'error', error_code: 'availability_error', result_count: 0, unit_codes: [], totals: {} })
        valido(logs(net)[0])
    })

    test('disponibilidad válida con fallo posterior de tarifas: available + rates_error, sin importes inventados', async ({ page, net }) => {
        net.failRates = true
        await buscarEn(page, '/')
        await expect(resultados(page).getByText(/No pudimos calcular el total/).first()).toBeVisible()
        await expect.poll(() => presentados(net).length).toBe(1)
        expect(logs(net)[0]).toMatchObject({ result: 'available', result_count: 3, rates_status: 'error', error_code: 'rates_error', totals: {} })
        valido(logs(net)[0])
    })

    test('ficha: «Verificar disponibilidad» registra UNA búsqueda (web_unit) con el total real y confirma al mostrar el paso 2', async ({ page, net }) => {
        await ficha(page)
        const dates = formFicha(page).locator('input[type="date"]')
        await dates.nth(0).fill(checkIn)
        await dates.nth(1).fill(checkOut)
        await expect(page.locator('[data-testid="total-estimado"]:visible').first()).toContainText(clp(270000))
        // Llegar, cambiar fechas y cotizar NO son búsquedas.
        expect(net.telemetry).toHaveLength(0)
        await verificar(page).click()
        await expect(paso2(page)).toBeVisible()
        await expect.poll(() => presentados(net).length).toBe(1)
        expect(logs(net)).toHaveLength(1)
        valido(logs(net)[0])
        expect(logs(net)[0]).toMatchObject({ source: 'web_unit', scope: 'unit', result: 'available', unit_codes: ['CAB-LUPINO'], totals: { 'CAB-LUPINO': 270000 }, rates_status: 'ok', nights: 3, lang: 'es' })
        expect(net.writes).toEqual([])
    })

    test('ficha: la comprobación automática al llegar desde el buscador y los cambios de fecha NO registran nada', async ({ page, net }) => {
        await ficha(page, `?checkIn=${checkIn}&checkOut=${checkOut}&guests=2`)
        await expect(page.locator('[data-testid="total-estimado"]:visible').first()).toBeVisible()
        await page.waitForTimeout(800)
        const dates = formFicha(page).locator('input[type="date"]')
        await dates.nth(1).fill(sumar(checkOut, 1))
        await dates.nth(1).fill(checkOut)
        await page.waitForTimeout(500)
        expect(net.telemetry).toHaveLength(0)
    })

    test('ficha: unidad ocupada → none/occupied; grupo mayor a la capacidad → none/capacity; ambos presentados', async ({ page, net }) => {
        net.reservations = [blockingReservation(LUPINO.id, sumar(checkIn, -1), sumar(checkOut, 1))]
        await ficha(page)
        const dates = formFicha(page).locator('input[type="date"]')
        await dates.nth(0).fill(checkIn); await dates.nth(1).fill(sumar(checkOut, 4)) // fuera de la reserva: libre
        await expect(page.locator('[data-testid="total-estimado"]:visible').first()).toBeVisible()
        await dates.nth(0).fill(checkIn); await dates.nth(1).fill(checkOut)           // dentro: ocupada
        await expect(page.locator('[data-testid="total-estimado"]:visible').first()).toBeVisible()
        await verificar(page).click()
        await expect(page.getByText(/esas fechas no están disponibles/i).filter({ visible: true }).first()).toBeVisible()
        await expect.poll(() => presentados(net).length).toBe(1)
        expect(logs(net)[0]).toMatchObject({ source: 'web_unit', result: 'none', none_reason: 'occupied' })

        // Capacidad: 5 personas en una unidad de 4.
        await ficha(page, `?checkIn=${sumar(checkOut, 5)}&checkOut=${sumar(checkOut, 7)}&guests=5`)
        await verificar(page).click()
        await expect.poll(() => logs(net).length).toBe(2)
        await expect.poll(() => presentados(net).length).toBe(2)
        expect(logs(net)[1]).toMatchObject({ source: 'web_unit', result: 'none', none_reason: 'capacity', guests: 5 })
        logs(net).forEach(valido)
    })

    test('el fallo del servicio de registro NO afecta al buscador (y no se confirma presentación sin registro)', async ({ page, net }) => {
        net.failTelemetry = true
        await buscarEn(page, '/')
        await expect(resultados(page).getByText(clp(270000))).toBeVisible()
        await page.waitForTimeout(600)
        expect(logs(net)).toHaveLength(1)        // se intentó una sola vez: sin reintentos
        expect(presentados(net)).toHaveLength(0) // sin registro aceptado no hay confirmación
    })

    test('un servicio de registro lento no retrasa los resultados', async ({ page, net }) => {
        net.telemetryDelayMs = 6000
        const t0 = Date.now()
        await buscarEn(page, '/')
        await expect(resultados(page).getByText(clp(270000))).toBeVisible()
        expect(Date.now() - t0).toBeLessThan(5000)
    })

    test('búsqueda obsoleta: se registra pero NUNCA se marca como presentada; la vigente sí', async ({ page, net }) => {
        let n = 0
        await page.route('**/rest/v1/core_reservations*', async route => {
            if (++n === 1) await new Promise(r => setTimeout(r, 1500)) // la primera búsqueda responde tarde
            await route.fallback()
        })
        await page.goto('/')
        const f = formBuscador(page)
        const dates = f.locator('input[type="date"]')
        await dates.nth(0).fill(checkIn); await dates.nth(1).fill(checkOut)
        await f.locator('input[type="number"]').fill('2')
        await f.locator('button[type="submit"]').click()            // búsqueda 1 (lenta)
        await expect(f.locator('button[type="submit"]')).toBeDisabled()
        await dates.nth(1).fill(sumar(checkOut, 1))                 // el visitante cambia y vuelve a buscar
        await f.evaluate(form => form.requestSubmit())              // búsqueda 2 (rápida)
        await expect(resultados(page).getByText(clp(360000))).toBeVisible() // 4 noches × 90.000 de Lupino
        await page.waitForTimeout(2000)                              // llega la respuesta de la búsqueda 1
        const ls = logs(net)
        expect(ls).toHaveLength(2)
        expect(new Set(ls.map(l => l.id)).size).toBe(2)
        const idObsoleta = ls.find(l => l.nights === 3).id, idVigente = ls.find(l => l.nights === 4).id
        expect(presentados(net).map(p => p.id)).toEqual([idVigente])  // la obsoleta no se marca
        expect(presentados(net).some(p => p.id === idObsoleta)).toBe(false)
        ls.forEach(valido)
    })

    test('si React no llega a presentar el resultado (fallo de presentación) rendered_at queda vacío', async ({ page, net, jsErrors }) => {
        await page.goto('/')
        const f = formBuscador(page)
        await expect(f).toBeVisible()
        // Tras cargar la home (sana), el catálogo llega con un dato que hace fallar el render de los RESULTADOS.
        // AB-COM-004: formatBedConfig() ahora ignora valores no-string; usamos `name` para seguir provocando React error #31.
        net.units = UNITS.map(u => (u.id === LUPINO.id ? { ...u, name: { roto: true } } : u))
        await f.locator('input[type="date"]').nth(0).fill(checkIn)
        await f.locator('input[type="date"]').nth(1).fill(checkOut)
        await f.locator('input[type="number"]').fill('2')
        await f.locator('button[type="submit"]').click()
        await expect.poll(() => logs(net).length).toBe(1)             // el resultado se registró (la consulta terminó bien)
        await page.waitForTimeout(1200)
        expect(presentados(net)).toHaveLength(0)                       // pero React no lo presentó: nunca se confirma
        expect(jsErrors.some(e => /React error #31/.test(e))).toBe(true) // el fallo de presentación es real
        jsErrors.length = 0                                             // error esperado en esta prueba
    })

    test('lo que se envía no contiene nada del visitante', async ({ page, net }) => {
        await buscarEn(page, '/')
        await expect.poll(() => net.telemetry.length).toBeGreaterThan(0)
        const crudo = JSON.stringify(net.telemetry)
        expect(crudo).not.toMatch(/@|\+56|user.?agent|mozilla|session|visitor|device|cookie|ip"/i)
        for (const t of net.telemetry) expect(Object.keys(t.cuerpo).every(k => ['type', 'id', 'source', 'scope', 'lang', 'check_in', 'check_out', 'guests', 'nights', 'result', 'none_reason', 'result_count', 'unit_codes', 'totals', 'rates_status', 'error_code', 'client_version'].includes(k))).toBe(true)
        expect(net.writes).toEqual([])
    })
    test('ficha: error técnico de tarifas → «Verificar disponibilidad» se registra como disponibilidad NO verificada (rates_error), sin importes ni paso 2', async ({ page, net }) => {
        net.failRates = true
        await ficha(page)
        const dates = formFicha(page).locator('input[type="date"]')
        await dates.nth(0).fill(checkIn); await dates.nth(1).fill(checkOut)
        await expect(page.locator('[data-testid="cotizacion-error"]:visible').first()).toBeVisible()
        expect(net.telemetry).toHaveLength(0)                                 // llegar y cambiar fechas no registra
        await verificar(page).click()
        await expect(page.getByText(/no pudimos obtener las tarifas/i).filter({ visible: true }).first()).toBeVisible()
        await expect(paso2(page)).toHaveCount(0)                              // el comportamiento del formulario no cambia
        await expect.poll(() => presentados(net).length).toBe(1)              // se presentó el mensaje de error
        expect(logs(net)).toHaveLength(1)
        valido(logs(net)[0])
        expect(logs(net)[0]).toMatchObject({ source: 'web_unit', scope: 'unit', result: 'error', error_code: 'rates_error', rates_status: 'error', result_count: 0, unit_codes: [], totals: {} })
        expect(net.writes).toEqual([])
    })

    test('aislamiento: sin crypto.randomUUID (o si falla) la búsqueda funciona igual y el registro usa un UUID v4 de respaldo', async ({ page, net }) => {
        await page.addInitScript(() => { Object.defineProperty(Crypto.prototype, 'randomUUID', { value() { throw new Error('sin randomUUID') }, configurable: true }) })
        await buscarEn(page, '/')
        await expect(resultados(page).getByText(/3 alojamientos disponibles/)).toBeVisible()
        await expect.poll(() => logs(net).length).toBe(1)
        expect(logs(net)[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
        valido(logs(net)[0])
    })

    test('aislamiento: sin ninguna API de aleatoriedad la búsqueda sigue funcionando y simplemente no se registra', async ({ page, net }) => {
        await page.addInitScript(() => {
            Object.defineProperty(Crypto.prototype, 'randomUUID', { value() { throw new Error('x') }, configurable: true })
            Object.defineProperty(Crypto.prototype, 'getRandomValues', { value() { throw new Error('x') }, configurable: true })
        })
        await buscarEn(page, '/')
        await expect(resultados(page).getByText(/3 alojamientos disponibles/)).toBeVisible()
        await page.waitForTimeout(600)
        expect(net.telemetry).toHaveLength(0)
        expect(net.writes).toEqual([])
    })

})
