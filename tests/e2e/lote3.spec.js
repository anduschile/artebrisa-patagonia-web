// Lote 3: precios reales y continuidad de la reserva, con la red aislada del Lote 1.
// Nada se escribe: no se envía el formulario de huésped ni se crea reserva, pago ni mensaje.
import { test, expect } from './helpers/test.js'
import { abrirHome, buscar } from './helpers/pages.js'
import { UNITS, isoInDays, blockingReservation } from './helpers/fixtures.js'

const checkIn = isoInDays(60)
const checkOut = isoInDays(63) // 3 noches
const resultados = page => page.locator('#search-results')
const LUPINO = UNITS[0] // base $90.000, capacidad 4
let n = 0
const tarifa = (unit_id, date, price) => ({ id: `t-${String(++n).padStart(6, '0')}`, unit_id, date, price })
const sumar = (iso, d) => { const f = new Date(`${iso}T00:00:00Z`); f.setUTCDate(f.getUTCDate() + d); return f.toISOString().slice(0, 10) }
const clp = v => new RegExp(`\\$\\s?${String(v).replace(/\B(?=(\d{3})+(?!\d))/g, '\\.')}`)
const soloCifras = s => Number(String(s).replace(/\D/g, ''))
const ficha = (page, extra = '') => page.goto(`/unidad/cab-lupino?checkIn=${checkIn}&checkOut=${checkOut}&guests=2${extra}`)
const formFicha = page => page.locator('form:has(input[type="date"]):visible').first()
const txt = (page, re) => page.getByText(re).filter({ visible: true }).first()
const vis = (page, id) => page.locator(`[data-testid="${id}"]:visible`)
const totalFicha = page => page.locator('[data-testid="total-estimado"]:visible').first()
const fxVigente = () => ({ rate: 950, asOf: new Date(Date.now() - 86400000).toISOString().slice(0, 10), source: 'mindicador.cl' })

test.describe('Lote 3 · precios del buscador', () => {
    test('con fechas se muestra el total real, noches y promedio; no la tarifa base por noche', async ({ page, net }) => {
        // Lupino: noche 1 base ($90.000), noche 2 temporada alta ($110.000), noche 3 base.
        net.rates = [tarifa(LUPINO.id, sumar(checkIn, 1), 110000)]
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })

        const tarjeta = resultados(page).locator('div:has(> div > h3:text-is("Cabaña Lupino"))').first()
        await expect(tarjeta.getByTestId('precio-estadia')).toContainText('Total de la estadía')
        await expect(tarjeta.getByTestId('precio-estadia')).toContainText(clp(290000))
        await expect(tarjeta.getByTestId('precio-estadia')).toContainText('3 noches')
        await expect(tarjeta.getByTestId('precio-estadia')).toContainText(clp(96667)) // promedio redondeado
        // El resto, sin tarifas especiales: 3 × base.
        await expect(resultados(page).getByText(clp(180000))).toBeVisible()   // Departamento 2: 3 × 60.000
        await expect(resultados(page).getByText(clp(210000))).toBeVisible()   // Tiny: 3 × 70.000
        await expect(resultados(page).getByText('Desde')).toHaveCount(0)
    })

    test('tarifas de temporada alta y baja: el total de cada alojamiento usa las tarifas de cada noche', async ({ page, net }) => {
        net.rates = [
            ...[0, 1, 2].map(i => tarifa(UNITS[1].id, sumar(checkIn, i), 80000)),  // Depto 2 en temporada alta: 3 × 80.000
            tarifa(UNITS[2].id, sumar(checkIn, 0), 50000),                           // Tiny: solo la primera noche en baja
        ]
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(resultados(page).getByText(clp(240000))).toBeVisible() // Depto 2
        await expect(resultados(page).getByText(clp(190000))).toBeVisible() // Tiny: 50.000 + 70.000 + 70.000
    })

    test('si las tarifas no se pueden leer se informa el problema y NO se muestra la tarifa base como total', async ({ page, net }) => {
        net.failRates = true
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })

        await expect(resultados(page).getByText(/3 alojamientos disponibles/)).toBeVisible() // disponibilidad ya verificada
        await expect(resultados(page).getByText(/No pudimos calcular el total de esta estadía/).first()).toBeVisible()
        await expect(resultados(page).getByText('Total de la estadía')).toHaveCount(0)
        await expect(resultados(page).getByText(clp(270000))).toHaveCount(0)
        await expect(resultados(page).getByText(clp(90000))).toHaveCount(0)
        await expect(resultados(page).getByText('Desde')).toHaveCount(0)
    })

    test('la tarifa se pide una sola vez para todos los resultados y solo de las noches buscadas', async ({ page, net }) => {
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(resultados(page).getByText(/3 alojamientos disponibles/)).toBeVisible()
        const lecturas = net.restReads.filter(r => r.table === 'core_unit_daily_rates')
        expect(lecturas).toHaveLength(1)
        expect(lecturas[0].query).toMatch(/date=gte\./)
        expect(lecturas[0].query).toMatch(/date=lt\./)
        expect(lecturas[0].query).toMatch(/unit_id=in\./)
    })

    test('búsquedas sucesivas: una respuesta lenta de una búsqueda anterior no pisa a la última', async ({ page, net }) => {
        // Primera búsqueda (3 noches): su lectura de tarifas se retrasa; la segunda (2 noches) responde de inmediato.
        net.rates = [tarifa(LUPINO.id, checkIn, 500000)]
        let primera = true
        await page.route('**/rest/v1/core_unit_daily_rates*', async route => {
            if (primera) { primera = false; await new Promise(r => setTimeout(r, 1500)) }
            await route.fallback()
        })
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await page.waitForTimeout(300)
        await buscar(page, { checkIn: sumar(checkIn, 1), checkOut, guests: 2 }) // 2 noches, sin tarifa especial
        await expect(resultados(page).getByText(/3 alojamientos disponibles/)).toBeVisible()
        await expect(resultados(page).getByText(clp(180000)).first()).toBeVisible() // Lupino 2 × 90.000
        await page.waitForTimeout(1800) // llega la respuesta lenta de la primera búsqueda
        await expect(resultados(page).getByText(clp(180000)).first()).toBeVisible()
        await expect(resultados(page).getByText(clp(590000))).toHaveCount(0)
    })
})

