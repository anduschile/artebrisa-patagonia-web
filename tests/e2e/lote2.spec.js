// Lote 2: fiabilidad de búsqueda, disponibilidad y capacidad, con la red aislada del Lote 1.
// Nada se escribe: no se envía el formulario de huésped ni se crea reserva alguna.
import { test, expect } from './helpers/test.js'
import { abrirHome, buscar } from './helpers/pages.js'
import { UNITS, isoInDays, blockingReservation } from './helpers/fixtures.js'

const checkIn = isoInDays(60)
const checkOut = isoInDays(63)
const resultados = page => page.locator('#search-results')

const CHILCO = { ...UNITS[0], id: 'u-cab-chilco', code: 'CAB-CHILCO', name: 'Cabaña Chilco', capacity_total: 5 }
const CIRUELILLO = { ...UNITS[0], id: 'u-cab-ciruelillo', code: 'CAB-CIRUELILLO', name: 'Cabaña Ciruelillo', capacity_total: 6 }

/** 1.200 reservas antiguas (ya terminadas) + las reservas relevantes AL FINAL (un recorte por orden las perdería). */
function historial(relevantes) {
    const viejas = Array.from({ length: 1200 }, (_, i) => ({
        id: `v-${String(i).padStart(5, '0')}`, unit_id: UNITS[i % 3].id, check_in: `2025-0${(i % 9) + 1}-10`, check_out: `2025-0${(i % 9) + 1}-12`,
        status: i % 4 ? 'confirmed' : 'blocked', created_at: '2025-01-01T00:00:00Z',
    }))
    return [...viejas, ...relevantes.map((r, i) => ({ ...r, id: `z-${i}` }))]
}

test.describe('Lote 2 · disponibilidad', () => {
    test('1.200 reservas antiguas con límite de filas de 1.000: la ocupación futura sigue bloqueando', async ({ page, net }) => {
        net.maxRows = 1000
        net.reservations = historial([blockingReservation('u-cab-lupino', isoInDays(58), isoInDays(65))])
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 4 })

        await expect(resultados(page).getByRole('heading', { name: 'Sin disponibilidad para esas fechas' })).toBeVisible()
        await expect(resultados(page).getByRole('heading', { name: 'Cabaña Lupino' })).toHaveCount(0)
        // El servidor simulado nunca entrega más de 1.000 filas por respuesta y aun así se confirmó la lectura completa.
        const lecturas = net.restReads.filter(r => r.table === 'core_reservations')
        expect(lecturas.length).toBeGreaterThan(0)
        expect(lecturas.every(r => /check_out=gt\./.test(r.query) && /check_in=lt\./.test(r.query))).toBe(true)
    })

    test('con 1.200 reservas antiguas y sin ocupación futura, las unidades aparecen', async ({ page, net }) => {
        net.reservations = historial([])
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(resultados(page).getByText(/3 alojamientos disponibles/)).toBeVisible()
    })

    test('un error técnico de consulta se informa como error, no como disponibilidad ni como "sin disponibilidad"', async ({ page, net }) => {
        net.failReservations = true
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })

        await expect(page.getByText('Error al consultar disponibilidad. Intenta nuevamente.')).toBeVisible()
        await expect(resultados(page).getByRole('link', { name: /ver y reservar/i })).toHaveCount(0)
        await expect(resultados(page).getByRole('heading', { name: 'Sin disponibilidad para esas fechas' })).toHaveCount(0)
    })

    test('la salida el día de la entrada de otra reserva no genera conflicto', async ({ page, net }) => {
        net.reservations = [blockingReservation('u-cab-lupino', isoInDays(55), checkIn)] // sale el día que entramos
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 4 })
        await expect(resultados(page).getByRole('heading', { name: 'Cabaña Lupino' })).toBeVisible()
    })
})

