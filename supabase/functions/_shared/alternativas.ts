// Alternativas de alojamiento (Lote 5): lógica PURA y común al sitio web y al chatbot.
// Sin red, sin base de datos, sin zonas horarias y sin imports (válido en Deno, Vite y Node): la
// disponibilidad y el precio los aportan funciones inyectadas, que cada canal construye con sus
// lectores verificados (Lotes 2 y 3). Este módulo NUNCA inventa disponibilidad ni precios: solo
// ordena y filtra lo que esas funciones confirman.
//
// Criterios comerciales:
//  1. Otras unidades libres para las fechas originales (con o sin una unidad concreta consultada; la unidad consultada
//     se excluye de esta etapa), respetando la capacidad total solicitada. Se prefieren a cualquier cambio de fechas.
//  2. Si no hay, fechas cercanas (±5 días): misma cantidad de noches y de huéspedes, nunca pasadas.
//  3. Máximo 3, ordenadas por menor desplazamiento de fechas, menor precio total y capacidad más ajustada.
//  4. Una alternativa sin precio verificado se descarta (no se muestra «consultar»: no se puede confirmar).
//  5. Jamás se combinan unidades ni se garantizan dormitorios: cada alternativa es UNA unidad.

export const VENTANA_DIAS = 5
export const MAX_ALTERNATIVAS = 3
const MAX_NOCHES = 60
const ISO = /^\d{4}-\d{2}-\d{2}$/

export type UnidadAlternativa = {
    id: string
    code: string
    capacity_total: number | null | undefined
}

export type Estancia = { total: number, nights: number }

export type Alternativa = {
    tipo: 'otra_unidad' | 'otras_fechas'
    unitId: string
    code: string
    checkIn: string
    checkOut: string
    nights: number
    /** Días de desplazamiento respecto de la entrada original (negativo = antes). 0 = mismas fechas. */
    desplazamiento: number
    total: number
    promedio: number
    capacidad: number
    /** capacidad − huéspedes (menor = más ajustada). */
    holgura: number
}

export type ResultadoAlternativas = {
    estado: 'ok' | 'sin_alternativas' | 'capacidad' | 'entrada_invalida'
    etapa: 'otras_unidades' | 'fechas_cercanas' | null
    alternativas: Alternativa[]
    /** Candidatas libres que se descartaron por no tener precio verificable. */
    descartadasSinPrecio: number
}

export type ParametrosAlternativas = {
    units: UnidadAlternativa[]
    guests: number
    checkIn: string
    checkOut: string
    /** Fecha comercial de hoy 'YYYY-MM-DD' (zona del establecimiento). Ninguna alternativa empieza antes. */
    hoy: string
    /** Unidad consultada (ficha / chatbot): se buscan primero otras unidades en las mismas fechas. null = búsqueda general. */
    unidadSolicitadaId?: string | null
    /** true solo si la unidad/fechas están CONFIRMADAS libres según el lector de disponibilidad. */
    libre: (unit: UnidadAlternativa, checkIn: string, checkOut: string) => boolean
    /** Total verificado de la estadía, o null si no se puede cotizar con datos confiables. */
    cotizar: (unit: UnidadAlternativa, checkIn: string, checkOut: string) => Estancia | null
    max?: number
    ventana?: number
}

function utc(iso: string): number {
    if (!ISO.test(iso)) return NaN
    const [y, m, d] = iso.split('-').map(Number)
    const t = Date.UTC(y, m - 1, d)
    const f = new Date(t)
    return f.getUTCFullYear() === y && f.getUTCMonth() === m - 1 && f.getUTCDate() === d ? t : NaN
}

/** Suma días a una fecha de calendario 'YYYY-MM-DD' (aritmética UTC sobre la propia fecha). */
export function sumarDiasIso(iso: string, dias: number): string {
    return new Date(utc(iso) + dias * 86400000).toISOString().slice(0, 10)
}

export function nochesEntre(checkIn: string, checkOut: string): number {
    const a = utc(checkIn), b = utc(checkOut)
    if (Number.isNaN(a) || Number.isNaN(b) || b <= a) return 0
    const n = Math.round((b - a) / 86400000)
    return n > MAX_NOCHES ? 0 : n
}

function capacidad(u: UnidadAlternativa): number | null {
    const c = u.capacity_total
    return typeof c === 'number' && Number.isInteger(c) && c > 0 ? c : null
}

/** Ventana efectiva: la lectura de tarifas admite 60 noches, así que una estadía larga reduce el margen. */
export function ventanaEfectiva(noches: number, ventana = VENTANA_DIAS): number {
    return Math.max(0, Math.min(ventana, Math.floor((MAX_NOCHES - noches) / 2)))
}

/**
 * Rangos de fechas candidatos (desplazamiento ≠ 0) con la misma cantidad de noches, ordenados por |desplazamiento|
 * y, a igual distancia, primero la fecha anterior. Se excluyen los que empiezan antes de `hoy`.
 */
