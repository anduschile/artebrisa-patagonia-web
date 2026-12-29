// Traduce tokens conocidos de `bed_config` (texto libre en español desde Supabase)
// a es/en/de/pt sin inventar tamaños ni dimensiones (p. ej. "matrimonial" -> "double bed",
// "cama king" -> "king bed"). Se usa una sola pasada (un único RegExp) con frases
// compuestas antes que tokens simples para evitar duplicaciones como
// "cama matrimonial" -> "single bed double bed" o "camas individuales" -> "single beds single beds".
// Cualquier segmento no reconocido se conserva tal cual.

const TOKEN_RE = /\b(sof[aá]\s+cama|camas\s+de\s+plaza\s+y\s+media|cama\s+de\s+plaza\s+y\s+media|camas?\s+king|camas?\s+matrimonial(?:es)?|camas?\s+dobles?|camas\s+individuales|cama\s+individual|matrimonial(?:es)?|doble(?:s)?|camarote(?:s)?|litera(?:s)?|camas|individuales|cama|individual|dormitorios|dormitorio|altillo|con)\b/gi

function keyForMatch(match) {
    const m = match.toLowerCase().replace(/\s+/g, ' ')
    if (m === 'sofa cama' || m === 'sofá cama') return 'bedConfig.sofaBed'
    if (m === 'camas de plaza y media') return 'bedConfig.semiDouble_other'
    if (m === 'cama de plaza y media') return 'bedConfig.semiDouble_one'
    if (m === 'cama king' || m === 'camas king') return 'bedConfig.king'
    if (m.includes('matrimonial') || m.includes('doble')) return 'bedConfig.double'
    if (m.startsWith('camarote') || m.startsWith('litera')) return 'bedConfig.bunk'
    if (m === 'camas individuales' || m === 'camas' || m === 'individuales') return 'bedConfig.single_other'
    if (m === 'cama individual' || m === 'cama' || m === 'individual') return 'bedConfig.single_one'
    if (m === 'dormitorios') return 'bedConfig.bedrooms'
    if (m === 'dormitorio') return 'bedConfig.bedroom'
    if (m === 'altillo') return 'bedConfig.loft'
    if (m === 'con') return 'bedConfig.with'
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
