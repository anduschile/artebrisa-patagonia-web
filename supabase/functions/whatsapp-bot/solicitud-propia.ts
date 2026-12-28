// AB-COM-006 (etapa A) — Reconocimiento de la solicitud vigente del propio huésped (módulo puro: sin Deno, sin red, sin base de datos).
//
// Problema: una solicitud web retiene la unidad 4 h; si su titular escribe por WhatsApp, el bot le decía «sin disponibilidad» por su propia
// retención. Aquí se decide qué comunicar cuando la ocupación viene de una solicitud del mismo huésped.
//
// Reglas de seguridad:
//  · Titular = número de WhatsApp (autenticado por la firma de Twilio) IGUAL, completo, al teléfono de la solicitud. Sólo se ignora el formato.
//    Nunca se usan los últimos dígitos, el nombre, el correo ni el ID de la solicitud: un identificador no prueba titularidad.
//  · Los detalles se revelan sólo si, además, el HUÉSPED escribió la unidad y las fechas exactas. Lo que ponga el modelo en un marcador no cuenta.
//  · Sólo lectura: no crea, extiende, reactiva ni modifica solicitudes, y no genera enlaces de pago.
import type { Idioma } from './alternativas.ts'
import { rangoLoc } from './alternativas.ts'

/** `type` y no `interface`: leerPaginasCompletas exige un tipo asignable a Record<string, unknown>. */
export type SolicitudVigente = {
    id: string
    unit_id: string
    guest_id: string | null
    check_in: string
    check_out: string
    adults: number | null
    children: number | null
    quoted_total: number | string | null
    payment_status: string | null
    payment_url?: string | null
    created_at: string
    notes: string | null
    /** además hay otra ocupación, de un tercero, que se cruza con sus fechas */
    ocupacion_ajena?: boolean
}

const digitos = (s: unknown) => String(s ?? '').replace(/\D/g, '')

/** Mismo número COMPLETO (con código de país), sin importar espacios, guiones ni «+». Un número incompleto nunca coincide. */
export function mismoTelefono(a: unknown, b: unknown): boolean {
    const x = digitos(a), y = digitos(b)
    return x.length >= 10 && x === y
}

const seCruzan = (aIn: string, aOut: string, bIn: string, bOut: string) => aIn < bOut && aOut > bIn

export type Decision =
    | { tipo: 'ninguna' }
    /** hay una solicitud propia en esas fechas, pero el huésped no ha dicho unidad y fechas exactas: se piden, sin revelar nada */
    | { tipo: 'pedir_datos' }
    /** titular verificado + unidad y fechas dichas por el huésped: se informa y se deriva */
    | { tipo: 'informar'; solicitud: SolicitudVigente }
    /** necesita criterio humano: se deriva sin revelar detalles */
    | { tipo: 'revisar'; motivo: 'fechas_distintas' | 'personas_distintas' | 'duplicadas' | 'pago_en_curso' | 'ocupacion_ajena'; solicitudes: SolicitudVigente[] }

export interface EntradaDecision {
    /** solicitudes VIGENTES cuyo teléfono ya se comprobó con mismoTelefono */
    propias: SolicitudVigente[]
    checkIn: string
    checkOut: string
    /** unidad consultada; null = consulta general */
    unitId: string | null
    /** datos que el HUÉSPED escribió (ficha de continuidad), nunca los del marcador del modelo */
    dicho: { unitId?: string; checkIn?: string; checkOut?: string; personas?: number | null }
}

