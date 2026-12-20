// Traduce tokens conocidos de `bed_config` (texto libre en español desde Supabase)
// a es/en/de/pt sin inventar tamaños (p. ej. "matrimonial" -> "double bed", nunca queen/king).
// Se usa una sola pasada (un único RegExp) para no re-traducir palabras ya reemplazadas
// (p. ej. evitar que "cama" reemplace dentro de "cama de casal" en portugués).
// Cualquier segmento no reconocido se conserva tal cual.

const TOKEN_RE = /\b(sof[aá]\s+cama|matrimonial(?:es)?|doble(?:s)?|camarote(?:s)?|litera(?:s)?|camas|individuales|cama|individual)\b/gi

function keyForMatch(match) {
    const m = match.toLowerCase().replace(/\s+/g, ' ')
    if (m === 'sofa cama' || m === 'sofá cama') return 'bedConfig.sofaBed'
    if (m.startsWith('matrimonial') || m.startsWith('doble')) return 'bedConfig.double'
    if (m.startsWith('camarote') || m.startsWith('litera')) return 'bedConfig.bunk'
    if (m === 'camas' || m === 'individuales') return 'bedConfig.single_other'
    if (m === 'cama' || m === 'individual') return 'bedConfig.single_one'
    return null
}

/**
 * Formatea `bed_config` en el idioma activo usando i18n.
 * En español devuelve el valor original sin modificaciones.
 */
export function formatBedConfig(raw, t, lang = 'es') {
    if (!raw || typeof raw !== 'string') return ''
    const trimmed = raw.trim()
    if (!trimmed || lang === 'es') return trimmed

    return trimmed
        .split(/\s*\+\s*/)
        .map(part => part.trim().replace(TOKEN_RE, match => {
            const key = keyForMatch(match)
            return key ? t(key) : match
        }))
        .join(' + ')
}
