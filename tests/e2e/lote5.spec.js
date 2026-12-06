// Lote 5: alternativas inteligentes de alojamiento (buscador y fichas), con la red aislada del Lote 1.
// Nada se escribe: ninguna alternativa crea reserva, solicitud ni pago (el fixture exige cero escrituras al terminar cada prueba).
import { test, expect } from './helpers/test.js'
import { abrirHome, buscar } from './helpers/pages.js'
import { UNITS, isoInDays, blockingReservation } from './helpers/fixtures.js'

const checkIn = isoInDays(60)
const checkOut = isoInDays(62) // 2 noches
const [LUPINO, DEP2, TINY] = UNITS // capacidades 4 / 2 / 2; bases 90.000 / 60.000 / 70.000
const sumar = (iso, d) => { const f = new Date(`${iso}T00:00:00Z`); f.setUTCDate(f.getUTCDate() + d); return f.toISOString().slice(0, 10) }
const clp = v => new RegExp(`\\$\\s?${String(v).replace(/\B(?=(\d{3})+(?!\d))/g, '\\.')}`)
const resultados = page => page.locator('#search-results')
const alternativas = page => page.locator('[data-testid="alternativas"]:visible')
const tarjetas = page => page.locator('[data-testid="alternativa"]:visible')
const verificar = page => page.getByRole('button', { name: /verificar disponibilidad/i }).filter({ visible: true }).first()
const paso2 = page => page.getByText('Nombre completo *')
const totalFicha = page => page.locator('[data-testid="total-estimado"]:visible').first()
/** Buscador sin depender del idioma del botón: se envía el formulario con Enter. */
async function buscarSinTexto(page, { checkIn, checkOut, guests = 2 }) {
    const form = page.locator('form:has(input[type="date"]):has(input[type="number"])').first()
    await expect(form).toBeVisible()
    const d = form.locator('input[type="date"]')
    await d.nth(0).fill(checkIn); await d.nth(1).fill(checkOut)
    const g = form.locator('input[type="number"]'); await g.fill(String(guests)); await g.press('Enter')
}
const fxVigente = () => ({ rate: 950, asOf: new Date(Date.now() - 86400000).toISOString().slice(0, 10), source: 'mindicador.cl' })
let n = 0
const tarifa = (unit_id, date, price) => ({ id: `t-${String(++n).padStart(6, '0')}`, unit_id, date, price })
const ocupar = (ci, co, units = UNITS) => units.map(u => blockingReservation(u.id, ci, co))
const fichaUrl = (slug, { ci = checkIn, co = checkOut, guests = 2, lang = '' } = {}) => `${lang}/unidad/${slug}?checkIn=${ci}&checkOut=${co}&guests=${guests}`

