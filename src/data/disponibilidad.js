// Consultas de disponibilidad. Regla de solapamiento (intervalo semiabierto [entrada, salida)):
//   reserva.check_in < salida_solicitada  AND  reserva.check_out > entrada_solicitada
// Así una salida el mismo día de la entrada solicitada, o una entrada el día de la salida solicitada,
// NO generan un conflicto falso. PostgREST no compara dos columnas entre sí, pero sí admite ambos
// filtros contra las fechas solicitadas, de modo que el filtro se hace en el servidor.
//
// Integridad: una consulta fallida o incompleta JAMÁS cuenta como disponibilidad. Las reservas se leen
// con paginación y conteo exacto; si no se puede comprobar que se recibieron todas, se lanza un error.
// Solo se piden columnas no personales (sin datos de huéspedes).

export const ESTADOS_BLOQUEANTES = ['inquiry', 'confirmed', 'blocked']
export const TAMANO_PAGINA = 500
const MAX_FILAS = 50_000 // tope de seguridad contra bucles
const HORAS_VIGENCIA_CONSULTA = 4

/** Las consultas (inquiry) solo bloquean durante 4 horas; confirmed/blocked siempre. */
export function bloqueaAhora(reserva, ahoraMs = Date.now()) {
    if (reserva.status !== 'inquiry') return true
    return new Date(reserva.created_at).getTime() >= ahoraMs - HORAS_VIGENCIA_CONSULTA * 3600 * 1000
}

/**
 * Lee y verifica todas las páginas de una consulta reconstruible, con conteo exacto e IDs únicos.
 * Se usa tanto para reservas solapadas como para el catálogo activo: un catálogo recortado tampoco es confiable.
 */
export async function leerPaginasCompletas(crearConsulta) {
    const filas = []
    let desde = 0
    let total = null
    const ids = new Set()
    for (;;) {
        const q = crearConsulta()
            .order('id', { ascending: true })
            .range(desde, desde + TAMANO_PAGINA - 1)

        const { data, error, count } = await q
        if (error) throw new Error(`disponibilidad: ${error.message}`)
        if (!Array.isArray(data)) throw new Error('disponibilidad: respuesta inválida')
        if (!Number.isSafeInteger(count) || count < 0) throw new Error('disponibilidad: el servidor no informó un total válido; no se puede confirmar que la lectura esté completa')
        if (total !== null && count !== total) throw new Error('disponibilidad: el total cambió durante la consulta; vuelve a intentar')
        total = count
        for (const row of data) {
            if (!row.id || ids.has(row.id)) throw new Error('disponibilidad: página inválida o repetida; lectura incompleta')
            ids.add(row.id)
        }
        filas.push(...data)
        if (filas.length > total) throw new Error('disponibilidad: respuesta inconsistente con el total')
        if (filas.length === total) break
        // El servidor puede entregar menos filas que las pedidas (límite de filas): se continúa desde lo recibido.
        if (data.length === 0) throw new Error(`disponibilidad: lectura incompleta (${filas.length} de ${total})`)
        desde += data.length
        if (desde > MAX_FILAS) throw new Error('disponibilidad: demasiadas reservas para verificar')
    }
    return filas
}

/** Consulta específica de reservas; el lector común verifica todas las páginas. */
export function leerReservasSolapadas(client, { unit_id = null, check_in, check_out }) {
    return leerPaginasCompletas(() => {
        let q = client.from('core_reservations')
            .select('id, unit_id, check_in, check_out, status, created_at', { count: 'exact' })
            .in('status', ESTADOS_BLOQUEANTES)
            .lt('check_in', check_out)
            .gt('check_out', check_in)
        if (unit_id !== null && unit_id !== undefined) q = q.eq('unit_id', unit_id)
        return q
    })
}

/** Reservas que bloquean hoy el rango pedido (ya sin consultas vencidas). */
export async function leerConflictos(client, params, ahoraMs = Date.now()) {
    const filas = await leerReservasSolapadas(client, params)
    return filas.filter(r => bloqueaAhora(r, ahoraMs))
}
