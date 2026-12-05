// Acciones reutilizables sobre el sitio público (idioma español).
import { expect } from '@playwright/test'

/** Rellena y envía el buscador de la home (fechas ISO y huéspedes). */
export async function buscar(page, { checkIn, checkOut, guests = 2 }) {
    const form = page.locator('form:has(input[type="date"]):has(input[type="number"])').first()
    await form.scrollIntoViewIfNeeded()
    const dates = form.locator('input[type="date"]')
    await dates.nth(0).fill(checkIn)
    await dates.nth(1).fill(checkOut)
    await form.locator('input[type="number"]').fill(String(guests))
    await form.getByRole('button', { name: /buscar disponibilidad/i }).click()
}

/** Abre la home y espera a que el buscador esté montado. */
export async function abrirHome(page) {
    await page.goto('/')
    await expect(page.locator('form:has(input[type="date"]):has(input[type="number"])').first()).toBeVisible()
}

/** En producción (con analítica configurada) aparece el aviso de cookies; se rechaza como lo haría un visitante. */
export async function cerrarAvisoCookies(page) {
    const rechazar = page.getByRole('dialog').getByRole('button', { name: 'Rechazar' })
    if (await rechazar.isVisible().catch(() => false)) await rechazar.click()
}