test.describe('Lote 3 · continuidad buscador → ficha', () => {
    test('el total de la ficha coincide con el de los resultados y conserva fechas y personas', async ({ page, net }) => {
        net.rates = [tarifa(LUPINO.id, sumar(checkIn, 1), 110000)]
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        const tarjeta = resultados(page).locator('div:has(> div > h3:text-is("Cabaña Lupino"))').first()
        const totalBuscador = soloCifras(await tarjeta.getByTestId('precio-estadia').locator('div.text-lg').innerText())
        expect(totalBuscador).toBe(290000)

        await tarjeta.getByRole('link', { name: /ver y reservar/i }).click()
        await expect(page).toHaveURL(new RegExp(`/unidad/cab-lupino\\?checkIn=${checkIn}&checkOut=${checkOut}&guests=2&quoted=290000`))

        const dates = formFicha(page).locator('input[type="date"]')
        await expect(dates.nth(0)).toHaveValue(checkIn)
        await expect(dates.nth(1)).toHaveValue(checkOut)
        await expect(totalFicha(page)).toBeVisible()
        expect(soloCifras(await totalFicha(page).innerText())).toBe(totalBuscador)
        await expect(formFicha(page).getByText(/Buscaste para 2 personas en total/)).toBeVisible()
        await expect(vis(page, 'cambio-precio')).toHaveCount(0) // mismo precio: sin aviso
        // Sigue con la disponibilidad verificada de nuevo: avanza al paso de datos (sin enviar nada).
        await page.getByRole('button', { name: /verificar disponibilidad/i }).click()
        await expect(page.getByText('Nombre completo *')).toBeVisible()
    })

    test('no se inventa la distribución: el total se mantiene al indicar niños', async ({ page }) => {
        await ficha(page)
        const f = formFicha(page)
        const [adultos, ninos] = [f.locator('input[type="number"]').nth(0), f.locator('input[type="number"]').nth(1)]
        await expect(adultos).toHaveValue('2')
        await expect(ninos).toHaveValue('0')
        await ninos.fill('1')
        await expect(adultos).toHaveValue('1')
        await expect(ninos).toHaveValue('1')
        await ninos.fill('9') // nunca más niños que el total - 1 (siempre al menos 1 adulto)
        await expect(adultos).toHaveValue('1')
        await expect(ninos).toHaveValue('1')
        // El visitante puede liberar el total si quiere otra cantidad.
        await f.getByRole('button', { name: /cambiar el total de personas/i }).click()
        await expect(vis(page, 'total-fijo')).toHaveCount(0)
        await adultos.fill('3')
        await expect(adultos).toHaveValue('3')
    })

    test('si el precio cambió desde la búsqueda se avisa y hay que aceptarlo antes de continuar', async ({ page, net }) => {
        net.rates = [tarifa(LUPINO.id, sumar(checkIn, 0), 120000)] // ahora: 120.000 + 90.000 + 90.000 = 300.000
        await ficha(page, '&quoted=270000')
        await expect(totalFicha(page)).toContainText(clp(300000))
        const aviso = vis(page, 'cambio-precio')
        await expect(aviso).toContainText(/en la búsqueda era \$\s?270\.000 y ahora es \$\s?300\.000/)

        await page.getByRole('button', { name: /verificar disponibilidad/i }).click()
        await expect(page.getByText('Nombre completo *')).toHaveCount(0) // bloqueado mientras no se acepte
        await aviso.getByRole('button', { name: /entendido/i }).click()
        await expect(aviso).toHaveCount(0)
        await page.getByRole('button', { name: /verificar disponibilidad/i }).click()
        await expect(page.getByText('Nombre completo *')).toBeVisible()
    })

    for (const [nombre, qs] of [
        ['fecha pasada', 'checkIn=2020-01-10&checkOut=2020-01-12&guests=2'],
        ['fechas invertidas', `checkIn=${checkOut}&checkOut=${checkIn}&guests=2`],
        ['fecha inexistente', 'checkIn=2027-02-30&checkOut=2027-03-02&guests=2'],
        ['personas inválidas', `checkIn=${checkIn}&checkOut=${checkOut}&guests=-4`],
        ['parámetros incompletos', `checkIn=${checkIn}`],
    ]) {
        test(`URL con ${nombre}: se descarta con aviso, sin precargar ni romper la ficha`, async ({ page }) => {
            await page.goto(`/unidad/cab-lupino?${qs}`)
            await expect(page.getByRole('heading', { name: 'Cabaña Lupino', level: 1 })).toBeVisible()
            await expect(vis(page, 'aviso-url').first()).toBeVisible()
            await expect(formFicha(page).locator('input[type="date"]').nth(1)).toHaveValue('')
            await expect(totalFicha(page)).toHaveCount(0)
            await expect(vis(page, 'total-fijo')).toHaveCount(0)
        })
    }

    test('personas por encima de la capacidad de la unidad: se informa de inmediato (capacidad del Lote 2) con WhatsApp', async ({ page }) => {
        await page.goto(`/unidad/cab-lupino?checkIn=${checkIn}&checkOut=${checkOut}&guests=5`)
        await expect(txt(page, /admite hasta 4 huéspedes en total/)).toBeVisible()
        await expect(page.getByRole('link', { name: /WhatsApp/i }).first()).toBeVisible()
        await page.getByRole('button', { name: /verificar disponibilidad/i }).click()
        await expect(page.getByText('Nombre completo *')).toHaveCount(0)
    })

    test('al llegar se vuelve a verificar la disponibilidad: fechas ya ocupadas se informan', async ({ page, net }) => {
        net.reservations = [blockingReservation(LUPINO.id, sumar(checkIn, -2), sumar(checkOut, 2))]
        await ficha(page)
        await expect(txt(page, /esas fechas no están disponibles/i)).toBeVisible()
        expect(net.restReads.some(r => r.table === 'core_reservations')).toBe(true)
    })

    test('un fallo al leer tarifas en la ficha informa el problema, bloquea el avance y permite reintentar', async ({ page, net }) => {
        net.failRates = true
        await ficha(page)
        await expect(vis(page, 'cotizacion-error')).toBeVisible()
        await expect(totalFicha(page)).toHaveCount(0)
        await expect(formFicha(page)).not.toContainText(clp(270000)) // nunca la tarifa base como total

        await page.getByRole('button', { name: /verificar disponibilidad/i }).click()
        await expect(txt(page, /no pudimos obtener las tarifas/i)).toBeVisible()
        await expect(page.getByText('Nombre completo *')).toHaveCount(0)

        net.failRates = false
        await page.getByRole('button', { name: /reintentar/i }).click()
        await expect(totalFicha(page)).toContainText(clp(270000))
        await page.getByRole('button', { name: /verificar disponibilidad/i }).click()
        await expect(page.getByText('Nombre completo *')).toBeVisible()
    })

    test('cambios rápidos de fechas: solo vale la cotización de las fechas vigentes', async ({ page, net }) => {
        // Rango A (+10…+13) cuesta $400.000 por noche y su respuesta tarda; el rango B responde de inmediato.
        const a0 = isoInDays(10), a1 = isoInDays(13), b1 = isoInDays(12)
        net.rates = [0, 1, 2].map(i => tarifa(LUPINO.id, sumar(a0, i), 400000))
        let primera = true
        await page.route('**/rest/v1/core_unit_daily_rates*', async route => {
            if (primera) { primera = false; await new Promise(r => setTimeout(r, 1500)) }
            await route.fallback()
        })
        await page.goto('/unidad/cab-lupino')
        const dates = formFicha(page).locator('input[type="date"]')
        await dates.nth(0).fill(a0)
        await dates.nth(1).fill(a1)      // dispara la consulta lenta (A)
        await page.waitForTimeout(250)
        await dates.nth(1).fill(b1)      // 2 noches: 2 × 400.000 = 800.000 (usa las mismas tarifas, pero otra consulta)
        await expect(totalFicha(page)).toContainText(clp(800000))
        await page.waitForTimeout(1800) // llega la respuesta lenta de A (3 noches = 1.200.000): no debe pisar a B
        await expect(totalFicha(page)).toContainText(clp(800000))
        await expect(totalFicha(page)).not.toContainText(clp(1200000))
    })
})

