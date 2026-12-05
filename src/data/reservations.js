import { supabase } from '../lib/supabaseClient'
import { assertWritable } from '../lib/previewGuard'
import { leerConflictos } from './disponibilidad'

/**
 * Reservas que bloquean la unidad en [check_in, check_out) (intervalo semiabierto). El filtrado de solapamiento
 * se hace en el servidor (check_in < salida AND check_out > entrada) con lectura paginada y verificada:
 * ver src/data/disponibilidad.js. Si la consulta falla o queda incompleta, lanza un error (nunca "disponible").
 *
 * @param {{ unit_id: number|string, check_in: string, check_out: string }} params  (fechas 'YYYY-MM-DD')
 * @returns {Promise<Array>} reservas en conflicto (vacío = disponible)
 */
export async function getConflicts({ unit_id, check_in, check_out }) {
    try {
        return await leerConflictos(supabase, { unit_id, check_in, check_out })
    } catch (e) {
        throw new Error(`getConflicts: ${e.message}`)
    }
}

/**
 * Insert a new inquiry reservation.
 *
 * @param {{
 *   unit: object,         // full unit record (needs unit.id, unit.property_id)
 *   guest_id: string,
 *   channel_id: string,
 *   check_in: string,     // 'YYYY-MM-DD'
 *   check_out: string,    // 'YYYY-MM-DD'
 *   adults?: number,
 *   children?: number,
 *   notes?: string
 * }} params
 * @returns {Promise<object>} the created reservation row
 */
export async function createInquiryReservation({
    unit,
    guest_id,
    channel_id,
    check_in,
    check_out,
    adults = 1,
    children = 0,
    notes = '',
    quoted_total = null,
    quoted_currency = 'CLP',
    quoted_nights = null,
}) {
    assertWritable()
    const payload = {
        property_id: unit.property_id,
        unit_id: unit.id,
        guest_id,
        channel_id,
        status: 'inquiry',
        check_in,
        check_out,
        adults: adults || 1,
        children: children || 0,
        quoted_total,
        quoted_currency,
        quoted_nights,
        ...(notes && notes.trim() ? { notes: notes.trim() } : {}),
    }

    const { data, error } = await supabase
        .from('core_reservations')
        .insert(payload)
        .select()
        .single()

    if (error) throw new Error(`createInquiryReservation: ${error.message}`)

    return data
}
