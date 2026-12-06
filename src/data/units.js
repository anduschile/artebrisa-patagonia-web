import { supabase } from '../lib/supabaseClient'
import { buscarUnidades } from './busqueda'
import { leerTarifas, cotizarUnidades as cotizarConCliente } from './cotizacion'
import { sumarDias } from '../lib/fechaLocal'
import { buscarAlternativasAlojamiento } from './alternativas'

/**
 * Obtiene unidades activas filtradas por tipo desde core_units.
 * @param {'cabana' | 'departamento'} type
 * @returns {Promise<Array>}
 */
export async function getUnitsByType(type) {
    const { data, error } = await supabase
        .from('core_units')
        .select('id, name, code, unit_type, capacity_total, description, description_en, description_de, description_pt, base_price, is_active')
        .eq('is_active', true)
        .eq('unit_type', type)
        .order('name', { ascending: true })

    if (error) {
        console.error('Error fetching units:', error)
        return []
    }

    return data || []
}

/**
 * Obtiene hasta N unidades destacadas (mix de tipos) para la home.
 * @param {number} limit
 * @returns {Promise<Array>}
 */
export async function getFeaturedUnits(limit = 4) {
    const { data, error } = await supabase
        .from('core_units')
        .select('id, name, code, unit_type, capacity_total, description, description_en, description_de, description_pt, base_price, is_active')
        .eq('is_active', true)
        .order('name', { ascending: true })
        .limit(limit)

    if (error) {
        console.error('Error fetching featured units:', error)
        return []
    }

    return data || []
}

/**
 * Obtiene una unidad por ID.
 * @param {string | number} id
 * @returns {Promise<Object|null>}
 */
export async function getUnitById(id) {
    const { data, error } = await supabase
        .from('core_units')
        .select('*')
        .eq('id', id)
        .single()

    if (error) {
        console.error('Error fetching unit:', error)
        return null
    }

    return data
}

/**
 * Obtiene una unidad por su slug de URL (derivado de `code`, ej. 'cab-chilco').
 * Usado por /unidad/:slug — reemplaza la búsqueda por UUID crudo.
 * @param {string} slug
 * @returns {Promise<Object|null>}
 */
export async function getUnitByCode(slug) {
    const { data, error } = await supabase
        .from('core_units')
        .select('*')
        .eq('code', slug.toUpperCase())
        .maybeSingle()

    if (error) {
        console.error('Error fetching unit by code:', error)
        return null
    }

    return data
}

/**
 * Obtiene tarifa override para una unidad y fecha específica.
 * @param {string} unitId
 * @param {string} date YYYY-MM-DD
 * @returns {Promise<number|null>}
 */
export async function getDailyRateOverride(unitId, date) {
    const { data, error } = await supabase
        .from('core_unit_daily_rates')
        .select('price')
        .eq('unit_id', unitId)
        .eq('date', date)
        .maybeSingle()

    if (error) {
        console.error('Error fetching rate override:', error)
        return null
    }

    return data?.price || null
}

/**
 * Obtiene tarifas override para una unidad en un rango de fechas.
 * Una lectura fallida o incompleta LANZA TarifasError (antes devolvía {} y la cotización caía en silencio a la tarifa base).
 * @param {string} unitId
 * @param {string} startDate 'YYYY-MM-DD'
 * @param {string} endDate 'YYYY-MM-DD' (última noche inclusive)
 * @returns {Promise<Object>} Map de { date: price } ({} = sin tarifas especiales)
 */
export async function getDailyRatesForRange(unitId, startDate, endDate, client = supabase) {
    const tarifas = await leerTarifas(client, { unitIds: [unitId], check_in: startDate, check_out: sumarDias(endDate, 1) })
    return tarifas.get(unitId)
}

/**
 * Cotiza varias unidades para unas fechas con una sola lectura de tarifas (ver src/data/cotizacion.js).
 * @returns {Promise<Map<string, {total:number, nights:number, avg:number, perNight:number[]}|null>>}
 */
export function cotizarUnidades(units, params, client = supabase) {
    return cotizarConCliente(client, units, params)
}

/**
 * Busca unidades para un rango de fechas y un total de personas (ver src/data/busqueda.js).
 * @param {{ check_in: string, check_out: string, guests: number }} params  (fechas YYYY-MM-DD)
 * @param {object} [client] cliente supabase (inyectable para pruebas)
 * @returns {Promise<{ available: Array, maxCapacity: number|null, overCapacity: boolean }>}
 */
export function searchUnits(params, client = supabase) {
    return buscarUnidades(client, params)
}

/** Compatibilidad: solo las unidades disponibles. */
export async function getAvailableUnits(params, client = supabase) {
    return (await searchUnits(params, client)).available
}

export { alternativasActivas } from './alternativas'

/**
 * Alternativas verificadas cuando no hay disponibilidad (Lote 5; ver src/data/alternativas.js).
 * Lanza si la disponibilidad o las tarifas no se pueden verificar: el llamador informa sin inventar nada.
 */
export function searchAlternatives(params, client = supabase) {
    return buscarAlternativasAlojamiento(client, params)
}
