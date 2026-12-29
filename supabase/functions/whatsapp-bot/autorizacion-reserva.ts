// AB-COM-007 (B007-01) — Propuesta de reserva firmada y su confirmación (módulo puro: sin Deno, sin red, sin base de datos).
//
// Nada que escriba el modelo autoriza una reserva. El servidor emite una PROPUESTA (unidad, fechas, huéspedes, total, moneda, nombre y hora)
// firmada para esa conversación. Sólo un «sí» a ese mensaje exacto, como última respuesta del bot y dentro de su vigencia, autoriza esa
// operación y ninguna otra. La propuesta viaja en el propio mensaje: no hay estado nuevo que guardar.
// Antes de ejecutar, el servidor relee disponibilidad y precio; si algo cambió, emite una propuesta nueva. La reserva se crea con un id derivado
// de la propuesta (idDeSolicitud): la clave primaria impide que una misma propuesta cree dos, sin tabla ni columna nueva.
import type { Idioma } from './alternativas.ts'

export interface Operacion {
    unidad: string // código
    nombreUnidad: string
    checkIn: string
    checkOut: string
    personas: number
    total: number
    nombre: string
}
export interface Propuesta extends Operacion { firma: string; emitida: number }

export const VIGENCIA_PROPUESTA_MS = 60 * 60 * 1000
const MONEDA = 'CLP'
const IDIOMAS: Idioma[] = ['es', 'en', 'de', 'pt']
const LOCALES: Record<Idioma, string> = { es: 'es-CL', en: 'en-GB', de: 'de-DE', pt: 'pt-BR' }
const ETIQUETA_NOMBRE: Record<Idioma, string> = { es: 'A nombre de', en: 'Guest name', de: 'Name', pt: 'Em nome de' }

