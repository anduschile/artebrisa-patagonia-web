// AB-COM-007 R6 — Cuándo preparar la propuesta de reserva (módulo puro: sin Deno, sin red, sin base de datos).
//
// Sólo decide si el huésped quiere ver la propuesta y con qué datos. NO autoriza nada: la propuesta la emite el servidor después de releer
// disponibilidad y precio, y la reserva sigue exigiendo el «sí» a esa propuesta firmada (autorizacion-reserva.ts).
import { esAfirmacion } from './autorizacion-reserva.ts'
import { pideNoReservar } from './cierre-conversacion.ts'
import { nombreDelMensaje, totalDeFicha, type Ficha, type MensajeHistorial } from './continuidad.ts'

const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[’`´]/g, "'")

const PIDE_PROPUESTA = [
    /\b(?:muestr\w+|mostra\w+|envi\w+|mand\w+|dame|deme|danos|prepar\w+|haz\w*|hacer|hagan\w*|genera\w*|quiero|queremos|quisiera\w*|gustaria|necesit\w+|pued\w+|podri\w+|ver|revisar)\b.{0,40}\bpropuesta\b/,
    /(?:\b(?:show|send|give|prepare|make|want|would like|get|see|have|need|review)|'d like)\b.{0,40}\bproposal\b/,
    /\b(?:zeig\w*|schick\w*|send\w*|geb\w*|erstell\w*|bereit\w*|mochte\w*|will|wollen|hatte gern|konnen|kann|sehen)\b.{0,40}\b\w*vorschlag\b|\b\w*vorschlag\b.{0,30}\b(?:zeigen|sehen|schicken|senden|erstellen)\b/,
    /\b(?:mostr\w+|envi\w+|mand\w+|me de|prepar\w+|faz\w*|quero|queremos|gostaria\w*|precis\w+|pode\w*|ver)\b.{0,40}\bproposta\b/,
]
const QUIERE_RESERVAR = [
    /\b(?:quiero|queremos|quisiera|quisieramos|gustaria|deseo|deseamos|voy a|vamos a|interesa|interesaria|necesito|necesitamos|decidimos|decidi)\s+(?:(?:me|nos|lo|la)\s+)?(?:reservar\w*|hacer (?:la|una) reserva)\b/,
    /\b(?:reservemos|reservalo|reservala|hagamos la reserva)\b/,
    /(?:\b(?:want|wish|would like|going|ready)|'d like) to (?:book|reserve|make (?:a|the) (?:booking|reservation))\b|\binterested in (?:booking|reserving)\b|\blet'?s book\b|\bbook it\b|\bplease book\b/,
    /\b(?:mochte\w*|will|wollen|wurde\w* gern\w*)\b.{0,60}\b(?:buchen|reservieren)\b|\binteresse\w*\b.{0,30}\b(?:buchen|reservieren)\b/,
    /\b(?:quero|queremos|gostaria|gostariamos|vou|vamos|interesse em)\s+(?:de\s+)?(?:reservar|fazer (?:a|uma) reserva)\b/,
]
const NEGACION = /\b(?:no|not|don'?t|never|nunca|jamas|tampoco|nicht|kein\w*|nao)\b/
const CONDICIONAL = /^(?:y |and |und |e )?(?:si|if|wenn|falls|se|cuando|when|quando)\b/

/** El mensaje, cláusula por cláusula, contiene alguna de las formas sin negarla ni condicionarla. */
function expresa(texto: string, formas: RegExp[]): boolean {
    // «sí quiero reservar» (con tilde) es una afirmación, no un condicional
    return norm(texto.replace(/(?<!\p{L})[Ss]í(?!\p{L})/gu, ' ')).split(/[.,;:!?¿¡\n()]+/).some(c => {
        const clausula = c.replace(/\s+/g, ' ').trim()
        if (CONDICIONAL.test(clausula)) return false
        return formas.some(re => {
            const x = re.exec(clausula)
            return x !== null && !NEGACION.test(clausula.slice(0, x.index + x[0].length))
        })
    })
}

/** El bot ofreció la propuesta (cotización con nombre conocido) o envió una: un «sí» a ese mensaje es querer verla. */
const OFRECE_PROPUESTA = /propuesta de reserva a nombre de|booking proposal in the name of|reservierungsvorschlag auf den namen|proposta de reserva em nome de|\nref\. /
const PIDE_NOMBRE_PARA_RESERVAR = /(?=[\s\S]*(?:nombre completo|full name|vollstandigen namen|nome completo))(?=[\s\S]*(?:reserv|book|buch))/

export type Senal = 'pide' | 'niega' | null

function senalDe(texto: string, ultimoAsistente: string): Senal {
    if (expresa(texto, PIDE_PROPUESTA)) return 'pide'
    if (pideNoReservar(texto)) return 'niega'
    if (expresa(texto, QUIERE_RESERVAR)) return 'pide'
    const previo = norm(ultimoAsistente)
    if (OFRECE_PROPUESTA.test(previo) && esAfirmacion(texto)) return 'pide'
    if (PIDE_NOMBRE_PARA_RESERVAR.test(previo) && nombreDelMensaje(texto, true)) return 'pide'
    return null
}

/**
 * `ahora`: lo que expresan los mensajes aún sin responder. `vigente`: la última intención o negativa de la sesión, incluidos esos.
 * `mensajes` en orden cronológico, con el mensaje actual al final.
 */
export function intencionDeReserva(mensajes: MensajeHistorial[]): { ahora: Senal; vigente: Senal } {
    let ultimoAsistente = ''
    let ahora: Senal = null
    let vigente: Senal = null
    for (const m of mensajes) {
        if (m.role === 'assistant') { ultimoAsistente = String(m.content ?? ''); ahora = null; continue }
        if (m.role !== 'user') continue
        const s = senalDe(String(m.content ?? ''), ultimoAsistente)
        if (s) { ahora = s; vigente = s }
    }
    return { ahora, vigente }
}

/**
 * Total que ocupa plaza según lo dicho por el huésped, o null si no se puede afirmar. Con niños hacen falta las edades: hasta 2 años no
 * ocupan plaza (instrucción 6b del prompt).
 */
export function plazasDeFicha(f: Ficha): number | null {
    const total = totalDeFicha(f)
    if (total === null) return null
    if (!f.ninos) return total
    if (!f.edadesNinos || !f.edades) return null
    return total - f.edades.filter(e => e <= 2).length
}

export interface DatosPropuesta { nombre: string; checkIn: string; checkOut: string; personas: number; unidad: string }

/** Unidad y fechas que el modelo puso en un marcador de este turno. */
export interface DatosMarcador { unidad?: string; checkIn?: string; checkOut?: string }

/**
 * Los cinco datos de la propuesta, o null si falta alguno o el modelo y el huésped no coinciden. Manda lo que dijo el huésped; el marcador
 * sólo completa la unidad o las fechas que el extractor no leyó.
 */
export function datosDePropuesta(f: Ficha, marcador: DatosMarcador = {}): DatosPropuesta | null {
    if (f.fechasAmbiguas || f.personasAmbiguas) return null
    if (marcador.unidad && f.unidad && marcador.unidad !== f.unidad.code) return null
    if (marcador.checkIn && f.checkIn && marcador.checkIn !== f.checkIn) return null
    if (marcador.checkOut && f.checkOut && marcador.checkOut !== f.checkOut) return null
    const checkIn = f.checkIn ?? marcador.checkIn
    const checkOut = f.checkOut ?? marcador.checkOut
    const unidad = f.unidad?.code ?? marcador.unidad
    const personas = plazasDeFicha(f)
    if (!f.nombre || !checkIn || !checkOut || !unidad || !personas) return null
    return { nombre: f.nombre, checkIn, checkOut, personas, unidad }
}
