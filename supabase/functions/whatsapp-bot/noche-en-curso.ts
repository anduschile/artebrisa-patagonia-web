// AB-COM-009 — Llegada de madrugada: la llegada física es HOY, pero la estadía es la noche comercial que empezó AYER.
// Módulo puro (sin Deno, sin red, sin base de datos; se prueba en Node).
//
// Regla:
//  · La noche «ayer → hoy» sigue en curso hasta la hora de check-out publicada (11:00). Desde esa hora, «ayer» es pasado sin excepciones.
//  · Sólo dentro de esa ventana, y sólo si las palabras del huésped lo respaldan, una estadía que entra ayer se trata como «noche en curso».
//  · No existe política para venderla desde el chat: se deriva a una persona con urgencia. Aquí nunca se autoriza reserva ni cobro.
//  · La protección contra fechas pasadas no cambia para ningún otro caso.
import type { Idioma } from './alternativas.ts'
import { rangoLoc } from './alternativas.ts'
import { fechasMencionadas } from './verificacion-comercial.ts'

export const HORA_CHECK_OUT = 11
const ZONA = 'America/Santiago' // la misma zona con que el bot calcula «hoy»

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

function partesChile(d: Date): { fecha: string; hora: number; reloj: string } {
    const partes = new Intl.DateTimeFormat('en-CA', { timeZone: ZONA, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d)
    const g = (t: string) => partes.find(x => x.type === t)?.value ?? ''
    return { fecha: `${g('year')}-${g('month')}-${g('day')}`, hora: Number(g('hour')), reloj: `${g('hour')}:${g('minute')}` }
}

const diaAnterior = (fecha: string) => new Date(Date.parse(`${fecha}T00:00:00Z`) - 86400000).toISOString().slice(0, 10)

export interface Ventana { hoy: string; ayer: string; reloj: string }

/** La noche de ayer sigue en curso en este instante; null desde la hora de check-out (o si el instante no es válido). */
export function ventanaNocheAnterior(instante: Date | string): Ventana | null {
    const d = new Date(instante)
    if (isNaN(d.getTime())) return null
    const p = partesChile(d)
    return p.hora < HORA_CHECK_OUT ? { hoy: p.fecha, ayer: diaAnterior(p.fecha), reloj: p.reloj } : null
}

// ── Evidencia en las palabras del huésped ──

const PALABRAS_MADRUGADA = /\b(?:madrugada|early hours|after midnight|past midnight|nach mitternacht|fruhen morgenstunden|de madrugada|depois da meia[- ]?noite|despues de (?:la )?medianoche|passada a meia[- ]?noite)\b/
const PALABRAS_INMEDIATAS = /\b(?:esta noche|anoche|ahora mismo|tonight|last night|right now|heute nacht|letzte nacht|sofort|esta noite|ontem a noite|agora mesmo|ayer|yesterday|gestern|ontem)\b/
const HORA_TEMPRANA = /\b0?[0-5][:h][0-5]\d\b|\b0?[0-5](?:[:.][0-5]\d)?\s*(?:a\.?\s?m\b|de la manana|in the morning|uhr (?:nachts|morgens|fruh)|da manha)|\b(?:a las|a la|as)\s+0?[0-5](?:[:.h][0-5]\d)?(?!\d|\s*(?:p\.?\s?m\b|de la tarde|de la noche|da tarde|da noite))/

/** Señal fuerte de llegada de madrugada (basta para anotarlo en el resumen a una persona). */
export function mencionaMadrugada(textos: string[]): boolean {
    const t = norm(textos.join('\n'))
    return PALABRAS_MADRUGADA.test(t) || HORA_TEMPRANA.test(t)
}

export interface NocheEnCurso {
    /** noche comercial de la estadía pedida */
    checkIn: string
    checkOut: string
    /** día en que el huésped llega físicamente (hoy) */
    llegada: string
}

/**
 * ¿La estadía pedida es la noche en curso? `fichaCheckIn` = entrada que dicen las palabras del huésped (no el modelo).
 *  · entra ayer y sale hoy o después, con madrugada / «ahora» / la fecha de ayer dicha por el huésped;
 *  · entrada y salida hoy, sólo si el huésped habló de llegar de madrugada;
 *  · el modelo llevó «ayer» al año siguiente, pero el huésped dijo la fecha de ayer: vale lo dicho, sin desplazar el año.
 */
export function nocheEnCurso(e: { checkIn: unknown; checkOut: unknown; instante: Date | string; textos: string[]; fichaCheckIn?: string }): NocheEnCurso | null {
    const v = ventanaNocheAnterior(e.instante)
    const { checkIn, checkOut } = e
    if (!v || typeof checkIn !== 'string' || typeof checkOut !== 'string') return null
    if (!/^\d{4}-\d{2}-\d{2}$/.test(checkIn) || !/^\d{4}-\d{2}-\d{2}$/.test(checkOut)) return null
    const dijoAyer = e.fichaCheckIn === v.ayer
    const respaldo = dijoAyer || mencionaMadrugada(e.textos) || PALABRAS_INMEDIATAS.test(norm(e.textos.join('\n')))
    if (checkIn === v.ayer && checkOut >= v.hoy) return respaldo ? { checkIn, checkOut, llegada: v.hoy } : null
    if (checkIn === v.hoy && checkOut === v.hoy && mencionaMadrugada(e.textos)) return { checkIn: v.ayer, checkOut: v.hoy, llegada: v.hoy }
    const anioSiguiente = `${Number(v.ayer.slice(0, 4)) + 1}${v.ayer.slice(4)}`
    if (dijoAyer && checkIn === anioSiguiente && !e.textos.join(' ').includes(anioSiguiente.slice(0, 4))) {
        const salida = `${Number(checkOut.slice(0, 4)) - 1}${checkOut.slice(4)}`
        return { checkIn: v.ayer, checkOut: salida > v.hoy ? salida : v.hoy, llegada: v.hoy }
    }
    return null
}

// ── Horas físicas dichas por el huésped ──

const VERBO_LLEGADA = /\b(?:lleg\w+|arriv\w+|arrib\w+|we land|ankomm\w*|ankunft|komme\w*|cheg\w+|check[- ]?in|entrada|entramos)\b/g
const VERBO_SALIDA = /\b(?:sal(?:go|imos|ida|dre|dremos|ir)|me voy|nos vamos|leav\w+|depart\w*|abreise\w*|reise\w*(?=[^;!?]*\bab\b)|abfahr\w*|saio|saimos|saida|partida|check[- ]?out)\b/g
const HORA = /(?<![\d/.:-])([01]?\d|2[0-3])(?:\s*[:h]\s*([0-5]\d)|(?=\s*(?:a\.?\s?m\b|p\.?\s?m\b|uhr\b|hrs?\b|horas?\b)))(\s*p\.?\s?m\b)?|\b(?:a las|a la|at|um|as)\s+([01]?\d|2[0-3])(?:[.:h]([0-5]\d))?(?![\d/-]| de [a-z]{4,}(?<!tarde|noche|manana))(\s*p\.?\s?m\b|\s+de la (?:tarde|noche))?/g

export interface Horas { llegada?: string; salida?: string }

/** Hora de llegada y de salida que escribió el huésped; vale la última de cada una. Una hora sin verbo cercano no se atribuye. */
export function horasDichas(textos: string[]): Horas {
    const out: Horas = {}
    for (const texto of textos) {
        const t = norm(texto)
        const marcas = [
            ...[...t.matchAll(VERBO_LLEGADA)].map(x => ({ i: x.index ?? 0, tipo: 'llegada' as const })),
            ...[...t.matchAll(VERBO_SALIDA)].map(x => ({ i: x.index ?? 0, tipo: 'salida' as const })),
        ].sort((a, b) => a.i - b.i)
        for (const x of t.matchAll(HORA)) {
            const previa = marcas.filter(m => m.i < (x.index ?? 0)).pop()
            if (!previa) continue
            let h = Number(x[1] ?? x[4])
            if ((x[3] ?? x[6]) && h < 12) h += 12
            out[previa.tipo] = `${String(h).padStart(2, '0')}:${x[2] ?? x[5] ?? '00'}`
        }
    }
    return out
}

// ── Precisión física (B009-01) ──

const PALABRAS_HOY = /\b(?:hoy|today|heute|hoje|esta manana|this morning|esta manha|mismo dia|same day|same morning|selben tag|mesmo dia)\b/
const OTRO_DIA = /(?<!(?:de la|esta|por la|en la|da|de) )\bmanana\b|\b(?:tomorrow|amanha)\b|(?<!heute )\bmorgen\b|\b(?:[2-9]|dos|two|zwei|duas|tres|three|drei)\s+(?:noches|nights|nachte|noites)\b/
const SALIDA_PARTIDA = /\breise\w*\b.*\bab\b/
const NIEGA = /\b(?:no|not|nicht|nao|kein\w*|never|nunca)\b/

/** Cláusulas afirmativas del mensaje: ni preguntas ni negaciones. */
const afirmadas = (texto: string) => (norm(texto).replace(/(\d)\.(?=\d\d)/g, '$1:').match(/[^.;,!?¿¡\n]+\??/g) ?? [])
    .flatMap(c => c.split(/\s+(?:y|and|und|e)\s+/))
    .filter(c => !c.trim().endsWith('?') && !NIEGA.test(c))

/** El mensaje sin las cláusulas negadas («no del 30 al 31»): lo negado no cuenta como pedido. */
export function sinClausulasNegadas(texto: string): string {
    return (String(texto).match(/[^.;,!?¿¡\n]+[?]?/g) ?? []).filter(c => !NIEGA.test(norm(c))).join('. ')
}

export interface PrecisionFisica { noche: NocheEnCurso; /** posición del último mensaje que la sostiene */ indice: number }

/**
 * El huésped dijo que llega de madrugada Y se va ese mismo día. Se arma con sus mensajes escritos durante esa ventana (pueden ser varios);
 * no depende de lo que interprete el modelo. La salida es «hoy», la fecha de hoy, o una hora hasta el check-out sin que se hable de otro día.
 */
export function precisionFisica(mensajes: Array<{ role: string; content: unknown; created_at?: unknown }>): PrecisionFisica | null {
    let dia = '', llega = false, sale = false, previo: PrecisionFisica | null = null
    for (let i = 0; i < mensajes.length; i++) {
        const m = mensajes[i]
        if (m.role !== 'user') continue
        const v = ventanaNocheAnterior(String(m.created_at ?? ''))
        if (!v) continue
        if (v.hoy !== dia) { dia = v.hoy; llega = false; sale = false }
        const texto = String(m.content ?? '')
        const clausulas = afirmadas(texto)
        const horas = horasDichas(clausulas)
        const llegaAqui = (horas.llegada !== undefined && horas.llegada < '06:00')
            || clausulas.some(c => c.match(VERBO_LLEGADA) !== null && mencionaMadrugada([c]))
        if (llegaAqui) llega = true
        const soloHoy = [...fechasMencionadas(texto)].every(f => f === v.hoy.slice(5) || f === v.ayer.slice(5))
        const todas = horasDichas([clausulas.join(' ; ')])
        const saleAqui = clausulas.some(c => (c.match(VERBO_SALIDA) !== null || SALIDA_PARTIDA.test(c))
            && !OTRO_DIA.test(c) && (PALABRAS_HOY.test(c) || fechasMencionadas(c).has(v.hoy.slice(5))))
            || (todas.salida !== undefined && todas.salida <= `${HORA_CHECK_OUT}:00` && llega && soloHoy && !OTRO_DIA.test(norm(texto)))
        if (saleAqui) sale = true
        if (llega && sale && (llegaAqui || saleAqui)) previo = { noche: { checkIn: v.ayer, checkOut: v.hoy, llegada: v.hoy }, indice: i }
    }
    return previo
}

/** ¿Algún mensaje del huésped dice que se va ESE día (B009-04)? Una hora de salida sin día no basta. */
export function salidaDicha(textos: string[], checkOut: string, hoy: string): boolean {
    return textos.some(t => afirmadas(t).some(c => (c.match(VERBO_SALIDA) !== null || SALIDA_PARTIDA.test(c))
        && (fechasMencionadas(c).has(checkOut.slice(5)) || (checkOut === hoy && PALABRAS_HOY.test(c) && !OTRO_DIA.test(c)))))
}

// ── Salida nueva que contradice las fechas ya escritas (B009-06) ──

const DIA_SIGUIENTE = /(?<!(?:de la|esta|por la|en la|da|de) )\bmanana\b|\b(?:tomorrow|amanha)\b|(?<!heute )\bmorgen\b/
const ESTA_NOCHE = /\b(?:esta noche|tonight|heute nacht|esta noite)\b/
// «salimos hoy de Santiago / hacia Natales» habla del viaje, no de dejar el alojamiento
const SALIDA_DE_VIAJE = /\b(?:sal\w+|leav\w+|depart\w*|saimos|saio)\b(?:\s+(?:hoy|today|hoje|manana|tomorrow))?\s+(?:de|desde|from|hacia|para|rumbo|to|for)\b(?!\s+(?:la (?:cabana|habitacion)|ahi|alla|there|the (?:cabin|room)))/

const hablaDeSalida = (texto: string) => afirmadas(texto).some(c => c.match(VERBO_SALIDA) !== null || SALIDA_PARTIDA.test(c))
const VAN_A_QUEDARSE = /\b(?:nos vamos|me voy) a (?:quedar|alojar|hospedar)/

/** ¿El mensaje fija un día de salida distinto del que el huésped había escrito? Preguntas, negaciones y salidas de viaje no cuentan. */
export function salidaIncompatible(texto: string, checkOut: string, hoy: string): boolean {
    const maniana = new Date(Date.parse(`${hoy}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)
    return afirmadas(texto).some(c => {
        if ((c.match(VERBO_SALIDA) === null && !SALIDA_PARTIDA.test(c)) || SALIDA_DE_VIAJE.test(c) || VAN_A_QUEDARSE.test(c)) return false
        const fechas = fechasMencionadas(c)
        if (fechas.size > 0) return !fechas.has(checkOut.slice(5))
        if (DIA_SIGUIENTE.test(c)) return checkOut !== maniana
        return (PALABRAS_HOY.test(c) || ESTA_NOCHE.test(c)) && checkOut !== hoy
    })
}

// B009-08: cambios de alcance o duración que no usan un verbo de salida.
const SOLO_HASTA = /\b(?:(?:solo|solamente|nomas|nada mas|quedamos|quedaremos|quedariamos|only|just|stay\w*|nur|bleiben|so|somente|apenas|ficamos|ficaremos)\s+(?:(?:sera|es)\s+)?(?:hasta|until|till|bis|ate)\s+(?:el\s+|o\s+dia\s+|the\s+)?([^.;!?\n]+)|(?:hasta|ate)\s+(hoy|hoje)\s+(?:no mas|nomas|solamente))/
const UNAS = '(?:una?|uma?|one|a|eine?|dos|two|zwei|duas|tres|three|drei|\\d{1,2})'
const NOCHES = '(?:noches?|nights?|nacht|nachte|noites?)'
const MAS_O_MENOS_NOCHES = new RegExp(`\\b(?:${UNAS}\\s+)?${NOCHES}\\s+(?:a\\s+)?(?:menos|mas(?!\\s+o\\s+menos)|less|fewer|more|weniger|mehr|mais)\\b|\\b(?:menos|fewer|weniger)\\s+${NOCHES}\\b|\\bacortar\\b|\\bshorten\\b|\\bverkurzen\\b|\\bencurtar\\b`)
const SOLO_N_NOCHES = new RegExp(`\\b(?:solo|solamente|mejor|only|just|nur|somente|apenas)\\s+(${UNAS})\\s+${NOCHES}\\b`)
const NUMERO: Record<string, number> = { un: 1, una: 1, um: 1, uma: 1, one: 1, a: 1, ein: 1, eine: 1, dos: 2, two: 2, zwei: 2, duas: 2, tres: 3, three: 3, drei: 3 }
const sinNegadas = (texto: string) => norm(sinClausulasNegadas(texto.replace(/\bno m[aá]s\b/gi, 'nomas'))) // «hasta hoy no más» no niega nada

export const hablaDeCambio = (texto: string) => {
    const t = sinNegadas(texto)
    return hablaDeSalida(texto) || SOLO_HASTA.test(t) || MAS_O_MENOS_NOCHES.test(t) || SOLO_N_NOCHES.test(t)
}

/**
 * ¿El mensaje restringe o cambia la estadía escrita sin decir cuál es la nueva? No calcula fechas: sólo marca que hay que aclarar.
 * `fechasNuevas`: el mismo mensaje trae un rango distinto del anterior, que explica el cambio de noches.
 */
export function cambioIncompatible(texto: string, estadia: { checkIn: string; checkOut: string }, hoy: string, fechasNuevas: boolean): boolean {
    if (salidaIncompatible(texto, estadia.checkOut, hoy)) return true
    const t = sinNegadas(texto)
    const hasta = SOLO_HASTA.exec(t)
    if (hasta) {
        const dia = hasta[1] ?? hasta[2]
        const maniana = new Date(Date.parse(`${hoy}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)
        const fechas = fechasMencionadas(dia)
        if (fechas.size > 0 ? !fechas.has(estadia.checkOut.slice(5))
            : DIA_SIGUIENTE.test(dia) ? estadia.checkOut !== maniana
                : (PALABRAS_HOY.test(dia) || ESTA_NOCHE.test(dia)) && estadia.checkOut !== hoy) return true
    }
    if (fechasNuevas) return false
    if (MAS_O_MENOS_NOCHES.test(t)) return true
    const n = SOLO_N_NOCHES.exec(t)?.[1]
    return n !== undefined && (NUMERO[n] ?? Number(n)) !== (Date.parse(estadia.checkOut) - Date.parse(estadia.checkIn)) / 86400000
}

/** Día y ventana de un mensaje, también fuera del horario de la noche en curso. */
export function momentoDeMensaje(instante: Date | string): Ventana | null {
    const d = new Date(instante)
    if (isNaN(d.getTime())) return null
    const p = partesChile(d)
    return { hoy: p.fecha, ayer: diaAnterior(p.fecha), reloj: p.reloj }
}

// ── Llegada inminente sin noche acreditada (B009-03) ──

const INMINENTE = /\b(?:al tiro|por llegar|ahora|en un rato|en un momento|en (?:unos )?(?:\d+ )?minutos|en una hora|enseguida|en seguida|pronto|recien|acabamos de|acabo de|vamos llegando|estamos llegando|estoy llegando|now|soon|shortly|in a (?:bit|while)|just arrived|arriving|gleich|jetzt|bald|soeben|agora|daqui a pouco|em breve|acabamos de)\b/

// B009-05: la necesidad de alojarse ya también se dice sin verbo de llegada («necesitamos alojamiento para dormir ahora»).
const NECESIDAD = /\b(?:alojamiento|alojar\w*|hospeda\w*|dormir|pieza|habitacion\w*|cama\w*|cabana\w*|donde quedarnos|sleep\w*|accommodation|place to stay|room|beds?|schlaf\w*|unterkunft|zimmer|bett\w*|quarto\w*)\b/
const PARA_YA = /\b(?:ahora|ya mismo|al tiro|de inmediato|inmediatamente|right now|now|immediately|jetzt|sofort|agora)\b/
const AHORA_DE_DISCURSO = /^\s*(?:(?:y|and|und|e)\s+)?(?:ahora(?!\s+mismo)|now|agora(?!\s+mesmo))\s+/ // «ahora quiero…» no es «para ahora»
const YA_ESTAN = /\b(?:estamos (?:en|em|afuera|fuera|aqui|aca)|estoy (?:en|afuera|aqui|aca)|we(?: are|'re) (?:in|at|outside|here)|wir sind (?:in|am|vor|hier))\b/
const PASAR_LA_NOCHE = /\b(?:dormir|sleep|schlafen|pasar la noche|pernoitar)\b/
const OTRO_PLAZO = /\b(?:semana|finde|mes|week\w*|month|woche\w*|monat|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|january|february|march|april|june|july|august|september|october|november|december|januar|februar|marz|mai|juni|juli|oktober|dezember|janeiro|fevereiro|marco|maio|junho|julho|setembro|outubro|novembro|dezembro)\b/
const PLAZO_DEBIL = /\b(?:pronto|soon|shortly|bald|em breve)\b/g

// «reserva la cabaña ahora», «book it now»: ahí «ahora» es cuándo reservar o pagar, no cuándo alojarse.
const ORDEN_DE_COMPRA = /\b(?:book|reserv\w+|buch\w+|pay|pag(?:o|ar|amos)|confirm\w*|bezahl\w*)\b/
const AHORA_ES_LA_ESTADIA = /\b(?:para (?:ahora|ya|agora)|for (?:right )?now|fur jetzt|dormir|sleep|schlafen|pernoitar)\b/

function necesitaAlojarseYa(texto: string): boolean {
    const t = norm(texto)
    if (!NECESIDAD.test(t) || OTRO_PLAZO.test(t)) return false
    const clausulas = norm(sinClausulasNegadas(texto)).split(/[.;,!?¿¡\n]+/)
    return clausulas.some(c => PARA_YA.test(c.replace(AHORA_DE_DISCURSO, '')) && (!ORDEN_DE_COMPRA.test(c) || AHORA_ES_LA_ESTADIA.test(c))) || (YA_ESTAN.test(t) && PASAR_LA_NOCHE.test(t))
}

export interface LlegadaSinAcreditar {
    /** primer mensaje que la plantea */
    indice: number
    dicho: string
    ventana: Ventana
    /** dice «ahora / en un rato» o menciona una salida que no fija el día: ni siquiera la noche en curso se puede dar por cierta */
    incierta: boolean
    /** false si sólo dijo «pronto»: eso no contradice fechas futuras que el huésped ya haya escrito */
    fuerte: boolean
}

/**
 * El huésped avisa que llega o necesita alojarse ya, en un rato o de madrugada, pero no queda dicho de qué noche habla. Se lee de sus propios
 * mensajes; no depende del modelo. Quien llama decide si algo posterior lo aclaró (precisión física o fechas escritas).
 */
export function llegadaSinAcreditar(mensajes: Array<{ role: string; content: unknown; created_at?: unknown }>, desde = 0): LlegadaSinAcreditar | null {
    for (let i = desde; i < mensajes.length; i++) {
        const m = mensajes[i]
        const v = m.role === 'user' ? ventanaNocheAnterior(String(m.created_at ?? '')) : null
        if (!v) continue
        const texto = String(m.content ?? '')
        // Si nombra otro día (una fecha distinta, «mañana»), no habla de una llegada inminente.
        if ([...fechasMencionadas(texto)].some(f => f !== v.hoy.slice(5) && f !== v.ayer.slice(5)) || OTRO_DIA.test(norm(texto))) continue
        const clausulas = afirmadas(texto)
        const conLlegada = clausulas.filter(c => c.match(VERBO_LLEGADA) !== null)
        const hora = horasDichas(clausulas).llegada
        const deHora = hora !== undefined && hora < '06:00'
        const porContexto = necesitaAlojarseYa(texto)
        if (porContexto || deHora || conLlegada.some(c => INMINENTE.test(c) || mencionaMadrugada([c]))) {
            const incierta = porContexto || conLlegada.some(c => INMINENTE.test(c)) || clausulas.some(c => c.match(VERBO_SALIDA) !== null)
            const fuerte = porContexto || deHora || conLlegada.some(c => mencionaMadrugada([c]) || INMINENTE.test(c.replace(PLAZO_DEBIL, ' ')))
            return { indice: i, dicho: texto.slice(0, 200), ventana: v, incierta, fuerte }
        }
    }
    return null
}

const INICIO_ACLARAR: Record<Idioma, string> = {
    es: 'Antes de revisar disponibilidad necesito aclarar la noche',
    en: 'Before checking availability I need to clarify the night',
    de: 'Bevor ich die Verfügbarkeit prüfe, muss ich die Nacht klären',
    pt: 'Antes de ver a disponibilidade preciso esclarecer a noite',
}

/** Pregunta única. No propone nada: un «sí» a este mensaje no autoriza ninguna reserva. */
export function textoAclararNoche(i: Idioma, v: Ventana, previas?: { checkIn: string; checkOut: string }, incompatible?: string): string {
    // Contradicción: se citan las dos cosas y no se elige ninguna.
    if (previas && incompatible !== undefined) {
        const antes = rangoLoc(previas.checkIn, previas.checkOut, i)
        const nuevo = incompatible.replace(/[\s#<>«»]+/g, ' ').trim()
        return {
            es: `${INICIO_ACLARAR.es}: antes me indicaron una estadía ${antes}, pero ahora me dicen «${nuevo}» y no coincide. No he cambiado ni confirmado nada. Escríbanme de nuevo la fecha de entrada y la de salida.`,
            en: `${INICIO_ACLARAR.en}: earlier you gave me a stay ${antes}, but now you say «${nuevo}», which does not match. I have not changed or confirmed anything. Please write the arrival and departure dates again.`,
            de: `${INICIO_ACLARAR.de}: Zuvor haben Sie einen Aufenthalt ${antes} genannt, jetzt schreiben Sie «${nuevo}», das passt nicht zusammen. Ich habe nichts geändert oder bestätigt. Schreiben Sie mir bitte An- und Abreisedatum erneut.`,
            pt: `${INICIO_ACLARAR.pt}: antes vocês indicaram uma estadia ${antes}, mas agora dizem «${nuevo}», e não coincide. Não alterei nem confirmei nada. Escrevam de novo a data de entrada e a de saída.`,
        }[i]
    }
    const [a, h] = [nombreDia(v.ayer, i), nombreDia(v.hoy, i)]
    const r = previas ? rangoLoc(previas.checkIn, previas.checkOut, i) : ''
    const antes = !previas ? '' : { es: ` Antes me indicaron una estadía ${r}; si se mantiene, escríbanme esas fechas.`, en: ` Earlier you gave me a stay ${r}; if it still applies, please write those dates.`, de: ` Zuvor haben Sie einen Aufenthalt ${r} genannt; falls er gilt, schreiben Sie mir bitte diese Daten.`, pt: ` Antes vocês indicaram uma estadia ${r}; se continua valendo, escrevam essas datas.` }[i]
    return {
        es: `${INICIO_ACLARAR.es}: ¿necesitan dormir lo que queda de esta noche (la que empezó el ${a}) o alojar desde la noche del ${h}? Escríbanme la fecha de entrada y la de salida.${antes}`,
        en: `${INICIO_ACLARAR.en}: do you need to sleep for the rest of tonight (the night that started on ${a}) or to stay from the night of ${h}? Please write the arrival and departure dates.${antes}`,
        de: `${INICIO_ACLARAR.de}: Brauchen Sie ein Bett für den Rest dieser Nacht (sie begann am ${a}) oder ab der Nacht vom ${h}? Schreiben Sie mir bitte An- und Abreisedatum.${antes}`,
        pt: `${INICIO_ACLARAR.pt}: precisam dormir o que resta desta noite (a que começou em ${a}) ou se hospedar a partir da noite de ${h}? Escrevam a data de entrada e a de saída.${antes}`,
    }[i]
}

export function yaSePidioAclarar(respuestas: string[]): boolean {
    return respuestas.some(r => Object.values(INICIO_ACLARAR).some(inicio => r.includes(inicio)))
}

/** Derivación conservando la duda: no afirma noche ni día de salida. */
export function textoSinAcreditar(i: Idioma, personas: number | null, camas: number | null, propia: SolicitudPropiaNoche = 'sin_hallazgo'): string {
    const aviso = propia === 'sin_hallazgo' ? '' : ` ${AVISO_PROPIA[propia][i]}`
    const datos = [
        personas === null ? '' : { es: `${personas} personas`, en: `${personas} guests`, de: `${personas} Personen`, pt: `${personas} pessoas` }[i],
        camas === null ? '' : { es: `${camas} camas (sin comprobar)`, en: `${camas} beds (not checked)`, de: `${camas} Betten (nicht geprüft)`, pt: `${camas} camas (sem confirmação)` }[i],
    ].filter(Boolean).join(', ')
    const anotado = datos ? ` ${{ es: 'Anoté', en: 'Noted', de: 'Notiert', pt: 'Anotei' }[i]}: ${datos}.` : ''
    return {
        es: `Todavía no tengo claro qué noche necesitan ni qué día salen, así que no doy disponibilidad ni precio. Lo pasé como urgente al equipo de Arte Brisa para que lo aclare contigo. Desde este chat no creé ninguna solicitud ni enlace de pago nuevo.${anotado}${aviso}`,
        en: `I still don't know for sure which night you need or which day you leave, so I'm not giving availability or prices. I've passed it to the Arte Brisa team as urgent so they can clarify it with you. I have not created any new request or payment link.${anotado}${aviso}`,
        de: `Ich weiß noch nicht sicher, welche Nacht Sie brauchen und wann Sie abreisen, daher nenne ich weder Verfügbarkeit noch Preis. Ich habe es als dringend an das Arte-Brisa-Team weitergegeben, damit es das mit Ihnen klärt. Ich habe keine neue Anfrage und keinen Zahlungslink erstellt.${anotado}${aviso}`,
        pt: `Ainda não sei ao certo de qual noite precisam nem em que dia saem, por isso não informo disponibilidade nem preço. Encaminhei como urgente para a equipe da Arte Brisa esclarecer com vocês. Não criei nenhuma solicitação nem link de pagamento novo.${anotado}${aviso}`,
    }[i]
}

// ── Textos ──

const nombreDia = (f: string, i: Idioma) => new Intl.DateTimeFormat({ es: 'es-CL', en: 'en-GB', de: 'de-DE', pt: 'pt-BR' }[i], { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${f}T00:00:00Z`))

/** Lo que el servidor sabe de una solicitud PENDIENTE del propio huésped (B009-02). Nunca habla de reservas confirmadas ni de pagos. */
export type SolicitudPropiaNoche = 'sin_hallazgo' | 'pendiente' | 'incompatible' | 'no_verificada'

const AVISO_PROPIA: Record<Exclude<SolicitudPropiaNoche, 'sin_hallazgo'>, Record<Idioma, string>> = {
    pendiente: {
        es: 'Veo una solicitud tuya pendiente, todavía sin confirmar; el equipo la revisará, no envíes otra.',
        en: 'I can see a pending request of yours, not confirmed yet; the team will review it, so please do not send another one.',
        de: 'Ich sehe eine offene, noch nicht bestätigte Anfrage von Ihnen; das Team prüft sie, bitte senden Sie keine weitere.',
        pt: 'Vejo uma solicitação sua pendente, ainda não confirmada; a equipe vai analisá-la, não envie outra.',
    },
    incompatible: {
        es: 'Ojo: tienes una solicitud pendiente con fechas distintas a las que me indicas. No la cambié ni la cancelé; el equipo la revisará contigo.',
        en: 'Please note: you have a pending request with dates different from the ones you just gave me. I have not changed or cancelled it; the team will review it with you.',
        de: 'Hinweis: Sie haben eine offene Anfrage mit anderen Daten als den eben genannten. Ich habe sie weder geändert noch storniert; das Team prüft sie mit Ihnen.',
        pt: 'Atenção: você tem uma solicitação pendente com datas diferentes das que me informou. Não a alterei nem cancelei; a equipe vai analisá-la com você.',
    },
    no_verificada: {
        es: 'No pude comprobar si ya tienes una solicitud anterior; el equipo lo revisará.',
        en: 'I could not check whether you already have an earlier request; the team will review it.',
        de: 'Ich konnte nicht prüfen, ob Sie bereits eine frühere Anfrage haben; das Team prüft das.',
        pt: 'Não consegui verificar se você já tem uma solicitação anterior; a equipe vai conferir.',
    },
}

/** Respuesta fija al huésped: interpretación, derivación urgente y nada prometido. */
export function textoNocheEnCurso(i: Idioma, n: NocheEnCurso, horas: Horas, personas: number | null, camas: number | null, propia: SolicitudPropiaNoche = 'sin_hallazgo', salidaPendiente = false): string {
    const r = rangoLoc(n.checkIn, n.checkOut, i)
    const dia = nombreDia(n.llegada, i)
    const hora = horas.llegada ? { es: ` a las ${horas.llegada}`, en: ` at ${horas.llegada}`, de: ` um ${horas.llegada} Uhr`, pt: ` às ${horas.llegada}` }[i] : ''
    const gente = personas === null ? '' : { es: ` para ${personas} ${personas === 1 ? 'persona' : 'personas'}`, en: ` for ${personas} ${personas === 1 ? 'guest' : 'guests'}`, de: ` für ${personas} ${personas === 1 ? 'Person' : 'Personen'}`, pt: ` para ${personas} ${personas === 1 ? 'pessoa' : 'pessoas'}` }[i]
    const pedido = camas === null ? '' : { es: ` Anoté que necesitan ${camas} camas; todavía no está comprobado.`, en: ` I noted that you need ${camas} beds; this has not been checked yet.`, de: ` Ich habe notiert, dass Sie ${camas} Betten brauchen; das ist noch nicht geprüft.`, pt: ` Anotei que precisam de ${camas} camas; isso ainda não foi verificado.` }[i]
    const aviso = propia === 'sin_hallazgo' ? '' : ` ${AVISO_PROPIA[propia][i]}`
    // B009-04: sin día de salida, la noche anterior es sólo una posibilidad y no se enuncia una estadía completa.
    if (salidaPendiente) {
        const a = nombreDia(n.checkIn, i)
        return {
            es: `Entendido: llegando el ${dia}${hora}${gente}. Puede que necesiten la noche que empezó el ${a}, pero es sólo una posibilidad: todavía falta confirmarlo y saber qué día salen. No puedo confirmar ni reservar desde el chat, así que lo pasé como urgente al equipo de Arte Brisa. Desde este chat no creé ninguna solicitud ni enlace de pago nuevo.${aviso}${pedido}`,
            en: `Understood: arriving on ${dia}${hora}${gente}. You may need the night that started on ${a}, but that is only a possibility: it still has to be confirmed, and I don't know which day you leave. I can't confirm or book it from this chat, so I've passed it to the Arte Brisa team as urgent. I have not created any new request or payment link.${aviso}${pedido}`,
            de: `Verstanden: Ankunft am ${dia}${hora}${gente}. Vielleicht brauchen Sie die Nacht, die am ${a} begonnen hat, aber das ist nur eine Möglichkeit: Es muss noch bestätigt werden, und der Abreisetag fehlt. Ich kann im Chat weder bestätigen noch buchen und habe es als dringend an das Arte-Brisa-Team weitergegeben. Ich habe keine neue Anfrage und keinen Zahlungslink erstellt.${aviso}${pedido}`,
            pt: `Entendido: chegando em ${dia}${hora}${gente}. Talvez precisem da noite que começou em ${a}, mas é só uma possibilidade: ainda falta confirmar e saber em que dia saem. Não posso confirmar nem reservar pelo chat, então encaminhei como urgente para a equipe da Arte Brisa. Não criei nenhuma solicitação nem link de pagamento novo.${aviso}${pedido}`,
        }[i]
    }
    return {
        es: `Entendido: llegando el ${dia}${hora}, tu estadía es ${r}${gente}. Como esa noche ya empezó, no puedo confirmarla ni reservarla desde el chat, así que la pasé como urgente al equipo de Arte Brisa. Desde este chat no creé ninguna solicitud ni enlace de pago nuevo.${aviso}${pedido}`,
        en: `Understood: arriving on ${dia}${hora}, your stay is ${r}${gente}. Because that night has already started, I can't confirm or book it from this chat, so I've passed it to the Arte Brisa team as urgent. I have not created any new request or payment link.${aviso}${pedido}`,
        de: `Verstanden: Bei Ankunft am ${dia}${hora} ist Ihr Aufenthalt ${r}${gente}. Da diese Nacht bereits begonnen hat, kann ich sie im Chat weder bestätigen noch buchen und habe sie als dringend an das Arte-Brisa-Team weitergegeben. Ich habe keine neue Anfrage und keinen Zahlungslink erstellt.${aviso}${pedido}`,
        pt: `Entendido: chegando em ${dia}${hora}, a sua estadia é ${r}${gente}. Como essa noite já começou, não posso confirmá-la nem reservá-la pelo chat, então encaminhei como urgente para a equipe da Arte Brisa. Não criei nenhuma solicitação nem link de pagamento novo.${aviso}${pedido}`,
    }[i]
}

export type MotivoFecha = 'formato' | 'orden' | 'pasado' | 'lejano'

// Cada motivo abre siempre igual: así se reconoce que ya se preguntó y no se repite la misma pregunta.
const INICIO: Record<MotivoFecha, Record<Idioma, string>> = {
    formato: { es: 'No logré leer las fechas', en: "I couldn't read the dates", de: 'Ich konnte die Daten nicht lesen', pt: 'Não consegui ler as datas' },
    orden: { es: 'La salida tiene que ser posterior a la llegada', en: 'The departure has to be after the arrival', de: 'Die Abreise muss nach der Anreise liegen', pt: 'A saída precisa ser depois da chegada' },
    pasado: { es: 'La fecha de llegada que tengo ya pasó', en: 'The arrival date I have is already in the past', de: 'Das Anreisedatum, das ich habe, liegt in der Vergangenheit', pt: 'A data de chegada que tenho já passou' },
    lejano: { es: 'Esa llegada está a más de 18 meses', en: 'That arrival is more than 18 months away', de: 'Diese Anreise liegt mehr als 18 Monate in der Zukunft', pt: 'Essa chegada está a mais de 18 meses' },
}

/** Pregunta sólo el dato que resuelve el motivo del rechazo. Las fechas sólo se citan si son válidas. */
export function preguntaPorMotivo(i: Idioma, motivo: MotivoFecha, checkIn: unknown, checkOut: unknown): string {
    const dia = (f: unknown) => typeof f === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f) && !isNaN(Date.parse(`${f}T00:00:00Z`)) ? nombreDia(f, i) : null
    const ci = dia(checkIn), co = dia(checkOut), a = INICIO[motivo][i]
    const par = (f: string | null) => f ? ` (${f})` : ''
    switch (motivo) {
        case 'formato': return { es: `${a}. ¿Me escribes la llegada y la salida con día, mes y año?`, en: `${a}. Could you write the arrival and departure with day, month and year?`, de: `${a}. Schreiben Sie mir bitte An- und Abreise mit Tag, Monat und Jahr?`, pt: `${a}. Pode escrever a chegada e a saída com dia, mês e ano?` }[i]
        case 'orden': return ci && checkIn === checkOut
            ? { es: `${a}, y tengo ambas el ${ci}. ¿Qué día se van?`, en: `${a}, and I have both on ${ci}. What day are you leaving?`, de: `${a}, und ich habe beide am ${ci}. An welchem Tag reisen Sie ab?`, pt: `${a}, e tenho as duas em ${ci}. Em que dia vão sair?` }[i]
            : { es: `${a}. Tengo llegada${par(ci)} y salida${par(co)}: ¿me confirmas cuál es cada una?`, en: `${a}. I have arrival${par(ci)} and departure${par(co)}: could you confirm which is which?`, de: `${a}. Ich habe Anreise${par(ci)} und Abreise${par(co)}: Was ist richtig?`, pt: `${a}. Tenho chegada${par(ci)} e saída${par(co)}: pode confirmar qual é qual?` }[i]
        case 'pasado': return { es: `${a}${par(ci)}. ¿Para qué día es la llegada?`, en: `${a}${par(ci)}. What day are you arriving?`, de: `${a}${par(ci)}. An welchem Tag reisen Sie an?`, pt: `${a}${par(ci)}. Em que dia vão chegar?` }[i]
        case 'lejano': return { es: `${a}${par(ci)}. ¿Me confirmas el año?`, en: `${a}${par(ci)}. Could you confirm the year?`, de: `${a}${par(ci)}. Können Sie das Jahr bestätigen?`, pt: `${a}${par(ci)}. Pode confirmar o ano?` }[i]
    }
}

export function yaSePregunto(ultimoAsistente: string, motivo: MotivoFecha): boolean {
    return Object.values(INICIO[motivo]).some(inicio => ultimoAsistente.includes(inicio))
}

/** Instrucción que se agrega al prompt sólo mientras la noche anterior sigue en curso. */
export function notaNocheEnCurso(v: Ventana): string {
    return [
        '=== HORA ACTUAL: ANTES DEL CHECK-OUT ===',
        `En Chile son las ${v.reloj} del ${v.hoy}. La noche del ${v.ayer} al ${v.hoy} sigue en curso hasta las ${HORA_CHECK_OUT}:00.`,
        `- Si el huésped llega de madrugada o necesita alojarse ahora mismo, su estadía es check_in=${v.ayer} y check_out=${v.hoy} (o posterior). No la muevas a otra fecha ni a otro año. Emite el marcador con esas fechas: el sistema la deriva con urgencia; tú no la cotices ni afirmes disponibilidad.`,
        `- Si no está claro si es para ahora o para la noche del ${v.hoy} en adelante, pregúntalo una sola vez antes de consultar fechas.`,
        `- Si la memoria de la conversación dice «entrada ${v.hoy}» pero el huésped habló de llegar de madrugada, vale la noche del ${v.ayer}.`,
        '- No vuelvas a pedir datos que el huésped ya dio.',
    ].join('\n')
}

/** Camas que pidió el huésped (la última cantidad dicha). Es un requisito solicitado, no comprobado. */
export function camasPedidas(textos: string[]): number | null {
    const palabras: Record<string, number> = { una: 1, un: 1, one: 1, dos: 2, two: 2, zwei: 2, duas: 2, tres: 3, three: 3, drei: 3, cuatro: 4, four: 4, vier: 4, quatro: 4 }
    let out: number | null = null
    for (const texto of textos) {
        for (const x of norm(texto).matchAll(new RegExp(`\\b(\\d{1,2}|${Object.keys(palabras).join('|')})\\s+(?:(?:separate|single|getrennte)\\s+)?(?:camas?|beds?|betten|einzelbetten)\\b`, 'g'))) {
            const n = /^\d+$/.test(x[1]) ? Number(x[1]) : palabras[x[1]]
            if (n >= 1 && n <= 20) out = n
        }
    }
    return out
}