test.describe('Lote 5 · buscador general', () => {
    test('sin disponibilidad: alternativas en fechas cercanas (misma cantidad de noches), máximo 3, ordenadas por cercanía y precio, con totales reales', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        // −2 días: libre pero caro en Depto 2; +2: libre y barato en Tiny; ±1 chocan con la reserva de 2 noches.
        net.rates = [tarifa(DEP2.id, sumar(checkIn, -2), 100000), tarifa(TINY.id, sumar(checkOut, 0), 40000)]
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })

        await expect(resultados(page).getByRole('heading', { name: 'Sin disponibilidad para esas fechas' })).toBeVisible()
        await expect(alternativas(page)).toBeVisible()
        await expect(tarjetas(page)).toHaveCount(3)
        const lista = await tarjetas(page).evaluateAll(els => els.map(e => ({ u: e.dataset.unidad, ci: e.dataset.entrada, co: e.dataset.salida })))
        // Desplazamiento mínimo libre = 2 (antes o después). A igual desplazamiento: menor precio total, luego capacidad más ajustada.
        const dist = x => Math.abs(Math.round((Date.parse(x.ci) - Date.parse(checkIn)) / 86400000))
        expect(lista.every(x => dist(x) === 2)).toBe(true)
        expect(lista.every(x => Math.round((Date.parse(x.co) - Date.parse(x.ci)) / 86400000) === 2)).toBe(true)
        // Totales reales visibles (tarifa del día + base): Tiny +2 → 40.000 + 70.000 = 110.000, Depto 2 −2 → 100.000 + 60.000 = 160.000.
        await expect(tarjetas(page).filter({ hasText: 'Tiny Violeta' }).first()).toContainText(clp(110000))
        await expect(alternativas(page)).not.toContainText('Desde')
        await expect(alternativas(page)).toContainText('No se crea ninguna reserva ni pago')
        expect(net.writes).toEqual([])
    })

    test('seleccionar unas fechas alternativas carga las fechas y vuelve a verificar disponibilidad y precio', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(tarjetas(page).first()).toBeVisible()
        const lecturasAntes = net.restReads.filter(r => r.table === 'core_reservations').length
        const primera = tarjetas(page).first()
        const nuevaEntrada = await primera.getAttribute('data-entrada')
        const unidad = await primera.getAttribute('data-unidad')
        await primera.getByTestId('alternativa-seleccionar').click()

        // El formulario muestra las nuevas fechas y los resultados son los de una búsqueda nueva y verificada.
        const form = page.locator('form:has(input[type="date"]):has(input[type="number"])').first()
        await expect(form.locator('input[type="date"]').nth(0)).toHaveValue(nuevaEntrada)
        await expect(resultados(page).getByText(/alojamientos? disponibles?/)).toBeVisible()
        await expect(tarjetas(page)).toHaveCount(0)
        expect(net.restReads.filter(r => r.table === 'core_reservations').length).toBeGreaterThan(lecturasAntes)
        await expect(resultados(page).getByRole('heading', { name: new RegExp(`.+`) }).first()).toBeVisible()
        expect(unidad).toBeTruthy()
        expect(net.writes).toEqual([])
    })

    test('USD referencial (en/de/pt): junto al total real en CLP de cada alternativa', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        net.fx = fxVigente()
        await page.goto('/en')
        await buscarSinTexto(page, { checkIn, checkOut, guests: 2 })
        await expect(tarjetas(page).first()).toBeVisible()
        await expect(tarjetas(page).first().getByTestId('alternativa-precio')).toContainText(/\$\s?\d/)
        await expect(tarjetas(page).first().getByTestId('alternativa-precio')).toContainText(/Approx\. US\$ \d+/)
        await expect(page.getByText('Here are some alternatives')).toBeVisible()
    })

    test('cuatro idiomas: el bloque de alternativas se traduce', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        for (const [ruta, titulo] of [['/', 'Te proponemos estas alternativas'], ['/en', 'Here are some alternatives'], ['/de', 'Das können wir Ihnen alternativ anbieten'], ['/pt', 'Estas são algumas alternativas']]) {
            await page.goto(ruta)
            await buscarSinTexto(page, { checkIn, checkOut, guests: 2 })
            await expect(page.getByText(titulo)).toBeVisible()
        }
    })

    test('caso histórico México: 11 personas con todo ocupado → capacidad; no se ofrecen alternativas ni alojamientos combinados', async ({ page, net }) => {
        net.reservations = ocupar(checkIn, sumar(checkIn, 1))
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut: sumar(checkIn, 1), guests: 11 })
        await expect(page.getByTestId('exceso-capacidad')).toBeVisible()
        await expect(page.locator('[data-testid="alternativas"], [data-testid="alternativas-ninguna"], [data-testid="alternativas-cargando"]')).toHaveCount(0)
        expect(net.writes).toEqual([])
    })

    test('sin alternativas en ±5 días: mensaje claro y sin tarjetas', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(sumar(checkIn, -10), sumar(checkOut, 10))
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(page.getByTestId('alternativas-ninguna')).toBeVisible()
        await expect(tarjetas(page)).toHaveCount(0)
    })

    test('nunca se ofrecen fechas pasadas aunque la entrada sea inminente', { tag: '@alternativas-on' }, async ({ page, net }) => {
        const ci = isoInDays(1), co = isoInDays(3)
        net.reservations = ocupar(ci, co)
        await abrirHome(page)
        await buscar(page, { checkIn: ci, checkOut: co, guests: 2 })
        await expect(tarjetas(page).first()).toBeVisible()
        const entradas = await tarjetas(page).evaluateAll(els => els.map(e => e.dataset.entrada))
        expect(entradas.every(e => e >= isoInDays(0))).toBe(true)
    })

    test('si falla la lectura de tarifas de las alternativas: aviso con WhatsApp, ninguna alternativa ni precio inventado', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        net.failRates = true
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(resultados(page).getByRole('heading', { name: 'Sin disponibilidad para esas fechas' })).toBeVisible()
        await expect(page.getByTestId('alternativas-error')).toBeVisible()
        await expect(page.getByTestId('alternativas-error').getByRole('link')).toHaveAttribute('href', /wa\.me/)
        await expect(tarjetas(page)).toHaveCount(0)
    })

    test('si falla la lectura de disponibilidad de las alternativas: aviso, ninguna alternativa', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        let lecturas = 0
        await page.route('**/rest/v1/core_reservations*', route => ++lecturas === 1 ? route.fallback() : route.fulfill({ status: 500, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"message":"error simulado"}' }))
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(page.getByTestId('alternativas-error')).toBeVisible()
        await expect(tarjetas(page)).toHaveCount(0)
    })

    test('con disponibilidad no hay lecturas extra: el camino feliz no calcula alternativas', async ({ page, net }) => {
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(resultados(page).getByText(/3 alojamientos disponibles/)).toBeVisible()
        expect(net.restReads.filter(r => r.table === 'core_reservations')).toHaveLength(1)
        await expect(alternativas(page)).toHaveCount(0)
    })
})

