// AB-COM-008 — Contacto directo con Karina en las derivaciones a una persona (módulo puro: sin Deno, sin red, sin base de datos).
//
// Cuando el bot deriva la conversación, el huésped recibe además el WhatsApp de Karina para escribirle si necesita una respuesta más rápida.
// El número sale EXCLUSIVAMENTE del secreto KARINA_CONTACTO_PASAJEROS, sin valor por defecto: configurarlo es la autorización para entregarlo.
// Es distinto de KARINA_WHATSAPP_PHONE (destino interno de las notificaciones), que no cambia. Sin el secreto, los mensajes quedan como antes.
import type { Idioma } from './alternativas.ts'

/** Límite de un mensaje de WhatsApp en Twilio. */
export const LIMITE_WHATSAPP = 1600

/**
 * Número en dígitos (con código de país, como lo pide wa.me), o null si no está configurado o no es utilizable.
 * Nunca se entrega el número del propio bot (error que ya ocurrió con el número de notificaciones).
 */
export function numeroContactoPasajeros(valor: string | undefined, numeroBot = ''): string | null {
    const v = (valor ?? '').trim()
    if (!/^\+?[\d\s().-]+$/.test(v)) return null
    const digitos = v.replace(/\D/g, '')
    if (digitos.length < 10 || digitos.length > 15 || digitos.startsWith('0')) return null
    return digitos === numeroBot.replace(/\D/g, '') ? null : digitos
}

// El detector común empata «Olá… por favor» con español: estas palabras no existen en español.
const PORTUGUES = /(?<!\p{L})(?:olá|não|você|vocês|obrigad[oa]|tenho|minha|preciso de)(?!\p{L})/iu
export const esPortuguesInequivoco = (texto: string) => PORTUGUES.test(texto)

export const enlaceWhatsapp = (digitos: string) => `https://wa.me/${digitos}`

export function bloqueContacto(idioma: Idioma, digitos: string, numeroVisible: string): string {
    const texto = {
        es: '✅ Tu consulta fue derivada a Karina, encargada de reservas.\nSi necesitas una respuesta más rápida, escríbele directamente por WhatsApp:',
        en: '✅ Your enquiry has been passed on to Karina, who is in charge of reservations.\nIf you need a faster reply, you can message her directly on WhatsApp:',
        de: '✅ Ihre Anfrage wurde an Karina weitergeleitet, die für die Reservierungen zuständig ist.\nWenn Sie schneller eine Antwort brauchen, schreiben Sie ihr direkt per WhatsApp:',
        pt: '✅ Sua consulta foi encaminhada para Karina, responsável pelas reservas.\nSe precisar de uma resposta mais rápida, fale diretamente com ela pelo WhatsApp:',
    }
    return `${texto[idioma]}\n${numeroVisible}\n${enlaceWhatsapp(digitos)}`
}

/** Aviso por falla técnica en otros idiomas (el español sigue siendo el texto fijo histórico del bot). */
export const AVISO_FALLA_TECNICA: Record<Exclude<Idioma, 'es'>, string> = {
    en: 'Thank you for writing to us. We had a technical issue, and the Arte Brisa team will review your message and answer you directly.',
    de: 'Danke für Ihre Nachricht. Es ist ein technisches Problem aufgetreten; das Arte-Brisa-Team prüft Ihre Nachricht und antwortet Ihnen persönlich.',
    pt: 'Obrigado por nos escrever. Tivemos um problema técnico, e a equipe da Arte Brisa vai revisar sua mensagem e responder diretamente.',
}