test.describe('Lote 2 · capacidad y grupos grandes', () => {
    test('grupo mayor que cualquier unidad: mensaje con el máximo real y WhatsApp', async ({ page, net }) => {
        net.units = [CHILCO, CIRUELILLO]
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 7 })

        await expect(resultados(page).getByText(/admiten hasta 6 huéspedes/)).toBeVisible()
        const wa = resultados(page).getByRole('link', { name: /WhatsApp/i })
        await expect(wa).toBeVisible()
        const href = await wa.getAttribute('href')
        expect(href).toMatch(/^https:\/\/wa\.me\/\d{8,15}\?text=/)
        expect(decodeURIComponent(href)).toContain('grupo de 7 personas')
        // No se consultó ninguna reserva: era un exceso de capacidad, no un tema de fechas.
        expect(net.restReads.filter(r => r.table === 'core_reservations')).toHaveLength(0)
    })

    test('un grupo válido (6) no se rechaza por error', async ({ page, net }) => {
        net.units = [CHILCO, CIRUELILLO]
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 6 })
        await expect(resultados(page).getByRole('heading', { name: 'Cabaña Ciruelillo' })).toBeVisible()
        await expect(resultados(page).getByRole('heading', { name: 'Cabaña Chilco' })).toHaveCount(0)
        await expect(resultados(page).getByText(/admiten hasta/)).toHaveCount(0)
    })

    test.describe('ficha de Chilco (capacidad total 5)', () => {
        async function consultar(page, net, { adultos, ninos }) {
            net.units = [CHILCO]
            await page.goto('/unidad/cab-chilco')
            await expect(page.getByRole('heading', { name: 'Cabaña Chilco', level: 1 })).toBeVisible()
            const form = page.locator('form:has(input[type="date"]):visible').first()
            const dates = form.locator('input[type="date"]')
            await dates.nth(0).fill(checkIn)
            await dates.nth(1).fill(checkOut)
            const numeros = form.locator('input[type="number"]')
            await numeros.nth(0).fill(String(adultos))
            await numeros.nth(1).fill(String(ninos))
            await page.getByRole('button', { name: /verificar disponibilidad/i }).click()
        }
        const rechazo = page => page.getByText(/admite hasta 5 huéspedes en total/)

        test('5 huéspedes (3 adultos + 2 niños) avanzan al paso de datos', async ({ page, net }) => {
            await consultar(page, net, { adultos: 3, ninos: 2 })
            await expect(page.getByText('Nombre completo *')).toBeVisible()
        })
        test('5 adultos avanzan', async ({ page, net }) => {
            await consultar(page, net, { adultos: 5, ninos: 0 })
            await expect(page.getByText('Nombre completo *')).toBeVisible()
        })
        test('6 huéspedes se rechazan, con enlace a WhatsApp, sin consultar reservas', async ({ page, net }) => {
            await consultar(page, net, { adultos: 6, ninos: 0 })
            await expect(rechazo(page)).toBeVisible()
            const aviso = page.getByText(/admite hasta 5 huéspedes en total/).locator('..')
            const contacto = aviso.getByRole('link', { name: 'Consultar por WhatsApp', exact: true })
            await expect(contacto).toBeVisible()
            await expect(contacto).toHaveAttribute('href', /^https:\/\/wa\.me\/\d{8,15}\?text=/)
            await expect(page.getByText('Nombre completo *')).toHaveCount(0)
            expect(net.restReads.filter(r => r.table === 'core_reservations')).toHaveLength(0)
        })
        test('4 adultos + 2 niños se rechazan', async ({ page, net }) => {
            await consultar(page, net, { adultos: 4, ninos: 2 })
            await expect(rechazo(page)).toBeVisible()
            await expect(page.getByText('Nombre completo *')).toHaveCount(0)
        })
        test('niños negativos no cuentan: se sanea a 0 y 1 adulto avanza', async ({ page, net }) => {
            await consultar(page, net, { adultos: 1, ninos: -3 })
            await expect(page.getByText('Nombre completo *')).toBeVisible()
        })
    })
})