export function rangosCercanos(checkIn: string, checkOut: string, hoy: string, ventana = VENTANA_DIAS): Array<{ desplazamiento: number, checkIn: string, checkOut: string }> {
    const noches = nochesEntre(checkIn, checkOut)
    if (noches === 0 || Number.isNaN(utc(hoy))) return []
    const out: Array<{ desplazamiento: number, checkIn: string, checkOut: string }> = []
    const v = ventanaEfectiva(noches, ventana)
    for (let d = 1; d <= v; d++) {
        for (const desp of [-d, d]) {
            const ci = sumarDiasIso(checkIn, desp)
            if (ci < hoy) continue // jamás se ofrece una fecha pasada
            out.push({ desplazamiento: desp, checkIn: ci, checkOut: sumarDiasIso(checkOut, desp) })
        }
    }
    return out
}

/** Rangos cuya disponibilidad hay que leer: las fechas originales y todas las cercanas válidas. */
export function rangosAConsultar(checkIn: string, checkOut: string, hoy: string, ventana = VENTANA_DIAS): Array<{ checkIn: string, checkOut: string }> {
    if (nochesEntre(checkIn, checkOut) === 0) return []
    return [{ checkIn, checkOut }, ...rangosCercanos(checkIn, checkOut, hoy, ventana).map(r => ({ checkIn: r.checkIn, checkOut: r.checkOut }))]
}

/** Orden comercial: menor desplazamiento, menor precio total, capacidad más ajustada; luego determinista. */
export function compararAlternativas(a: Alternativa, b: Alternativa): number {
    return Math.abs(a.desplazamiento) - Math.abs(b.desplazamiento)
        || a.total - b.total
        || a.holgura - b.holgura
        || a.desplazamiento - b.desplazamiento
        || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
}

function construir(tipo: Alternativa['tipo'], u: UnidadAlternativa, cap: number, guests: number, ci: string, co: string, desp: number, q: Estancia): Alternativa {
    return {
        tipo, unitId: u.id, code: u.code, checkIn: ci, checkOut: co, nights: q.nights, desplazamiento: desp,
        total: q.total, promedio: Math.round(q.total / q.nights), capacidad: cap, holgura: cap - guests,
    }
}

const estancia = (q: Estancia | null, noches: number): Estancia | null =>
    q && Number.isFinite(q.total) && q.total > 0 && q.nights === noches ? q : null

/** Selecciona y ordena las alternativas a partir de la disponibilidad y los precios que aportan los lectores verificados. */
export function buscarAlternativas(p: ParametrosAlternativas): ResultadoAlternativas {
    const max = p.max ?? MAX_ALTERNATIVAS
    const vacio = (estado: ResultadoAlternativas['estado']): ResultadoAlternativas => ({ estado, etapa: null, alternativas: [], descartadasSinPrecio: 0 })
    const noches = nochesEntre(p.checkIn, p.checkOut)
    if (noches === 0 || !Number.isInteger(p.guests) || p.guests < 1 || Number.isNaN(utc(p.hoy)) || p.checkIn < p.hoy) return vacio('entrada_invalida') // fechas originales pasadas o inválidas: no se ofrece nada

    // Solo unidades con capacidad conocida y suficiente para TODO el grupo: nunca se reparte entre unidades.
    const aptas = p.units
        .map(u => ({ u, cap: capacidad(u) }))
        .filter((x): x is { u: UnidadAlternativa, cap: number } => x.cap !== null && x.cap >= p.guests)
    if (aptas.length === 0) return vacio('capacidad')

    let descartadas = 0
    const evaluar = (tipo: Alternativa['tipo'], x: { u: UnidadAlternativa, cap: number }, ci: string, co: string, desp: number): Alternativa | null => {
        if (!p.libre(x.u, ci, co)) return null
        const q = estancia(p.cotizar(x.u, ci, co), noches)
        if (!q) { descartadas++; return null }
        return construir(tipo, x.u, x.cap, p.guests, ci, co, desp, q)
    }

    // Etapa 1: unidades aptas libres en las MISMAS fechas (aunque no haya una unidad consultada concreta: p. ej. cuando las unidades
    // consultadas están ocupadas pero otras sirven). Solo se excluye la unidad consultada, si la hay. Tiene prioridad sobre cambiar fechas.
    const otras = aptas
        .filter(x => !p.unidadSolicitadaId || x.u.id !== p.unidadSolicitadaId)
        .map(x => evaluar('otra_unidad', x, p.checkIn, p.checkOut, 0))
        .filter((a): a is Alternativa => a !== null)
        .sort(compararAlternativas)
    if (otras.length > 0) return { estado: 'ok', etapa: 'otras_unidades', alternativas: otras.slice(0, max), descartadasSinPrecio: descartadas }

    // Etapa 2: fechas cercanas con la misma cantidad de noches y de huéspedes (incluye la unidad consultada).
    const cercanas: Alternativa[] = []
    for (const r of rangosCercanos(p.checkIn, p.checkOut, p.hoy, p.ventana)) {
        for (const x of aptas) {
            const a = evaluar('otras_fechas', x, r.checkIn, r.checkOut, r.desplazamiento)
            if (a) cercanas.push(a)
        }
    }
    cercanas.sort(compararAlternativas)
    if (cercanas.length > 0) return { estado: 'ok', etapa: 'fechas_cercanas', alternativas: cercanas.slice(0, max), descartadasSinPrecio: descartadas }
    return { estado: 'sin_alternativas', etapa: null, alternativas: [], descartadasSinPrecio: descartadas }
}

/** Texto CLP «$1.234.567» (misma forma que el chatbot). */
export function formatoClp(monto: number): string {
    return '$' + String(Math.round(monto)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
}
