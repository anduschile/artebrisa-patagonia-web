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