test.describe('Lote 3 · USD referencial coherente', () => {
    test('en inglés con tipo de cambio válido: mismo USD en resultados y ficha, cobro en CLP', async ({ page, net }) => {
        net.fx = fxVigente()
        await page.goto('/en')
        const form = page.locator('form:has(input[type="date"]):has(input[type="number"])').first()
        const dates = form.locator('input[type="date"]')
        await dates.nth(0).fill(checkIn); await dates.nth(1).fill(checkOut)
        await form.locator('input[type="number"]').fill('2')
        await form.getByRole('button', { name: /check availability/i }).click()

        const res = page.locator('#search-results')
        const card = res.locator('div:has(> div > h3:text-is("Cabaña Lupino"))').first()
        await expect(card.getByTestId('precio-estadia')).toContainText('Total for your stay')
        await expect(card.getByTestId('precio-estadia')).toContainText('Charged in Chilean pesos (CLP)')
        const usdBuscador = soloCifras(await card.getByText(/Approx\. US\$/).first().innerText())
        expect(usdBuscador).toBe(Math.round(270000 / 950))

        await card.getByRole('link', { name: /.+/ }).last().click()
        await expect(page).toHaveURL(/\/en\/unidad\/cab-lupino\?checkIn=/)
        const usdFicha = soloCifras(await page.locator('form:visible').getByText(/Approx\. US\$/).first().innerText())
        expect(usdFicha).toBe(usdBuscador)
    })

    test('sin tipo de cambio válido no se muestra ningún USD (ni en resultados ni en la ficha)', async ({ page }) => {
        // net.fx = null: /api/fx responde 503 ficticio.
        await page.goto('/en')
        const form = page.locator('form:has(input[type="date"]):has(input[type="number"])').first()
        const dates = form.locator('input[type="date"]')
        await dates.nth(0).fill(checkIn); await dates.nth(1).fill(checkOut)
        await form.locator('input[type="number"]').fill('2')
        await form.getByRole('button', { name: /check availability/i }).click()
        await expect(page.locator('#search-results').getByText('Total for your stay').first()).toBeVisible()
        await expect(page.locator('#search-results').getByText(/US\$/)).toHaveCount(0)
        await page.goto(`/en/unidad/cab-lupino?checkIn=${checkIn}&checkOut=${checkOut}&guests=2`)
        await expect(totalFicha(page)).toBeVisible()
        await expect(page.locator('form:visible').getByText(/US\$/)).toHaveCount(0)
    })

    test('tipo de cambio vencido: no hay USD', async ({ page, net }) => {
        net.fx = { ...fxVigente(), asOf: '2026-01-01' }
        await page.goto(`/en/unidad/cab-lupino?checkIn=${checkIn}&checkOut=${checkOut}&guests=2`)
        await expect(totalFicha(page)).toBeVisible()
        await expect(page.locator('form:visible').getByText(/US\$/)).toHaveCount(0)
    })

    test('en español nunca hay USD, aunque el tipo de cambio sea válido', async ({ page, net }) => {
        net.fx = fxVigente()
        await ficha(page)
        await expect(totalFicha(page)).toBeVisible()
        await expect(page.locator('form:visible').getByText(/US\$/)).toHaveCount(0)
    })
})

