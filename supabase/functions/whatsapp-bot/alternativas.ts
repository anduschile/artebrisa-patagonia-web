// Alternativas de alojamiento para el chatbot (Lote 5). Las calcula SIEMPRE el servidor con el núcleo común
// (_shared/alternativas.ts, el mismo del sitio web) y datos verificados; y el modelo no interviene en su redacción.
//
// Lectores estrictos: una lectura con error, sin conteo exacto o recortada por el límite de filas del servidor LANZA un error
// (jamás se interpreta como disponibilidad) y las tarifas NO caen en silencio a base_price × noches (a diferencia de
// calculateReservationPrice, que conserva su comportamiento para el resto del bot): una noche sin ningún precio válido deja la
// alternativa sin cotizar y se descarta.
import { errorSeguro } from './log-seguro.ts'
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
        if (noches === 0 || !Number.isInteger(p.guests) || p.guests < 1 || p.checkIn < p.hoy) return { estado: 'entrada_invalida' }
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
        console.error(`[whatsapp-bot] alternativas: no se pudieron verificar: ${errorSeguro(e)}`)
        return { estado: 'error' }
    }
}

// ── Presentación (Lote 5, revisión): PLANTILLA DETERMINÍSTICA en 4 idiomas ───────────────────────────────────────────────
// Todo el mensaje (introducción, lista y cierre) sale de plantillas del servidor con datos verificados: el modelo NO participa ni
// hay una llamada adicional. El idioma lo declara el modelo en el marcador (campo "idioma"); sin dato válido, español.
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

export type Situacion = { tipo: 'unidad'; unidad: string } | { tipo: 'ninguna' } | { tipo: 'consultadas' } | { tipo: 'grupo' }

/** Primera frase: qué pasó con las fechas originales (en el idioma del huésped). */
function contextoLoc(i: Idioma, s: Situacion, ci: string, co: string): string {
    const r = rangoLoc(ci, co, i)
    const unidad = s.tipo === 'unidad' ? s.unidad : ''
    return {
        es: { unidad: `Lamentablemente ${unidad} no está disponible ${r}.`, ninguna: `Lamentablemente no tenemos disponibilidad ${r}.`, consultadas: `Lamentablemente las unidades que consultaste no están disponibles ${r}.`, grupo: `Lamentablemente no tenemos una unidad libre con capacidad para tu grupo ${r}.` },
        en: { unidad: `Unfortunately ${unidad} is not available ${r}.`, ninguna: `Unfortunately we have no availability ${r}.`, consultadas: `Unfortunately the units you asked about are not available ${r}.`, grupo: `Unfortunately we have no free unit with enough capacity for your group ${r}.` },
        de: { unidad: `Leider ist ${unidad} ${r} nicht verfügbar.`, ninguna: `Leider haben wir ${r} keine Verfügbarkeit.`, consultadas: `Leider sind die angefragten Unterkünfte ${r} nicht verfügbar.`, grupo: `Leider haben wir ${r} keine freie Unterkunft mit ausreichender Kapazität für Ihre Gruppe.` },
        pt: { unidad: `Infelizmente ${unidad} não está disponível ${r}.`, ninguna: `Infelizmente não temos disponibilidade ${r}.`, consultadas: `Infelizmente as unidades consultadas não estão disponíveis ${r}.`, grupo: `Infelizmente não temos uma unidade livre com capacidade para o seu grupo ${r}.` },
    }[i][s.tipo]
}

/** Introducción localizada y determinística: contexto + origen de las opciones. */
export function introFallback(i: Idioma, s: Situacion, etapa: 'otras_unidades' | 'fechas_cercanas', checkIn: string, checkOut: string): string {
    const origen = {
        es: { otras_unidades: 'Estas otras unidades están libres en las mismas fechas:', fechas_cercanas: 'Estas fechas cercanas tienen disponibilidad verificada:' },
        en: { otras_unidades: 'These other units are free on the same dates:', fechas_cercanas: 'These nearby dates have verified availability:' },
        de: { otras_unidades: 'Diese anderen Unterkünfte sind zu denselben Daten frei:', fechas_cercanas: 'Diese nahegelegenen Daten sind nachweislich verfügbar:' },
        pt: { otras_unidades: 'Estas outras unidades estão livres nas mesmas datas:', fechas_cercanas: 'Estas datas próximas têm disponibilidade verificada:' },
    }[i][etapa]
    // Si se encontró una unidad apta LIBRE en las fechas originales, jamás se afirma que no hay ninguna unidad libre y luego se ofrece una:
    // para «ninguna» y «grupo» la introducción es neutra y sólo describe lo que se encontró.
    if (etapa === 'otras_unidades' && (s.tipo === 'ninguna' || s.tipo === 'grupo')) {
        const r = rangoLoc(checkIn, checkOut, i)
        return {
            es: `Para tu grupo ${r} encontré estas unidades libres con capacidad suficiente:`,
            en: `For your group ${r} I found these free units with enough capacity:`,
            de: `Für Ihre Gruppe habe ich ${r} diese freien Unterkünfte mit ausreichender Kapazität gefunden:`,
            pt: `Para o seu grupo ${r} encontrei estas unidades livres com capacidade suficiente:`,
        }[i]
    }
    return `${contextoLoc(i, s, checkIn, checkOut)} ${origen}`
}

