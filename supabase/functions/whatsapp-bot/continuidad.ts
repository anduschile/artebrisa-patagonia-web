// Lote 6.5 — Continuidad de la conversación (módulo puro: sin Deno, sin red, sin base de datos; se prueba en Node).
//
// Objetivo: que el bot no vuelva a pedir lo que el huésped YA dijo. El servidor extrae, de forma determinística y SIN llamadas
// adicionales al modelo, la «ficha» de la conversación a partir de los mensajes de la sesión (los que el bot ya carga) y la entrega al
// modelo como contexto. La ficha NO es una verificación: disponibilidad, capacidad y precio siguen saliendo sólo de los marcadores.
//
// Principios:
//  · Sólo se extrae lo que el huésped escribió (explícito) o lo que se deduce de una expresión suya como «mañana» (interpretado).
//  · Ante ambigüedad o contradicción dentro de un mismo mensaje no se elige: el dato queda pendiente (se pregunta sólo eso).
//  · El dato más reciente reemplaza al anterior (corrección del huésped) y se registra que hubo un cambio.
//  · Nada se persiste: la ficha se recalcula en cada turno desde el historial (sin migraciones ni estructuras nuevas).
import type { Idioma } from './alternativas.ts'
import { detectarIdiomaConSenal } from './response-validator.ts'
import { unidadesMencionadas, esFechaReal, type UnidadCatalogo } from './verificacion-comercial.ts'
import { ventanaNocheAnterior, camasPedidas } from './noche-en-curso.ts'

export type Origen = 'explicito' | 'interpretado'

export interface Ficha {
    nombre?: string
    idioma: Idioma
    checkIn?: string
    checkOut?: string
    /** 'interpretado' si alguna de las fechas salió de una expresión relativa («mañana», «una noche»…) */
    fechasOrigen?: Origen
    /** el último mensaje con fechas traía más de un rango distinto: no se eligió ninguno */
    fechasAmbiguas?: boolean
    adultos?: number
    ninos?: number
    total?: number
    /** la composición (adultos/niños/total) es contradictoria: no se usa y se pide aclarar */
    personasAmbiguas?: boolean
    /** el huésped indicó edades de los niños */
    edadesNinos?: boolean
    /** edades de los niños (sólo si hay exactamente una por niño) */
    edades?: number[]
    /** el huésped habló de las edades de niños, pero no de forma inequívoca (AB-COM-007) */
    edadesAmbiguas?: boolean
    /** el bot ya pidió las edades después del último mensaje que las volvió necesarias (no se insiste en cada turno) */
    edadesSolicitadas?: boolean
    /** personas y edades vienen de una sesión anterior de la misma conversación (AB-COM-006) */
    personasPrevias?: boolean
    unidad?: { code: string; name: string }
    preferencias: string[]
    /** el huésped modificó antes un dato ya entregado: cualquier verificación o cotización previa dejó de ser vigente */
    cambios: { fechas: boolean; personas: boolean; unidad: boolean }
}

export interface MensajeHistorial { role: 'user' | 'assistant' | string; content: string; created_at?: string }

