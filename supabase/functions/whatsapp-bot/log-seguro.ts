// Lote 6.3: utilidades puras para que los logs de diagnóstico no lleven datos personales ni secretos.
// Los logs conservan lo técnico (código, etapa, duración, resultado, estado HTTP, reintentos, id de conversación).

/** Código numérico de error de Twilio (p. ej. 63016) si el cuerpo es JSON; nunca devuelve el cuerpo ni números de teléfono. */
export function codigoErrorTwilio(cuerpo: string): string {
    try {
        const c = JSON.parse(cuerpo)?.code
        return typeof c === 'number' || (typeof c === 'string' && /^\d{1,6}$/.test(c)) ? `twilio_code=${c}` : 'twilio_code=desconocido'
    } catch { return 'twilio_code=desconocido' }
}

/** Tipo de error de la API de Anthropic (p. ej. rate_limit_error) sin mensaje ni contenido del prompt. */
export function tipoErrorClaude(cuerpo: string): string {
    try {
        const t = JSON.parse(cuerpo)?.error?.type
        if (typeof t === 'string' && /^[a-z_]{1,60}$/.test(t)) return t
    } catch { /* cuerpo truncado: se intenta extraer solo el tipo */ }
    const m = /"error"\s*:\s*\{\s*"type"\s*:\s*"([a-z_]{1,60})"/.exec(cuerpo)
    return m ? m[1] : 'desconocido'
}

/** Resumen técnico de los bloques de una respuesta de Claude: tipos y largos, sin texto. */
export function resumenBloquesClaude(content: unknown, stopReason: string | null): string {
    if (!Array.isArray(content)) return 'bloques=0'
    const partes = content.map((b: any) => {
        const tipo = typeof b?.type === 'string' && /^[a-z_]{1,30}$/.test(b.type) ? b.type : 'otro'
        const largo = typeof b?.text === 'string' ? b.text.length : typeof b?.thinking === 'string' ? b.thinking.length : 0
        return `${tipo}:${largo}`
    })
    return `bloques=${partes.join(',')} stop_reason=${stopReason ?? 'null'}`
}

/** Mensaje de error acotado y sin saltos de línea, para logs de excepciones de red (no incluye cuerpos). */
export function errorTecnico(e: unknown): string {
    const nombre = (e as Error)?.name ?? 'Error'
    const msg = String((e as Error)?.message ?? e).replace(/\s+/g, ' ')
    // Quita teléfonos y tokens largos que pudieran venir dentro del mensaje.
    const limpio = msg.replace(/\+?\d[\d\s-]{7,}\d/g, '[tel]').replace(/[A-Za-z0-9_-]{32,}/g, '[token]')
    return `${nombre}: ${limpio.slice(0, 160)}`
}
