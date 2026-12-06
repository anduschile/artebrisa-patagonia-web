// Alternativas de alojamiento para el sitio (Lote 5). Solo se invoca cuando el visitante NO encuentra disponibilidad:
// en el camino feliz no añade ninguna consulta.
//
// Reutiliza los lectores verificados de los Lotes 2 y 3 (paginación con conteo exacto; una lectura fallida o incompleta
// LANZA un error: jamás se interpreta como disponibilidad ni se sustituye un precio por la tarifa base de forma silenciosa):
//   - core_units activas ........... leerPaginasCompletas (catálogo completo y capacidades confiables)
//   - reservas del rango ampliado .. leerReservasSolapadas + bloqueaAhora (UNA consulta para todas las fechas candidatas)
//   - tarifas diarias .............. leerTarifas / cotizar (UNA consulta, solo de las unidades que aparecen libres)
// La selección y el orden los hace el núcleo puro compartido con el chatbot (supabase/functions/_shared/alternativas.ts).
import { leerPaginasCompletas, leerReservasSolapadas, bloqueaAhora } from './disponibilidad'
import { leerTarifas, cotizar } from './cotizacion'
import { capacidadUnidad } from './capacidad'
import { buscarAlternativas, rangosAConsultar, nochesEntre, ventanaEfectiva, VENTANA_DIAS } from '../../supabase/functions/_shared/alternativas.ts'

export { VENTANA_DIAS, MAX_ALTERNATIVAS } from '../../supabase/functions/_shared/alternativas.ts'

// Interruptor de emergencia de compilación: VITE_ALTERNATIVAS='false' apaga la función (el sitio vuelve al mensaje de siempre).
const apagado = () => (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_ALTERNATIVAS === 'false')

/** false con VITE_ALTERNATIVAS='false': los widgets ni siquiera muestran el estado «buscando alternativas» (comportamiento previo exacto). */
export const alternativasActivas = () => !apagado()

const COLUMNAS_UNIDAD = 'id, name, code, unit_type, capacity_total, bed_config, description, description_en, description_de, description_pt, base_price, is_active'

/** Dos rangos [a1,a2) y [b1,b2) se solapan (misma regla de intervalo semiabierto que el resto del sitio). */
const solapa = (r, ci, co) => r.check_in < co && r.check_out > ci

/**
 * @param {object} client  cliente de Supabase (inyectable para pruebas)
 * @param {{ checkIn:string, checkOut:string, guests:number, hoy:string, unidadSolicitadaId?:string|null, units?:Array, ahoraMs?:number }} p
 * @returns {Promise<{ estado:'ok'|'sin_alternativas'|'capacidad'|'entrada_invalida'|'desactivado', etapa:string|null, alternativas:Array, units:Array }>}
 * @throws si la disponibilidad o las tarifas no se pueden verificar (el llamador informa sin inventar nada)
 */
export async function buscarAlternativasAlojamiento(client, { checkIn, checkOut, guests, hoy, unidadSolicitadaId = null, units = null, ahoraMs = Date.now() }) {
    if (apagado()) return { estado: 'desactivado', etapa: null, alternativas: [], units: units ?? [] }
    const noches = nochesEntre(checkIn, checkOut)
    if (noches === 0 || !Number.isInteger(guests) || guests < 1 || checkIn < hoy) return { estado: 'entrada_invalida', etapa: null, alternativas: [], units: units ?? [] }

    const catalogo = units ?? await leerPaginasCompletas(() => client.from('core_units').select(COLUMNAS_UNIDAD, { count: 'exact' }).eq('is_active', true))
    const aptas = catalogo.filter(u => { const c = capacidadUnidad(u); return c !== null && c >= guests })
    if (aptas.length === 0) return { estado: 'capacidad', etapa: null, alternativas: [], units: catalogo }

    // Rango ampliado: UNA lectura de reservas cubre las fechas originales y todas las cercanas.
    const ventana = ventanaEfectiva(noches, VENTANA_DIAS)
    const rangos = rangosAConsultar(checkIn, checkOut, hoy, ventana)
    const desde = rangos.reduce((m, r) => (r.checkIn < m ? r.checkIn : m), checkIn)
    const hasta = rangos.reduce((m, r) => (r.checkOut > m ? r.checkOut : m), checkOut)
    const reservas = (await leerReservasSolapadas(client, { check_in: desde, check_out: hasta })).filter(r => bloqueaAhora(r, ahoraMs))
    const libre = (u, ci, co) => !reservas.some(r => r.unit_id === u.id && solapa(r, ci, co))

    // Tarifas solo de las unidades que aparecen libres en alguno de los rangos (una sola lectura).
    const conLugar = aptas.filter(u => rangos.some(r => libre(u, r.checkIn, r.checkOut)))
    let tarifas = new Map()
    if (conLugar.length > 0) tarifas = await leerTarifas(client, { unitIds: conLugar.map(u => u.id), check_in: desde, check_out: hasta })

    const porId = new Map(catalogo.map(u => [u.id, u]))
    const r = buscarAlternativas({
        units: catalogo,
        guests, checkIn, checkOut, hoy, unidadSolicitadaId, ventana,
        libre,
        cotizar: (u, ci, co) => {
            const q = cotizar({ overrides: tarifas.get(u.id), basePrice: u.base_price, checkIn: ci, checkOut: co })
            return q ? { total: q.total, nights: q.nights } : null
        },
    })
    // Cada alternativa lleva los datos de su unidad para mostrarla (nombre, tipo, imagen, descripción).
    return { ...r, units: catalogo, alternativas: r.alternativas.map(a => ({ ...a, unit: porId.get(a.unitId) })) }
}
