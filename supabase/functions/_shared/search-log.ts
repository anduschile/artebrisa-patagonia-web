// Registro de búsquedas (Lote 4): validación ESTRICTA y construcción de filas. Funciones puras (sin Deno ni red):
// las usan la Edge Function `log-search` (eventos del sitio público) y `whatsapp-bot` (eventos del chatbot), y se
// prueban desde Node. Lista permitida de campos: lo que no está aquí se rechaza, nunca se guarda "por si acaso".
// PRIVACIDAD: ningún campo admite datos personales, IP, user-agent, identificadores de sesión/visitante/conversación,
// mensajes ni textos de error.

export const FUENTES_PUBLICAS = ['web_home', 'web_trek', 'web_unit', 'smoke_test'] as const
export const IDIOMAS = ['es', 'en', 'de', 'pt'] as const
export const CODIGOS_ERROR = ['availability_error', 'rates_error', 'quote_invalid', 'availability_unverified', 'unexpected_error'] as const
export const MAX_BYTES_CUERPO = 4096
export const MAX_UNIDADES = 20
export const MAX_NOCHES = 60

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const ISO = /^\d{4}-\d{2}-\d{2}$/
const CODIGO_UNIDAD = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/
// Formatos controlados: 'local', un commit (hex en minúscula, 7–40) o versión semántica. Nunca texto libre.
const VERSION = /^(local|[0-9a-f]{7,40}|v?[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3})$/

const CAMPOS_LOG = new Set([
  'type', 'id', 'source', 'scope', 'lang', 'check_in', 'check_out', 'guests', 'nights', 'result', 'none_reason',
  'result_count', 'unit_codes', 'totals', 'rates_status', 'error_code', 'client_version',
])
const CAMPOS_RENDERED = new Set(['type', 'id'])

export interface FilaBusqueda {
  id: string
  source: string
  scope: 'general' | 'unit'
  lang: string | null
  check_in: string
  check_out: string
  guests: number | null
  nights: number
  result: 'available' | 'none' | 'error'
  none_reason: 'occupied' | 'capacity' | null
  result_count: number
  unit_codes: string[]
  totals: Record<string, number>
  rates_status: 'ok' | 'partial' | 'error' | 'invalid' | 'not_requested'
  error_code: string | null
  client_version: string | null
}

export type ResultadoValidacion =
  | { ok: true; tipo: 'log'; fila: FilaBusqueda }
  | { ok: true; tipo: 'rendered'; id: string }
  | { ok: false; motivo: string }

const rechazo = (motivo: string): ResultadoValidacion => ({ ok: false, motivo })

/** Milisegundos UTC de una fecha 'YYYY-MM-DD' de calendario válida; NaN si no existe. */
export function fechaUtc(iso: unknown): number {
  if (typeof iso !== 'string' || !ISO.test(iso)) return NaN
  const [y, m, d] = iso.split('-').map(Number)
  const t = Date.UTC(y, m - 1, d)
  const dt = new Date(t)
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? t : NaN
}

export const diasEntre = (a: string, b: string): number => Math.round((fechaUtc(b) - fechaUtc(a)) / 86400000)

const esEntero = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v)
const esObjetoPlano = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype

/**
 * @param body    JSON ya parseado
 * @param opts.hoy      fecha UTC de hoy 'YYYY-MM-DD' (la aporta el servidor, nunca el cliente)
 * @param opts.origen   'publico' (Edge Function log-search) o 'bot' (whatsapp-bot, con clave de servicio)
 * @param opts.codigosUnidad  códigos REALES de alojamiento (los aporta el servidor desde core_units). Sin este conjunto no se
 *                      acepta ninguna unidad: una expresión regular no basta para saber que el código existe.
 */
