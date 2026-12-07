// Lote 5 (revisión 2): las alternativas pertenecen a UNA búsqueda (fechas y huéspedes). Cualquier cambio del formulario las invalida,
// descarta las respuestas pendientes y nunca se selecciona una alternativa con datos de otra búsqueda. Nada se escribe.
import { test, expect } from './helpers/test.js'
import { abrirHome, buscar } from './helpers/pages.js'
import { UNITS, isoInDays, blockingReservation } from './helpers/fixtures.js'

const checkIn = isoInDays(60)
const checkOut = isoInDays(62)
const ocupar = (ci, co) => UNITS.map(u => blockingReservation(u.id, ci, co))
const form = page => page.locator('form:has(input[type="date"]):has(input[type="number"])').first()
const todo = page => page.locator('[data-testid="alternativas"], [data-testid="alternativas-ninguna"], [data-testid="alternativas-cargando"], [data-testid="alternativas-error"]')
const tarjetas = page => page.locator('[data-testid="alternativa"]:visible')

/** Retiene la lectura de reservas de las alternativas (la del rango ampliado ±5 días) hasta que se llame a liberar(). */
async function retenerAlternativas(page) {
    let liberar
    const compuerta = new Promise(r => { liberar = r })
    const desde = isoInDays(55) // entrada − 5 días: solo la lectura ampliada de las alternativas llega hasta aquí
    await page.route('**/rest/v1/core_reservations*', async route => { if (route.request().url().includes(desde)) await compuerta; await route.fallback() })
    return liberar
}

test.describe('Lote 5 · alternativas obsoletas en el buscador', () => {
    test('cambiar los huéspedes MIENTRAS se calculan: el estado «buscando» desaparece y la respuesta tardía no se muestra', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        const liberar = await retenerAlternativas(page)
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(page.getByTestId('alternativas-cargando')).toBeVisible()
        await form(page).locator('input[type="number"]').fill('3')
        await expect(todo(page)).toHaveCount(0)
        liberar()
        await page.waitForTimeout(600)
        await expect(todo(page)).toHaveCount(0)
        await expect(tarjetas(page)).toHaveCount(0)
        expect(net.writes).toEqual([])
    })

    test('cambiar la fecha de salida (o la de entrada) MIENTRAS se calculan: la respuesta tardía se descarta', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        for (const campo of [1, 0]) {
            const liberar = await retenerAlternativas(page)
            await abrirHome(page)
            await buscar(page, { checkIn, checkOut, guests: 2 })
            await expect(page.getByTestId('alternativas-cargando')).toBeVisible()
            await form(page).locator('input[type="date"]').nth(campo).fill(campo === 1 ? isoInDays(63) : isoInDays(58))
            liberar()
            await page.waitForTimeout(600)
            await expect(todo(page)).toHaveCount(0)
            await page.unroute('**/rest/v1/core_reservations*')
        }
    })

    test('cambiar huéspedes o fechas DESPUÉS de mostrarse: las alternativas anteriores desaparecen y no se pueden seleccionar', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(tarjetas(page).first()).toBeVisible()
        await form(page).locator('input[type="number"]').fill('3')
        await expect(todo(page)).toHaveCount(0)
        await expect(page.getByTestId('alternativa-seleccionar')).toHaveCount(0)
        // nueva búsqueda con 3 huéspedes: vuelven a calcularse para ese grupo
        await form(page).locator('input[type="number"]').press('Enter')
        await expect(tarjetas(page).first()).toBeVisible()
        await form(page).locator('input[type="date"]').nth(1).fill(isoInDays(64))
        await expect(todo(page)).toHaveCount(0)
        expect(net.writes).toEqual([])
    })

    test('seleccionar una alternativa busca con los huéspedes con que se calculó (no con el formulario)', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        const primera = tarjetas(page).first()
        await expect(primera).toBeVisible()
        const nuevaEntrada = await primera.getAttribute('data-entrada')
        const nuevaSalida = await primera.getAttribute('data-salida')
        await primera.getByTestId('alternativa-seleccionar').click()
        await expect(form(page).locator('input[type="date"]').nth(0)).toHaveValue(nuevaEntrada)
        await expect(form(page).locator('input[type="date"]').nth(1)).toHaveValue(nuevaSalida)
        await expect(form(page).locator('input[type="number"]')).toHaveValue('2')
        expect(net.writes).toEqual([])
    })
})

