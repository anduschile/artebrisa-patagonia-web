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

const NOMBRES_ERROR_PERMITIDOS = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'EvalError', 'AbortError', 'TimeoutError', 'NetworkError', 'ClaudeApiError', 'DOMException'])

/**
 * Descripción de una excepción SOLO con campos controlados (lista permitida): tipo, código corto (p. ej. SQLSTATE 23505 / PGRST116)
 * y estado HTTP. NUNCA incluye `message`, `details`, `hint` ni la traza: pueden traer correos, teléfonos, URLs con tokens o
 * fragmentos del JSON que se estaba procesando (p. ej. el mensaje de `JSON.parse` cita el texto recibido).
 */
export function errorSeguro(e: unknown): string {
    const o: Record<string, unknown> = e !== null && typeof e === 'object' ? (e as Record<string, unknown>) : {}
    const partes = [`tipo=${typeof o.name === 'string' && NOMBRES_ERROR_PERMITIDOS.has(o.name) ? o.name : 'Error'}`]
    const code = o.code
    if (typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 999999) partes.push(`code=${code}`)
    else if (typeof code === 'string' && /^[A-Za-z0-9_]{1,12}$/.test(code)) partes.push(`code=${code}`)
    const status = o.status
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) partes.push(`http=${status}`)
    return partes.join(' ')
}

/** Compatibilidad: ya no devuelve texto libre de la excepción (ver `errorSeguro`). */
export function errorTecnico(e: unknown): string {
    return errorSeguro(e)
}

const MOTIVOS_PERMITIDOS = new Set([
    'presupuesto_agotado', 'respuesta_invalida', 'respuesta_vacia', 'fallo_real_promesa_repetida', 'turno_obsoleto',
    'unidad_no_encontrada', 'formato_check_in_invalido', 'formato_check_out_invalido', 'personas_invalido', 'fechas_invalidas_orden',
    'check_in_en_pasado', 'check_in_fecha_muy_lejana', 'capacidad_insuficiente', 'error_verificando_disponibilidad', 'no_disponible',
    'error_buscando_guest', 'error_creando_guest', 'error_creando_reserva', 'error_config', 'reserva_no_encontrada', 'error_pago', 'error_desconocido',
])

/** Motivo de fallo para logs: un código interno conocido o, si no lo es, la descripción controlada de `errorSeguro`. */
export function motivoSeguro(e: unknown): string {
    const m = typeof e === 'string' ? e : (e as Error | null)?.message
    if (typeof m === 'string' && MOTIVOS_PERMITIDOS.has(m)) return m
    if ((e as Error | null)?.name === 'AbortError') return 'timeout'
    return errorSeguro(e)
}

/** Código de unidad proveniente del modelo: solo se registra si es una unidad conocida del catálogo; si no, un valor fijo. */
export function unidadSegura(code: unknown, conocidas: readonly string[]): string {
    return typeof code === 'string' && conocidas.includes(code) ? code : '[unidad_desconocida]'
}

/** Lista de códigos de unidad del modelo: los conocidos tal cual y el conteo de los desconocidos. */
export function unidadesSeguras(codes: unknown, conocidas: readonly string[]): string {
    if (!Array.isArray(codes)) return '[sin_lista]'
    const ok = codes.filter((c): c is string => typeof c === 'string' && conocidas.includes(c))
    const desconocidas = codes.length - ok.length
    return `${ok.join(',')}${desconocidas > 0 ? `${ok.length ? ',' : ''}[desconocidas=${desconocidas}]` : ''}` || '[vacia]'
}

/** Fecha proveniente del modelo: solo si tiene exactamente el formato AAAA-MM-DD; si no, un valor fijo. */
export function fechaSegura(f: unknown): string {
    return typeof f === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f) ? f : '[fecha_invalida]'
}

const MARCADORES_CONOCIDOS = new Set(['COTIZAR', 'LISTAR_PRECIOS', 'ENVIAR_FOTOS', 'VERIFICAR_DISPONIBILIDAD', 'RESERVA_LISTA', 'DERIVAR'])

/** Nombre de marcador (##X##) solo si es uno de los conocidos; el modelo podría haber escrito cualquier cosa entre almohadillas. */
export function marcadorSeguro(m: string): string {
    const n = m.replace(/^##|##$/g, '')
    return MARCADORES_CONOCIDOS.has(n) ? `##${n}##` : '##[desconocido]##'
}