/** Sin alternativas verificadas (ausencia REAL de disponibilidad para el grupo): no se inventa nada. */
export function textoSinAlternativas(i: Idioma, s: Situacion, checkIn: string, checkOut: string): string {
    const cola = {
        es: 'No encontré alternativas verificadas para tu grupo ni en las mismas fechas ni en fechas cercanas (±5 días). Si quieres, dime otras fechas y las reviso 🙂',
        en: "I couldn't find verified alternatives for your group on the same dates or on nearby dates (±5 days). If you like, tell me other dates and I'll check them 🙂",
        de: 'Ich habe für Ihre Gruppe weder zu denselben noch zu nahegelegenen Daten (±5 Tage) nachweislich verfügbare Alternativen gefunden. Nennen Sie mir gern andere Daten, dann prüfe ich sie 🙂',
        pt: 'Não encontrei alternativas verificadas para o seu grupo nas mesmas datas nem em datas próximas (±5 dias). Se quiser, diga-me outras datas e eu verifico 🙂',
    }[i]
    return `${contextoLoc(i, s, checkIn, checkOut)} ${cola}`
}

/** Falla de verificación (lectura de disponibilidad o tarifas): NO es ausencia de disponibilidad y no se ofrece nada sin confirmar. */
export function textoErrorAlternativas(i: Idioma, s: Situacion, checkIn: string, checkOut: string): string {
    const cola = {
        es: 'En este momento no pude verificar alternativas, así que prefiero no ofrecerte opciones sin confirmar. Inténtalo de nuevo en unos minutos o dime otras fechas 🙂',
        en: "Right now I couldn't verify alternatives, so I'd rather not offer unconfirmed options. Please try again in a few minutes or tell me other dates 🙂",
        de: 'Im Moment konnte ich keine Alternativen überprüfen und möchte Ihnen daher keine unbestätigten Optionen anbieten. Versuchen Sie es in ein paar Minuten erneut oder nennen Sie mir andere Daten 🙂',
        pt: 'Neste momento não consegui verificar alternativas, então prefiro não oferecer opções não confirmadas. Tente novamente em alguns minutos ou diga-me outras datas 🙂',
    }[i]
    return `${contextoLoc(i, s, checkIn, checkOut)} ${cola}`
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

/**
 * Mensaje determinístico completo (sin llamada adicional al modelo): lista fija del servidor, o el aviso localizado de
 * «sin alternativas verificadas» / «no se pudo verificar». Nada de lo comercial lo redacta el modelo.
 */
export function mensajeAlternativas(alt: AlternativasBot, s: Situacion, i: Idioma, checkIn: string, checkOut: string): string {
    if (alt.estado === 'ok') return textoAlternativas(alt, i, introFallback(i, s, alt.etapa, checkIn, checkOut))
    if (alt.estado === 'error') return textoErrorAlternativas(i, s, checkIn, checkOut)
    return textoSinAlternativas(i, s, checkIn, checkOut)
}

/**
 * Grupo que supera la capacidad de la unidad individual más grande: eso NO se arregla cambiando fechas. Se deriva a Karina (equipo) para
 * evaluar una combinación de alojamientos; el bot no calcula, cotiza ni garantiza combinaciones. Mensaje localizado y sin promesas de plazo.
 */
export function textoGrupoGrande(i: Idioma, personas: number, maxCapacidad: number): string {
    return {
        es: `Para un grupo de ${personas} personas necesitamos combinar más de un alojamiento (nuestra unidad más grande admite hasta ${maxCapacidad}). Eso lo coordina directamente el equipo de Arte Brisa: ya les pasé tu consulta y te escribirán para ver la mejor combinación 😊`,
        en: `For a group of ${personas} people we would need to combine more than one accommodation (our largest unit sleeps up to ${maxCapacidad}). The Arte Brisa team coordinates that directly: I've passed your enquiry on to them and they will write to you to work out the best combination 😊`,
        de: `Für eine Gruppe von ${personas} Personen müssen wir mehrere Unterkünfte kombinieren (unsere größte Einheit bietet Platz für bis zu ${maxCapacidad}). Das koordiniert das Arte-Brisa-Team direkt: Ich habe Ihre Anfrage weitergegeben und man wird sich bei Ihnen melden, um die beste Kombination zu finden 😊`,
        pt: `Para um grupo de ${personas} pessoas precisamos combinar mais de uma acomodação (nossa maior unidade comporta até ${maxCapacidad}). Isso é coordenado diretamente pela equipe da Arte Brisa: já repassei a sua consulta e eles entrarão em contato para ver a melhor combinação 😊`,
    }[i]
}