// Fecha comercial: el navegador puede estar en cualquier zona; "hoy" es el de Puerto Natales (UTC−3).
test.describe('Lote 2 · fecha local de Puerto Natales', () => {
    const casos = [
        ['22:00 locales (01:00 UTC del día siguiente)', '2026-12-06T01:00:00Z', '2026-12-05'],
        ['23:59:59 locales (justo antes de medianoche)', '2026-12-06T02:59:59Z', '2026-12-05'],
        ['00:00:00 locales (medianoche local)', '2026-12-06T03:00:00Z', '2026-12-06'],
    ]
    for (const tz of ['Pacific/Auckland', 'America/Los_Angeles']) {
        test.describe(`navegador en ${tz}`, () => {
            test.use({ timezoneId: tz })
            for (const [nombre, instante, esperado] of casos) {
                test(`${nombre} → hoy = ${esperado}`, async ({ page }) => {
                    await page.clock.setFixedTime(new Date(instante))
                    await page.goto('/')
                    const form = page.locator('form:has(input[type="date"]):has(input[type="number"])').first()
                    await expect(form.locator('input[type="date"]').first()).toHaveAttribute('min', esperado)
                    await page.goto('/unidad/cab-lupino')
                    const ficha = page.locator('form:has(input[type="date"]):visible').first().locator('input[type="date"]')
                    await expect(ficha.first()).toHaveAttribute('min', esperado)
                    // La entrada por defecto de la ficha es "mañana" local.
                    const manana = new Date(Date.parse(esperado + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10)
                    await expect(ficha.first()).toHaveValue(manana)
                })
            }
        })
    }
})

test.describe('Lote 2 · casos de revisión', () => {
    test('un grupo de 21 puede consultar y recibe el mensaje comercial, sin consultar reservas', async ({ page, net }) => {
        net.units = [CHILCO, CIRUELILLO]
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 21 })
        await expect(resultados(page).getByTestId('exceso-capacidad')).toBeVisible()
        await expect(resultados(page).getByText(/admiten hasta 6 huéspedes/)).toBeVisible()
        const contacto = resultados(page).getByRole('link', { name: 'Consultar por WhatsApp', exact: true })
        await expect(contacto).toHaveAttribute('href', /^https:\/\/wa\.me\/\d{8,15}\?text=/)
        expect(net.restReads.filter(r => r.table === 'core_reservations')).toHaveLength(0)
    })

    test('ficha sin capacidad verificable no avanza ni consulta reservas', async ({ page, net }) => {
        net.units = [{ ...CHILCO, capacity_total: null }]
        await page.goto('/unidad/cab-chilco')
        const form = page.locator('form:has(input[type="date"]):visible').first()
        await form.locator('input[type="date"]').nth(0).fill(checkIn)
        await form.locator('input[type="date"]').nth(1).fill(checkOut)
        await page.getByRole('button', { name: /verificar disponibilidad/i }).click()
        await expect(page.getByText(/No podemos verificar la capacidad de este alojamiento/)).toBeVisible()
        await expect(page.getByText('Nombre completo *')).toHaveCount(0)
        expect(net.restReads.filter(r => r.table === 'core_reservations')).toHaveLength(0)
    })

    test('catálogo con capacidad faltante informa error técnico, no anuncia un máximo parcial', async ({ page, net }) => {
        net.units = [CHILCO, { ...CIRUELILLO, capacity_total: null }]
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 7 })
        await expect(page.getByText('Error al consultar disponibilidad. Intenta nuevamente.')).toBeVisible()
        await expect(resultados(page).getByTestId('exceso-capacidad')).toHaveCount(0)
        await expect(resultados(page).getByRole('link', { name: /ver y reservar/i })).toHaveCount(0)
    })
})

test('Lote 2 · máximo del catálogo completo con límite de 1 fila por respuesta', async ({ page, net }) => {
    net.units = [CHILCO, CIRUELILLO]
    net.maxRows = 1
    await abrirHome(page)
    await buscar(page, { checkIn, checkOut, guests: 6 })
    await expect(resultados(page).getByRole('heading', { name: 'Cabaña Ciruelillo' })).toBeVisible()
    await expect(resultados(page).getByTestId('exceso-capacidad')).toHaveCount(0)
    expect(net.restReads.filter(r => r.table === 'core_units' && r.query.includes('offset=1')).length).toBeGreaterThan(0)
})