export function decidirSolicitudPropia(e: EntradaDecision): Decision {
    const cruzan = e.propias.filter(s => (e.unitId === null || s.unit_id === e.unitId) && seCruzan(s.check_in, s.check_out, e.checkIn, e.checkOut))
    if (cruzan.length === 0) return { tipo: 'ninguna' }
    // Sin datos del huésped no se sugiere que las fechas son recuperables si además las ocupa un tercero.
    const sinIdentificar: Decision = cruzan.some(s => !s.ocupacion_ajena) ? { tipo: 'pedir_datos' } : { tipo: 'ninguna' }
    if (!e.dicho.unitId) return sinIdentificar
    const enUnidad = cruzan.filter(s => s.unit_id === e.dicho.unitId)
    if (enUnidad.length === 0) return { tipo: 'ninguna' } // habla de otra unidad: la respuesta habitual es la correcta
    if (!e.dicho.checkIn || !e.dicho.checkOut) return sinIdentificar
    const exactas = enUnidad.filter(s => s.check_in === e.dicho.checkIn && s.check_out === e.dicho.checkOut)
    if (exactas.length === 0) return { tipo: 'revisar', motivo: 'fechas_distintas', solicitudes: enUnidad }
    if (exactas.length > 1) return { tipo: 'revisar', motivo: 'duplicadas', solicitudes: exactas }
    const s = exactas[0]
    if (s.ocupacion_ajena) return { tipo: 'revisar', motivo: 'ocupacion_ajena', solicitudes: [s] }
    if ((s.payment_status ?? 'none') !== 'none') return { tipo: 'revisar', motivo: 'pago_en_curso', solicitudes: [s] }
    const personas = e.dicho.personas
    if (typeof personas === 'number' && personas !== Number(s.adults ?? 0) + Number(s.children ?? 0)) return { tipo: 'revisar', motivo: 'personas_distintas', solicitudes: [s] }
    return { tipo: 'informar', solicitud: s }
}

// ── Textos (es, en, de, pt) ────────────────────────────────────────────────

const CLP = (n: number) => '$' + String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')

/** Sin datos de la solicitud: sólo pide los que permiten reconocerla. */
export function textoPedirDatos(i: Idioma): string {
    return {
        es: 'Hay una solicitud reciente en proceso que retiene temporalmente un alojamiento en esas fechas. Si enviaste una desde nuestro sitio web, dime qué alojamiento elegiste y las fechas exactas que pediste, y la reviso 🙂',
        en: 'A recent request in progress is temporarily holding one of our units for those dates. If you sent one from our website, tell me which unit you chose and the exact dates you requested, and I will look into it 🙂',
        de: 'Eine aktuelle Anfrage in Bearbeitung hält eine unserer Unterkünfte für diese Daten vorübergehend zurück. Falls Sie eine über unsere Website gesendet haben, nennen Sie mir bitte die gewählte Unterkunft und die genauen Daten, dann sehe ich nach 🙂',
        pt: 'Há uma solicitação recente em andamento que retém temporariamente uma das nossas unidades nessas datas. Se você enviou uma pelo nosso site, diga-me qual unidade escolheu e as datas exatas que pediu, e eu verifico 🙂',
    }[i]
}

/** Detalles de la solicitud ya reconocida. `total` null = tarifa no comprobada: no se menciona importe. */
export function textoInformar(i: Idioma, d: { unidad: string; checkIn: string; checkOut: string; hasta: string; total: number | null }): string {
    const r = rangoLoc(d.checkIn, d.checkOut, i)
    const t = d.total !== null ? ` (${{ es: 'total', en: 'total', de: 'Gesamtpreis', pt: 'total' }[i]}: ${CLP(d.total)} CLP)` : ''
    return {
        es: `Encontré tu solicitud: ${d.unidad}, ${r}${t}. Las fechas están retenidas para ti hasta las ${d.hasta} (hora de Puerto Natales) y el pago sigue pendiente. Le avisé al equipo de Arte Brisa para que te escriba por aquí y la completen juntos. No necesitas enviar otra solicitud 😊`,
        en: `I found your request: ${d.unidad}, ${r}${t}. The dates are held for you until ${d.hasta} (Puerto Natales time) and payment is still pending. I have let the Arte Brisa team know so they can write to you here and complete it with you. There is no need to send another request 😊`,
        de: `Ich habe Ihre Anfrage gefunden: ${d.unidad}, ${r}${t}. Die Daten sind bis ${d.hasta} Uhr (Ortszeit Puerto Natales) für Sie zurückgehalten, die Zahlung steht noch aus. Ich habe das Arte-Brisa-Team informiert, damit es Ihnen hier schreibt und die Anfrage mit Ihnen abschließt. Sie müssen keine weitere Anfrage senden 😊`,
        pt: `Encontrei a sua solicitação: ${d.unidad}, ${r}${t}. As datas estão retidas para você até as ${d.hasta} (horário de Puerto Natales) e o pagamento continua pendente. Avisei a equipe da Arte Brisa para que escreva por aqui e a conclua com você. Não é preciso enviar outra solicitação 😊`,
    }[i]
}

