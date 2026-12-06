// Registro interno de consultas comerciales DETERMINISTAS del chatbot (Lote 4). Funciones sin Deno ni red (se prueban en Node).
//
// QUÉ SE REGISTRA: solo el resultado que el SERVIDOR comprobó en la base de datos (disponibilidad por unidad/fechas y
// cotización calculada), nunca lo que dice el modelo. Una fila por consulta comercial efectiva (VERIFICAR_DISPONIBILIDAD,
// COTIZAR, LISTAR_PRECIOS) y por turno; los marcadores reprocesados por Guard 12b se deduplican.
// PRIVACIDAD: no se guarda teléfono, id de conversación, nombre, mensajes, prompts, respuestas ni textos de error.
// Idioma y huéspedes: el bot NO los conoce de forma confiable → siempre null (no se inventan).
//
// SIGNIFICADO de rendered_at en el chatbot: el proveedor (Twilio) ACEPTÓ el mensaje de respuesta (HTTP 2xx al enviarlo).
// NO significa entrega al teléfono ni lectura. Si el envío falla, rendered_at queda vacío.
import { validarEvento } from '../_shared/search-log.ts'

export const LIMITE_DIARIO_BOT_POR_DEFECTO = 1500
export const TOPE_REGISTRO_BOT_MS = 2500

/** Activación por etapas: sin SEARCH_LOG_ENABLED='true' el bot no registra nada. */
export const busquedaBotHabilitada = (valor: string | undefined | null): boolean => valor === 'true'

export type ResultadoBot =
  | { tipo: 'disponible'; unidades: { code: string; total: number | null }[]; tarifas?: 'no_calculadas' }
  | { tipo: 'ninguna'; motivo: 'occupied' | 'capacity' }
  | { tipo: 'error'; codigo: 'availability_error' | 'unexpected_error' }

export interface BusquedaBot {
  scope: 'general' | 'unit'
  checkIn: string
  checkOut: string
  resultado: ResultadoBot
}

const noches = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000)

/** Clave de deduplicación dentro de un turno (mismas fechas, mismas unidades, mismo alcance y mismo tipo de resultado). */
export function claveBusqueda(b: BusquedaBot): string {
  const r = b.resultado
  const unidades = r.tipo === 'disponible' ? r.unidades.map(u => u.code).sort().join(',') : ''
  return [b.scope, b.checkIn, b.checkOut, r.tipo, r.tipo === 'ninguna' ? r.motivo : r.tipo === 'error' ? r.codigo : '', unidades].join('|')
}

/** Evento con el esquema de core_search_log; null si la consulta no es válida. */
export function armarEventoBot(id: string, b: BusquedaBot): Record<string, unknown> | null {
  const n = noches(b.checkIn, b.checkOut)
  if (!(n >= 1 && n <= 60)) return null
  const base = {
    type: 'log', id, source: 'chatbot', scope: b.scope, lang: null, check_in: b.checkIn, check_out: b.checkOut,
    guests: null, nights: n, client_version: null,
  }
  const vacio = { result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested' }
  const r = b.resultado
  if (r.tipo === 'ninguna') return { ...base, ...vacio, result: 'none', none_reason: r.motivo, error_code: null }
  if (r.tipo === 'error') return { ...base, ...vacio, result: 'error', none_reason: null, error_code: r.codigo }
  const codes = [...new Set(r.unidades.map(u => u.code))]
  if (codes.length === 0) return null
  if (r.tarifas === 'no_calculadas') {
    return { ...base, result: 'available', none_reason: null, result_count: codes.length, unit_codes: codes, totals: {}, rates_status: 'not_requested', error_code: null }
  }
  const totals: Record<string, number> = {}
  for (const u of r.unidades) if (typeof u.total === 'number' && Number.isFinite(u.total) && Math.round(u.total) > 0) totals[u.code] = Math.round(u.total)
  const conPrecio = Object.keys(totals).length
  const rates = conPrecio === codes.length ? 'ok' : conPrecio === 0 ? 'error' : 'partial'
  return {
    ...base, result: 'available', none_reason: null, result_count: codes.length, unit_codes: codes, totals,
    rates_status: rates, error_code: rates === 'error' ? 'rates_error' : null,
  }
}

/**
 * Registra, al terminar el turno, las consultas comerciales acumuladas. Mejor esfuerzo: nunca lanza, con tope de tiempo,
 * sin reintentos. `entregadoAlProveedor` = Twilio aceptó la respuesta (ver encabezado).
 */
export async function registrarBusquedasBot(
  supabase: {
    rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>
    // Para leer los códigos reales de alojamiento (core_units) cuando no se entregan en opts.codigosUnidad.
    from?: (tabla: string) => { select: (cols: string) => PromiseLike<{ data: unknown; error: unknown }> }
  },
  busquedas: BusquedaBot[],
  entregadoAlProveedor: boolean,
  opts: { hoy: string; limite?: number; timeoutMs?: number; nuevoId?: () => string; codigosUnidad?: ReadonlySet<string> } = { hoy: new Date().toISOString().slice(0, 10) },
): Promise<{ enviadas: number; omitidas: number }> {
  let enviadas = 0, omitidas = 0
  const tope = opts.timeoutMs ?? TOPE_REGISTRO_BOT_MS
  const limite = opts.limite ?? LIMITE_DIARIO_BOT_POR_DEFECTO
  const nuevoId = opts.nuevoId ?? (() => crypto.randomUUID())
  // Códigos reales de alojamiento: solo hace falta consultarlos si alguna consulta trae unidades.
  let codigosUnidad: ReadonlySet<string> = opts.codigosUnidad ?? new Set()
  if (!opts.codigosUnidad && busquedas.some(b => b.resultado.tipo === 'disponible') && supabase.from) {
    try {
      let t: ReturnType<typeof setTimeout> | undefined
      const corte = new Promise<'timeout'>(res => { t = setTimeout(() => res('timeout'), tope) })
      const r = await Promise.race([Promise.resolve(supabase.from('core_units').select('code')), corte])
      clearTimeout(t)
      if (r !== 'timeout' && !r.error && Array.isArray(r.data)) codigosUnidad = new Set((r.data as { code: string }[]).map(x => x.code))
    } catch { /* sin códigos verificables: esas consultas se omiten */ }
  }
  for (const b of busquedas) {
    try {
      const evento = armarEventoBot(nuevoId(), b)
      const v = evento ? validarEvento(evento, { hoy: opts.hoy, origen: 'bot', codigosUnidad }) : null
      if (!v || !v.ok || v.tipo !== 'log') { omitidas++; console.warn(`[search-log] consulta omitida (${v && !v.ok ? v.motivo : 'invalida'})`); continue }
      let temporizador: ReturnType<typeof setTimeout> | undefined
      const limiteTiempo = new Promise<'timeout'>(res => { temporizador = setTimeout(() => res('timeout'), tope) })
      const r = await Promise.race([
        Promise.resolve(supabase.rpc('core_search_log_register', { p: v.fila, p_limit: limite, p_bucket: 'chatbot', p_rendered: entregadoAlProveedor })),
        limiteTiempo,
      ])
      clearTimeout(temporizador)
      if (r === 'timeout' || (r as { error: unknown }).error) { omitidas++; console.warn('[search-log] no se pudo registrar la consulta (sin detalle)'); continue }
      enviadas++
    } catch {
      omitidas++
      console.warn('[search-log] fallo al registrar (sin detalle)')
    }
  }
  return { enviadas, omitidas }
}
