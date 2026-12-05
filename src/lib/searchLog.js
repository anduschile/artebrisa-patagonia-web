// Registro interno de búsquedas (Lote 4): telemetría "mejor esfuerzo", INDEPENDIENTE del flujo principal.
//  - Apagada por defecto: solo funciona con VITE_SEARCH_LOG='true' (activación por etapas, sin tocar el código).
//  - Nunca se envía en vistas previas de solo lectura (VITE_READ_ONLY='true'): el preview no escribe nada real.
//  - Nunca lanza, nunca se espera en el flujo del visitante, con timeout acotado y SIN reintentos.
//  - Una sola fila por búsqueda (UUID aleatorio por búsqueda, no del visitante) y una sola confirmación de presentación.
//  - Privacidad: solo fechas, cantidad de huéspedes, códigos de unidad e importes cotizados. Nada del visitante.
import { nightDates } from '../data/stayQuote'

export const TIMEOUT_MS = 4000

/** Pura: ¿puede enviarse telemetría? (flag activo, no es una vista previa de solo lectura, hay backend). */
export function telemetriaHabilitada({ flag, readOnly, url }) {
    return flag === 'true' && readOnly !== 'true' && typeof url === 'string' && /^https?:\/\//.test(url)
}

const env = () => (typeof import.meta !== 'undefined' && import.meta.env) || {}
const versionCliente = () => (typeof __CLIENT_VERSION__ !== 'undefined' ? __CLIENT_VERSION__ : 'local')

/**
 * UUID v4 aleatorio para UNA búsqueda. Segura: nunca lanza y no hace nada si la telemetría está apagada (devuelve null,
 * y registrarBusqueda/confirmarPresentacion ignoran un id nulo). Usa crypto.randomUUID y, si no existe o falla,
 * getRandomValues; sin ninguna de las dos devuelve null (la búsqueda del visitante sigue igual).
 */
export function nuevoIdBusqueda() {
    try {
        if (!habilitada()) return null
        const c = globalThis.crypto
        if (c && typeof c.randomUUID === 'function') {
            try { const id = c.randomUUID(); if (typeof id === 'string') return id } catch { /* se prueba el respaldo */ }
        }
        if (c && typeof c.getRandomValues === 'function') {
            const b = c.getRandomValues(new Uint8Array(16))
            b[6] = (b[6] & 0x0f) | 0x40
            b[8] = (b[8] & 0x3f) | 0x80
            const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
            return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
        }
    } catch { /* nunca bloquea la búsqueda */ }
    return null
}

const esCLP = v => Number.isFinite(v) && Math.round(v) > 0

/**
 * Arma el evento a partir del resultado REAL de la búsqueda. Devuelve null si la búsqueda no es válida (no se registra).
 * @param {{id:string, source:string, scope:'general'|'unit', lang?:string|null, checkIn:string, checkOut:string, guests?:number|null,
 *          resultado: {tipo:'disponible', unidades:{code:string,total:number|null}[]}
 *                   | {tipo:'ninguna', motivo:'occupied'|'capacity'}
 *                   | {tipo:'error', codigo:'availability_error'|'unexpected_error'|'availability_unverified'|'rates_error'|'quote_invalid'}}} d
 */
