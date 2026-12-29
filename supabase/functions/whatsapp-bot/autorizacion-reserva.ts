// AB-COM-007 (B007-01) — Autorización afirmativa para crear una reserva (módulo puro: sin Deno, sin red, sin base de datos).
//
// El marcador de reserva del modelo NO autoriza nada. Antes de crear huésped, solicitud (que retiene disponibilidad) o enlace de pago, el
// servidor exige una de estas dos cosas en los mensajes del huésped aún sin responder:
//   1. un «sí» a la pregunta de confirmación que el propio servidor envió, justo antes, para ESTA MISMA operación (unidad, fechas, personas y total); o
//   2. una orden de reservar inequívoca, cuyos datos coinciden con los que el huésped ya había dicho.
// Validación positiva: el texto entero debe estar hecho de frases conocidas. Cualquier resto (pregunta, negación, palabra desconocida) no
// autoriza. No hay lista de negativas: una negativa, una consulta o un silencio simplemente no autorizan, en este turno ni en los siguientes.
// El error posible es pedir una confirmación de más, nunca reservar de más.
import type { Idioma } from './alternativas.ts'

const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[’`´]/g, "'")

const RESERVA_ES = '(?:la |una |mi |nuestra )?reserva'
const RESERVA_EN = '(?:the |a |my |our )?(?:reservation|booking)'
const RESERVA_DE = '(?:die |eine )?(?:reservierung|buchung)'
const RESERVA_PT = '(?:a |uma |minha |nossa )?reserva'

/** Órdenes de reservar: bastan para responder la confirmación y, con datos coincidentes, valen por sí solas. */
const ORDENES = [
    // es
    // «reserva», «book» o «reserve» sueltos pueden ser un sustantivo: exigen objeto («it», «la» o el nombre de la unidad).
    'reserva(?:la|lo| unidad0)', 'reservame(?:la|lo)?', 'reserven(?:la|lo| unidad0)', `(?:haz|hagan|haga|hazme) ${RESERVA_ES}`, `(?:quiero|queremos|deseo|deseamos) (?:reservar(?:la|lo)?|confirmar(?:la)?(?: ${RESERVA_ES})?|hacer ${RESERVA_ES})`, `(?:confirmo|confirmamos|confirmar|confirma|confirmen)(?: ${RESERVA_ES})?`, `adelante con ${RESERVA_ES}`,
    // en
    'book (?:it|this|unidad0)', 'reserve (?:it|this|unidad0)', `(?:make|create|confirm) ${RESERVA_EN}`, "(?:i|we) (?:want|would like) to (?:book|reserve|confirm)(?: it| this)?", "(?:i|we)'d like to (?:book|reserve|confirm)(?: it| this)?", `(?:i |we )?confirm(?: it| ${RESERVA_EN})?`, 'go ahead and book(?: it)?',
    // de
    '(?:bitte )?(?:buchen|reservieren) sie(?: es| sie| das)?', '(?:ich mochte|wir mochten|ich will|wir wollen) (?:es |das )?(?:buchen|reservieren)', `(?:ich bestatige|wir bestatigen)(?: ${RESERVA_DE})?`,
    // pt
    '(?:pode|podem) reservar', `(?:pode|podem) fazer ${RESERVA_PT}`, `(?:quero|queremos) (?:reservar|fazer ${RESERVA_PT}|confirmar(?: ${RESERVA_PT})?)`, `(?:faca|facam) ${RESERVA_PT}`,
]
/** Asentimientos: sólo autorizan como respuesta a la pregunta de confirmación del servidor. */
const ASENTIMIENTOS = ['si', 'sip', 'si,? (?:de acuerdo|claro)', 'de acuerdo', 'dale', 'adelante', 'correcto', 'yes', 'yes,? (?:i|we) do', 'yep', 'yeah', 'go ahead', 'correct', 'ja', 'sim', 'pode sim', 'isso']
/** Cortesías que no aportan ni quitan autorización. */
const NEUTRAS = ['unidad0', 'hola', 'hello', 'hi', 'hallo', 'ola', 'oi', 'por favor', 'please', 'bitte', 'gracias', 'muchas gracias', 'thanks', 'thank you', 'danke', 'vielen dank', 'obrigad[oa]', 'ok(?:ay)?', 'perfecto', 'perfect', 'perfekt', 'perfeito', 'genial', 'great', 'super', 'otimo', 'claro', 'sure', 'gerne', 'ahora', 'ya', 'now', 'jetzt', 'agora', 'entonces', 'then', 'dann', 'entao']

const compilar = (l: string[]) => l.map(f => new RegExp(`^(?:${f})(?![a-z0-9'])`))
const RE = { orden: compilar(ORDENES), si: compilar(ASENTIMIENTOS), neutra: compilar(NEUTRAS) }

/** Consume el texto entero con las frases conocidas. null si sobra algo. */
function analizar(texto: string, unidad: string): { orden: boolean; si: boolean } | null {
    if (!texto || texto.length > 300 || /[?¿]/.test(texto)) return null
    let resto = norm(texto)
    // Sólo el nombre de la unidad de ESTA operación puede acompañar a la orden: si nombra otra, queda como resto y no autoriza.
    const nombre = norm(unidad).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').trim()
    if (nombre) resto = resto.replace(new RegExp(`(?:\\b(?:la|el|the|die|das|a|o) )?\\b${nombre}(?![a-z0-9])`, 'g'), ' unidad0 ')
    resto = resto.replace(/\s+/g, ' ')
    const hallado = { orden: false, si: false }
    while ((resto = resto.replace(/^[\s,.;:!¡()\-–—*]+/, ''))) {
        let largo = 0, clase: 'orden' | 'si' | 'neutra' | null = null
        for (const c of ['orden', 'si', 'neutra'] as const) for (const re of RE[c]) { const x = re.exec(resto)?.[0]; if (x && x.length > largo) { largo = x.length; clase = c } }
        if (!clase) return null
        if (clase !== 'neutra') hallado[clase] = true
        resto = resto.slice(largo)
    }
    return hallado
}

export interface Operacion { unidad: string; checkIn: string; checkOut: string; personas: number; total: number }

const IDIOMAS_CONFIRMACION: Idioma[] = ['es', 'en', 'de', 'pt']
const LOCALES: Record<Idioma, string> = { es: 'es-CL', en: 'en-GB', de: 'de-DE', pt: 'pt-BR' }

/** Pregunta de confirmación fija. Contiene la operación completa: es la prueba de QUÉ se autorizó, sin guardar estado aparte. */
export function textoConfirmacion(idioma: Idioma, op: Operacion): string {
    const fecha = (ymd: string) => new Date(`${ymd}T00:00:00Z`).toLocaleDateString(LOCALES[idioma], { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    const [a, z] = [fecha(op.checkIn), fecha(op.checkOut)]
    const total = `$${Math.round(op.total).toLocaleString('es-CL')} CLP`
    const n = op.personas
    return {
        es: `Todavía no he creado ninguna reserva. Estos son los datos:\n${op.unidad}, del ${a} al ${z}, ${n} ${n === 1 ? 'persona' : 'personas'}. Total: ${total}.\n\n¿Confirmas la reserva? Responde «Sí, confirmo» para generar el enlace de pago. Si tienes otra consulta, escríbela.`,
        en: `I haven't created any reservation yet. These are the details:\n${op.unidad}, from ${a} to ${z}, ${n} ${n === 1 ? 'guest' : 'guests'}. Total: ${total}.\n\nDo you confirm the reservation? Reply "Yes, I confirm" to get the payment link. If you have another question, just ask.`,
        de: `Ich habe noch keine Reservierung angelegt. Das sind die Daten:\n${op.unidad}, vom ${a} bis ${z}, ${n} ${n === 1 ? 'Person' : 'Personen'}. Gesamt: ${total}.\n\nBestätigen Sie die Reservierung? Antworten Sie „Ja, ich bestätige“, um den Zahlungslink zu erhalten. Wenn Sie noch eine Frage haben, schreiben Sie mir.`,
        pt: `Ainda não criei nenhuma reserva. Estes são os dados:\n${op.unidad}, de ${a} a ${z}, ${n} ${n === 1 ? 'pessoa' : 'pessoas'}. Total: ${total}.\n\nConfirma a reserva? Responda «Sim, confirmo» para receber o link de pagamento. Se tiver outra dúvida, é só perguntar.`,
    }[idioma]
}

const INICIOS_CONFIRMACION = IDIOMAS_CONFIRMACION.map(i => textoConfirmacion(i, { unidad: '', checkIn: '2000-01-01', checkOut: '2000-01-02', personas: 1, total: 0 }).split('\n')[0])

export interface Contexto {
    /** mensajes del huésped aún sin responder */
    pendiente: string
    /** última respuesta del bot en esta sesión */
    ultimoAsistente: string
    /** lo que el huésped ya había dicho coincide con la operación (fechas, personas y unidad) */
    datosDichosCoinciden: boolean
    /** unidad, fechas, personas y total que se crearían */
    op: Operacion
}

export function autorizaReserva({ pendiente, ultimoAsistente, datosDichosCoinciden, op }: Contexto): boolean {
    const t = analizar(pendiente, op.unidad)
    if (!t || !(t.orden || t.si)) return false
    if (IDIOMAS_CONFIRMACION.some(i => ultimoAsistente.includes(textoConfirmacion(i, op)))) return true
    // Si hay una pregunta de confirmación pendiente por OTRA operación (otras fechas, grupo o total), la respuesta era a esa: se pregunta de nuevo.
    if (INICIOS_CONFIRMACION.some(inicio => ultimoAsistente.includes(inicio))) return false
    return t.orden && datosDichosCoinciden
}