/** Derivación sin revelar detalles (otras fechas u otro grupo, duplicadas o pago en curso). */
export function textoRevisar(i: Idioma): string {
    return {
        es: 'Hay una solicitud reciente relacionada con lo que me pides y prefiero que la revise una persona para no darte un dato equivocado. Ya le avisé al equipo de Arte Brisa, que te escribirá por aquí. Mientras tanto, no necesitas enviar otra solicitud 😊',
        en: 'There is a recent request related to what you are asking, and I would rather have a person review it than give you wrong information. I have let the Arte Brisa team know and they will write to you here. In the meantime, there is no need to send another request 😊',
        de: 'Zu Ihrer Frage gibt es eine aktuelle Anfrage. Damit Sie keine falsche Auskunft erhalten, soll sie eine Person prüfen. Ich habe das Arte-Brisa-Team informiert; es wird Ihnen hier schreiben. Bitte senden Sie inzwischen keine weitere Anfrage 😊',
        pt: 'Há uma solicitação recente relacionada com o que você pede e prefiro que uma pessoa a revise para não lhe dar uma informação errada. Já avisei a equipe da Arte Brisa, que vai escrever por aqui. Enquanto isso, não é preciso enviar outra solicitação 😊',
    }[i]
}

const MOTIVO_REVISAR = {
    fechas_distintas: 'pide fechas distintas a las de su solicitud',
    personas_distintas: 'indica un número de personas distinto al de su solicitud',
    duplicadas: 'tiene solicitudes duplicadas',
    ocupacion_ajena: 'tiene una solicitud, pero la unidad figura además ocupada por otra reserva o bloqueo en esas fechas (posible solapamiento)',
    pago_en_curso: 'tiene una solicitud con un pago registrado o en curso: revisarlo antes de cobrar',
} as const

/** Contexto comercial para Karina (interno: nunca se envía al huésped ni a los logs). */
export function detalleParaKarina(
    d: Extract<Decision, { tipo: 'informar' | 'revisar' }>,
    x: { unidad: (id: string) => string; hasta: (s: SolicitudVigente) => string; tarifaVigente?: number | null },
): string {
    const lista = d.tipo === 'informar' ? [d.solicitud] : d.solicitudes
    const una = (s: SolicitudVigente) => {
        const total = Number(s.quoted_total)
        return `${x.unidad(s.unit_id)}, ${s.check_in} a ${s.check_out}, ${s.adults ?? '?'} adultos + ${s.children ?? 0} niños, ${total > 0 ? CLP(total) : 'sin total'}, retenida hasta ${x.hasta(s)}${s.payment_url ? ', ya tiene enlace de pago' : ''}`
    }
    const cabeza = d.tipo === 'informar' ? 'El huésped tiene una solicitud vigente' : `El huésped ${MOTIVO_REVISAR[d.motivo]}`
    const tarifa = d.tipo === 'informar' && x.tarifaVigente === null ? '. OJO: el total no coincide con la tarifa actual o no se pudo comprobar' : ''
    return `${cabeza}: ${lista.slice(0, 2).map(una).join(' / ')}${lista.length > 2 ? ` y ${lista.length - 2} más` : ''}${tarifa}`
}
