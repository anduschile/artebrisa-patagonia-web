// Alternativas de alojamiento para el chatbot (Lote 5). Las calcula SIEMPRE el servidor con el núcleo común
// (_shared/alternativas.ts, el mismo del sitio web) y datos verificados; el modelo solo las comunica.
//
// Lectores estrictos: una lectura con error, sin conteo exacto o recortada por el límite de filas del servidor LANZA un error
// (jamás se interpreta como disponibilidad) y las tarifas NO caen en silencio a base_price × noches (a diferencia de
// calculateReservationPrice, que conserva su comportamiento para el resto del bot): una noche sin ningún precio válido deja la
// alternativa sin cotizar y se descarta.
import {
    buscarAlternativas, rangosAConsultar, nochesEntre, ventanaEfectiva, formatoClp, sumarDiasIso,
    type Alternativa, type ResultadoAlternativas,
} from '../_shared/alternativas.ts'

export type UnidadBot = { id: string; code: string; name: string; unit_type: string; capacity_total: number; base_price: number }

export type AlternativasBot =
    | { estado: 'ok'; etapa: 'otras_unidades' | 'fechas_cercanas'; alternativas: Array<Alternativa & { name: string; unit_type: string }> }
    | { estado: 'sin_alternativas' | 'capacidad' | 'entrada_invalida' }
    | { estado: 'error' }

type Fila = Record<string, any>

async function leerTodas(crear: () => any, etiqueta: string): Promise<Fila[]> {
    const { data, error, count } = await crear()
    if (error) throw new Error(`${etiqueta}: ${error.message ?? 'error de lectura'}`)
    if (!Array.isArray(data)) throw new Error(`${etiqueta}: respuesta inválida`)
    // Sin conteo exacto o con menos filas que el total (límite del servidor) no se puede afirmar que la lectura esté completa.
    if (!Number.isSafeInteger(count) || count !== data.length) throw new Error(`${etiqueta}: lectura incompleta (${data.length} de ${count})`)
    return data
}

/**
 * @param bloquea  ¿la reserva bloquea hoy? (mismo criterio del bot: confirmed/blocked siempre; inquiry vigente según su caducidad)
 */
export async function calcularAlternativasBot(supabase: any, p: {
    units: UnidadBot[]
    guests: number
    checkIn: string
    checkOut: string
    hoy: string
    unidadSolicitadaId: string | null
    bloquea: (r: { status: string; created_at: string; notes: string | null }) => boolean
}): Promise<AlternativasBot> {
    try {
        const noches = nochesEntre(p.checkIn, p.checkOut)
        if (noches === 0 || !Number.isInteger(p.guests) || p.guests < 1) return { estado: 'entrada_invalida' }
        const aptas = p.units.filter(u => Number.isInteger(u.capacity_total) && u.capacity_total >= p.guests)
        if (aptas.length === 0) return { estado: 'capacidad' }

        const ventana = ventanaEfectiva(noches)
        const rangos = rangosAConsultar(p.checkIn, p.checkOut, p.hoy, ventana)
        const desde = rangos.reduce((m, r) => (r.checkIn < m ? r.checkIn : m), p.checkIn)
        const hasta = rangos.reduce((m, r) => (r.checkOut > m ? r.checkOut : m), p.checkOut)

        const filas = await leerTodas(() => supabase.from('core_reservations')
            .select('unit_id, check_in, check_out, status, created_at, notes', { count: 'exact' })
            .in('status', ['inquiry', 'confirmed', 'blocked'])
            .lt('check_in', hasta)
            .gt('check_out', desde), 'alternativas/reservas')
        const reservas = filas.filter(r => p.bloquea(r as any))
        const libre = (u: { id: string }, ci: string, co: string) =>
            !reservas.some(r => r.unit_id === u.id && r.check_in < co && r.check_out > ci)

        const conLugar = aptas.filter(u => rangos.some(r => libre(u, r.checkIn, r.checkOut)))
        const tarifas = new Map<string, Record<string, number>>()
        if (conLugar.length > 0) {
            const filasTarifa = await leerTodas(() => supabase.from('core_unit_daily_rates')
                .select('unit_id, date, price', { count: 'exact' })
                .in('unit_id', conLugar.map(u => u.id))
                .gte('date', desde)
                .lt('date', hasta), 'alternativas/tarifas')
            for (const f of filasTarifa) {
                const m = tarifas.get(f.unit_id) ?? {}
                if (Object.prototype.hasOwnProperty.call(m, f.date)) throw new Error('alternativas/tarifas: tarifa duplicada para una noche')
                m[f.date] = Number(f.price)
                tarifas.set(f.unit_id, m)
            }
        }

        const positivo = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null }
        const porId = new Map(p.units.map(u => [u.id, u]))
        const r: ResultadoAlternativas = buscarAlternativas({
            units: p.units, guests: p.guests, checkIn: p.checkIn, checkOut: p.checkOut, hoy: p.hoy,
            unidadSolicitadaId: p.unidadSolicitadaId, ventana, libre,
            cotizar: (u, ci, co) => {
                const unidad = porId.get(u.id)!
                const ov = tarifas.get(u.id) ?? {}
                let total = 0, n = 0
                for (let d = ci; d < co; d = sumarDiasIso(d, 1)) {
                    const precio = positivo(ov[d]) ?? positivo(unidad.base_price)
                    if (precio === null) return null // noche sin precio válido: no se cotiza
                    total += precio; n++
                }
                return { total, nights: n }
            },
        })
        if (r.estado !== 'ok' || r.etapa === null) return { estado: r.estado === 'ok' ? 'sin_alternativas' : r.estado }
        return {
            estado: 'ok', etapa: r.etapa,
            alternativas: r.alternativas.map(a => ({ ...a, name: porId.get(a.unitId)!.name, unit_type: porId.get(a.unitId)!.unit_type })),
        }
    } catch (e) {
        console.error('[whatsapp-bot] alternativas: no se pudieron verificar:', e)
        return { estado: 'error' }
    }
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']
const fechaEs = (ymd: string) => { const [y, m, d] = ymd.split('-').map(Number); return `${d} de ${MESES[m - 1]} de ${y}` }
const lineaDesplazamiento = (d: number) => d === 0 ? 'mismas fechas' : `${Math.abs(d)} ${Math.abs(d) === 1 ? 'día' : 'días'} ${d < 0 ? 'antes' : 'después'}`