export const nombreSeguro = (n: unknown) => String(n ?? '').replace(/[{}\r\n"\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)

async function firmar(clave: string, conversationId: string, op: Operacion, emitida: number): Promise<string> {
    const enc = new TextEncoder()
    const k = await crypto.subtle.importKey('raw', enc.encode(clave), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const datos = JSON.stringify([conversationId, op.unidad, op.checkIn, op.checkOut, op.personas, op.total, MONEDA, op.nombre, emitida])
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(datos)))
    return Array.from(mac.slice(0, 8), b => b.toString(16).padStart(2, '0')).join('')
}

const referencia = (p: Propuesta) => [p.unidad, p.checkIn.replace(/-/g, ''), p.checkOut.replace(/-/g, ''), p.personas, p.total, MONEDA, p.emitida.toString(36), p.firma].join('.')

function redactar(idioma: Idioma, p: Propuesta): string {
    const fecha = (ymd: string) => new Date(`${ymd}T00:00:00Z`).toLocaleDateString(LOCALES[idioma], { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    const [a, z] = [fecha(p.checkIn), fecha(p.checkOut)]
    const noches = Math.round((Date.parse(p.checkOut) - Date.parse(p.checkIn)) / 86400000)
    const clp = (n: number) => `$${Math.round(n).toLocaleString('es-CL')} ${MONEDA}`
    const quien = `${ETIQUETA_NOMBRE[idioma]}: ${p.nombre}`
    const min = VIGENCIA_PROPUESTA_MS / 60000
    const n = p.personas
    return {
        es: `Todavía no he creado ninguna reserva. Esta es la propuesta:\n${p.nombreUnidad}, del ${a} al ${z} (${noches} noches), ${n} ${n === 1 ? 'persona' : 'personas'}.\n${quien}\nTotal: ${clp(p.total)} (promedio ${clp(p.total / noches)} por noche).\n\n¿Confirmas esta reserva? Responde «Sí, confirmo» dentro de ${min} minutos para generar el enlace de pago. Si tienes otra consulta, escríbela.`,
        en: `I haven't created any reservation yet. This is the proposal:\n${p.nombreUnidad}, from ${a} to ${z} (${noches} nights), ${n} ${n === 1 ? 'guest' : 'guests'}.\n${quien}\nTotal: ${clp(p.total)} (average ${clp(p.total / noches)} per night).\n\nDo you confirm this reservation? Reply "Yes, I confirm" within ${min} minutes to get the payment link. If you have another question, just ask.`,
        de: `Ich habe noch keine Reservierung angelegt. Das ist der Vorschlag:\n${p.nombreUnidad}, vom ${a} bis ${z} (${noches} Nächte), ${n} ${n === 1 ? 'Person' : 'Personen'}.\n${quien}\nGesamt: ${clp(p.total)} (durchschnittlich ${clp(p.total / noches)} pro Nacht).\n\nBestätigen Sie diese Reservierung? Antworten Sie innerhalb von ${min} Minuten mit „Ja, ich bestätige“, um den Zahlungslink zu erhalten. Wenn Sie noch eine Frage haben, schreiben Sie mir.`,
        pt: `Ainda não criei nenhuma reserva. Esta é a proposta:\n${p.nombreUnidad}, de ${a} a ${z} (${noches} noites), ${n} ${n === 1 ? 'pessoa' : 'pessoas'}.\n${quien}\nTotal: ${clp(p.total)} (média de ${clp(p.total / noches)} por noite).\n\nConfirma esta reserva? Responda «Sim, confirmo» em até ${min} minutos para receber o link de pagamento. Se tiver outra dúvida, é só perguntar.`,
    }[idioma] + `\nRef. ${referencia(p)}`
}

export async function emitirPropuesta(idioma: Idioma, clave: string, conversationId: string, op: Operacion, ahora = Date.now()): Promise<string> {
    const emitida = Math.floor(ahora / 1000)
    const limpia = { ...op, nombre: nombreSeguro(op.nombre) }
    return redactar(idioma, { ...limpia, emitida, firma: await firmar(clave, conversationId, limpia, emitida) })
}

/** La propuesta pendiente, sólo si `mensaje` es íntegramente una propuesta de este servidor, para esta conversación y vigente. */
export async function leerPropuesta(mensaje: string, clave: string, conversationId: string, unidades: Array<{ code: string; name: string }>, ahora = Date.now()): Promise<Propuesta | null> {
    const m = /\nRef\. ([A-Za-z0-9_-]+)\.(\d{4})(\d{2})(\d{2})\.(\d{4})(\d{2})(\d{2})\.(\d{1,3})\.(\d{1,10})\.CLP\.([0-9a-z]+)\.([0-9a-f]{16})\s*$/.exec(mensaje)
    if (!m || !clave) return null
    const unidad = unidades.find(u => u.code === m[1])
    if (!unidad) return null
    for (const idioma of IDIOMAS) {
        const nombre = new RegExp(`\\n${ETIQUETA_NOMBRE[idioma]}: ([^\\n]*)\\n`).exec(mensaje)?.[1]
        if (nombre === undefined) continue
        const p: Propuesta = {
            unidad: unidad.code, nombreUnidad: unidad.name, checkIn: `${m[2]}-${m[3]}-${m[4]}`, checkOut: `${m[5]}-${m[6]}-${m[7]}`,
            personas: Number(m[8]), total: Number(m[9]), nombre, emitida: parseInt(m[10], 36), firma: m[11],
        }
        if (redactar(idioma, p) !== mensaje.trim()) continue
        const edad = ahora - p.emitida * 1000
        if (edad < -60_000 || edad > VIGENCIA_PROPUESTA_MS) return null
        return (await firmar(clave, conversationId, p, p.emitida)) === p.firma ? p : null
    }
    return null
}

/**
 * Id (uuid) de la única solicitud que puede crear esta propuesta. Es determinista: la consulta de consumo lo busca directamente y la clave
 * primaria de core_reservations rechaza un segundo insert aunque dos ejecuciones hayan pasado la consulta a la vez.
 */
export async function idDeSolicitud(conversationId: string, firma: string): Promise<string> {
    const datos = new TextEncoder().encode(JSON.stringify(['propuesta-de-reserva', conversationId, firma]))
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', datos)).slice(0, 16)
    h[6] = (h[6] & 0x0f) | 0x80 // versión 8 (RFC 9562: contenido propio)
    h[8] = (h[8] & 0x3f) | 0x80
    const x = Array.from(h, b => b.toString(16).padStart(2, '0')).join('')
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`
}

// ── La respuesta del huésped ─────────────────────────────────────────────────────
// Sólo se evalúa como respuesta a una propuesta pendiente. Validación positiva: el texto entero son afirmaciones y cortesías conocidas; una
// pregunta, una negación o cualquier palabra de más no confirma (se vuelve a proponer, nunca se reserva de más).
const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[’`´]/g, "'")
const AFIRMACIONES = [
    'si', 'sip', 'si,? (?:de acuerdo|claro)', 'de acuerdo', 'dale', 'adelante', 'correcto', '(?:confirmo|confirmamos)(?: (?:la )?reserva)?', 'reservala',
    'yes', 'yes,? (?:i|we) do', 'yep', 'yeah', 'go ahead', 'correct', '(?:i |we )?confirm(?: (?:it|the (?:reservation|booking)))?', 'book it',
    'ja', 'ich bestatige', 'wir bestatigen', 'sim', 'pode sim', 'isso', 'pode reservar',
]
const CORTESIAS = ['hola', 'hello', 'hi', 'hallo', 'ola', 'oi', 'por favor', 'please', 'bitte', 'gracias', 'muchas gracias', 'thanks', 'thank you', 'danke', 'vielen dank', 'obrigad[oa]', 'ok(?:ay)?', 'perfecto', 'perfect', 'perfekt', 'perfeito', 'genial', 'great', 'super', 'otimo', 'claro', 'sure', 'gerne']
const compilar = (l: string[]) => l.map(f => new RegExp(`^(?:${f})(?![a-z0-9'])`))
const SI = compilar(AFIRMACIONES), CORTES = compilar(CORTESIAS)

export function esAfirmacion(texto: string): boolean {
    if (!texto || texto.length > 200 || /[?¿]/.test(texto)) return false
    let resto = norm(texto).replace(/\s+/g, ' ')
    let afirma = false
    while ((resto = resto.replace(/^[\s,.;:!¡()\-–—*]+/, ''))) {
        let largo = 0, si = false
        for (const re of SI) { const x = re.exec(resto)?.[0]; if (x && x.length > largo) { largo = x.length; si = true } }
        for (const re of CORTES) { const x = re.exec(resto)?.[0]; if (x && x.length > largo) { largo = x.length; si = false } }
        if (!largo) return false
        afirma ||= si
        resto = resto.slice(largo)
    }
    return afirma
}