test.describe('Lote 5 · alternativas obsoletas en la ficha', () => {
    const [, DEP2] = UNITS
    const fechasFicha = page => page.locator('form:has(input[type="date"]):visible').first().locator('input[type="date"]')

    test('cambiar las fechas MIENTRAS se calculan: el estado desaparece y la respuesta tardía no se muestra', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = [blockingReservation(DEP2.id, checkIn, checkOut)]
        const liberar = await retenerAlternativas(page)
        await page.goto(`/unidad/dep-2?checkIn=${checkIn}&checkOut=${checkOut}&guests=2`)
        await expect(page.locator('[data-testid="alternativas-cargando"]:visible')).toBeVisible()
        await fechasFicha(page).nth(1).fill(isoInDays(64))
        await expect(page.locator('[data-testid="alternativas-cargando"]:visible')).toHaveCount(0)
        liberar()
        await page.waitForTimeout(600)
        await expect(page.locator('[data-testid="alternativas"]:visible, [data-testid="alternativas-ninguna"]:visible, [data-testid="alternativas-error"]:visible')).toHaveCount(0)
        expect(net.writes).toEqual([])
    })

    test('cambiar las fechas DESPUÉS de mostrarse: las alternativas anteriores desaparecen', { tag: '@alternativas-on' }, async ({ page, net }) => {
        net.reservations = [blockingReservation(DEP2.id, checkIn, checkOut)]
        await page.goto(`/unidad/dep-2?checkIn=${checkIn}&checkOut=${checkOut}&guests=2`)
        await expect(page.locator('[data-testid="alternativas"]:visible')).toBeVisible()
        await fechasFicha(page).nth(1).fill(isoInDays(64))
        await expect(page.locator('[data-testid="alternativas"]:visible')).toHaveCount(0)
        expect(net.writes).toEqual([])
    })

    test('consultas repetidas por exceso de capacidad: una sola presentación vigente y sin respuestas antiguas encima', { tag: '@alternativas-on' }, async ({ page, net }) => {
        await page.goto(`/unidad/dep-2?checkIn=${checkIn}&checkOut=${checkOut}&guests=3`)
        await expect(page.getByTestId('alternativas').first()).toBeAttached({ timeout: 15000 }).catch(() => {})
        const boton = page.getByRole('button', { name: /verificar disponibilidad/i }).filter({ visible: true }).first()
        await boton.click(); await boton.click(); await boton.click()
        await page.waitForTimeout(800)
        await expect(page.locator('[data-testid="alternativas"]:visible')).toHaveCount(1)
        await expect(page.locator('[data-testid="alternativas-cargando"]:visible')).toHaveCount(0)
        expect(net.writes).toEqual([])
    })
})

test.describe('Lote 5 (cierre) · coherencia de «Sin disponibilidad» con la búsqueda ejecutada', () => {
    const bloque = page => page.locator('#search-results .text-center').first()

    test('editar fechas o huéspedes sin buscar de nuevo NO cambia el texto de «Sin disponibilidad»', async ({ page, net }) => {
        net.reservations = ocupar(checkIn, checkOut)
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await expect(bloque(page)).toBeVisible()
        const original = await bloque(page).innerText()
        await form(page).locator('input[type="number"]').fill('5')
        await form(page).locator('input[type="date"]').nth(0).fill(isoInDays(70))
        await form(page).locator('input[type="date"]').nth(1).fill(isoInDays(75))
        await expect(bloque(page)).toBeVisible()
        expect(await bloque(page).innerText()).toBe(original)
        expect(net.writes).toEqual([])
    })

    test('exceso de capacidad: el enlace a WhatsApp conserva los huéspedes y fechas de la búsqueda, no los del formulario editado', async ({ page, net }) => {
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 60 })
        const enlace = page.getByTestId('exceso-capacidad').locator('a')
        await expect(enlace).toBeVisible()
        const href = await enlace.getAttribute('href')
        expect(decodeURIComponent(href)).toContain('60 personas')
        await form(page).locator('input[type="number"]').fill('3')
        await form(page).locator('input[type="date"]').nth(1).fill(isoInDays(66))
        expect(await enlace.getAttribute('href')).toBe(href)
        expect(net.writes).toEqual([])
    })

    test('tras un resultado normal, una búsqueda con exceso de capacidad muestra SUS datos (no los de la anterior)', async ({ page, net }) => {
        await abrirHome(page)
        await buscar(page, { checkIn, checkOut, guests: 2 })
        await buscar(page, { checkIn: isoInDays(80), checkOut: isoInDays(83), guests: 60 })
        const enlace = page.getByTestId('exceso-capacidad').locator('a')
        await expect(enlace).toBeVisible()
        const href = decodeURIComponent(await enlace.getAttribute('href'))
        expect(href).toContain('60 personas')
        expect(href).toContain(isoInDays(80))
        expect(net.writes).toEqual([])
    })
})
