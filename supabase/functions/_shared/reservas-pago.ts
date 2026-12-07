// Lote 7 — reglas compartidas de reservas y pagos (create-payment, process-payment, confirm-payment).
// Sin acceso a red salvo `totalVerificado` (RPC de la base) y `alertarOperacion` (Resend). Nunca registra datos de tarjeta.

/** Vigencia de una consulta (inquiry): 4 h; 2 h si es de último momento. Debe coincidir con web, bot y el trigger SQL. */
export const VIGENCIA_CONSULTA_MS = 4 * 60 * 60 * 1000
export const VIGENCIA_ULTIMO_MOMENTO_MS = 2 * 60 * 60 * 1000
export const MARCA_ULTIMO_MOMENTO = '[ULTIMO_MOMENTO]'

export function consultaVencida(createdAt: string | null | undefined, notes: string | null | undefined, ahoraMs = Date.now()): boolean {
  const t = createdAt ? new Date(createdAt).getTime() : NaN
  if (!Number.isFinite(t)) return false // sin fecha válida no se puede afirmar que venció
  const ventana = notes?.includes(MARCA_ULTIMO_MOMENTO) ? VIGENCIA_ULTIMO_MOMENTO_MS : VIGENCIA_CONSULTA_MS
  return t < ahoraMs - ventana
}

/** Instante (ms) hasta el que una consulta retiene las fechas; null si no hay fecha de creación válida. */
export function finConsulta(createdAt: string | null | undefined, notes: string | null | undefined): number | null {
  const t = createdAt ? new Date(createdAt).getTime() : NaN
  if (!Number.isFinite(t)) return null
  return t + (notes?.includes(MARCA_ULTIMO_MOMENTO) ? VIGENCIA_ULTIMO_MOMENTO_MS : VIGENCIA_CONSULTA_MS)
}

/** El trigger de la base rechaza con SQLSTATE 23P01 una ocupación incompatible. */
export function esConflictoDeReserva(err: { code?: string; message?: string } | null | undefined): boolean {
  return !!err && (err.code === '23P01' || /RESERVA_CONFLICTO/.test(String(err.message ?? '')))
}

/** Violación de unicidad (p. ej. la misma operación de pago ya aplicada a otra reserva). */
export function esViolacionUnica(err: { code?: string } | null | undefined): boolean {
  return !!err && err.code === '23505'
}

export type TotalVerificado =
  | { ok: true; total: number }
  | { ok: false; motivo: 'sin_tarifa' | 'error' }

/** Total CLP de la estadía con las tarifas de la base (RPC core_calcular_total_estadia). Nunca devuelve un total «de respaldo». */
export async function totalVerificado(
  supabase: { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> },
  r: { unit_id: string; check_in: string; check_out: string },
): Promise<TotalVerificado> {
  try {
    const { data, error } = await supabase.rpc('core_calcular_total_estadia', {
      p_unit_id: r.unit_id, p_check_in: r.check_in, p_check_out: r.check_out,
    })
    if (error) return { ok: false, motivo: 'error' }
    const n = Number(data)
    if (data === null || data === undefined || !Number.isFinite(n) || n <= 0) return { ok: false, motivo: 'sin_tarifa' }
    return { ok: true, total: Math.round(n) }
  } catch {
    return { ok: false, motivo: 'error' }
  }
}

/** Comparación de importes en CLP enteros. */
export function mismoImporte(a: unknown, b: unknown): boolean {
  const x = Number(a), y = Number(b)
  return Number.isFinite(x) && Number.isFinite(y) && Math.round(x) === Math.round(y)
}

/** Alerta por correo (Resend) a José y a Karina para resolución manual. Mejor esfuerzo; sin datos personales ni de tarjeta. */
export async function alertarOperacion(asunto: string, detalle: string): Promise<void> {
  const key = Deno.env.get('RESEND_API_KEY')
  if (!key) { console.error('[ALERTA-PAGO] RESEND_API_KEY no configurada'); return }
  const destinos = [Deno.env.get('JOSE_ALERT_EMAIL'), 'reservasartebrisa@gmail.com'].filter((x): x is string => !!x)
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Arte Brisa Patagonia <reservas@artebrisapatagonia.com>',
        to: destinos,
        subject: `[Reservas/Pagos] ${asunto}`,
        text: detalle,
      }),
    })
    if (!r.ok) console.error(`[ALERTA-PAGO] Resend respondió ${r.status}`)
  } catch (e) {
    console.error('[ALERTA-PAGO] error enviando alerta:', (e as Error)?.message)
  }
}

/** Huella corta del token de tarjeta para la clave de idempotencia (el token nunca se registra ni se envía como clave). */
export async function huellaCorta(texto: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto))
  return Array.from(new Uint8Array(buf)).slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('')
}

// ─── Lote 7B — derecho atómico a cobrar, incidencias y verificación en Mercado Pago ─────────────────────────────────

type Rpc = { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: any; error: any }> }

export type Adquisicion =
  | { ok: true; intento?: string }
  | { ok: false; motivo: string; tipo?: string; edadS?: number; ref?: string | null; estado?: string; intento?: string; iniciadoAt?: string }

