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

// ── Presentación (Lote 5, revisión): PLANTILLA DETERMINÍSTICA en 4 idiomas ───────────────────────────────────────────────
// La lista comercial (unidades, fechas, noches, capacidad, montos y orden) la arma SIEMPRE el servidor con una plantilla. El
// modelo solo puede aportar una introducción breve y conversacional que debe pasar `introValida` (sin cifras, montos, fechas,
// nombres de unidades, listas, marcadores ni promesas); si no la pasa, o la llamada falla, se usa la introducción localizada.
export type Idioma = 'es' | 'en' | 'de' | 'pt'
export const IDIOMAS: Idioma[] = ['es', 'en', 'de', 'pt']

/** Idioma que el modelo declara en el marcador (campo opcional "idioma"). Sin dato válido, español (el idioma base del negocio). */
export function idiomaDelMarcador(v: unknown): Idioma {
    const s = typeof v === 'string' ? v.trim().toLowerCase().slice(0, 2) : ''
    return (IDIOMAS as string[]).includes(s) ? (s as Idioma) : 'es'
}

const LOCALE: Record<Idioma, string> = { es: 'es-CL', en: 'en-US', de: 'de-DE', pt: 'pt-BR' }
const fechaLoc = (ymd: string, i: Idioma) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString(LOCALE[i], { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
export const rangoLoc = (ci: string, co: string, i: Idioma) => {
    const a = fechaLoc(ci, i), b = fechaLoc(co, i)
    return { es: `del ${a} al ${b}`, en: `from ${a} to ${b}`, de: `vom ${a} bis ${b}`, pt: `de ${a} a ${b}` }[i]
}
const noches = (n: number, i: Idioma) => `${n} ${{ es: ['noche', 'noches'], en: ['night', 'nights'], de: ['Nacht', 'Nächte'], pt: ['noite', 'noites'] }[i][n === 1 ? 0 : 1]}`
const desplazamiento = (d: number, i: Idioma) => {
    if (d === 0) return { es: 'mismas fechas', en: 'same dates', de: 'gleiche Daten', pt: 'mesmas datas' }[i]
    const n = Math.abs(d), uno = n === 1, antes = d < 0
    return {
        es: `${n} ${uno ? 'día' : 'días'} ${antes ? 'antes' : 'después'}`,
        en: `${n} ${uno ? 'day' : 'days'} ${antes ? 'earlier' : 'later'}`,
        de: `${n} ${uno ? 'Tag' : 'Tage'} ${antes ? 'früher' : 'später'}`,
        pt: `${n} ${uno ? 'dia' : 'dias'} ${antes ? 'antes' : 'depois'}`,
    }[i]
}
const capacidadLoc = (n: number, i: Idioma) => ({ es: `hasta ${n} personas`, en: `up to ${n} guests`, de: `bis zu ${n} Personen`, pt: `até ${n} pessoas` }[i])
const totalLoc = (monto: number, i: Idioma) => `${formatoClp(monto)} CLP ${{ es: 'en total', en: 'total', de: 'insgesamt', pt: 'no total' }[i]}`

const CIERRE: Record<Idioma, string> = {
    es: 'Son opciones sujetas a confirmación: si te interesa una, dime cuál y la verifico otra vez antes de seguir con la reserva 😊',
    en: "These options are subject to confirmation: if one interests you, tell me which one and I'll check availability again before we continue with the booking 😊",
    de: 'Das sind unverbindliche Optionen: Wenn Sie an einer interessiert sind, sagen Sie mir welche, dann prüfe ich die Verfügbarkeit noch einmal, bevor wir mit der Buchung fortfahren 😊',
    pt: 'São opções sujeitas a confirmação: se alguma lhe interessar, diga qual e eu verifico a disponibilidade novamente antes de seguirmos com a reserva 😊',
}

export type Situacion = { tipo: 'unidad'; unidad: string } | { tipo: 'ninguna' } | { tipo: 'consultadas' }

/** Introducción localizada (la usa el servidor si el modelo no aporta una válida). Incluye el contexto y el origen de las opciones. */
export function introFallback(i: Idioma, s: Situacion, etapa: 'otras_unidades' | 'fechas_cercanas', checkIn: string, checkOut: string): string {
    const r = rangoLoc(checkIn, checkOut, i)
    const unidad = s.tipo === 'unidad' ? s.unidad : ''
    const contexto = {
        es: { unidad: `Lamentablemente ${unidad} no está disponible ${r}.`, ninguna: `Lamentablemente no tenemos disponibilidad ${r}.`, consultadas: `Lamentablemente las unidades que consultaste no están disponibles ${r}.` },
        en: { unidad: `Unfortunately ${unidad} is not available ${r}.`, ninguna: `Unfortunately we have no availability ${r}.`, consultadas: `Unfortunately the units you asked about are not available ${r}.` },
        de: { unidad: `Leider ist ${unidad} ${r} nicht verfügbar.`, ninguna: `Leider haben wir ${r} keine Verfügbarkeit.`, consultadas: `Leider sind die angefragten Unterkünfte ${r} nicht verfügbar.` },
        pt: { unidad: `Infelizmente ${unidad} não está disponível ${r}.`, ninguna: `Infelizmente não temos disponibilidade ${r}.`, consultadas: `Infelizmente as unidades consultadas não estão disponíveis ${r}.` },
    }[i][s.tipo]
    const origen = {
        es: { otras_unidades: 'Estas otras unidades están libres en las mismas fechas:', fechas_cercanas: 'Estas fechas cercanas tienen disponibilidad verificada:' },
        en: { otras_unidades: 'These other units are free on the same dates:', fechas_cercanas: 'These nearby dates have verified availability:' },
        de: { otras_unidades: 'Diese anderen Unterkünfte sind zu denselben Daten frei:', fechas_cercanas: 'Diese nahegelegenen Daten sind nachweislich verfügbar:' },
        pt: { otras_unidades: 'Estas outras unidades estão livres nas mesmas datas:', fechas_cercanas: 'Estas datas próximas têm disponibilidade verificada:' },
    }[i][etapa]
    return `${contexto} ${origen}`
}

/** Mensaje final: introducción + lista fija del servidor + cierre. Todo lo comercial sale de los datos verificados. */
export function textoAlternativas(a: Extract<AlternativasBot, { estado: 'ok' }>, i: Idioma, intro: string): string {
    const lineas = a.alternativas.map(x =>
        `- ${x.name}: ${rangoLoc(x.checkIn, x.checkOut, i)} (${noches(x.nights, i)}, ${desplazamiento(x.desplazamiento, i)}) · ${capacidadLoc(x.capacidad, i)} · ${totalLoc(x.total, i)}`).join('\n')
    return `${intro.trim()}\n\n${lineas}\n\n${CIERRE[i]}`
}

/** Pregunta natural por el total de personas cuando hace falta para buscar alternativas (el bot nunca lo inventa). */
export function preguntaPersonas(i: Idioma): string {
    return {
        es: 'Para buscarte alternativas verificadas, ¿me cuentas cuántas personas son (adultos y niños)? 🙂',
        en: 'To look for verified alternatives, could you tell me how many people are travelling (adults and children)? 🙂',
        de: 'Um verfügbare Alternativen zu suchen, sagen Sie mir bitte, wie viele Personen reisen (Erwachsene und Kinder)? 🙂',
        pt: 'Para procurar alternativas verificadas, pode me dizer quantas pessoas são (adultos e crianças)? 🙂',
    }[i]
}

/** Instrucción (para el prompt de la segunda llamada) cuando se necesita el total de personas y aún no se conoce. */
export const NOTA_PEDIR_PERSONAS = 'ADEMÁS: todavía no sabes cuántas personas son. Pídeselo con naturalidad (adultos y niños) para poder buscar alternativas verificadas, y NO ofrezcas ni nombres otras unidades ni otras fechas hasta saberlo. No inventes ese dato.'

/** Instrucción para la segunda llamada: el modelo solo escribe la introducción; la lista la agrega el servidor. */
export function promptIntroduccion(s: Situacion, etapa: 'otras_unidades' | 'fechas_cercanas'): string {
    const contexto = s.tipo === 'unidad' ? 'esa unidad no está disponible en esas fechas' : s.tipo === 'ninguna' ? 'no hay ninguna unidad libre en esas fechas' : 'las unidades consultadas no están disponibles en esas fechas'
    const origen = etapa === 'otras_unidades' ? 'otras unidades libres en las mismas fechas' : 'fechas cercanas con disponibilidad verificada'
    return `ALTERNATIVAS VERIFICADAS: el sistema ya encontró alternativas reales (${origen}) y las agregará él mismo, con unidades, fechas, capacidad y montos, justo después de tu mensaje. Tú escribe SOLO una introducción de una o dos frases cortas y cálidas, en el MISMO idioma en que te escribe el turista, que diga que ${contexto} y que a continuación van opciones verificadas. REGLAS ESTRICTAS: sin ningún número ni monto ni fecha, sin nombres de unidades, sin listas, sin mencionar dormitorios ni camas, sin sugerir combinar unidades, sin prometer bloquear ni reservar nada y sin ningún marcador. No agregues despedida ni preguntas: el sistema agrega el cierre.`
}

const PROHIBIDAS = /dormitor|bedroom|schlafzimmer|quartos?|habitaci|zimmer|reserv(é|e|amos|ado|ada|ed)(?!\p{L})|reserviert|bloque(é|o|amos)(?!\p{L})|blocked|gebucht|combin|kombin/iu

/**
 * La introducción del modelo solo vale si es breve, de una sola línea de texto y NO contiene: cifras (montos, fechas, noches,
 * capacidades), signos de peso, marcadores, enlaces, viñetas, nombres o códigos de unidades, ni promesas de reserva/dormitorios/combinación.
 */
export function introValida(texto: string, nombresUnidades: string[]): boolean {
    const t = texto.trim()
    if (t.length === 0 || t.length > 400) return false
    if (/\d/.test(t) || /[$€£]|##|https?:|www\./i.test(t) || /^\s*[-•*·]/m.test(t)) return false
    if (PROHIBIDAS.test(t)) return false
    const bajo = t.toLowerCase()
    return !nombresUnidades.some(n => n && bajo.includes(n.toLowerCase()))
}
