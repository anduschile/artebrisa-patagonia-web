// Lote 6.4C: lecturas COMPLETAS y verificadas de disponibilidad y tarifas del chatbot.
// Módulo sin red propia ni datos personales: recibe la consulta (constructor) y, opcionalmente, una señal de cancelación.
//
// Principio (el mismo de los Lotes 2 y 3, src/data/disponibilidad.js): una respuesta sin error HTTP NO prueba que contenga todos los
// registros (PostgREST recorta a `max_rows`, normalmente 1000). Se lee por páginas con orden estable (clave única), conteo exacto e
// identificadores únicos; si no se puede comprobar que se recibieron TODAS las filas, se lanza ErrorLectura y el llamador trata el
// resultado como NO VERIFICADO (nunca como «libre» ni como «sin tarifa especial»).

export const TAMANO_PAGINA = 500
const MAX_FILAS = 50_000 // tope de seguridad contra bucles

/** Lectura que no pudo confirmarse completa. `transitorio` decide si merece el único reintento; `vencida` = se agotó el plazo. */
export class ErrorLectura extends Error {
    transitorio: boolean
    vencida: boolean
    causa?: unknown
    constructor(mensaje: string, opts: { transitorio?: boolean; vencida?: boolean; causa?: unknown } = {}) {
        super(mensaje)
        this.name = 'ErrorLectura'
        this.transitorio = opts.transitorio === true
        this.vencida = opts.vencida === true
        this.causa = opts.causa
    }
}

/**
 * ¿Una lectura fallida merece UN reintento? Sólo las causas potencialmente transitorias: sin respuesta/red/timeout (excepción o
 * error sin código), HTTP 408/429/5xx y errores de conexión/recursos de Postgres (clases 08, 53, 57; 40 = deadlock/serialización) o
 * PGRST000-003. Datos o consultas inválidos, permisos y 4xx son permanentes: repetirlos no cambia nada.
 */
export function esErrorTransitorio(e: unknown): boolean {
    if (e instanceof ErrorLectura) return e.transitorio
    const err = e as { status?: unknown; code?: unknown } | null | undefined
    if (typeof err?.status === 'number' && err.status > 0) return err.status >= 500 || err.status === 408 || err.status === 429
    if (typeof err?.code === 'string' && err.code !== '') return /^(08|53|57|40)/.test(err.code) || /^PGRST00[0-3]$/.test(err.code)
    return true
}

export type OpcionesLectura = {
    /** Señal de cancelación: se pasa a cada consulta (`abortSignal` del cliente) y se revisa entre páginas. */
    signal?: AbortSignal
    tamanoPagina?: number
    /** Columna única y estable usada para ordenar y detectar repetidos (por defecto `id`; debe estar en el select). */
    clave?: string
}

/**
 * Lee todas las páginas de una consulta reconstruible (`crearConsulta` devuelve un builder NUEVO con select(..., { count: 'exact' })).
 * Garantías: orden estable por la clave, conteo exacto consistente entre páginas, claves únicas, filas recibidas === total.
 * Cualquier otra cosa lanza ErrorLectura.
 */
export async function leerPaginasCompletas<T extends Record<string, unknown>>(
    crearConsulta: () => any,
    opts: OpcionesLectura = {},
): Promise<T[]> {
    const tamano = opts.tamanoPagina ?? TAMANO_PAGINA
    const clave = opts.clave ?? 'id'
    const filas: T[] = []
    const vistos = new Set<unknown>()
    let desde = 0
    let total: number | null = null
    for (;;) {
        if (opts.signal?.aborted) throw new ErrorLectura('lectura_vencida', { transitorio: true, vencida: true })
        let q = crearConsulta().order(clave, { ascending: true }).range(desde, desde + tamano - 1)
        if (opts.signal && typeof q.abortSignal === 'function') q = q.abortSignal(opts.signal)
        const { data, error, count } = await q
        if (opts.signal?.aborted) throw new ErrorLectura('lectura_vencida', { transitorio: true, vencida: true })
        if (error) throw new ErrorLectura('error_consulta', { transitorio: esErrorTransitorio(error), causa: error })
        if (!Array.isArray(data)) throw new ErrorLectura('respuesta_invalida')
        if (!Number.isSafeInteger(count) || (count as number) < 0) throw new ErrorLectura('sin_total_exacto')
        if (total !== null && count !== total) throw new ErrorLectura('total_cambio', { transitorio: true })
        total = count as number
        for (const fila of data as T[]) {
            const k = fila?.[clave]
            if (k === undefined || k === null || vistos.has(k)) throw new ErrorLectura('pagina_invalida_o_repetida', { transitorio: true })
            vistos.add(k)
            filas.push(fila)
        }
        if (filas.length > total) throw new ErrorLectura('respuesta_inconsistente_con_el_total')
        if (filas.length === total) return filas
        // El servidor puede entregar menos filas que las pedidas (límite de filas): se continúa desde lo recibido.
        if (data.length === 0) throw new ErrorLectura('lectura_incompleta', { transitorio: true })
        desde += data.length
        if (desde > MAX_FILAS) throw new ErrorLectura('demasiadas_filas')
    }
}

/**
 * Ejecuta `leer` con un plazo REAL: al vencer, aborta la señal (cancelando la consulta en el cliente y las páginas siguientes) y
 * devuelve `alVencer()`. Promise.race sólo sirve para no esperar la respuesta; la cancelación efectiva es `AbortController` +
 * `abortSignal` de cada consulta. Una respuesta tardía se descarta: el resultado ya es «no verificado».
 */
export async function conPlazo<R>(
    plazoMs: number,
    leer: (signal: AbortSignal) => Promise<R>,
    alVencer: () => R,
    setTimer: (f: () => void, ms: number) => unknown = (f, ms) => setTimeout(f, ms),
    clearTimer: (t: unknown) => void = (t) => clearTimeout(t as number),
): Promise<R> {
    const ac = new AbortController()
    let timer: unknown
    const limite = new Promise<R>(resolve => {
        timer = setTimer(() => { ac.abort(); resolve(alVencer()) }, plazoMs)
    })
    const lectura = leer(ac.signal)
    lectura.catch(() => {}) // una respuesta tardía que falle no debe quedar como rechazo sin manejar
    try {
        return await Promise.race([lectura, limite])
    } finally {
        clearTimer(timer)
    }
}