export function armarEventoBusqueda(d) {
    const noches = nightDates(d.checkIn, d.checkOut).length
    if (noches === 0 || !d.id || !d.source) return null
    const base = {
        type: 'log', id: d.id, source: d.source, scope: d.scope, lang: d.lang ?? null,
        check_in: d.checkIn, check_out: d.checkOut,
        guests: Number.isInteger(d.guests) && d.guests >= 1 && d.guests <= 99 ? d.guests : null,
        nights: noches, client_version: versionCliente(),
    }
    const r = d.resultado
    if (r.tipo === 'disponible') {
        const codes = [...new Set(r.unidades.map(u => u.code))]
        if (codes.length === 0) return null
        const totals = {}
        for (const u of r.unidades) if (esCLP(u.total)) totals[u.code] = Math.round(u.total)
        const conPrecio = Object.keys(totals).length
        // Tarifas: completas, parciales o no verificables. Un importe que no se pudo verificar NO se registra como válido.
        // `tarifas: 'no_calculadas'` = la búsqueda fue reemplazada antes de cotizar: no se afirma nada sobre precios.
        if (r.tarifas === 'no_calculadas') {
            return { ...base, result: 'available', none_reason: null, result_count: codes.length, unit_codes: codes, totals: {}, rates_status: 'not_requested', error_code: null }
        }
        const rates = conPrecio === codes.length ? 'ok' : conPrecio === 0 ? 'error' : 'partial'
        return {
            ...base, result: 'available', none_reason: null, result_count: codes.length, unit_codes: codes, totals,
            rates_status: rates, error_code: rates === 'error' ? 'rates_error' : null,
        }
    }
    const vacio = { result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested' }
    if (r.tipo === 'ninguna') return { ...base, ...vacio, result: 'none', none_reason: r.motivo, error_code: null }
    if (r.tipo === 'error') {
        // result 'error' = disponibilidad NO verificada. rates_error: falló la lectura de tarifas; quote_invalid: cotización inválida.
        const tarifas = r.codigo === 'rates_error' ? 'error' : r.codigo === 'quote_invalid' ? 'invalid' : 'not_requested'
        return { ...base, ...vacio, rates_status: tarifas, result: 'error', none_reason: null, error_code: r.codigo }
    }
    return null
}

/** Envía un evento con timeout y sin reintentos. Resuelve true/false; nunca rechaza. */
export async function enviarEvento(evento, { fetchImpl = globalThis.fetch, url, anonKey, timeoutMs = TIMEOUT_MS } = {}) {
    const e = env()
    const base = url ?? e.VITE_SUPABASE_URL
    const key = anonKey ?? e.VITE_SUPABASE_ANON_KEY
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null
    const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null
    try {
        const res = await fetchImpl(`${base}/functions/v1/log-search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
            body: JSON.stringify(evento),
            keepalive: true,
            signal: ctl?.signal,
        })
        return !!res && res.ok
    } catch {
        return false
    } finally {
        if (timer) clearTimeout(timer)
    }
}

const enviados = new Set()      // ids con registro ya iniciado (StrictMode, widgets duplicados, renders repetidos)
const presentados = new Set()   // ids con confirmación de presentación ya enviada

function habilitada() {
    const e = env()
    return telemetriaHabilitada({ flag: e.VITE_SEARCH_LOG, readOnly: e.VITE_READ_ONLY, url: e.VITE_SUPABASE_URL })
}

/**
 * Registra UNA búsqueda (el id evita duplicados). No bloquea: devuelve de inmediato una promesa que resuelve true
 * solo si el servidor confirmó el registro. Sin telemetría habilitada resuelve false sin tocar la red.
 */
export function registrarBusqueda(datos, opciones) {
    try {
        if (!datos?.id || enviados.has(datos.id) || (!opciones && !habilitada())) return Promise.resolve(false)
        const evento = armarEventoBusqueda(datos)
        if (!evento) return Promise.resolve(false)
        enviados.add(datos.id)
        return enviarEvento(evento, opciones)
    } catch {
        return Promise.resolve(false)
    }
}

/**
 * Confirma que React presentó el resultado de la búsqueda `id`. Solo si el registro previo fue aceptado, una sola vez.
 * Llamar únicamente DESPUÉS del commit de React (useEffect) y solo si la búsqueda sigue siendo la vigente.
 */
export async function confirmarPresentacion(id, registrada, opciones) {
    try {
        if (!id || presentados.has(id)) return false
        presentados.add(id)
        if (!(await registrada)) return false
        return await enviarEvento({ type: 'rendered', id }, opciones)
    } catch {
        return false
    }
}

// ── Valores derivados para GA4 (sin fechas exactas, sin ids, sin unidades, sin importes) ──
/** Tramo de anticipación entre hoy y el check-in (días). */
export function tramoAnticipacion(checkIn, hoy) {
    const [a, b, c] = checkIn.split('-').map(Number), [x, y, z] = hoy.split('-').map(Number)
    const dias = Math.round((Date.UTC(a, b - 1, c) - Date.UTC(x, y - 1, z)) / 86400000)
    if (!Number.isFinite(dias) || dias < 0) return null
    if (dias <= 7) return '0-7'
    if (dias <= 30) return '8-30'
    if (dias <= 90) return '31-90'
    if (dias <= 180) return '91-180'
    return '181+'
}

/** Mes de entrada (1–12). */
export function mesEntrada(checkIn) {
    const m = Number(String(checkIn).slice(5, 7))
    return m >= 1 && m <= 12 ? m : null
}