export function validarEvento(body: unknown, opts: { hoy: string; origen: 'publico' | 'bot'; codigosUnidad?: ReadonlySet<string> }): ResultadoValidacion {
  if (!esObjetoPlano(body)) return rechazo('cuerpo_invalido')

  if (body.type === 'rendered') {
    if (opts.origen !== 'publico') return rechazo('tipo_no_permitido')
    for (const k of Object.keys(body)) if (!CAMPOS_RENDERED.has(k)) return rechazo('campo_no_permitido')
    if (typeof body.id !== 'string' || !UUID_V4.test(body.id)) return rechazo('id_invalido')
    return { ok: true, tipo: 'rendered', id: body.id }
  }
  if (body.type !== 'log') return rechazo('tipo_invalido')
  for (const k of Object.keys(body)) if (!CAMPOS_LOG.has(k)) return rechazo('campo_no_permitido')

  const b = body
  if (typeof b.id !== 'string' || !UUID_V4.test(b.id)) return rechazo('id_invalido')

  // Fuente: el endpoint público jamás puede hacerse pasar por el chatbot.
  const fuentesOk: readonly string[] = opts.origen === 'bot' ? ['chatbot'] : FUENTES_PUBLICAS
  if (typeof b.source !== 'string' || !fuentesOk.includes(b.source)) return rechazo('fuente_invalida')
  if (b.scope !== 'general' && b.scope !== 'unit') return rechazo('alcance_invalido')
  if (b.source === 'web_unit' && b.scope !== 'unit') return rechazo('alcance_incoherente')
  if ((b.source === 'web_home' || b.source === 'web_trek') && b.scope !== 'general') return rechazo('alcance_incoherente')

  if (b.lang != null && !(typeof b.lang === 'string' && (IDIOMAS as readonly string[]).includes(b.lang))) return rechazo('idioma_invalido')

  const tIn = fechaUtc(b.check_in), tOut = fechaUtc(b.check_out), tHoy = fechaUtc(opts.hoy)
  if (Number.isNaN(tIn) || Number.isNaN(tOut) || Number.isNaN(tHoy)) return rechazo('fecha_invalida')
  if (tOut <= tIn) return rechazo('fechas_invertidas')
  // Un día de holgura hacia atrás: el "hoy" comercial (Punta Arenas) puede ir un día detrás de la fecha UTC.
  if (tIn < tHoy - 86400000) return rechazo('fecha_pasada')
  if (tIn > tHoy + 800 * 86400000) return rechazo('fecha_lejana')
  const noches = Math.round((tOut - tIn) / 86400000)
  if (noches > MAX_NOCHES) return rechazo('estadia_larga')
  if (!esEntero(b.nights) || b.nights !== noches) return rechazo('noches_incoherentes')

  if (b.guests != null && !(esEntero(b.guests) && b.guests >= 1 && b.guests <= 99)) return rechazo('huespedes_invalidos')
  const guests = b.guests == null ? null : (b.guests as number)

  if (b.result !== 'available' && b.result !== 'none' && b.result !== 'error') return rechazo('resultado_invalido')
  const result = b.result

  let noneReason: 'occupied' | 'capacity' | null = null
  if (result === 'none') {
    if (b.none_reason !== 'occupied' && b.none_reason !== 'capacity') return rechazo('motivo_none_invalido')
    noneReason = b.none_reason
    if (noneReason === 'capacity' && guests === null) return rechazo('capacidad_sin_huespedes')
  } else if (b.none_reason != null) return rechazo('motivo_none_incoherente')

  if (!Array.isArray(b.unit_codes) || b.unit_codes.length > MAX_UNIDADES) return rechazo('unidades_invalidas')
  const codes: string[] = []
  for (const c of b.unit_codes) {
    if (typeof c !== 'string' || !CODIGO_UNIDAD.test(c) || codes.includes(c)) return rechazo('unidades_invalidas')
    if (!opts.codigosUnidad || !opts.codigosUnidad.has(c)) return rechazo('unidad_desconocida')
    codes.push(c)
  }
  if (!esEntero(b.result_count) || b.result_count !== codes.length) return rechazo('cantidad_incoherente')
  if (result === 'available' ? codes.length < 1 : codes.length !== 0) return rechazo('unidades_incoherentes')
  if (b.scope === 'unit' && codes.length > 1) return rechazo('unidades_incoherentes')

  const rates = b.rates_status ?? 'not_requested'
  if (rates !== 'ok' && rates !== 'partial' && rates !== 'error' && rates !== 'invalid' && rates !== 'not_requested') return rechazo('tarifas_invalidas')
  if (result === 'none' && rates !== 'not_requested') return rechazo('tarifas_incoherentes')
  if (result === 'available' && rates === 'invalid') return rechazo('tarifas_incoherentes')

  let errorCode: string | null = null
  if (b.error_code != null) {
    if (typeof b.error_code !== 'string' || !(CODIGOS_ERROR as readonly string[]).includes(b.error_code)) return rechazo('codigo_error_invalido')
    errorCode = b.error_code
  }
  // result 'error' = disponibilidad NO verificada (nunca se afirma disponibilidad sin comprobarla).
  if (result === 'error') {
    const ok = ((errorCode === 'availability_error' || errorCode === 'unexpected_error' || errorCode === 'availability_unverified') && rates === 'not_requested')
      || (errorCode === 'rates_error' && rates === 'error')
      || (errorCode === 'quote_invalid' && rates === 'invalid')
    if (!ok) return rechazo('error_incoherente')
  }
  if (result === 'available' && rates === 'error' && errorCode !== 'rates_error') return rechazo('error_incoherente')
  if (result === 'available' && rates !== 'error' && errorCode !== null) return rechazo('error_incoherente')
  if (result === 'none' && errorCode !== null) return rechazo('error_incoherente')

  // Importes reales en CLP por unidad: solo de unidades con disponibilidad comprobada y tarifas leídas.
  const totales = b.totals ?? {}
  if (!esObjetoPlano(totales)) return rechazo('importes_invalidos')
  const totals: Record<string, number> = {}
  for (const [k, v] of Object.entries(totales)) {
    if (!codes.includes(k)) return rechazo('importes_incoherentes')
    if (!esEntero(v) || v < 1000 * noches || v > 2_000_000 * noches) return rechazo('importes_invalidos')
    totals[k] = v
  }
  if (Object.keys(totals).length > 0 && !(result === 'available' && (rates === 'ok' || rates === 'partial'))) return rechazo('importes_incoherentes')
  // Estado de tarifas ↔ unidades ↔ importes: ok = un importe por unidad; partial = algunos pero no todos; el resto, ninguno.
  const nTotales = Object.keys(totals).length
  if (rates === 'ok' && !(codes.length >= 1 && nTotales === codes.length)) return rechazo('tarifas_incoherentes')
  if (rates === 'partial' && !(nTotales >= 1 && nTotales < codes.length)) return rechazo('tarifas_incoherentes')
  if ((rates === 'error' || rates === 'invalid' || rates === 'not_requested') && nTotales !== 0) return rechazo('tarifas_incoherentes')

  if (b.client_version != null && !(typeof b.client_version === 'string' && VERSION.test(b.client_version))) return rechazo('version_invalida')

  return {
    ok: true,
    tipo: 'log',
    fila: {
      id: b.id,
      source: b.source,
      scope: b.scope as 'general' | 'unit',
      lang: (b.lang as string | null | undefined) ?? null,
      check_in: b.check_in as string,
      check_out: b.check_out as string,
      guests,
      nights: noches,
      result,
      none_reason: noneReason,
      result_count: codes.length,
      unit_codes: codes,
      totals,
      rates_status: rates,
      error_code: errorCode,
      client_version: (b.client_version as string | null | undefined) ?? null,
    },
  }
}
