// Cotización de estadías: ÚNICA lógica de precio para el buscador y la ficha.
//  - Tarifas diarias: lectura filtrada por unidades y noches [entrada, salida), con paginación y conteo exacto.
//    Una lectura fallida o incompleta lanza TarifasError: JAMÁS se sustituye por la tarifa base.
//  - "Sin tarifa especial para una noche" NO es un error: esa noche usa core_units.base_price (regla de
//    stayQuote.js). Solo es null (sin cotización) si una noche no tiene ningún precio válido.
//  - Funciones sin zonas horarias: las fechas son 'YYYY-MM-DD' de calendario.
import { leerPaginasCompletas } from './disponibilidad'
import { nightDates, stayTotal } from './stayQuote'

export class TarifasError extends Error {
    constructor(message) { super(message); this.name = 'TarifasError' }
}

const enVuelo = new Map() // lecturas idénticas simultáneas (p. ej. widget móvil + escritorio) comparten la consulta

async function leer(client, unitIds, check_in, check_out) {
    let filas
    try {
        filas = await leerPaginasCompletas(() => client.from('core_unit_daily_rates')
            .select('id, unit_id, date, price', { count: 'exact' })
            .in('unit_id', unitIds)
            .gte('date', check_in)
            .lt('date', check_out))
    } catch (e) {
        throw new TarifasError(`tarifas: ${e.message}`)
    }
    const porUnidad = new Map(unitIds.map(id => [id, {}]))
    for (const f of filas) {
        const m = porUnidad.get(f.unit_id)
        if (!m) throw new TarifasError('tarifas: fila de una unidad no solicitada')
        if (Object.prototype.hasOwnProperty.call(m, f.date)) throw new TarifasError('tarifas: tarifa duplicada para una misma noche')
        m[f.date] = f.price
    }
    return porUnidad
}

/**
 * Tarifas especiales de las noches [check_in, check_out) para varias unidades.
 * @returns {Promise<Map<string, Record<string, number|string|null>>>} unit_id → { fecha: precio } ({} = sin tarifas especiales)
 * @throws {TarifasError} si el rango no es válido o la lectura falla o no se puede confirmar completa
 */
export function leerTarifas(client, { unitIds, check_in, check_out }) {
    const ids = [...new Set(unitIds)].sort()
    if (ids.length === 0) return Promise.resolve(new Map())
    if (nightDates(check_in, check_out).length === 0) return Promise.reject(new TarifasError('tarifas: rango de fechas inválido'))
    const clave = `${ids.join(',')}|${check_in}|${check_out}`
    if (!enVuelo.has(clave)) {
        enVuelo.set(clave, leer(client, ids, check_in, check_out).finally(() => enVuelo.delete(clave)))
    }
    return enVuelo.get(clave)
}

/**
 * Cotización de UNA unidad con sus tarifas ya leídas.
 * El promedio por noche se redondea al peso entero (así se muestra igual en buscador y ficha).
 * @returns {{ total:number, nights:number, avg:number, perNight:number[] } | null} null = alguna noche sin precio válido
 */
export function cotizar({ overrides, basePrice, checkIn, checkOut }) {
    const r = stayTotal({ overrides, basePrice, checkIn, checkOut })
    return r ? { ...r, avg: Math.round(r.total / r.nights) } : null
}

/**
 * Cotiza varias unidades con UNA sola lectura de tarifas.
 * @returns {Promise<Map<string, ReturnType<typeof cotizar>>>} unit.id → cotización (o null)
 * @throws {TarifasError}
 */
export async function cotizarUnidades(client, units, { check_in, check_out }) {
    const tarifas = await leerTarifas(client, { unitIds: units.map(u => u.id), check_in, check_out })
    return new Map(units.map(u => [u.id, cotizar({ overrides: tarifas.get(u.id), basePrice: u.base_price, checkIn: check_in, checkOut: check_out })]))
}

/**
 * Valida integralmente una cotización ANTES de avanzar o escribir algo (huésped, reserva):
 * corresponde a la unidad y a las fechas vigentes, noches coincidentes, importes positivos y finitos
 * y suma de noches = total. Nunca "repara" ni inventa precios.
 * @param {{unitId:string, checkIn:string, checkOut:string, total:number, nights:number, perNight:number[]}|null} q
 * @param {{unitId:string, checkIn:string, checkOut:string}} vigente  unidad y fechas actuales del formulario
 * @returns {{ok:true}|{ok:false, motivo:'ausente'|'obsoleta'|'noches'|'importe'|'suma'}}
 */
export function validarCotizacion(q, vigente) {
    if (!q || typeof q !== 'object') return { ok: false, motivo: 'ausente' }
    if (q.unitId !== vigente.unitId || q.checkIn !== vigente.checkIn || q.checkOut !== vigente.checkOut) return { ok: false, motivo: 'obsoleta' }
    const noches = nightDates(vigente.checkIn, vigente.checkOut).length
    if (noches === 0 || q.nights !== noches || !Array.isArray(q.perNight) || q.perNight.length !== noches) return { ok: false, motivo: 'noches' }
    const valido = v => typeof v === 'number' && Number.isFinite(v) && v > 0
    if (!valido(q.total) || !q.perNight.every(valido)) return { ok: false, motivo: 'importe' }
    if (q.perNight.reduce((s, p) => s + p, 0) !== q.total) return { ok: false, motivo: 'suma' }
    return { ok: true }
}

/** La aceptación de un cambio de precio vale SOLO para la unidad, fechas e importe exactos que se aceptaron. */
export function aceptacionVigente(aceptada, { unitId, checkIn, checkOut, total }) {
    return !!aceptada && aceptada.unitId === unitId && aceptada.checkIn === checkIn
        && aceptada.checkOut === checkOut && aceptada.total === total
}

/**
 * ¿Hay un cambio de precio sin aceptar? Solo se compara con el total de la búsqueda cuando las fechas
 * son las mismas con que se cotizó allí.
 * @returns {{before:number, after:number}|null}
 */
export function cambioDePrecioPendiente({ prefill, vigente, aceptada }) {
    if (!prefill?.quoted || !(vigente.total > 0)) return null
    if (vigente.checkIn !== prefill.checkIn || vigente.checkOut !== prefill.checkOut) return null
    if (vigente.total === prefill.quoted) return null
    if (aceptacionVigente(aceptada, vigente)) return null
    return { before: prefill.quoted, after: vigente.total }
}