test.describe('Lote 5 · ficha de alojamiento', () => {
    test('unidad ocupada: otras unidades libres en las mismas fechas, aptas para el grupo, con enlace que vuelve a verificar', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = [blockingReservation(DEP2.id, checkIn, checkOut)]
        await page.goto(fichaUrl('dep-2'))
        await expect(alternativas(page)).toBeVisible()
        // Departamento 2 consultado: otras unidades con capacidad ≥ 2 libres → Lupino (4) y Tiny Violeta (2). Misma fecha, menor precio primero.
        const lista = await tarjetas(page).evaluateAll(els => els.map(e => [e.dataset.unidad, e.dataset.entrada]))
        expect(lista).toEqual([['TINY-VIOLETA', checkIn], ['CAB-LUPINO', checkIn]])
        await expect(tarjetas(page).first()).toContainText(clp(140000))
        await expect(tarjetas(page).first().getByTestId('alternativa-ver')).toHaveAttribute('href', new RegExp(`/unidad/tiny-violeta\\?checkIn=${checkIn}&checkOut=${checkOut}&guests=2&quoted=140000`))

        await tarjetas(page).first().getByTestId('alternativa-ver').click()
        await expect(page).toHaveURL(/\/unidad\/tiny-violeta\?/)
        await expect(totalFicha(page)).toContainText(clp(140000))
        await expect(page.getByText(/esas fechas no están disponibles/i).filter({ visible: true })).toHaveCount(0)
        expect(net.writes).toEqual([])
    })

    test('capacidad exacta: un grupo de 4 no recibe unidades de 2 personas como alternativa', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = [blockingReservation(LUPINO.id, checkIn, checkOut)]
        await page.goto(fichaUrl('cab-lupino', { guests: 4 }))
        await expect(alternativas(page)).toBeVisible()
        const unidades = await tarjetas(page).evaluateAll(els => els.map(e => e.dataset.unidad))
        expect(unidades).not.toContain('DEP-2')
        expect(unidades).not.toContain('TINY-VIOLETA')
        expect(unidades.every(u => u === 'CAB-LUPINO')).toBe(true) // solo ella cabe: fechas cercanas de la misma unidad
    })

    test('sin otras unidades: fechas cercanas de la misma unidad; "Usar estas fechas" las carga y se vuelve a verificar con el botón habitual', { tag: '@alternativas-on' }, async ({ page, net }) => {
        // Lupino ocupada en las fechas pedidas y las demás unidades ocupadas todo el rango ±10 días: solo quedan fechas cercanas de Lupino.
        net.reservations = [blockingReservation(LUPINO.id, checkIn, checkOut), ...ocupar(sumar(checkIn, -10), sumar(checkOut, 10), [DEP2, TINY])]
        await page.goto(fichaUrl('cab-lupino'))
        await expect(alternativas(page)).toBeVisible()
        const lupino = tarjetas(page).filter({ has: page.locator('[data-testid="alternativa-seleccionar"]') }).first()
        const nuevaEntrada = await lupino.getAttribute('data-entrada')
        const nuevaSalida = await lupino.getAttribute('data-salida')
        await lupino.getByTestId('alternativa-seleccionar').click()

        const fechas = page.locator('form:has(input[type="date"]):visible').first().locator('input[type="date"]')
        await expect(fechas.nth(0)).toHaveValue(nuevaEntrada)
        await expect(fechas.nth(1)).toHaveValue(nuevaSalida)
        await expect(page.getByTestId('aviso-fechas-alternativas').filter({ visible: true })).toBeVisible()
        await expect(alternativas(page)).toHaveCount(0)
        await expect(page.getByText(/esas fechas no están disponibles/i).filter({ visible: true })).toHaveCount(0)
        await expect(paso2(page)).toHaveCount(0) // seleccionar NO avanza: falta verificar
        await expect(totalFicha(page)).toContainText(/\$/)
        await verificar(page).click()
        await expect(paso2(page)).toBeVisible() // recién ahora (verificada de nuevo) se pasa a los datos del huésped
        expect(net.writes).toEqual([])
    })

    test('"Verificar disponibilidad" manual con la unidad ocupada también ofrece alternativas', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = [blockingReservation(LUPINO.id, checkIn, checkOut)]
        await page.goto('/unidad/cab-lupino')
        const dates = page.locator('form:has(input[type="date"]):visible').first().locator('input[type="date"]')
        await dates.nth(0).fill(checkIn)
        await dates.nth(1).fill(checkOut)
        await expect(totalFicha(page)).toContainText(clp(180000))
        await verificar(page).click()
        await expect(alternativas(page)).toBeVisible()
    })

    test('exceso de capacidad de ESTA unidad: otras unidades que sí caben (Tiny Violeta, 3 personas → Lupino)', { tag: '@alternativas-on' }, async ({ page, net }) => {
        await page.goto(fichaUrl('tiny-violeta', { guests: 3 }))
        await expect(alternativas(page)).toBeVisible()
        const unidades = await tarjetas(page).evaluateAll(els => els.map(e => e.dataset.unidad))
        expect(unidades).toEqual(['CAB-LUPINO'])
        expect(net.writes).toEqual([])
    })

    test('grupo mayor que todo el catálogo (11): sin alternativas ni mensajes de combinación', async ({ page }) => {
        await page.goto(fichaUrl('cab-lupino', { guests: 11 }))
        await expect(page.getByText(/admite hasta 4 huéspedes/).filter({ visible: true }).first()).toBeVisible()
        await expect(page.locator('[data-testid="alternativas"], [data-testid="alternativas-ninguna"]')).toHaveCount(0)
    })

    test('la unidad está libre: no hay alternativas ni lecturas extra', async ({ page, net }) => {
        await page.goto(fichaUrl('cab-lupino'))
        await expect(totalFicha(page)).toContainText(/\$/)
        await expect(page.getByText(/esas fechas no están disponibles/i).filter({ visible: true })).toHaveCount(0)
        await expect(alternativas(page)).toHaveCount(0)
    })

    test('cambiar las fechas mientras cargan las alternativas descarta la respuesta vieja', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        let n = 0
        await page.route('**/rest/v1/core_reservations*', async route => { if (++n === 2) await new Promise(r => setTimeout(r, 1200)); await route.fallback() })
        await page.goto(fichaUrl('cab-lupino'))
        const dates = page.locator('form:has(input[type="date"]):visible').first().locator('input[type="date"]')
        await dates.nth(1).fill(sumar(checkOut, 1)) // el visitante cambia de rango (libre) mientras las alternativas del anterior cargan
        await page.waitForTimeout(1700)
        await expect(alternativas(page)).toHaveCount(0)
    })

    test('fallo de tarifas al buscar alternativas en la ficha: aviso con WhatsApp y ninguna alternativa', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        // La cotización de la propia ficha también usa tarifas: se deja fallar solo a partir de la segunda lectura.
        let lecturas = 0
        await page.route('**/rest/v1/core_unit_daily_rates*', route => ++lecturas === 1 ? route.fallback() : route.fulfill({ status: 500, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"message":"error simulado"}' }))
        await page.goto(fichaUrl('cab-lupino'))
        await expect(page.getByTestId('alternativas-error').filter({ visible: true })).toBeVisible()
        await expect(tarjetas(page)).toHaveCount(0)
    })
})