/** Bloque de datos verificados que se inyecta en el prompt de la segunda llamada: el modelo lo comunica, no lo modifica. */
export function bloqueAlternativas(a: Extract<AlternativasBot, { estado: 'ok' }>): string {
    const lineas = a.alternativas.map((x, i) =>
        `${i + 1}. ${x.name} [${x.code}] — del ${x.checkIn} al ${x.checkOut} (${x.nights} ${x.nights === 1 ? 'noche' : 'noches'}; ${lineaDesplazamiento(x.desplazamiento)}) — capacidad máxima ${x.capacidad} personas — total ${formatoClp(x.total)} CLP (${formatoClp(x.promedio)}/noche)`).join('\n')
    const origen = a.etapa === 'otras_unidades'
        ? 'Son OTRAS unidades libres en las MISMAS fechas.'
        : 'Son fechas cercanas (hasta 5 días antes o después) con la misma cantidad de noches y de personas.'
    return `ALTERNATIVAS VERIFICADAS POR EL SISTEMA (consulta real a la base de datos con disponibilidad y tarifas reales; ${origen})\n${lineas}\n\nREGLAS ESTRICTAS PARA ESTAS ALTERNATIVAS: preséntalas en el MISMO idioma en que te escribe el turista, con calidez y sin cambiar nada: mismas unidades, fechas, montos (copia los montos exactos, en CLP, sin convertirlos ni redondearlos) y orden. No agregues otras opciones, no inventes dormitorios, camas ni equipamiento, no sugieras combinar unidades y no prometas bloquear ni reservar nada. Dile que son opciones sujetas a confirmar y que, si le interesa una, avísanos cuál y verificamos otra vez la disponibilidad antes de continuar con la reserva. NO uses ningún marcador en esta respuesta.`
}

/** Texto determinístico (español) cuando la segunda llamada falla o su respuesta no respeta los datos verificados. */
export function textoAlternativas(a: Extract<AlternativasBot, { estado: 'ok' }>, introduccion: string): string {
    const lineas = a.alternativas.map(x =>
        `- ${x.name}: del ${fechaEs(x.checkIn)} al ${fechaEs(x.checkOut)} (${x.nights} ${x.nights === 1 ? 'noche' : 'noches'}, ${lineaDesplazamiento(x.desplazamiento)}), hasta ${x.capacidad} personas: ${formatoClp(x.total)} en total`).join('\n')
    return `${introduccion}\n${lineas}\n\nSon opciones sujetas a confirmación: si te interesa una, dime cuál y la verifico otra vez antes de seguir con la reserva 😊`
}

/** Todos los montos en pesos del texto, como enteros: «$120.000», «$ 80000» o cualquier cifra con separador de miles («120.000 CLP»). */
export function montosDelTexto(texto: string): number[] {
    return [...texto.matchAll(/\$\s?\d+(?:[.,]\d{3})*|\b\d{1,3}(?:[.,]\d{3})+\b/g)].map(m => Number(m[0].replace(/\D/g, '')))
}

/**
 * La respuesta del modelo solo vale si: (a) todo monto en pesos que menciona es uno verificado (total o promedio por noche),
 * y (b) no contiene marcadores. Si no, se usa el texto determinístico. No intenta interpretar fechas ni unidades libres.
 */
export function respuestaRespetaAlternativas(texto: string, a: Extract<AlternativasBot, { estado: 'ok' }>): boolean {
    if (texto.includes('##')) return false
    const permitidos = new Set<number>(a.alternativas.flatMap(x => [Math.round(x.total), Math.round(x.promedio)]))
    return montosDelTexto(texto).every(m => permitidos.has(m))
}