/** Fecha comercial (AAAA-MM-DD) de un instante, en la misma zona que usa el bot para «hoy» (getTodayInChile). undefined si no es válido. */
export function fechaComercialDe(iso: unknown, zona = 'America/Santiago'): string | undefined {
    if (typeof iso !== 'string' && !(iso instanceof Date)) return undefined
    const d = new Date(iso as string)
    if (isNaN(d.getTime())) return undefined
    const partes = new Intl.DateTimeFormat('en-CA', { timeZone: zona, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d)
    const g = (t: string) => partes.find(x => x.type === t)?.value
    return `${g('year')}-${g('month')}-${g('day')}`
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

// ── Fechas ──────────────────────────────────────────────────────────────────

const MES: Record<string, number> = {
    enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
    january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
    jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
    januar: 1, februar: 2, marz: 3, mai: 5, juni: 6, juli: 7, oktober: 10, dezember: 12,
    janeiro: 1, fevereiro: 2, junho: 6, julho: 7, setembro: 9, outubro: 10, novembro: 11, dezembro: 12,
}
const MES_RE = Object.keys(MES).sort((a, b) => b.length - a.length).join('|')
const SEP = '(?:al|a|to|until|till|through|thru|bis|ate|hasta|au|-|–|—)'
const DE = '(?:de\\s+|of\\s+|do\\s+|d[ae]\\s+)?'

const NUM_PALABRA: Record<string, number> = {
    un: 1, uno: 1, una: 1, one: 1, eine: 1, einen: 1, ein: 1, um: 1, uma: 1,
    dos: 2, two: 2, zwei: 2, duas: 2, dois: 2,
    tres: 3, three: 3, drei: 3,
    cuatro: 4, four: 4, vier: 4, quatro: 4,
    cinco: 5, five: 5, funf: 5, fuenf: 5,
    seis: 6, six: 6, sechs: 6,
    siete: 7, seven: 7, sieben: 7, sete: 7,
    ocho: 8, eight: 8, acht: 8, oito: 8,
    nueve: 9, nine: 9, neun: 9, nove: 9,
    diez: 10, ten: 10, zehn: 10, dez: 10,
}
const NUM_RE = `\\d{1,2}|${Object.keys(NUM_PALABRA).join('|')}`
const aNumero = (s: string): number | null => /^\d+$/.test(s) ? Number(s) : (NUM_PALABRA[s] ?? null)

const pad = (n: number) => String(n).padStart(2, '0')
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`

export function sumarDias(fecha: string, dias: number): string {
    const d = new Date(`${fecha}T00:00:00Z`)
    d.setUTCDate(d.getUTCDate() + dias)
    return d.toISOString().slice(0, 10)
}

/** Primera fecha d/m que cae el día `desde` o después (el huésped no escribe el año: se toma la próxima ocurrencia). */
function proximaFecha(d: number, m: number, desde: string): string | null {
    const y0 = Number(desde.slice(0, 4))
    for (const y of [y0, y0 + 1]) {
        const f = ymd(y, m, d)
        if (esFechaReal(f) && f >= desde) return f
    }
    return null
}

type FechasMensaje = { checkIn?: string; checkOut?: string; noches?: number; origen: Origen; ambiguas: boolean } | null

const MES_EN = 'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec'
const DIA_EN = '\\d{1,2}(?:st|nd|rd|th)?'

/**
 * AB-COM-007: variantes habituales del inglés llevadas a la forma que ya se reconocía. «between February 7th and (the) 13th» → «… to …»;
 * «to the 13th» → «to 13th»; «February 7th, 2027» → «february 7th». El año sólo se retira si es el que le corresponde a esa fecha; si es otro
 * (ya pasó, o es más lejano que la próxima ocurrencia) no se adivina: las fechas quedan ambiguas y se pregunta.
 */
function normalizarFechasIngles(t0: string, hoy: string): { t: string; anioIncoherente: boolean } {
    let anioIncoherente = false
    const anio = (entero: string, sinAnio: string, d: string, mes: string, y: string) => {
        if (proximaFecha(Number(d), MES[mes], hoy)?.slice(0, 4) !== y) { anioIncoherente = true; return entero }
        return sinAnio
    }
    const F = `(?:the )?(?:(?:${MES_EN})\\.? ${DIA_EN}|${DIA_EN}(?: (?:of )?(?:${MES_EN}))?)`
    const t = t0
        .replace(new RegExp(`\\b((${MES_EN})\\.? (?:the )?(\\d{1,2})(?:st|nd|rd|th)?),? (20\\d{2})\\b`, 'g'), (e, s, mes, d, y) => anio(e, s, d, mes, y))
        .replace(new RegExp(`\\b((\\d{1,2})(?:st|nd|rd|th) (?:of )?(${MES_EN})),? (20\\d{2})\\b`, 'g'), (e, s, d, mes, y) => anio(e, s, d, mes, y))
        .replace(new RegExp(`\\bbetween (${F}) and (?=${F}(?![a-z0-9]))`, 'g'), '$1 to ')
        .replace(new RegExp(`(?<=(?:\\d(?:st|nd|rd|th)?|\\b(?:${MES_EN}))\\.? ?(?:to|until|till|through|thru|-|–|—) ?)the (?=\\d)`, 'g'), '')
        .replace(new RegExp(`\\b(${MES_EN})\\.? the (?=\\d{1,2}(?:st|nd|rd|th)\\b)`, 'g'), '$1 ')
    return { t, anioIncoherente }
}

/** Fechas que un único mensaje del huésped expresa. `ambiguas`: más de un rango distinto (no se elige ninguno). */
export function fechasDelMensaje(texto: string, hoy: string, desde: string = hoy): FechasMensaje {
    // AB-COM-009: `desde` es «ayer» mientras esa noche sigue en curso, para no llevar al año siguiente la fecha que el huésped escribió.
    // Las expresiones relativas («hoy», «mañana») siguen contándose desde `hoy`.
    const { t, anioIncoherente } = normalizarFechasIngles(norm(texto), desde)
    if (anioIncoherente) return { origen: 'explicito', ambiguas: true }
    const rangos = new Set<string>()
    let origen: Origen = 'explicito'

    const agregar = (d1: number, m1: number | null, d2: number, m2: number) => {
        const mi = m1 ?? m2
        if (d1 === d2 && mi === m2) return // AB-COM-009: entrada y salida el mismo día no es una estadía de un año
        const inn = proximaFecha(d1, mi, desde)
        if (!inn) return
        const out = proximaFecha(d2, m2, sumarDias(inn, 1))
        if (out) rangos.add(`${inn}|${out}`)
    }

    // «del 10 al 12 de enero», «10 de enero al 12 de enero», «10 to 12 January», «10. bis 12. Januar»
    const r1 = new RegExp(`(\\d{1,2})(?:\\.|st|nd|rd|th|o|º)?\\s*(?:${DE}(${MES_RE})\\b)?\\s*${SEP}\\s*(\\d{1,2})(?:\\.|st|nd|rd|th|o|º)?\\s*${DE}(${MES_RE})\\b`, 'g')
    for (const x of t.matchAll(r1)) agregar(Number(x[1]), x[2] ? MES[x[2]] : null, Number(x[3]), MES[x[4]])
    // «January 10 to 12», «Jan 10-12», «January 10 to February 2»
    const r2 = new RegExp(`\\b(${MES_RE})\\.?\\s*(\\d{1,2})(?:st|nd|rd|th)?\\s*${SEP}\\s*(?:(${MES_RE})\\.?\\s*)?(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'g')
    for (const x of t.matchAll(r2)) agregar(Number(x[2]), MES[x[1]], Number(x[4]), x[3] ? MES[x[3]] : MES[x[1]])
    // ISO: dos fechas
    const iso = [...t.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)].map(x => x[0]).filter(esFechaReal)
    if (iso.length >= 2) { const [a, b] = iso.slice(0, 2); if (a < b && a >= desde) rangos.add(`${a}|${b}`) }
    // d/m al d/m
    const dm = [...t.matchAll(/\b(\d{1,2})[\/\-.](\d{1,2})(?:[\/\-.](\d{2,4}))?\b/g)]
        .filter(x => !/^\d{4}-/.test(x[0]) && Number(x[2]) >= 1 && Number(x[2]) <= 12 && Number(x[1]) >= 1 && Number(x[1]) <= 31)
    if (dm.length >= 2 && rangos.size === 0) agregar(Number(dm[0][1]), Number(dm[0][2]), Number(dm[1][1]), Number(dm[1][2]))

    // Noches («2 noches», «for one night», «eine Nacht», «uma noite»)
    let noches: number | undefined
    const rn = new RegExp(`\\b(${NUM_RE})\\s*(?:noches?|nights?|naechte|nachte|nacht|noites?)\\b`)
    const mn = t.match(rn)
    if (mn) { const n = aNumero(mn[1]); if (n && n >= 1 && n <= 60) noches = n }

    if (rangos.size > 1) return { origen, ambiguas: true }
    if (rangos.size === 1) {
        const [inn, out] = [...rangos][0].split('|')
        return { checkIn: inn, checkOut: out, noches: Math.round((Date.parse(out) - Date.parse(inn)) / 86400000), origen, ambiguas: false }
    }

    // Fecha de entrada suelta («el 10 de enero», «January 10», «mañana»)
    const sueltas = new Set<string>()
    for (const x of t.matchAll(new RegExp(`\\b(\\d{1,2})(?:\\.|st|nd|rd|th|o|º)?\\s*${DE}(${MES_RE})\\b`, 'g'))) { const f = proximaFecha(Number(x[1]), MES[x[2]], desde); if (f) sueltas.add(f) }
    for (const x of t.matchAll(new RegExp(`\\b(${MES_RE})\\.?\\s*(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'g'))) { const f = proximaFecha(Number(x[2]), MES[x[1]], desde); if (f) sueltas.add(f) }
    for (const x of t.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)) if (esFechaReal(x[0]) && x[0] >= desde) sueltas.add(x[0])
    if (sueltas.size === 0) {
        // Relativas (sólo si no hay fecha de calendario): pasado mañana antes que mañana.
        if (/\b(pasado manana|day after tomorrow|ubermorgen|uebermorgen|depois de amanha)\b/.test(t)) { sueltas.add(sumarDias(hoy, 2)); origen = 'interpretado' }
        else if (/\b(manana|tomorrow|morgen|amanha)\b/.test(t)) { sueltas.add(sumarDias(hoy, 1)); origen = 'interpretado' }
        else if (/\b(hoy|today|heute|hoje)\b/.test(t) && noches) { sueltas.add(hoy); origen = 'interpretado' }
    }
    if (sueltas.size > 1) return { origen, ambiguas: true }
    if (sueltas.size === 1) {
        const inn = [...sueltas][0]
        if (noches) return { checkIn: inn, checkOut: sumarDias(inn, noches), noches, origen: 'interpretado', ambiguas: false }
        return { checkIn: inn, origen, ambiguas: false }
    }
    if (noches) return { noches, origen: 'interpretado', ambiguas: false }
    return null
}

// ── Personas ────────────────────────────────────────────────────────────────

export interface PersonasMensaje { adultos?: number; ninos?: number; total?: number; edades?: boolean; ambiguas?: boolean }

const ADULT = '(?:adultos?|adults?|erwachsene[rn]?|adulto|mayores)'
const KID = '(?:ninos?|ninas?|chicos?|menores|ninitos?|children|child|kids?|kinder|kind|criancas?|filhos?|bebes?|babys?|babies|infants?)'
const PERS = '(?:personas?|people|persons?|guests?|pax|personen|pessoas?|huespedes|viajeros|travell?ers)'

// ── Ausencia de niños (AB-COM-007 R6) ──
const MENOR = '(?:ninos?|ninas?|menores|hij[oa]s?|children|child|kids?|kinder|kind|criancas?|filh[oa]s?|bebes?|babys?|babies|infants?)'
const SIN_MENORES = new RegExp(`\\b(?:sin|without|no|ohne|sem|keine|ningun[oa]?|nenhum[a]?|not (?:travel+ing with|bringing)|no (?:viajan|viajamos con|vamos con|llevamos|hay|tenemos|van)|nao (?:ha|temos|levamos|vao))\\s+(?:(?:any|ningun[oa]?|nenhum[a]?)\\s+)?${MENOR}\\b`, 'g')
const SOLO_ADULTOS = new RegExp(`\\b(?:(?:solo|solamente|unicamente|only|just|nur|apenas|somente)\\s+(?:(?:los|las|the|die)\\s+)?(?:(?:${NUM_RE})\\s*)?(?:adultos?|adults?|erwachsene[rn]?)|so\\s+(?:os\\s+)?(?:(?:${NUM_RE})\\s*)?adultos|adults only)\\b`, 'g')
/** «sin niños menores de 2» no dice que no viajen niños. */
const CALIFICA_EDAD = /^\s*(?:menor|menores|pequen|chic|under|below|younger|unter|klein|abaixo|de menos|com menos)/
/** Condicionado, dudado o negado: «no sé si hay niños», «no somos solo adultos». */
const PONE_EN_DUDA = /\b(?:si|if|whether|ob|se|wenn)\b[^,]*$|\bno (?:somos|son|seremos|vamos) $|\b(?:not|nicht|nao sao?) $/

/** ¿El mensaje dice que no viajan niños? Una pregunta sólo informa si trae la cantidad («¿cuánto es para 2 adultos sin niños?»). */
function diceSinNinos(t: string): boolean {
    const nombraMenores = new RegExp(`\\b${MENOR}\\b`).test(t)
    return (t.match(/[^.,;:!?¿¡\n]+\??/g) ?? []).some(c => {
        if (c.endsWith('?') && !new RegExp(`\\b(?:${NUM_RE})\\s*(?:${ADULT}|${PERS})\\b`).test(c)) return false
        const hay = (re: RegExp) => [...c.matchAll(re)].some(x => !PONE_EN_DUDA.test(c.slice(0, x.index)) && !CALIFICA_EDAD.test(c.slice(x.index + x[0].length)))
        return hay(SIN_MENORES) || (!nombraMenores && hay(SOLO_ADULTOS))
    })
}

/** El bot preguntó sólo si viajan niños y la respuesta es un «no» a secas. */
const PREGUNTA_NINOS = /(?:viajan|van|vienen|con) ninos|any (?:children|kids)|kinder (?:mit|dabei)|(?:mit|reisen) kinder|(?:ha|viajam|com) criancas/
const NO_A_SECAS = /^\s*(?:no|nein|nao|ninguno|none|keine|nenhuma?)\s*[.!]?\s*$/

/** Composición de grupo que expresa UN mensaje. Valores contradictorios dentro del mensaje → `ambiguas`. */
export function personasDelMensaje(texto: string): PersonasMensaje | null {
    const t = norm(texto)
    const out: PersonasMensaje = {}
    const num = (re: RegExp): number[] => [...t.matchAll(re)].map(x => aNumero(x[1])).filter((n): n is number => n !== null && n >= 0 && n <= 99)
    const un = (v: number[]): number | undefined | 'amb' => v.length === 0 ? undefined : new Set(v).size > 1 ? 'amb' : v[0]
    const a = un(num(new RegExp(`\\b(${NUM_RE})\\s*${ADULT}\\b`, 'g')))
    const n = un(num(new RegExp(`\\b(${NUM_RE})\\s*${KID}\\b`, 'g')))
    const tot = un([
        ...num(new RegExp(`\\b(${NUM_RE})\\s*${PERS}\\b`, 'g')),
        ...num(new RegExp(`\\b(?:somos|seremos|we are|we're|we will be|wir sind|vamos ser|a group of|un grupo de|grupo de)\\s*(${NUM_RE})\\b(?!\\s*(?:${ADULT}|${KID}))`, 'g')),
    ])
    if (a === 'amb' || n === 'amb' || tot === 'amb') return { ambiguas: true }
    if (a !== undefined) out.adultos = a
    if (n !== undefined) out.ninos = n
    if (tot !== undefined) out.total = tot
    // «una pareja»/«a couple»: 2 adultos explícitos en la palabra
    if (out.adultos === undefined && out.total === undefined && /\b(pareja|a couple|ein paar|casal)\b/.test(t)) out.adultos = 2
    if (!out.ninos && diceSinNinos(t)) out.ninos = 0
    if (out.adultos === undefined && out.ninos === undefined && out.total === undefined) return null
    // Total + desglose que no suman: contradicción
    if (out.total !== undefined && out.adultos !== undefined && out.ninos !== undefined && out.adultos + out.ninos !== out.total) return { ambiguas: true }
    if (out.total !== undefined && out.adultos !== undefined && out.ninos === undefined && out.adultos > out.total) return { ambiguas: true }
    if (out.ninos && (out.ninos > 0) && out.adultos === 0) return { ambiguas: true }
    out.edades = out.ninos !== undefined && out.ninos > 0 && /\b\d{1,2}\s*(anos?|years?|yrs?|jahre|jahr|anos)\b|\b(meses|months)\b/.test(t)
    return out
}

// ── Nombre ──────────────────────────────────────────────────────────────────

const PREFIJO_NOMBRE = /(?:me llamo|mi nombre es|mi nombre completo es|mi nombre:|nombre completo:|nombre:|a nombre de|soy|my name is|my name's|name:|i am|i'm|ich heisse|ich heiße|ich bin|mein name ist|name ist|meu nome e|meu nome é|me chamo|eu sou|sou)\s+/giu
const NO_NOMBRE = new Set(['hola', 'hello', 'hi', 'hallo', 'ola', 'olá', 'buenas', 'buenos', 'gracias', 'thanks', 'danke', 'obrigado', 'si', 'sí', 'no', 'ok', 'yes', 'ja', 'nein', 'sim', 'nao', 'não', 'un', 'una', 'the', 'here', 'from', 'de', 'el', 'la', 'looking', 'interested', 'travelling', 'traveling', 'chile', 'argentina', 'brasil', 'brazil', 'germany', 'alemania', 'alemanha', 'usa', 'espana', 'españa', 'por', 'para', 'turista', 'tourist', 'cliente', 'guest'])
// AB-COM-009: un aviso de llegada («Llegamos pronto») contestado tras pedir el nombre no es un nombre.
const AVISO_NO_NOMBRE = new Set(['llego', 'llegamos', 'llegando', 'estoy', 'estamos', 'salgo', 'salimos', 'necesito', 'necesitamos', 'quiero', 'queremos', 'vamos', 'desde', 'en', 'arriving', 'we', 'wir', 'chegamos', 'chego', 'precisamos'])
const PALABRA_NOMBRE = /^\p{Lu}[\p{L}'’-]*$/u

function limpiarNombre(s: string): string | null {
    const palabras = s.trim().split(/\s+/).filter(Boolean)
    if (palabras.length === 0 || palabras.length > 4) return null
    if (!palabras.every(p => PALABRA_NOMBRE.test(p))) return null
    if (NO_NOMBRE.has(norm(palabras[0]).replace(/[^a-z]/g, '')) || NO_NOMBRE.has(palabras[0].toLowerCase())) return null
    return palabras.join(' ')
}

/** Nombre dado de forma explícita («me llamo Ana Pérez») o como respuesta directa a la pregunta del bot («¿a nombre de quién?» → «Ana Pérez»). */
export function nombreDelMensaje(texto: string, asistantePreguntoNombre: boolean): string | null {
    const original = texto.trim()
    for (const m of original.matchAll(PREFIJO_NOMBRE)) {
        const resto = original.slice((m.index ?? 0) + m[0].length)
        const cand = resto.match(/^(\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*){0,3})/u)
        if (cand) { const n = limpiarNombre(cand[1]); if (n) return n }
    }
    if (asistantePreguntoNombre) {
        const primero = original.split(/[,;\n]/)[0].trim()
        if (primero && !/\d/.test(primero) && !/[?!¿¡]/.test(primero)) {
            // acepta nombres en minúsculas sólo como respuesta directa de 1–4 palabras
            const palabras = primero.split(/\s+/)
            if (palabras.length >= 1 && palabras.length <= 4 && palabras.every(p => /^[\p{L}'’.-]+$/u.test(p)) && !NO_NOMBRE.has(norm(palabras[0])) && !AVISO_NO_NOMBRE.has(norm(palabras[0]))) {
                return palabras.map(p => p.charAt(0).toLocaleUpperCase() + p.slice(1)).join(' ')
            }
        }
    }
    return null
}

const PREGUNTA_NOMBRE = /\b(nombre|a nombre de|como te llamas|como se llama|your name|name for|wie heissen|ihr name|seu nome|teu nome|qual (?:e )?o seu nome)\b/
const PREGUNTA_PERSONAS = /\b(cuantas personas|cuantos (?:son|seran|viajan|adultos|huespedes)|how many (?:people|guests|persons|adults|of you)|wie viele|quantas pessoas|quantos (?:sao|serao|adultos)|numero de personas|numero de huespedes)\b/

const PREGUNTA_EDADES = /\b(edad|edades|how old|ages?|aged|wie alt|alter|idades?|(?:cuantos|quantos) anos)\b/
const UNIDAD_EDAD = '(?:anos?|years?|yrs?|jahre?)'

// ── Edades: validación positiva estricta (AB-COM-006) ──
// No se buscan expresiones dudosas para descartarlas: se exige que TODO el mensaje encaje en una forma conocida. Se apartan los números que son
// otra cosa (fechas, noches, personas, alojamiento, precios) y lo que queda debe ser: una única lista de enteros, pegada a un ancla de edad, sin
// otro número, signo ni palabra fuera de VOCABULARIO. Cualquier palabra desconocida («at least», «al menos», «mindestens»…) deja las edades
// pendientes. Al ampliar VOCABULARIO no agregar palabras que limiten, aproximen, nieguen, condicionen o den alternativas.
const SEP_RANGO = '(?:-|–|—|to|al?|until|till|hasta|bis|ate|and|y|und|e)'
const DIA = '\\d{1,2}(?:st|nd|rd|th|\\.)?'
const MESES_RE = `(?:${Object.keys(MES).join('|')})\\b(?!\\s+be\\b)`
/** Sólo decide si el mensaje HABLA de edades al responder sin números («not sure»); nunca sirve para aceptar. */
const DUDA = /\b(?:quizas?|maybe|perhaps|tal vez|vielleicht|talvez|(?:not|isn't) sure|unsure|no estoy segur\w*|no (?:lo )?se|don'?t know|nicht sicher|weiss (?:es )?nicht|nao (?:sei|tenho certeza))\b/
const COMPARA_EDAD = /\b(?:younger|youngest|older|oldest|menor|mayor|jungere?n?|jungste\w*|altere?n?|alteste\w*|mais (?:novo|velho)s?)\b/
const SALUDO = '(?:hi|hello|hola|hallo|ola|yes|si|ja|sim|ok|okay|thanks|thank you|gracias|danke|obrigad[oa]|please|por favor|bitte)'
const NINO = '(?:ninos?|ninas?|chicos?|ninitos?|hij[oa]s?|children|child|kids?|sons?|daughters?|kinder|kind|criancas?|filh[oa]s?)'
const Y = '(?:y|and|und|e)'

const VOCABULARIO = new Set(`
hola buenas buenos dias tardes noches gracias muchas favor saludos si ok correccion corrijo perdon disculpa disculpe
el la los las un una uno mi mis su sus nuestro nuestra nuestros nuestras de del al en con para y e a que es son esta estan somos seremos tiene tienen edad edades ahora
nosotros ellos ellas nino ninos nina ninas chico chicos ninito ninitos menores hijo hijos hija hijas familia pareja adulto adultos personas grupo
quiero queremos quisiera quisieramos necesito necesitamos busco buscamos reservar reserva cotizar cotizacion consultar consulta saber viajo viajamos vamos llegamos
hay disponibilidad disponible tienen precio valor total cuanto cuesta cual noche estadia fecha fechas alojamiento cabana cabanas departamento casa dormitorio dormitorios habitacion habitaciones
vista lago cocina estacionamiento desayuno cuna wifi tina puerto natales torres paine patagonia
hi hello good morning afternoon evening thanks thank you many please yes okay sorry correction regards dear
the an my our their of in on with for and is are am we i you they who it this that these there now actually today me us we're i'm they're
child children kid kids son sons daughter daughters family couple adult adults people persons guests age ages aged
want need looking book booking reserve reservation stay staying travel traveling travelling coming arrive arriving know get have has do does can could
available availability price cost rate much how what which night nights date dates cabin cabins apartment house bedroom bedrooms room rooms accommodation
view lake kitchen parking breakfast crib
hallo guten tag morgen abend danke vielen bitte ja entschuldigung korrektur liebe grusse
der die das den dem ein eine einen mein meine unser unsere unseren ihre von im mit fur und ist sind wir ich sie haben hat jetzt alt alter
kind kinder kindern sohn tochter familie paar erwachsene erwachsenen personen
mochte mochten suchen suche brauchen buchen buchung reservieren reservierung reisen kommen gibt es verfugbar verfugbarkeit preis kostet wie viel was nacht nachte datum unterkunft
ferienhaus wohnung haus zimmer schlafzimmer see kuche parkplatz fruhstuck
ola bom boa dia tarde noite obrigado obrigada sim desculpe correcao
o os as um uma meu meus minha minhas nosso nossa nossos nossas seu seus sua suas do da dos das em no na com sao tem temos agora idade idades nos eles elas
crianca criancas filho filhos filha filhas casal pessoas quero queremos gostaria gostariamos preciso precisamos reserva viajamos disponivel disponibilidade preco quanto custa noites datas hospedagem quarto quartos lago cozinha estacionamento cafe
${Object.keys(MES).filter(m => m !== 'may').join(' ')}
`.trim().split(/\s+/))
// «o» es artículo en portugués y «no» es «en el»; en español son alternativa y negación: ante esa duda no se aceptan.
for (const w of ['o', 'no']) VOCABULARIO.delete(w)

/** AB-COM-007: frases completas con que se corrige o repite un dato («Sorry, I made a mistake»). No califican la edad: se retiran enteras. */
const FRASE_CORRECCION = new RegExp('\\b(?:' + [
    "(?:i|we)(?: have|'ve)? made a mistake", '(?:i|we) made an error', 'my mistake', '(?:i|we) (?:wrote|gave you) the wrong ages?', "as (?:i|we)(?: already)? (?:said|told you|mentioned)", "(?:i|we)(?: have|'ve)? already told you",
    'me equivoque', 'nos equivocamos', '(?:fue |cometi )un error', '(?:como )?ya (?:te|les|le) (?:dije|dijimos|dimos)', 'como (?:te |les |le )?(?:dije|dijimos)',
    '(?:ich habe|wir haben) (?:mich|uns) (?:geirrt|vertan)', '(?:ich habe|wir haben) einen fehler gemacht', 'mein fehler', 'wie (?:schon |bereits )?gesagt',
    '(?:eu )?me enganei', '(?:eu )?errei', 'foi um engano', 'como (?:eu )?(?:ja )?(?:disse|falei)',
].join('|') + ')\\b', 'g')

/** Texto normalizado con los números que no son edades reemplazados por «#» («§» si son días o semanas) y los grupos de niños por «kids». */
function soloPosiblesEdades(texto: string): string {
    // presentación explícita con nombre propio: el nombre no es vocabulario conocido, pero tampoco califica una edad
    const sinNombre = texto.replace(/(?<!\p{L})([Mm]e llamo|[Mm]i nombre es|[Ss]oy|[Mm]y name is|[Ii]ch hei(?:ß|ss)e|[Mm]ein [Nn]ame ist|[Mm]eu nome é|[Mm]e chamo|[Ss]ou)((?: \p{Lu}\p{Ll}+){1,4})(?!\p{L})/gu, ' ')
    return norm(sinNombre).replace(/[’`´]/g, "'").replace(FRASE_CORRECCION, ' ').replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0)).replace(/(?:👋|🙏|😊|🙂|😀|😃|👍|❤)\ufe0f?/gu, ' ')
        .replace(/[^\S\n]+/g, ' ').replace(/(\d ?,?) ?\n[\n ]*(?=\d)/g, '$1, ').replace(/: ?\n[\n ]*/g, ': ').replace(/\n[\n ]*/g, ' ; ').replace(/,(?: ?,)+/g, ',')
        .replace(/(?: would|'d) like(?: to)?\b|\b(?:want|need) to\b/g, ' want')
        .replace(/[a-z]+/g, w => (NUM_PALABRA[w] ?? 0) >= 2 ? String(NUM_PALABRA[w]) : w)
        .replace(/\b(?:un|one|ein|um) (?=(?:ano|year|jahr)\b)/g, '1 ')
        .replace(/(\d{1,2})[ -]?(?:years?|yrs?|jahr[a-z]*)\b(?:[ -]?(?:olds?|alt)\b)?/g, '$1 years')
        .replace(new RegExp(`\\b${DIA}(?: ?${SEP_RANGO} ?(?:el |the )?${DIA})? ?(?:de |of )?${MESES_RE}`, 'g'), ' # ')
        .replace(new RegExp(`\\b${MESES_RE} (?:the )?${DIA}\\b(?: ?${SEP_RANGO} ?(?:the )?${DIA}\\b)?`, 'g'), ' # ')
        .replace(/\b\d{1,4}[/.-]\d{1,2}[/.-]\d{2,4}\b/g, ' # ')
        // d/m sólo si no puede ser una alternativa de edades («5/6»): cero inicial o día mayor que 17
        .replace(/\b(?:\d{1,2}[/.-]0\d|0\d[/.-]\d{1,2}|(?:1[89]|2\d|3[01])[/.-]\d{1,2})\b/g, ' # ')
        .replace(/\b(?:\d{1,2} years ago|(?:hace|ha|vor) \d{1,2} (?:anos?|years)|\d{1,2} anos atras)\b/g, ' # ')
        .replace(/\b\d{1,2}(?::\d{2})? ?(?:am|pm|hrs?|horas?|uhr)\b|\b\d{1,2}:\d{2}\b/g, ' # ')
        .replace(/\$? ?\d{1,3}(?:[.,]\d{3})+\b|\$?\b\d{3,}\b/g, ' # ')
        .replace(/\b(?:cabanas?|cabins?|departamentos?|depto|dep|cab|tiny|house|unidad|unit|apartment|apartamento)[ -]?\d{1,2}\b/g, ' # ')
        .replace(/\b\d{1,2} ?(?=menores\b)/g, ' ') // no es ancla: «3 menores de 5» puede ser un límite
        .replace(new RegExp(`\\b(?:\\d{1,2}|una?|one|eine?n?|uma?) ?(?!menores)${KID}\\b`, 'g'), ' kids ')
        .replace(/\b\d{1,2} ?(?:dias?|days?|tage?n?|semanas?|weeks?|wochen?)\b/g, ' § ')
        .replace(new RegExp(`\\b\\d{1,2} ?(?:${ADULT}|${PERS}|noches?|nights?|nachte?|noites?|dormitorios?|habitaciones|bedrooms?|rooms?|schlafzimmer|zimmer|quartos?|cabanas?|cabins?|camas?|beds?|betten|perros?|gatos?|mascotas?|dogs?|cats?|pets?|hunde?|cachorros?)\\b`, 'g'), ' # ')
        .replace(/\b(?:somos|seremos|we are|we're|we will be|wir sind|a group of|(?:un )?grupo de|(?:una )?familia de|(?:a )?family of) \d{1,2}\b(?! ?(?:years|anos?))/g, ' # ')
        .replace(/ +/g, ' ')
        .replace(/\b(?:del?|desde|from|vom|between|entre|hasta|until|till|bis|ate|to|al?) (?:el |the |zum )?(?=#)/g, '')
        .replace(/# (?:(?:zum|-|–|—|y|and) )?(?=#)/g, '').trim()
}

const EDAD = `(?<!\\d)\\d{1,2}(?!\\d)(?: ?${UNIDAD_EDAD}\\b)?`
const SEP_LISTA = `(?: ?[,;&] ?(?:${Y} )?| ${Y} )`
const LISTA = `${EDAD}(?:${SEP_LISTA}${EDAD})*`
const CABEZA = `(?:edad(?:es)?|ages?|aged|idades?|alter|${NINO}|they|they're|who|ellos|ellas|sie|eles|elas|tienen?|tem)`
const ENLACE = '(?:are|is|now|actually|ahora|jetzt|agora|de|of|son|es|tienen?|tem|sind|ist|sao|haben|aged|ages?|edad(?:es)?)'
/** Final del texto previo a la lista: «ages », «niños de », «children (», «the kids are now »… */
const ANCLA = `\\b${CABEZA}(?: ?[:,(])?(?: ${ENLACE}\\b)*(?: ?[:(])? ?$`

/**
 * Edades que expresa el mensaje. null = no habla de edades; [] = habla de ellas pero no en la forma aceptada (hay que preguntar).
 * Que haya una por niño y que estén entre 0 y 17 lo comprueba extraerFicha, que conoce la composición del grupo.
 */
export function leerEdades(texto: string, asistentePreguntoEdades: boolean): number[] | null {
    const t = soloPosiblesEdades(texto)
    const hayNumero = /\d/.test(t)
    const habla = PREGUNTA_EDADES.test(t) || new RegExp(`\\d ?${UNIDAD_EDAD}\\b`).test(t) || new RegExp(`${EDAD}${SEP_LISTA}${EDAD}`).test(t)
        || (hayNumero && (COMPARA_EDAD.test(t) || (t.match(/\d+/g) ?? []).length >= 3 || t.split(/[;!?]|\.(?!\d)/).some(o => /\d/.test(o) && new RegExp(`\\b${CABEZA}\\b`).test(o))))
        || (/\b(?:mes|meses|months?|monate?n?)\b/.test(t) && (hayNumero || new RegExp(`\\b${KID}\\b`).test(t)))
        || (asistentePreguntoEdades && (hayNumero || DUDA.test(t)))
    // «What ages do you need?», «¿hay edad mínima?»: una pregunta sin números no informa ni corrige edades
    if (habla && !hayNumero && /\?/.test(t) && !DUDA.test(t)) return null
    return habla ? listaInequivoca(t, asistentePreguntoEdades) : null
}

/** La única lista de edades del texto si TODO él encaja en la forma aceptada; si no, []. */
function listaInequivoca(t: string, asistentePreguntoEdades: boolean): number[] {
    const x = new RegExp(LISTA).exec(t)
    if (!x) return []
    const lista = x[0]
    const antes = t.slice(0, x.index).replace(/^(?:no|nein|nao) ?[,.] ?/, '')
    // «…, not 12, 9 and 7»: la lista que el propio huésped descarta después de dar la vigente
    const despues = t.slice(x.index + lista.length).replace(new RegExp(`^ ?[,;] ?(?:not|no|nicht|nao|instead of|en vez de|en lugar de|statt|em vez de) ${LISTA}(?= ?(?:$|[.!;]))`), '')
    const conUnidad = new RegExp(`${UNIDAD_EDAD}$`).test(lista)

    // 1. Ningún otro número ni signo: sólo letras, puntuación corriente y guiones entre palabras
    const resto = `${antes} | ${despues}`
    if (/\d/.test(resto) || !/^[a-zß ,;:.!?¿¡()&#§'|-]*$/.test(resto) || /- ?\||\| ?-|\.\./.test(resto)) return []
    if (/^\d{1,2},\d{1,2}(?!\d| ?[,;&]| (?:y|and|und|e) )/.test(lista)) return [] // «1,5 años»: ¿dos edades o un decimal?
    // 2. Todas las palabras son conocidas
    if (!(resto.replace(/\bpor favor\b/g, ' ').match(/[a-zß]+(?:'[a-z]+)?/g) ?? []).every(w => VOCABULARIO.has(w))) return []
    // 3. La lista está pegada a un ancla de edad, o abre la frase y lleva unidad o responde a la pregunta
    const anclada = new RegExp(ANCLA).test(antes)
    const abre = new RegExp(`(?:^|[,;:.!?(#]|\\b${SALUDO}) ?$`).test(antes)
    if (!anclada && !(abre && (conUnidad || asistentePreguntoEdades))) return []
    // 4. Y termina ahí: fin, puntuación, otro dato ya apartado, «kids» o un conector hacia otro dato
    if (!new RegExp(`^ ?(?:$|[,;:.!)#]|${conUnidad ? '\\?|' : ''}(?:${NINO}|now|ahora|jetzt|agora|${SALUDO})\\b|(?:${Y}|con|with|mit|com|for|para|fur) \\S)`).test(despues)) return []
    // 5. Sin otro niño ni otra medida de tiempo sumados a la lista
    if (new RegExp(`^[ ,;&]*(?:${Y} )?§|(?:[,;&]|\\b(?:${Y}|con|with|mit|com)\\b) ?(?:(?:an?|una?|the|el|la|los|mi|my|eine?n?|uma?) )*${NINO}\\b`).test(despues) || new RegExp(`\\ban? ${NINO}\\b`).test(resto)) return []
    return (lista.match(/\d{1,2}/g) ?? []).map(Number)
}

/** Edades inequívocas del mensaje; [] si no hay o si son ambiguas. */
export function edadesDelMensaje(texto: string, asistentePreguntoEdades: boolean): number[] {
    return leerEdades(texto, asistentePreguntoEdades) ?? []
}

// ── Pregunta de edades garantizada por el servidor (AB-COM-007) ──
const ASUNTO_EDAD = '(?:edad(?:es)?|ages?|alter|idades?)'
const PIDE_DIRECTO = /\b(?:how old|(?:que|cual es la|cuales son las) edad(?:es)?|cuantos anos|wie alt|welches alter|quantos anos|qual (?:e )?a idade|quais (?:sao )?as idades|what (?:is|are) (?:the|their|your)[a-z' ]* ages?|what ages?)\b/
const VERBO_PIDE = '(?:tell|know|confirm|share|clarify|specify|give|provide|send|need|dime|decirme|decirnos|indica\\w*|confirma\\w*|compart\\w*|necesit\\w*|aclara\\w*|saber|cuentame|contarme|falta\\w*|nennen|mitteilen|sagen|brauche\\w*|benotige\\w*|wissen|bestatigen|diga|dizer|informar|informe|confirmar|confirme|precis\\w*)'
const PIDE_CON_VERBO = new RegExp(`\\b${VERBO_PIDE}\\b.*\\b${ASUNTO_EDAD}\\b|\\b${ASUNTO_EDAD}\\b.*\\b${VERBO_PIDE}\\b`)
const RUEGO = /\b(?:please|por favor|bitte|(?:i|we) (?:still )?need|tell me|let me know|dime|indicame|necesito|me falta\w*|brauche|benotige|preciso)\b/

/** ¿El texto del bot PIDE las edades de los niños? Mencionarlas («thanks for confirming the ages») no basta. */
export function pideEdades(texto: string): boolean {
    return (norm(texto).match(/[^.!?\n]+[.!?]*/g) ?? []).some(o => {
        const pregunta = /\?/.test(o)
        if (/\b(?:thanks|thank you|gracias|danke|obrigad[oa])\b/.test(o) && !pregunta) return false
        return (pregunta && PIDE_DIRECTO.test(o)) || ((pregunta || RUEGO.test(o)) && (PIDE_CON_VERBO.test(o) || (RUEGO.test(o) && PIDE_DIRECTO.test(o))))
    })
}

/**
 * Pregunta que el servidor agrega a la respuesta si las edades siguen pendientes y ni el texto de este turno ni uno anterior las pidió.
 * null = no corresponde. Se vuelve a pedir cada vez que el huésped responde de forma ambigua, incompleta o cambia el número de niños.
 */
export function preguntaEdadesFaltantes(f: Ficha | null, textoBot: string, idioma: Idioma): string | null {
    if (!f || f.edadesNinos || f.edadesSolicitadas || pideEdades(textoBot)) return null
    const n = f.ninos
    if (n === undefined ? !f.edadesAmbiguas : n <= 0) return null
    if (n === 1) return { es: '¿Qué edad exacta tiene el niño o la niña?', en: 'Could you tell me exactly how old the child is?', de: 'Wie alt ist das Kind genau?', pt: 'Qual é a idade exata da criança?' }[idioma]
    if (n === undefined) return { es: '¿Cuántos niños viajan y qué edad exacta tiene cada uno?', en: 'How many children are travelling, and exactly how old is each one?', de: 'Wie viele Kinder reisen mit und wie alt ist jedes genau?', pt: 'Quantas crianças viajam e qual é a idade exata de cada uma?' }[idioma]
    return {
        es: `¿Qué edad exacta tiene cada uno de los ${n} niños? Por favor, indícame las ${n} edades juntas.`,
        en: `Could you tell me exactly how old each of the ${n} children is? Please send me all ${n} ages together.`,
        de: `Wie alt ist jedes der ${n} Kinder genau? Bitte nennen Sie mir alle ${n} Altersangaben zusammen.`,
        pt: `Qual é a idade exata de cada uma das ${n} crianças? Por favor, envie as ${n} idades juntas.`,
    }[idioma]
}

// ── Preferencias ────────────────────────────────────────────────────────────

const PREFERENCIAS: Array<[RegExp, string]> = [
    [/\b(mascotas?|perros?|gatos?|pets?|dogs?|hunde?|hund|cachorros?|caes|cao|cachorro)\b/, 'viaja con mascota'],
    [/\b(cuna|crib|baby ?bett|babybett|berco)\b/, 'necesita cuna'],
    [/\b(estacionamiento|parking|parkplatz|estacionamento)\b/, 'estacionamiento'],
    [/\b(vista|view|aussicht)\b/, 'vista'],
    [/\b(tina|hot ?tub|jacuzzi)\b/, 'tina / hot tub'],
    [/\b(silla de ruedas|wheelchair|rollstuhl|cadeira de rodas|accesib\w*|movilidad reducida)\b/, 'accesibilidad / movilidad reducida'],
    [/\b(cocina|kitchen|kuche|cozinha)\b/, 'cocina'],
    [/\b(wifi|wi-fi|internet)\b/, 'wifi'],
]

// ── Extracción de la ficha ─────────────────────────────────────────────────

function textoUnidad(u: { name: string }) { return u.name }

/**
 * Ficha de la conversación a partir de los mensajes de la sesión (en orden cronológico). `hoy` = fecha comercial de Puerto Natales.
 * Función pura y determinística; nunca lanza (ante cualquier error devuelve lo extraído hasta ese momento).
 * `previos` (AB-COM-006): mensajes de la misma conversación anteriores a la sesión. Sólo aportan idioma, personas y edades cuando la sesión no
 * los trae; las fechas, la unidad y las cotizaciones anteriores NO se heredan.
 */
export function extraerFicha(mensajes: MensajeHistorial[], hoy: string, unidades: UnidadCatalogo[] = [], previos: MensajeHistorial[] = []): Ficha {
    const ficha: Ficha = { idioma: 'es', preferencias: [], cambios: { fechas: false, personas: false, unidad: false } }
    const prefs = new Set<string>()
    let ultimoAsistente = ''
    let preguntaEdadesPendiente = false
    // null = no se actualizaron; [] = se intentó corregirlas, pero requieren aclaración.
    // Se validan después de recuperar la composición, para admitir una corrección al iniciar otra sesión.
    let edadesNuevas: number[] | null = null
    try {
        for (const m of mensajes) {
            if (m.role === 'assistant') {
                ultimoAsistente = norm(String(m.content ?? ''))
                preguntaEdadesPendiente = PREGUNTA_EDADES.test(ultimoAsistente)
                if (pideEdades(ultimoAsistente)) ficha.edadesSolicitadas = true
                continue
            }
            if (m.role !== 'user') continue
            const texto = String(m.content ?? '')
            if (!texto.trim() || texto === '[Mensaje multimedia]') continue

            // nombre
            const nombre = nombreDelMensaje(texto, PREGUNTA_NOMBRE.test(ultimoAsistente))
            if (nombre) ficha.nombre = nombre

            // fechas
            // «mañana» se interpreta respecto del día comercial en que se ESCRIBIÓ el mensaje (created_at), no del turno actual
            const hoyMensaje = fechaComercialDe(m.created_at) ?? hoy
            const f = fechasDelMensaje(texto, hoyMensaje, (m.created_at && ventanaNocheAnterior(m.created_at)?.ayer) || hoyMensaje)
            if (f) {
                if (f.ambiguas) {
                    ficha.fechasAmbiguas = true
                } else {
                    ficha.fechasAmbiguas = false
                    const previoIn = ficha.checkIn, previoOut = ficha.checkOut
                    if (f.checkIn) {
                        ficha.checkIn = f.checkIn
                        ficha.checkOut = f.checkOut // sin salida nueva: la anterior ya no corresponde a la nueva entrada
                        ficha.fechasOrigen = f.origen
                    } else if (f.noches && ficha.checkIn) {
                        // «mejor 3 noches»: la entrada se conserva y cambia la salida
                        ficha.checkOut = sumarDias(ficha.checkIn, f.noches)
                        ficha.fechasOrigen = 'interpretado'
                    }
                    if ((previoIn && ficha.checkIn !== previoIn) || (previoOut && ficha.checkOut !== previoOut)) ficha.cambios.fechas = true
                }
            }

            // personas
            let p = personasDelMensaje(texto)
            if (!p && /^\s*(\d{1,2})\s*[.!]?\s*$/.test(texto) && PREGUNTA_PERSONAS.test(ultimoAsistente)) p = { total: Number(texto.trim().replace(/\D/g, '')) }
            if (!p) {
                const solo = norm(texto).trim().replace(/[.!]/g, '')
                if (PREGUNTA_PERSONAS.test(ultimoAsistente) && NUM_PALABRA[solo] !== undefined) p = { total: NUM_PALABRA[solo] }
            }
            if (!p && NO_A_SECAS.test(norm(texto)) && (ultimoAsistente.match(/\?/g) ?? []).length === 1 && PREGUNTA_NINOS.test(ultimoAsistente)) p = { ninos: 0 }
            // «somos 2» y después «sin niños»: los 2 son adultos; el total ya informado no se pierde
            if (p && p.ninos === 0 && p.adultos === undefined && p.total === undefined && ficha.adultos === undefined && ficha.total !== undefined) p = { ...p, adultos: ficha.total }
            if (p) {
                if (p.ambiguas) {
                    ficha.personasAmbiguas = true
                } else {
                    ficha.personasAmbiguas = false
                    const antes = ficha.total ?? (ficha.adultos !== undefined && ficha.ninos !== undefined ? ficha.adultos + ficha.ninos : undefined)
                    if (p.total !== undefined && p.adultos === undefined && p.ninos === undefined) {
                        // sólo un total: reemplaza la composición completa
                        ficha.total = p.total; ficha.adultos = undefined; ficha.ninos = undefined; ficha.edadesNinos = false
                    } else {
                        // desglose (completo o parcial): se combina con lo ya conocido; el total lo calcula el servidor sólo si está completo
                        if (p.adultos !== undefined) ficha.adultos = p.adultos
                        if (p.ninos !== undefined) {
                            if (p.ninos !== ficha.ninos) ficha.edadesSolicitadas = false
                            ficha.ninos = p.ninos
                        }
                        ficha.total = p.total
                        if (p.ninos === 0) ficha.edadesNinos = false
                    }
                    const despues = ficha.total ?? (ficha.adultos !== undefined && ficha.ninos !== undefined ? ficha.adultos + ficha.ninos : undefined)
                    if (antes !== undefined && despues !== undefined && antes !== despues) ficha.cambios.personas = true
                    if (ficha.total === undefined && ficha.adultos !== undefined && ficha.ninos !== undefined) ficha.total = ficha.adultos + ficha.ninos
                }
            }

            // La corrección más reciente invalida las edades anteriores, incluso si es incompleta o ambigua.
            const eds = leerEdades(texto, preguntaEdadesPendiente)
            if (eds !== null) {
                edadesNuevas = eds
                ficha.edadesSolicitadas = false
                ficha.edadesAmbiguas = eds.length === 0 && /\d/.test(texto) && new RegExp(`\\b${KID}\\b`).test(norm(texto))
            }
            preguntaEdadesPendiente = false

            // unidad (si el mensaje nombra exactamente una)
            if (unidades.length > 0) {
                const us = unidadesMencionadas(texto, unidades)
                if (us.size === 1) {
                    const code = [...us][0]
                    const u = unidades.find(x => x.code === code)
                    if (u) {
                        if (ficha.unidad && ficha.unidad.code !== code) ficha.cambios.unidad = true
                        ficha.unidad = { code, name: textoUnidad(u) }
                    }
                }
            }

            // preferencias
            const t = norm(texto)
            for (const [re, etiqueta] of PREFERENCIAS) if (re.test(t)) prefs.add(etiqueta)
            const dorm = t.match(new RegExp(`\\b(${NUM_RE})\\s*(?:dormitorios?|habitaciones?|piezas?|bedrooms?|schlafzimmer|quartos?)\\b`))
            if (dorm) { const n = aNumero(dorm[1]); if (n) prefs.add(`${n} dormitorio${n > 1 ? 's' : ''}`) }
        }
    } catch { /* la ficha es una ayuda: un error de extracción nunca interrumpe el turno */ }

    const camas = camasPedidas(mensajes.filter(m => m.role === 'user').map(m => String(m.content ?? '')))
    if (camas !== null) prefs.add(`${camas} cama${camas > 1 ? 's' : ''} (solicitado, sin comprobar)`)
    ficha.preferencias = [...prefs]
    const ultimosUsuario = mensajes.filter(m => m.role === 'user').slice(-3).map(m => m.content).join('\n')
    ficha.idioma = (detectarIdiomaConSenal(ultimosUsuario) ?? ultimoIdiomaConocido([...previos, ...mensajes])) as Idioma
    if (previos.length > 0) heredarPersonas(ficha, extraerFicha(previos, hoy), edadesNuevas !== null)
    if (edadesNuevas !== null) {
        ficha.edadesNinos = edadesNuevas.length > 0 && edadesNuevas.length === ficha.ninos && edadesNuevas.every(n => n <= 17)
        ficha.edades = ficha.edadesNinos ? edadesNuevas : undefined
    }
    if (ficha.checkIn && ficha.checkOut && ficha.checkOut <= ficha.checkIn) { ficha.checkOut = undefined }
    return ficha
}

/** Idioma del mensaje más reciente del huésped que trae señales; sin ninguno, español. */
function ultimoIdiomaConocido(mensajes: MensajeHistorial[]): Idioma {
    for (let i = mensajes.length - 1; i >= 0; i--) {
        if (mensajes[i].role !== 'user') continue
        const idioma = detectarIdiomaConSenal(mensajes[i].content)
        if (idioma) return idioma as Idioma
    }
    return 'es'
}

function heredarPersonas(f: Ficha, previa: Ficha, edadesActualizadas: boolean): void {
    if (previa.personasAmbiguas || f.personasAmbiguas) return
    if (f.adultos === undefined && f.ninos === undefined && f.total === undefined) {
        if (previa.adultos === undefined && previa.ninos === undefined && previa.total === undefined) return
        f.adultos = previa.adultos; f.ninos = previa.ninos; f.total = previa.total
        if (!edadesActualizadas) { f.edades = previa.edades; f.edadesNinos = previa.edadesNinos }
        f.personasPrevias = true
    } else if (!edadesActualizadas && f.ninos && !f.edadesNinos && previa.ninos === f.ninos && previa.edades) {
        f.edades = previa.edades; f.edadesNinos = true
    }
}

/** Noches de la ficha (null si falta alguna fecha). */
export function nochesDeFicha(f: Ficha): number | null {
    if (!f.checkIn || !f.checkOut) return null
    const n = Math.round((Date.parse(`${f.checkOut}T00:00:00Z`) - Date.parse(`${f.checkIn}T00:00:00Z`)) / 86400000)
    return n >= 1 ? n : null
}

/** Total de huéspedes que la ficha conoce con certeza (total explícito, o desglose completo). */
export function totalDeFicha(f: Ficha): number | null {
    if (f.personasAmbiguas) return null
    if (f.total !== undefined) return f.total
    if (f.adultos !== undefined && f.ninos !== undefined) return f.adultos + f.ninos
    return null
}

/** Datos que faltan, ambiguos o contradictorios (lo ÚNICO que el bot debería preguntar). */
export function pendientesDeFicha(f: Ficha): string[] {
    const p: string[] = []
    if (f.fechasAmbiguas) p.push('fechas (el huésped mencionó más de un rango: pedir que confirme cuál)')
    else if (!f.checkIn) p.push('fecha de entrada y de salida')
    else if (!f.checkOut) p.push('fecha de salida (o número de noches)')
    if (f.personasAmbiguas) p.push('número de personas (cifras contradictorias: pedir que confirme el total)')
    else if (totalDeFicha(f) === null) {
        if (f.adultos !== undefined && f.ninos === undefined) p.push('si viajan niños (adultos ya informados)')
        else if (f.ninos !== undefined && f.adultos === undefined) p.push('cuántos adultos (niños ya informados)')
        else p.push('número de personas (adultos y niños)')
    }
    if ((f.ninos ?? 0) > 0 && !f.edadesNinos) p.push('edades de los niños')
    return p
}

const etiquetaPersonas = (f: Ficha): string | null => {
    if (f.personasAmbiguas) return null
    const t = totalDeFicha(f)
    const partes: string[] = []
    if (f.adultos !== undefined) partes.push(`${f.adultos} adulto${f.adultos === 1 ? '' : 's'}`)
    if (f.ninos !== undefined) partes.push(`${f.ninos} niño${f.ninos === 1 ? '' : 's'}`)
    if (partes.length === 0 && t === null) return null
    return partes.length ? `${partes.join(' + ')}${t !== null ? ` = ${t} en total` : ' (total aún desconocido)'}` : `${t} en total (sin desglose)`
}

/**
 * Bloque de contexto que se agrega al system prompt. Cadena vacía si la ficha no tiene nada que aportar.
 * Es sólo memoria de lo que dijo el huésped: aclara que NO verifica disponibilidad, capacidad ni precio y que NO autoriza reservar.
 */
export function bloqueContinuidad(f: Ficha): string {
    const datos: string[] = []
    if (f.nombre) datos.push(`- Nombre: ${f.nombre} (lo dijo el huésped)`)
    if (f.checkIn && !f.fechasAmbiguas) {
        const n = nochesDeFicha(f)
        const origen = f.fechasOrigen === 'interpretado' ? ' (interpretado por el servidor a partir de una expresión del huésped como «mañana» o «N noches»; si dudas, confírmalo con una frase corta)' : ' (lo dijo el huésped)'
        datos.push(`- Fechas: entrada ${f.checkIn}${f.checkOut ? `, salida ${f.checkOut}${n ? ` (${n} noche${n === 1 ? '' : 's'})` : ''}` : ', salida aún desconocida'}${origen}`)
    }
    const pers = etiquetaPersonas(f)
    if (pers) datos.push(`- Personas: ${pers}${f.edades ? `; edades de los niños: ${f.edades.join(', ')}` : ''} ${f.personasPrevias ? '(lo dijo el huésped en una conversación anterior reciente: úsalo y menciónalo al responder, para que pueda corregirlo)' : '(lo dijo el huésped)'}`)
    if (f.unidad) datos.push(`- Alojamiento de interés: ${f.unidad.name} (lo mencionó el huésped; no implica disponibilidad ni autoriza reservar)`)
    if (f.preferencias.length) datos.push(`- Preferencias mencionadas: ${f.preferencias.join(', ')}`)
    const pendientes = pendientesDeFicha(f)
    if (datos.length === 0 && !f.fechasAmbiguas && !f.personasAmbiguas) return ''

    const lineas = [
        '=== CONTINUIDAD DE LA CONVERSACIÓN (memoria extraída por el servidor de los mensajes del huésped) ===',
        'Datos que el huésped YA entregó en esta conversación:',
        ...(datos.length ? datos : ['- (ninguno utilizable todavía)']),
        pendientes.length ? `Falta, es ambiguo o es contradictorio (pregunta ÚNICAMENTE esto, todo junto en un solo mensaje): ${pendientes.join('; ')}.` : 'No falta ningún dato de estadía: no vuelvas a pedir fechas ni personas.',
        'Reglas de continuidad:',
        '- NO vuelvas a preguntar ningún dato de la lista anterior ni pidas que lo «confirme de nuevo»; úsalo directamente al armar los marcadores. Si el huésped corrige algo, vale lo más reciente.',
        '- Esta lista sólo recuerda lo que dijo el huésped: NO verifica disponibilidad, capacidad ni precio (eso sale únicamente de los marcadores) y tener todos los datos NO autoriza a reservar ni a generar un enlace de pago: la reserva sólo se crea cuando el huésped confirma la propuesta que envía el sistema.',
        '- Una consulta de disponibilidad o de precio NO es una orden de reservar.',
        '- Si el huésped quiere reservar o pide la propuesta y tienes los cinco datos, emite ##RESERVA_LISTA## sin pedirle antes una confirmación tuya: el sistema NO reserva todavía, le envía la propuesta (con nombre, fechas, personas, alojamiento y total) y le pide confirmarla.',
        `- Responde en el idioma del huésped (${f.idioma === 'es' ? 'español' : f.idioma === 'en' ? 'inglés' : f.idioma === 'de' ? 'alemán' : 'portugués'}).`,
    ]
    if (f.cambios.fechas || f.cambios.personas || f.cambios.unidad) {
        const que = [f.cambios.fechas ? 'las fechas' : '', f.cambios.personas ? 'la cantidad de personas' : '', f.cambios.unidad ? 'el alojamiento' : ''].filter(Boolean).join(', ')
        lineas.push(`- ATENCIÓN: el huésped cambió ${que} durante la conversación. Cualquier disponibilidad, capacidad o precio dicho antes corresponde a condiciones anteriores y YA NO es vigente: vuelve a verificar con el marcador correspondiente antes de afirmar algo.`)
    }
    return lineas.join('\n')
}
