// Registro "mejor esfuerzo" de cada intento de pago con tarjeta en core_payment_attempts.
// Las funciones puras no dependen de Deno para poder probarlas desde Node.
// PRIVACIDAD: nunca se guarda token de tarjeta, correo, número de documento,
// dígitos de tarjeta ni la IP. Del documento solo se guarda el TIPO.

/** Deja solo letras, números, guion, guion bajo, barra y punto; recorta a `max`. null si queda vacío. */
export function sanearCampoCliente(valor: unknown, max: number): string | null {
  if (typeof valor !== 'string') return null
  const limpio = valor.replace(/[^A-Za-z0-9\-_/.]/g, '').slice(0, max)
  return limpio.length > 0 ? limpio : null
}

/** Texto libre recortado (sin saltos de línea). null si no es texto o queda vacío. */
export function recortarTexto(valor: unknown, max: number): string | null {
  if (typeof valor !== 'string') return null
  const limpio = valor.replace(/[\r\n]+/g, ' ').trim().slice(0, max)
  return limpio.length > 0 ? limpio : null
}

/** Código de país de la cabecera cf-ipcountry: solo si son exactamente 2 letras mayúsculas. */
export function normalizarPais(valor: unknown): string | null {
  return typeof valor === 'string' && /^[A-Z]{2}$/.test(valor) ? valor : null
}

export interface EntradaIntento {
  reservation_id?: unknown
  mp_http_status?: unknown
  mp_status?: unknown
  mp_status_detail?: unknown
  mp_payment_id?: unknown
  payment_method_id?: unknown
  payment_type_id?: unknown
  installments?: unknown
  amount?: unknown
  identification_type?: unknown
  error_code?: unknown
  error_message?: unknown
  client_lang?: unknown
  client_tz?: unknown
  ip_country?: unknown
}

function entero(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? Math.trunc(n) : null
}

function numero(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}

function idTexto(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return recortarTexto(v, 60)
}

/** Arma la fila a insertar. Solo copia campos permitidos: lo demás se descarta. */
export function armarFilaIntento(e: EntradaIntento) {
  return {
    reservation_id: recortarTexto(e.reservation_id, 60),
    source: 'web_brick',
    mp_http_status: entero(e.mp_http_status),
    mp_status: recortarTexto(e.mp_status, 60),
    mp_status_detail: recortarTexto(e.mp_status_detail, 100),
    mp_payment_id: idTexto(e.mp_payment_id),
    payment_method_id: recortarTexto(e.payment_method_id, 60),
    payment_type_id: recortarTexto(e.payment_type_id, 60),
    installments: entero(e.installments),
    amount: numero(e.amount),
    identification_type: recortarTexto(e.identification_type, 30),
    error_code: recortarTexto(e.error_code, 100),
    error_message: recortarTexto(e.error_message, 200),
    client_lang: sanearCampoCliente(e.client_lang, 20),
    client_tz: sanearCampoCliente(e.client_tz, 60),
    ip_country: normalizarPais(e.ip_country),
  }
}

export const TOPE_REGISTRO_MS = 3000

/**
 * Inserta la fila; si algo falla o tarda más de `topeMs` solo se loguea y la
 * petición de pago sigue igual.
 */
export async function registrarIntento(
  supabase: any,
  entrada: EntradaIntento,
  topeMs: number = TOPE_REGISTRO_MS,
): Promise<void> {
  let temporizador: ReturnType<typeof setTimeout> | undefined
  try {
    const insertar = (async () => {
      const { error } = await supabase.from('core_payment_attempts').insert(armarFilaIntento(entrada))
      if (error) console.error('[ATTEMPT-LOG] No se pudo registrar el intento:', error?.message ?? error)
    })()
    // Si vence el tope, el insert pendiente se abandona; su rechazo tardío se ignora.
    insertar.catch(() => {})
    const vencido = new Promise<void>((resolve) => {
      temporizador = setTimeout(() => {
        console.error('[ATTEMPT-LOG] timeout al registrar el intento')
        resolve()
      }, topeMs)
    })
    await Promise.race([insertar, vencido])
  } catch (e) {
    console.error('[ATTEMPT-LOG] Error inesperado al registrar el intento:', e)
  } finally {
    if (temporizador !== undefined) clearTimeout(temporizador)
  }
}