/**
 * Adquiere (en la base, bajo bloqueo de la fila de la reserva) el derecho a iniciar un cobro. Falla CERRADO: si la función
 * de la base no existe o falla, el motivo es 'error' y quien llama NO debe cobrar.
 */
export async function adquirirCobro(supabase: Rpc, reservationId: string, tipo: 'tarjeta' | 'enlace', ttlSegundos = 120): Promise<Adquisicion> {
  try {
    const { data, error } = await supabase.rpc('core_pago_adquirir', { p_res: reservationId, p_tipo: tipo, p_ttl_segundos: ttlSegundos })
    if (error || !data) return { ok: false, motivo: 'error' }
    if (data.ok) return { ok: true, intento: data.intento }
    return { ok: false, motivo: String(data.motivo), tipo: data.tipo, edadS: data.edad_s, ref: data.ref, estado: data.estado, intento: data.intento, iniciadoAt: data.iniciado_at }
  } catch { return { ok: false, motivo: 'error' } }
}

/** Fija el resultado del cobro. Devuelve 'ok' | 'sin_lock' | 'obsoleto' | 'otro_pago' | 'enlace_conservado' | 'error'. */
export async function marcarCobro(
  supabase: Rpc, reservationId: string, estado: 'en_curso' | 'incierto' | 'pendiente' | 'enlace' | 'aprobado' | 'liberado',
  o: { ref?: string | null; expira?: string | null; modo?: 'propio' | 'webhook'; intento?: string | null } = {},
): Promise<string> {
  try {
    const { data, error } = await supabase.rpc('core_pago_marcar', {
      p_res: reservationId, p_estado: estado, p_ref: o.ref ?? null, p_expira: o.expira ?? null, p_modo: o.modo ?? 'propio', p_intento: o.intento ?? null,
    })
    return error ? 'error' : String(data)
  } catch { return 'error' }
}

/** Registra una incidencia de pago (persistente, sin datos personales). true = nueva, false = ya registrada, null = no se pudo registrar. */
export async function registrarIncidencia(
  supabase: Rpc,
  i: { reservationId: string | null; paymentId: string; motivo: string; monto?: number | null; moneda?: string | null; origen: string; detalle?: string },
): Promise<boolean | null> {
  try {
    const { data, error } = await supabase.rpc('core_incidente_registrar', {
      p_res: i.reservationId, p_payment_id: String(i.paymentId), p_motivo: i.motivo, p_monto: i.monto ?? null,
      p_moneda: i.moneda ?? null, p_origen: i.origen, p_detalle: i.detalle ?? null,
    })
    if (error) { console.error('[INCIDENCIA-PAGO] no se pudo registrar:', error?.message ?? error); return null }
    return data === true
  } catch (e) { console.error('[INCIDENCIA-PAGO] error:', (e as Error)?.message); return null }
}

export type PagoMP = { id: string; status: string; amount: number; currency: string; externalRef: string; creadoMs: number | null }

/** Pagos de Mercado Pago de una reserva (external_reference): para aclarar un cobro de resultado incierto. */
export async function buscarPagosMP(accessToken: string, reservationId: string): Promise<{ ok: true; pagos: PagoMP[] } | { ok: false }> {
  try {
    const r = await fetch(`https://api.mercadopago.com/v1/payments/search?external_reference=${encodeURIComponent(reservationId)}&sort=date_created&criteria=desc`, {
      headers: { 'Authorization': `Bearer ${accessToken}` }, signal: AbortSignal.timeout(8000),
    })
    if (!r.ok) return { ok: false }
    const j = await r.json()
    const lista = Array.isArray(j?.results) ? j.results : []
    return {
      ok: true,
      pagos: lista.filter((p: any) => String(p?.external_reference ?? '') === reservationId).map((p: any) => ({
        id: String(p.id), status: String(p.status), amount: Number(p.transaction_amount), currency: String(p.currency_id ?? ''), externalRef: String(p.external_reference),
        creadoMs: p.date_created ? (Number.isFinite(Date.parse(p.date_created)) ? Date.parse(p.date_created) : null) : null,
      })),
    }
  } catch { return { ok: false } }
}

/** Respuesta 409/410/422/503 uniforme para un cobro no autorizado. */
export function respuestaCobroNegado(a: { motivo: string }, cors: Record<string, string>): Response {
  const mapa: Record<string, [number, string]> = {
    ya_pagada: [409, 'already_paid'], vencida: [410, 'reservation_expired'], estado_reserva: [409, 'reservation_status_conflict'],
    sin_reserva: [404, 'reservation_not_found'], en_curso: [409, 'payment_in_progress'], pendiente: [409, 'payment_in_progress'],
    incierto: [409, 'payment_uncertain'], enlace_vigente: [409, 'payment_link_active'], error: [503, 'payment_unavailable'],
  }
  const [status, code] = mapa[a.motivo] ?? [409, 'payment_in_progress']
  return new Response(JSON.stringify({ error: `Payment not allowed: ${a.motivo}`, code }), { status, headers: { 'Content-Type': 'application/json', ...cors } })
}
