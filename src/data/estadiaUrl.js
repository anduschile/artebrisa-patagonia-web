// Datos de la estadía que viajan del buscador a la ficha en la URL (?checkIn=…&checkOut=…&guests=…&quoted=…).
// Todo lo que llega por URL es entrada no confiable: se valida; lo inválido se descarta (nunca se usa a medias).
// `quoted` solo sirve para avisar si el total cambió; el precio real siempre se vuelve a calcular.
import { nightDates } from './stayQuote'

const ENTERO = /^\d{1,9}$/
export const MAX_HUESPEDES_URL = 99

/** Parámetros a anexar a la ruta de la ficha ('' si faltan datos válidos). */
export function armarParametrosEstadia({ checkIn, checkOut, guests, total = null }) {
    if (nightDates(checkIn, checkOut).length === 0 || !Number.isInteger(guests) || guests < 1) return ''
    const p = new URLSearchParams({ checkIn, checkOut, guests: String(guests) })
    if (Number.isInteger(total) && total > 0) p.set('quoted', String(total))
    return `?${p.toString()}`
}

/**
 * @param {string} search  location.search
 * @param {string} hoy     fecha comercial de hoy 'YYYY-MM-DD' (hoyLocal())
 * @returns {null | { ok: true, checkIn, checkOut, guests, quoted: number|null } | { ok: false, motivo: 'incompleto'|'fechas'|'pasada'|'orden'|'huespedes' }}
 *          null = la URL no trae datos de estadía
 */
export function leerParametrosEstadia(search, hoy) {
    const p = new URLSearchParams(search || '')
    const checkIn = p.get('checkIn'), checkOut = p.get('checkOut'), guests = p.get('guests')
    if (checkIn === null && checkOut === null && guests === null) return null
    if (!checkIn || !checkOut || guests === null) return { ok: false, motivo: 'incompleto' }

    const ISO = /^\d{4}-\d{2}-\d{2}$/
    if (!ISO.test(checkIn) || !ISO.test(checkOut)) return { ok: false, motivo: 'fechas' }
    if (checkOut <= checkIn) return { ok: false, motivo: 'orden' }
    if (checkIn < hoy) return { ok: false, motivo: 'pasada' }
    if (nightDates(checkIn, checkOut).length === 0) return { ok: false, motivo: 'fechas' } // fecha inexistente o más de 60 noches

    if (!ENTERO.test(guests) || Number(guests) < 1 || Number(guests) > MAX_HUESPEDES_URL) return { ok: false, motivo: 'huespedes' }

    const q = p.get('quoted')
    return { ok: true, checkIn, checkOut, guests: Number(guests), quoted: q !== null && ENTERO.test(q) && Number(q) > 0 ? Number(q) : null }
}