test.describe('Lote 3 · tarifa base "Desde" sin fechas', () => {
    test('la lista de alojamientos muestra "Desde", la tarifa base real y la aclaración', async ({ page }) => {
        await page.goto('/cabanas')
        await expect(page.getByText('Desde').first()).toBeVisible()
        await expect(page.getByText(clp(90000)).first()).toBeVisible() // base real de Lupino (sin sustituir por máximas)
        await expect(page.getByText(/Tarifa referencial por noche; puede variar según fechas y temporada/).first()).toBeVisible()
    })

    test('la ficha sin fechas muestra "Desde" con la tarifa base y sin total', async ({ page }) => {
        await page.goto('/unidad/cab-lupino')
        await expect(page.getByRole('heading', { name: 'Cabaña Lupino', level: 1 })).toBeVisible()
        await expect(page.getByText('Desde').first()).toBeVisible()
        await expect(page.getByText(clp(90000)).first()).toBeVisible()
        await expect(totalFicha(page)).toHaveCount(0)
    })
})

// ── Correcciones previas a la aprobación del PR ──
const verificar = page => page.getByRole('button', { name: /verificar disponibilidad/i })
const paso2 = page => page.getByText('Nombre completo *')
const sinEscrituras = net => expect(net.writes).toEqual([]) // ni huésped, ni reserva, ni pago, ni mensaje

