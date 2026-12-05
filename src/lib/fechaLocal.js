// Fecha comercial del establecimiento (Puerto Natales). Nunca se calcula con toISOString() (UTC):
// a las 21:00–24:00 locales UTC ya es el día siguiente y el calendario "saltaría" un día.
// Las fechas de estadía son fechas de calendario ('YYYY-MM-DD'): se suman días con aritmética UTC
// sobre la propia fecha, sin pasar por la zona horaria del navegador.
export const TZ_ESTABLECIMIENTO = 'America/Punta_Arenas'

const pad = n => String(n).padStart(2, '0')

/** Fecha 'YYYY-MM-DD' del instante dado en la zona horaria del establecimiento. */
export function hoyLocal(ahora = new Date(), tz = TZ_ESTABLECIMIENTO) {
    const partes = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(ahora)
    const v = Object.fromEntries(partes.map(p => [p.type, p.value]))
    return `${v.year}-${v.month}-${v.day}`
}

/** Suma `dias` (puede ser negativo) a una fecha de calendario 'YYYY-MM-DD'. */
export function sumarDias(iso, dias) {
    const [y, m, d] = iso.split('-').map(Number)
    const f = new Date(Date.UTC(y, m - 1, d + dias))
    return `${f.getUTCFullYear()}-${pad(f.getUTCMonth() + 1)}-${pad(f.getUTCDate())}`
}

export function mananaLocal(ahora = new Date(), tz = TZ_ESTABLECIMIENTO) {
    return sumarDias(hoyLocal(ahora, tz), 1)
}
