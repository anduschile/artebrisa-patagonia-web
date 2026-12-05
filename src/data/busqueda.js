// Búsqueda general de unidades. Diferencia tres situaciones:
//  - exceso de capacidad: `guests` supera la capacidad de TODA unidad individual (maxCapacity sale de los datos);
//  - sin disponibilidad por fechas: caben, pero están ocupadas (available vacío);
//  - error técnico: lanza una excepción (jamás se interpreta como disponibilidad).
import { leerConflictos } from './disponibilidad'
import { capacidadUnidad, capacidadMaximaCatalogo } from './capacidad'

export async function buscarUnidades(client, { check_in, check_out, guests }, ahoraMs = Date.now()) {
    const unitsRes = await client
        .from('core_units')
        .select('id, name, code, unit_type, capacity_total, bed_config, description, description_en, description_de, description_pt, base_price, is_active')
        .eq('is_active', true)
    if (unitsRes.error) throw new Error(`getAvailableUnits: ${unitsRes.error.message}`)
    if (!Array.isArray(unitsRes.data)) throw new Error('getAvailableUnits: catálogo inválido')
    const units = unitsRes.data
    if (units.some(unit => capacidadUnidad(unit) === null)) {
        throw new Error('getAvailableUnits: no se puede verificar la capacidad de todo el catálogo')
    }

    const maxCapacity = capacidadMaximaCatalogo(units)
    if (maxCapacity !== null && guests > maxCapacity) {
        return { available: [], maxCapacity, overCapacity: true }
    }

    let ocupadas
    try {
        ocupadas = new Set((await leerConflictos(client, { check_in, check_out }, ahoraMs)).map(r => r.unit_id))
    } catch (e) {
        throw new Error(`getAvailableUnits: ${e.message}`)
    }

    const available = units
        .filter(unit => {
            const cap = capacidadUnidad(unit)
            return !ocupadas.has(unit.id) && cap !== null && cap >= guests
        })
        .sort((a, b) => (capacidadUnidad(a) - guests) - (capacidadUnidad(b) - guests))
    return { available, maxCapacity, overCapacity: false }
}