test.describe('Lote 3 · sin cotización válida no se avanza ni se escribe', () => {
    const casos = [
        ['tarifa base cero y sin tarifas', 0, []],
        ['tarifa base ausente', null, []],
        ['tarifa base inválida (negativa)', -90000, []],
        ['solo algunas noches con tarifa y base cero', 0, 'parcial'],
    ]
    for (const [nombre, basePrice, tarifas] of casos) {
        test(`${nombre}: aviso en pantalla, WhatsApp, y no se llega al registro de huésped`, async ({ page, net }) => {
            net.units = UNITS.map(u => (u.id === LUPINO.id ? { ...u, base_price: basePrice } : u))
            net.rates = tarifas === 'parcial' ? [tarifa(LUPINO.id, checkIn, 90000)] : tarifas
            await ficha(page)
            const aviso = vis(page, 'cotizacion-invalida')
            await expect(aviso).toBeVisible()
            await expect(aviso).toContainText(/no pudimos confirmar un precio válido/i)
            await expect(aviso.getByRole('link', { name: /whatsapp/i })).toBeVisible()
            await expect(totalFicha(page)).toHaveCount(0)
            await expect(formFicha(page)).not.toContainText(/\$\s?0(?!\.)/) // nunca "$0"

            await verificar(page).click()
            await expect(paso2(page)).toHaveCount(0)
            await expect(txt(page, /no pudimos confirmar un precio válido/i)).toBeVisible()
            sinEscrituras(net)
        })
    }

    test('el mensaje existe en los cuatro idiomas', async ({ page, net }) => {
        net.units = UNITS.map(u => (u.id === LUPINO.id ? { ...u, base_price: 0 } : u))
        const esperado = { en: /couldn't confirm a valid price/i, de: /keinen gültigen Preis/i, pt: /não conseguimos confirmar um preço válido/i }
        for (const [lang, re] of Object.entries(esperado)) {
            await page.goto(`/${lang}/unidad/cab-lupino?checkIn=${checkIn}&checkOut=${checkOut}&guests=2`)
            await expect(vis(page, 'cotizacion-invalida')).toContainText(re)
        }
    })

    test('una cotización válida sigue permitiendo avanzar (control)', async ({ page }) => {
        await ficha(page)
        await verificar(page).click()
        await expect(paso2(page)).toBeVisible()
    })
})

test.describe('Lote 3 · la aceptación del cambio de precio queda ligada al importe exacto', () => {
    test('cambio de fechas, regreso a las originales y segunda modificación del precio', async ({ page, net }) => {
        net.rates = [tarifa(LUPINO.id, sumar(checkIn, 0), 120000)] // 120.000 + 90.000 + 90.000 = 300.000 (en la búsqueda: 270.000)
        await ficha(page, '&quoted=270000')
        const dates = formFicha(page).locator('input[type="date"]')
        const aviso = vis(page, 'cambio-precio')
        await expect(aviso).toBeVisible()
        await aviso.getByRole('button', { name: /entendido/i }).click()
        await expect(aviso).toHaveCount(0)

        // Otras fechas (4 noches): no se compara con la búsqueda, pero tampoco hay aceptación pendiente.
        await dates.nth(1).fill(isoInDays(64))
        await expect(totalFicha(page)).toContainText(clp(390000))
        await expect(aviso).toHaveCount(0)

        // Vuelve a las originales con el mismo precio ya aceptado: sigue aceptado.
        await dates.nth(1).fill(checkOut)
        await expect(totalFicha(page)).toContainText(clp(300000))
        await expect(aviso).toHaveCount(0)

        // Segunda modificación del precio (otra tarifa) estando en las mismas fechas: hay que aceptar de nuevo.
        net.rates = [tarifa(LUPINO.id, sumar(checkIn, 0), 120000), tarifa(LUPINO.id, sumar(checkIn, 1), 150000)] // 120.000 + 150.000 + 90.000 = 360.000
        await dates.nth(1).fill(isoInDays(64))
        await expect(totalFicha(page)).toContainText(clp(450000))
        await dates.nth(1).fill(checkOut)
        await expect(totalFicha(page)).toContainText(clp(360000))
        await expect(aviso).toBeVisible()
        await expect(aviso).toContainText(/\$\s?360\.000/)
        await verificar(page).click()
        await expect(paso2(page)).toHaveCount(0)              // bloqueado hasta aceptar el nuevo importe
        await aviso.getByRole('button', { name: /entendido/i }).click()
        await verificar(page).click()
        await expect(paso2(page)).toBeVisible()
        sinEscrituras(net)
    })
})

test.describe('Lote 3 · respuestas de disponibilidad obsoletas', () => {
    test('al llegar desde el buscador: un conflicto del rango anterior no se muestra si ya cambiaron las fechas', async ({ page, net }) => {
        net.reservations = [blockingReservation(LUPINO.id, sumar(checkIn, -1), sumar(checkOut, 1))] // ocupa SOLO el rango original
        let retrasar = true // la ficha monta dos widgets (móvil y escritorio): se retrasan las lecturas de la llegada
        await page.route('**/rest/v1/core_reservations*', async route => {
            if (retrasar) await new Promise(r => setTimeout(r, 1500))
            await route.fallback()
        })
        await ficha(page)
        const dates = formFicha(page).locator('input[type="date"]')
        await page.waitForTimeout(200)
        await dates.nth(0).fill(isoInDays(120)) // rango libre
        await dates.nth(1).fill(isoInDays(122))
        retrasar = false                        // las lecturas siguientes (rango nuevo) ya no se retrasan
        await page.waitForTimeout(1900)         // llega la respuesta (con conflicto) del rango anterior
        await expect(txt(page, /esas fechas no están disponibles/i)).toHaveCount(0)
        await verificar(page).click()
        await expect(paso2(page)).toBeVisible() // el rango nuevo está libre
    })

    test('verificar disponibilidad: si cambian las fechas mientras la consulta está pendiente no se avanza con la respuesta vieja', async ({ page, net }) => {
        let primera = true
        await page.route('**/rest/v1/core_reservations*', async route => {
            if (primera) { primera = false; await new Promise(r => setTimeout(r, 1500)) }
            await route.fallback()
        })
        await page.goto('/unidad/cab-lupino')
        const dates = formFicha(page).locator('input[type="date"]')
        await dates.nth(0).fill(checkIn)
        await dates.nth(1).fill(checkOut)
        await expect(totalFicha(page)).toContainText(clp(270000))
        await verificar(page).click()           // consulta pendiente (rango A, libre)
        await dates.nth(1).fill(sumar(checkOut, 2)) // el visitante cambia el rango mientras tanto
        await page.waitForTimeout(1900)         // llega la respuesta de A
        await expect(paso2(page)).toHaveCount(0)    // no se avanza con la disponibilidad de otro rango
        await expect(verificar(page)).toBeEnabled()
        await verificar(page).click()           // ahora sí, con el rango vigente
        await expect(paso2(page)).toBeVisible()
    })

    test('verificar disponibilidad: un conflicto del rango anterior no aparece sobre el rango nuevo', async ({ page, net }) => {
        net.reservations = [blockingReservation(LUPINO.id, sumar(checkIn, -1), sumar(checkOut, 1))]
        let primera = true
        await page.route('**/rest/v1/core_reservations*', async route => {
            if (primera) { primera = false; await new Promise(r => setTimeout(r, 1500)) }
            await route.fallback()
        })
        await page.goto('/unidad/cab-lupino')
        const dates = formFicha(page).locator('input[type="date"]')
        await dates.nth(0).fill(checkIn)
        await dates.nth(1).fill(checkOut)
        await expect(totalFicha(page)).toContainText(clp(270000))
        await verificar(page).click()           // A está ocupado: su respuesta tarda
        await dates.nth(0).fill(isoInDays(120))
        await dates.nth(1).fill(isoInDays(122))
        await page.waitForTimeout(1900)
        await expect(txt(page, /esas fechas no están disponibles/i)).toHaveCount(0)
        await expect(paso2(page)).toHaveCount(0)
    })

    test('cambiar la cantidad de personas durante la consulta también descarta la respuesta pendiente', async ({ page }) => {
        let primera = true
        await page.route('**/rest/v1/core_reservations*', async route => {
            if (primera) { primera = false; await new Promise(r => setTimeout(r, 1500)) }
            await route.fallback()
        })
        await ficha(page)
        await page.waitForTimeout(1700) // termina la consulta automática de llegada
        primera = true
        await verificar(page).click()
        await formFicha(page).locator('input[type="number"]').nth(1).fill('1') // 1 niño (el total se mantiene en 2)
        await page.waitForTimeout(1900)
        await expect(paso2(page)).toHaveCount(0)
    })
})

test.describe('Lote 3 · generación de consulta y envío único', () => {
    test('A → B → A: la respuesta de la primera consulta se descarta aunque las fechas vuelvan a ser las mismas', async ({ page }) => {
        let primera = true
        await page.route('**/rest/v1/core_reservations*', async route => {
            if (primera) { primera = false; await new Promise(r => setTimeout(r, 1500)) }
            await route.fallback()
        })
        await page.goto('/unidad/cab-lupino')
        const dates = formFicha(page).locator('input[type="date"]')
        await dates.nth(0).fill(checkIn)
        await dates.nth(1).fill(checkOut)                   // rango A
        await expect(totalFicha(page)).toContainText(clp(270000))
        await verificar(page).click()                       // consulta pendiente de A
        await dates.nth(1).fill(sumar(checkOut, 2))         // B
        await dates.nth(1).fill(checkOut)                   // vuelve a A: misma clave, otra generación
        await page.waitForTimeout(1900)                     // llega la respuesta (libre) de la primera consulta
        await expect(paso2(page)).toHaveCount(0)            // no avanza con una respuesta que no es de la consulta vigente
        await expect(verificar(page)).toBeEnabled()
        await verificar(page).click()                       // consulta nueva y vigente
        await expect(paso2(page)).toBeVisible()
    })
})
