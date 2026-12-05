// Datos de prueba (ficticios) que sustituyen las respuestas de Supabase.
const base = { is_active: true, description: 'Unidad de prueba', description_en: null, description_de: null, description_pt: null }

export const UNITS = [
    { ...base, id: 'u-cab-lupino', code: 'CAB-LUPINO', name: 'Cabaña Lupino', unit_type: 'cabana', capacity_total: 4, bed_config: '1 matrimonial + 2 camas', base_price: 90000, property_id: 'p-1' },
    { ...base, id: 'u-dep-2', code: 'DEP-2', name: 'Departamento 2', unit_type: 'departamento', capacity_total: 2, bed_config: '1 matrimonial', base_price: 60000, property_id: 'p-1' },
    { ...base, id: 'u-tiny-violeta', code: 'TINY-VIOLETA', name: 'Tiny Violeta', unit_type: 'cabana', capacity_total: 2, bed_config: '1 matrimonial', base_price: 70000, property_id: 'p-1' },
]

const pad = n => String(n).padStart(2, '0')
/** Fecha ISO (YYYY-MM-DD) a `days` días de hoy, en hora local. */
export function isoInDays(days) {
    const d = new Date()
    d.setDate(d.getDate() + days)
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Reserva ficticia que bloquea una unidad en un rango. */
export function blockingReservation(unitId, checkIn, checkOut) {
    return { id: `r-${unitId}`, unit_id: unitId, check_in: checkIn, check_out: checkOut, status: 'confirmed', created_at: '2026-01-01T00:00:00Z' }
}
