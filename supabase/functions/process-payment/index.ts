// ─── process-payment Edge Function ────────────────────────────────────────
// Supabase Edge Function (Deno) — Mercado Pago Card Payment Brick integration
//
// POST /functions/v1/process-payment
//
// Procesa un pago con tarjeta (token generado por Card Payment Brick).
// Recibe: {reservation_id, token, payment_method_id, issuer_id, installments, payer_email, identification_type, identification_number}
// Responde: {status: "approved"|"pending"|"rejected"|"unknown", payment_id, amount} o error
//
// Variables de entorno requeridas (supabase secrets set ...):
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY — auto-inyectadas
//   MP_ACCESS_TOKEN
//   MP_WEBHOOK_URL
//   RESEND_API_KEY
// ──────────────────────────────────────────────────────────────────────────

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { registrarIntento, sanearCampoCliente, normalizarPais } from './attempt-log.ts'
import {
  consultaVencida, totalVerificado, mismoImporte, esConflictoDeReserva, esViolacionUnica, alertarOperacion, huellaCorta,
  adquirirCobro, marcarCobro, registrarIncidencia, buscarPagosMP, respuestaCobroNegado,
} from '../_shared/reservas-pago.ts'

const MP_API_ENDPOINT = 'https://api.mercadopago.com/v1/payments'

const corsHeaders = {
  'Access-Control-Allow-Origin': 'https://artebrisapatagonia.com',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function jsonError(msg: string, status: number): Response {
  return new Response(JSON.stringify({ error: msg }), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  })
}

function jsonOk(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  })
}

function formatCLP(amount: number | null): string {
  if (amount == null) return 'No disponible'
  return new Intl.NumberFormat('es-CL', {
    style: 'currency',
    currency: 'CLP',
    maximumFractionDigits: 0,
  }).format(amount)
}

function formatDate(iso: string): string {
  const [y, m, d] = iso.split('-')
  return `${d}-${m}-${y}`
}

function escapeHtml(s: string | null | undefined): string {
  if (!s) return ''
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function getAddressByUnitCode(unitCode: string | null): string {
  if (!unitCode) return 'Clodomiro Rosas 164D'
  if (unitCode.startsWith('CAB-') || unitCode.startsWith('TINY-')) {
    return 'Clodomiro Rosas 164D'
  } else if (unitCode.startsWith('DEP-')) {
    return 'Guacolda 1615'
  }
  return 'Clodomiro Rosas 164D'
}

async function notifyKarinaConfirmed(supabaseUrl: string, serviceRoleKey: string, reservationId: string) {
  try {
    await fetch(`${supabaseUrl}/functions/v1/notify-reservation`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${serviceRoleKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reservation_id: reservationId }),
    })
  } catch (e) {
    console.error('[PROCESS-PAYMENT] Error notificando a Karina:', e)
  }
}

async function sendGuestConfirmationEmail(
  supabase: any,
  reservationId: string,
  payerEmail: string,
  paidAmount: number,
) {
  try {
    const { data: reservation, error: fetchErr } = await supabase
      .from('core_reservations')
      .select(`
        id, check_in, check_out, status,
        core_units ( code, name ),
        core_guests ( full_name )
      `)
      .eq('id', reservationId)
      .single()

    if (fetchErr || !reservation) {
      console.error(`[GUEST-EMAIL] Failed to fetch reservation ${reservationId}:`, fetchErr)
      return
    }

    const unit = Array.isArray(reservation.core_units) ? reservation.core_units[0] : reservation.core_units
    const guest = Array.isArray(reservation.core_guests) ? reservation.core_guests[0] : reservation.core_guests

    const unitName = unit?.name ?? 'Unidad'
    const unitCode = unit?.code ?? ''
    const guestName = guest?.full_name ?? 'Huésped'
    const address = getAddressByUnitCode(unitCode)
    const amountFormatted = formatCLP(paidAmount)

    const sender = 'Arte Brisa Patagonia <reservas@artebrisapatagonia.com>'
    const subject = `Confirmación de pago — Reserva ${reservationId}`

    const html = `
<div style="font-family: Arial, sans-serif; color: #222; max-width: 560px;">
  <h2 style="margin:0 0 16px;">¡Pago confirmado!</h2>
  <p style="margin:0 0 16px;">Hola ${escapeHtml(guestName)},</p>
  <p style="margin:0 0 16px;">Tu pago ha sido procesado exitosamente. Aquí están los detalles de tu reserva:</p>

  <div style="background:#f5f5f5; padding:16px; border-radius:6px; margin:16px 0;">
    <p style="margin:0 0 8px;"><strong>Confirmación de pago</strong></p>
    <p style="margin:0 0 8px; color:#666;">Monto pagado: <strong>${escapeHtml(amountFormatted)}</strong></p>
    <p style="margin:0; color:#666;">ID de reserva: <strong>${escapeHtml(reservationId)}</strong></p>
  </div>

  <div style="margin:16px 0;">
    <p style="margin:0 0 8px; font-weight:bold;">Detalles de la estadía</p>
    <p style="margin:0 0 4px; color:#666;">Unidad: ${escapeHtml(unitName)} (${escapeHtml(unitCode)})</p>
    <p style="margin:0 0 4px; color:#666;">Check-in: ${escapeHtml(formatDate(reservation.check_in))}</p>
    <p style="margin:0 0 8px; color:#666;">Check-out: ${escapeHtml(formatDate(reservation.check_out))}</p>
  </div>

  <div style="margin:16px 0;">
    <p style="margin:0 0 8px; font-weight:bold;">Información de la unidad</p>
    <p style="margin:0 0 4px; color:#666;">Dirección: ${escapeHtml(address)}</p>
    <p style="margin:0 0 8px; color:#666;">Horario: Check-in 14:00 hrs / Check-out 11:00 hrs</p>
  </div>

  <div style="margin:16px 0; padding-top:16px; border-top:1px solid #eee;">
    <p style="margin:0 0 8px; color:#666;">¿Preguntas? Contáctanos por WhatsApp:</p>
    <p style="margin:0;"><a href="https://wa.me/56950921745" style="color:#1f6feb; text-decoration:none;">+56 9 5092 1745</a></p>
  </div>

  <p style="margin:24px 0 0; color:#999; font-size:12px;">Este es un correo automatizado. No responda a este mensaje.</p>
</div>`.trim()

    const text = [
      '¡Pago confirmado!',
      '',
      `Hola ${guestName},`,
      'Tu pago ha sido procesado exitosamente.',
      '',
      'CONFIRMACIÓN DE PAGO',
      `Monto pagado: ${amountFormatted}`,
      `ID de reserva: ${reservationId}`,
      '',
      'DETALLES DE LA ESTADÍA',
      `Unidad: ${unitName} (${unitCode})`,
      `Check-in: ${formatDate(reservation.check_in)}`,
      `Check-out: ${formatDate(reservation.check_out)}`,
      '',
      'INFORMACIÓN DE LA UNIDAD',
      `Dirección: ${address}`,
      'Horario: Check-in 14:00 hrs / Check-out 11:00 hrs',
      '',
      '¿Preguntas? Contáctanos por WhatsApp: +56 9 5092 1745',
      '',
      'Este es un correo automatizado. No responda a este mensaje.',
    ].join('\n')

    const resendKey = Deno.env.get('RESEND_API_KEY')
    if (!resendKey) {
      console.error('[GUEST-EMAIL] RESEND_API_KEY no configurada')
      return
    }

    const resendResp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from: sender, to: [payerEmail], subject, html, text }),
    })

    if (!resendResp.ok) {
      const errBody = await resendResp.text()
      console.error(`[GUEST-EMAIL] Resend error (${resendResp.status}):`, errBody)
      return
    }

    const sent = await resendResp.json()
    console.log(`[GUEST-EMAIL] Confirmación enviada: reservation_id=${reservationId}, email_id=${sent?.id ?? 'unknown'}`)
  } catch (error) {
    console.error('[GUEST-EMAIL] Unexpected error:', error)
  }
}

Deno.serve(async (req: Request) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders })
  }

  if (req.method !== 'POST') {
    return jsonError('Method not allowed', 405)
  }

  // ── Parse request body ─────────────────────────────────────────────────
  let reservation_id: string
  let token: string
  let payment_method_id: string
  let issuer_id: number | null
  let installments: number
  let payer_email: string
  let identification_type: string | null
  let identification_number: string | null
  let client_lang: string | null = null
  let client_tz: string | null = null

  try {
    const body = await req.json()
    reservation_id = body.reservation_id?.trim()
    token = body.token?.trim()
    payment_method_id = body.payment_method_id?.trim()
    issuer_id = body.issuer_id ? parseInt(body.issuer_id, 10) : null
    installments = parseInt(body.installments, 10) || 1
    payer_email = body.payer_email?.trim()
    identification_type = body.identification_type?.trim() || null
    identification_number = body.identification_number?.trim() || null
    // Medición opcional: si faltan, la petición funciona igual que siempre.
    client_lang = sanearCampoCliente(body.client_lang, 20)
    client_tz = sanearCampoCliente(body.client_tz, 60)

    if (!reservation_id || !token || !payment_method_id || !payer_email) {
      return jsonError('Missing required fields: reservation_id, token, payment_method_id, payer_email', 400)
    }

    if (installments < 1) {
      return jsonError('installments must be >= 1', 400)
    }
  } catch (e) {
    return jsonError('Invalid JSON', 400)
  }

  // ── Initialize Supabase client ─────────────────────────────────────────
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } },
  )

  // Registro del intento (mejor esfuerzo): nunca cambia la respuesta ni la demora si falla.
  // Sin PII: del documento solo va el tipo; la IP no se guarda, solo el país de cf-ipcountry.
  const ipCountry = normalizarPais(req.headers.get('cf-ipcountry'))
  const intento = (extra: Record<string, unknown>) =>
    registrarIntento(supabase, {
      reservation_id,
      payment_method_id,
      installments,
      identification_type,
      client_lang,
      client_tz,
      ip_country: ipCountry,
      ...extra,
    })

  // ── 1. Fetch reservation and verify status ──────────────────────────────
  const { data: reservation, error: fetchErr } = await supabase
    .from('core_reservations')
    .select('id, status, unit_id, check_in, check_out, quoted_total, payment_status, payment_id, paid_amount, created_at, notes, core_units ( code )')
    .eq('id', reservation_id)
    .single()

  if (fetchErr || !reservation) {
    console.error('Reservation not found:', reservation_id, fetchErr)
    await intento({ error_code: 'reservation_not_found' })
    return jsonError('Reservation not found', 404)
  }

  // Lote 7: un reintento o doble envío sobre una reserva YA pagada devuelve el resultado vigente, sin volver a cobrar,
  // sin otro correo ni otro aviso a Karina.
  if (reservation.status === 'confirmed' && reservation.payment_status === 'paid') {
    await intento({ error_code: 'already_paid', error_message: 'Reintento sobre una reserva ya pagada' })
    return jsonOk({ status: 'approved', payment_id: reservation.payment_id, amount: reservation.paid_amount ?? reservation.quoted_total, duplicate: true })
  }

  if (reservation.status !== 'inquiry') {
    await intento({ error_code: 'reservation_status_conflict', error_message: `Estado actual: ${reservation.status}` })
    return jsonError(
      `Cannot create payment for reservation in status '${reservation.status}'. Must be 'inquiry'.`,
      409,
    )
  }

  // Un pago en curso (pendiente de acreditación) o ya aprobado pero en revisión no admite otro intento: evita doble cobro.
  // (La protección atómica es el derecho de cobro de más abajo; esta lectura solo evita trabajo inútil.)
  if (reservation.payment_status === 'pending' || reservation.payment_status === 'paid_conflict') {
    await intento({ error_code: 'payment_in_progress', error_message: `payment_status=${reservation.payment_status}` })
    return new Response(JSON.stringify({ error: 'A payment for this reservation is already in progress', code: 'payment_in_progress' }), {
      status: 409, headers: { 'Content-Type': 'application/json', ...corsHeaders },
    })
  }

  // Una consulta vencida ya no retiene las fechas: no se cobra sobre ella (el cliente debe iniciar una reserva nueva).
  if (consultaVencida(reservation.created_at, reservation.notes)) {
    await intento({ error_code: 'reservation_expired' })
    return new Response(JSON.stringify({ error: 'Reservation expired: please start a new reservation', code: 'reservation_expired' }), {
      status: 410, headers: { 'Content-Type': 'application/json', ...corsHeaders },
    })
  }

  // ── 2. Importe autorizado: SIEMPRE el que verifica el servidor con las tarifas de la base ──────
  // Sin tarifa verificable no se cobra (antes se usaba el precio de la primera noche como respaldo). Si la tarifa cambió
  // desde que se cotizó, no se cobra: se informa el total vigente para que el cliente lo acepte con una reserva nueva.
  const verificado = await totalVerificado(supabase, reservation)
  if (!verificado.ok) {
    console.error(`[PROCESS-PAYMENT] Importe no verificable (${verificado.motivo}): reservation_id=${reservation_id}`)
    await intento({ error_code: 'amount_unavailable', error_message: `No verificable: ${verificado.motivo}` })
    return jsonError('Amount could not be verified', 422)
  }
  const quotedTotal: number = verificado.total
  if (!mismoImporte(reservation.quoted_total, quotedTotal)) {
    await intento({ error_code: 'price_changed', amount: quotedTotal })
    return new Response(JSON.stringify({ error: 'Price changed', code: 'price_changed', current_total: quotedTotal }), {
      status: 409, headers: { 'Content-Type': 'application/json', ...corsHeaders },
    })
  }

  // Tipado de la relación embebida (puede llegar como objeto o como arreglo): sin cambio funcional.
  const unidadRel = reservation.core_units as { code?: string } | { code?: string }[] | null
  const unitCode = Array.isArray(unidadRel) ? unidadRel[0]?.code : unidadRel?.code

  // ── 3. Prepare Mercado Pago payment payload ────────────────────────────
  const mpAccessToken = Deno.env.get('MP_ACCESS_TOKEN')
  const mpWebhookUrl = Deno.env.get('MP_WEBHOOK_URL')

  if (!mpAccessToken || !mpWebhookUrl) {
    console.error('Missing Mercado Pago configuration secrets')
    return jsonError('Server misconfiguration', 500)
  }

  // ── 3b. Lote 7B: derecho atómico a iniciar el cobro (persistente, en la base) ──────────────────
  // Serializa a TODOS los que quieren cobrar esta reserva (otra tarjeta, otra pestaña, el enlace de pago). Si la base no
  // responde, NO se cobra (falla cerrado).
  const estadoCobro = { aclarado: null as null | { id: string; amount: number; currency: string; externalRef: string } }
  let intentoCobro: string | undefined
  const mc = (estado: 'en_curso' | 'incierto' | 'pendiente' | 'enlace' | 'aprobado' | 'liberado', o: { ref?: string | null } = {}) =>
    marcarCobro(supabase, reservation_id, estado, { ...o, intento: intentoCobro })
  const acq = await adquirirCobro(supabase, reservation_id, 'tarjeta', 120)
  if (acq.ok) {
    intentoCobro = acq.intento
  } else {
    if (acq.motivo !== 'incierto') {
      await intento({ error_code: `payment_${acq.motivo}`, error_message: 'Cobro no autorizado por el bloqueo de pago' })
      return respuestaCobroNegado(acq, corsHeaders)
    }
    // Un cobro anterior quedó de resultado incierto (timeout, corte): primero se averigua en Mercado Pago qué pasó.
    // El bloqueo SOLO se levanta con un resultado definitivo verificable (o una resolución administrativa): que la búsqueda no
    // devuelva nada, aunque pase mucho tiempo, NO autoriza otro cobro.
    intentoCobro = acq.intento
    const busqueda = await buscarPagosMP(mpAccessToken, reservation_id)
    if (!busqueda.ok) {
      await intento({ error_code: 'payment_uncertain', error_message: 'No se pudo verificar el cobro anterior' })
      return respuestaCobroNegado({ motivo: 'incierto' }, corsHeaders)
    }
    const aprobado = busqueda.pagos.find(p => p.status === 'approved')
    const enCurso = busqueda.pagos.find(p => ['pending', 'in_process', 'authorized'].includes(p.status))
    // Definitivo = un pago creado DENTRO de la ventana de ese intento (desde que se inició) y ya rechazado/cancelado.
    const desdeMs = acq.iniciadoAt ? Date.parse(acq.iniciadoAt) - 5000 : NaN
    const definitivo = Number.isFinite(desdeMs) && busqueda.pagos.some(p => ['rejected', 'cancelled'].includes(p.status) && p.creadoMs !== null && p.creadoMs >= desdeMs)
    if (aprobado) {
      estadoCobro.aclarado = aprobado
    } else if (enCurso) {
      await mc('pendiente', { ref: enCurso.id })
      await intento({ error_code: 'payment_in_progress', error_message: 'Cobro anterior pendiente en Mercado Pago' })
      return jsonOk({ status: 'pending', payment_id: enCurso.id, amount: quotedTotal })
    } else if (definitivo) {
      // Resultado definitivo (rechazado): se libera con el intento propietario y se vuelve a adquirir de forma atómica.
      const lib = await marcarCobro(supabase, reservation_id, 'liberado', { intento: acq.intento })
      const acq2 = lib === 'ok' ? await adquirirCobro(supabase, reservation_id, 'tarjeta', 120) : { ok: false as const, motivo: 'en_curso' }
      if (!acq2.ok) return respuestaCobroNegado(acq2, corsHeaders)
      intentoCobro = acq2.intento
    } else {
      // Sin resultado verificable: el bloqueo se mantiene. Pasado el margen de indexación de Mercado Pago, queda constancia
      // persistente y aviso (una sola vez) para resolver a mano: comprobar en el panel de Mercado Pago y liberar con core_pago_liberar_admin.
      if ((acq.edadS ?? 0) >= 60) {
        const nueva = await registrarIncidencia(supabase, {
          reservationId: reservation_id, paymentId: `incierto:${reservation_id}:${acq.intento ?? ''}`, motivo: 'cobro_incierto_sin_resolver', monto: quotedTotal, moneda: 'CLP',
          origen: 'process-payment', detalle: 'Cobro de resultado incierto sin pago visible en Mercado Pago. Se mantiene el bloqueo hasta resolución administrativa.',
        })
        if (nueva !== false) {
          await alertarOperacion(
            'Cobro de resultado incierto sin resolver',
            `Reserva: ${reservation_id}
Importe: ${quotedTotal} CLP
` +
            'Mercado Pago no devuelve ningún pago para esta reserva y el intento anterior terminó sin respuesta confiable. Se bloquea un nuevo cobro. ' +
            'Verificar en el panel de Mercado Pago (external_reference = id de la reserva); si NO hay cobro, liberar con core_pago_liberar_admin.',
          )
        }
      }
      await intento({ error_code: 'payment_uncertain', error_message: 'Cobro anterior sin resultado verificable: se mantiene el bloqueo' })
      return respuestaCobroNegado({ motivo: 'incierto' }, corsHeaders)
    }
  }
  /**
   * Resultado del cobro (de esta invocación o aclarado en Mercado Pago). Un pago aprobado NO equivale a una reserva confirmada:
   * solo se informa «approved» y se envía el correo cuando se comprueba que ESE pago quedó asociado a la reserva confirmada.
   */
  const resolver = async (p: { paymentId: string; mpStatus: string; paidAmount: unknown; currency: unknown; extRef: unknown; statusCode: number; detail?: unknown; tipo?: unknown }): Promise<Response> => {
    const { paymentId, mpStatus, paidAmount } = p
    const registrar = () => intento({
      mp_http_status: p.statusCode, mp_status: mpStatus, mp_status_detail: p.detail, mp_payment_id: paymentId, payment_type_id: p.tipo, amount: quotedTotal,
    })

    // ── Estados no aprobados ─────────────────────────────────────────
    if (mpStatus !== 'approved') {
      const paymentStatus = mpStatus === 'in_process' || mpStatus === 'pending' ? 'pending' : mpStatus === 'rejected' ? 'failed' : 'unknown'
      const { error: e1 } = await supabase.from('core_reservations')
        .update({ status: 'inquiry', payment_status: paymentStatus, payment_method: 'mercadopago', payment_id: paymentId })
        .eq('id', reservation_id).eq('status', 'inquiry')
      if (e1) console.error('Failed to update reservation:', reservation_id, e1)
      // rechazo definitivo → se puede reintentar; pendiente → bloquea otro cobro; estado desconocido → incierto (se verifica primero)
      await mc(paymentStatus === 'failed' ? 'liberado' : paymentStatus === 'pending' ? 'pendiente' : 'incierto', { ref: paymentId })
      console.log(`[PROCESS-PAYMENT] Pago procesado: reservation_id=${reservation_id}, payment_id=${paymentId}, status=${mpStatus}`)
      await registrar()
      return jsonOk({ status: paymentStatus === 'pending' ? 'pending' : mpStatus === 'rejected' ? 'rejected' : 'unknown', payment_id: paymentId, amount: quotedTotal })
    }

    // ── Aprobado: coherencia importe / moneda / referencia / identificador ──────────────────
    const paidRounded = Number.isFinite(Number(paidAmount)) ? Math.round(Number(paidAmount)) : null
    const coherente = mismoImporte(paidAmount, quotedTotal)
      && String(p.currency ?? '').toUpperCase() === 'CLP'
      && String(p.extRef ?? '') === reservation_id
      && String(paymentId).length > 0

    let enRevision: 'datos_incoherentes' | 'conflicto_de_fechas' | 'pago_duplicado' | 'segundo_pago_aprobado' | 'error_bd' | 'estado_inesperado' | 'no_verificado' | null = null
    let justConfirmed = false

    // Deja el pago aprobado identificado para resolución manual (reserva en 'inquiry' con payment_status 'paid_conflict').
    const pasarARevision = async (conPaymentId: boolean) => {
      const { data, error } = await supabase.from('core_reservations')
        .update({ status: 'inquiry', payment_status: 'paid_conflict', payment_method: 'mercadopago', paid_amount: paidRounded, payment_url: null, ...(conPaymentId ? { payment_id: String(paymentId) } : {}) })
        .eq('id', reservation_id).eq('status', 'inquiry').select('id')
      if (error) console.error('[PROCESS-PAYMENT] No se pudo marcar paid_conflict:', error?.message)
      return !error && (data?.length ?? 0) > 0
    }

    if (!coherente) {
      enRevision = 'datos_incoherentes'
      await pasarARevision(true)
    } else {
      const { data: filas, error: updateErr } = await supabase.from('core_reservations')
        .update({ status: 'confirmed', payment_status: 'paid', payment_method: 'mercadopago', payment_id: String(paymentId), paid_amount: quotedTotal })
        // Guard atómico: solo una reserva en 'inquiry' se modifica; el trigger rechaza (23P01) confirmar una ocupación ya tomada.
        .eq('id', reservation_id).eq('status', 'inquiry').select('id')

      if (updateErr && esConflictoDeReserva(updateErr)) { enRevision = 'conflicto_de_fechas'; await pasarARevision(true) }
      else if (updateErr && esViolacionUnica(updateErr)) { enRevision = 'pago_duplicado' }
      else if (updateErr) { enRevision = 'error_bd'; await pasarARevision(true) } // mejor esfuerzo: si la base falla, la incidencia/alerta lo cubre
      else {
        // Verificación explícita: se lee la reserva y se comprueba que ESTE pago quedó asociado a la reserva confirmada.
        const { data: v, error: vErr } = await supabase.from('core_reservations').select('status, payment_status, payment_id').eq('id', reservation_id).maybeSingle()
        const confirmada = !vErr && v?.status === 'confirmed' && v?.payment_status === 'paid' && String(v?.payment_id) === String(paymentId)
        if (confirmada) justConfirmed = (filas?.length ?? 0) > 0
        else if (!vErr && v?.status === 'confirmed' && v?.payment_id && String(v.payment_id) !== String(paymentId)) enRevision = 'segundo_pago_aprobado'
        else if (vErr) enRevision = 'no_verificado'
        else enRevision = 'estado_inesperado'
      }
    }

    // El dinero ya se cobró: pase lo que pase NO se autoriza otro cobro sobre esta reserva.
    await mc('aprobado', { ref: String(paymentId) })

    if (enRevision) {
      console.error(`[PROCESS-PAYMENT] PAGO APROBADO EN REVISIÓN (${enRevision}): reservation_id=${reservation_id}, payment_id=${paymentId}`)
      // Evidencia persistente en la base (no depende del correo); la alerta sale solo la primera vez que se registra.
      const nueva = await registrarIncidencia(supabase, {
        reservationId: reservation_id, paymentId: String(paymentId), motivo: enRevision, monto: paidRounded, moneda: String(p.currency ?? ''), origen: 'process-payment',
        detalle: `Pago aprobado por Mercado Pago no confirmado automáticamente (${enRevision}). Importe cotizado ${quotedTotal} CLP.`,
      })
      if (nueva !== false) {
        await alertarOperacion(
          'Pago aprobado que requiere resolución manual',
          `Reserva: ${reservation_id}\nPago Mercado Pago: ${paymentId}\nMonto: ${paidAmount} ${String(p.currency ?? '')}\nMotivo: ${enRevision}\n` +
          (nueva === null ? 'ATENCIÓN: no se pudo registrar la incidencia en la base; este aviso es la única constancia aparte de Mercado Pago (external_reference = id de la reserva).\n' : 'Evidencia registrada en core_payment_incidents.\n') +
          'La reserva NO se confirmó automáticamente y no ocupa la unidad una segunda vez. Resolver a mano: reembolsar o reubicar al huésped.',
        )
      }
      await registrar()
      // Al cliente: el pago está en revisión (no «confirmada») y no debe pagar de nuevo.
      return jsonOk({ status: 'pending', in_review: true, payment_id: paymentId, amount: quotedTotal })
    }

    // ── Pago realmente aplicado: correo al huésped y aviso a Karina ─────────────────────────────
    sendGuestConfirmationEmail(supabase, reservation_id, payer_email, Number(paidAmount))
      .catch(err => console.error('[GUEST-EMAIL] Unhandled error:', err))
    if (justConfirmed) {
      notifyKarinaConfirmed(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, reservation_id)
        .catch(err => console.error('[PROCESS-PAYMENT] Unhandled notify error:', err))
    }
    console.log(`[PROCESS-PAYMENT] Pago procesado: reservation_id=${reservation_id}, payment_id=${paymentId}, status=${mpStatus}`)
    await registrar()
    return jsonOk({ status: 'approved', payment_id: paymentId, amount: quotedTotal })
  }

  // Cobro ya aprobado en Mercado Pago, aclarado tras un resultado incierto: no se vuelve a cobrar.
  if (estadoCobro.aclarado) {
    const a = estadoCobro.aclarado
    return await resolver({ paymentId: a.id, mpStatus: 'approved', paidAmount: a.amount, currency: a.currency, extRef: a.externalRef, statusCode: 200 })
  }

  const paymentPayload: any = {
    transaction_amount: quotedTotal,
    token: token,
    description: `Reserva ${unitCode || reservation.unit_id} ${formatDate(reservation.check_in)} - ${formatDate(reservation.check_out)}`,
    installments: installments,
    payment_method_id: payment_method_id,
    payer: {
      email: payer_email,
    },
    external_reference: reservation_id,
    notification_url: mpWebhookUrl,
  }

  // Only add identification if provided
  if (identification_type && identification_number) {
    paymentPayload.payer.identification = {
      type: identification_type,
      number: identification_number,
    }
  }

  // Only add issuer_id if provided
  if (issuer_id !== null && !isNaN(issuer_id)) {
    paymentPayload.issuer_id = issuer_id
  }

  // Log mínimo del intento: NUNCA se loguea el token de tarjeta, el correo ni la
  // identificación del pagador (el payload completo ya no se imprime).
  console.log('[PROCESS-PAYMENT] Intento de pago:', JSON.stringify({
    reservation_id,
    amount: quotedTotal,
    installments,
    payment_method_id,
    has_issuer: paymentPayload.issuer_id !== undefined,
    has_identification: Boolean(paymentPayload.payer?.identification),
  }))

  // Resultado incierto (timeout, corte, respuesta ilegible o 5xx): el cobro pudo haberse realizado. NO se libera el derecho de cobro:
  // el siguiente intento verifica primero en Mercado Pago.
  const incierto = async (error_code: string, extra: Record<string, unknown> = {}) => {
    await mc('incierto')
    await intento({ error_code, amount: quotedTotal, ...extra })
    return new Response(JSON.stringify({ error: 'Payment status uncertain: do not retry yet', code: 'payment_uncertain' }), {
      status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders },
    })
  }

  // ── 4. Call Mercado Pago API ───────────────────────────────────────────
  let mpResponse: Response
  let rawBodyText: string
  try {
    mpResponse = await fetch(MP_API_ENDPOINT, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${mpAccessToken}`,
        'X-Idempotency-Key': `${reservation_id}:${await huellaCorta(token)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(paymentPayload),
      signal: AbortSignal.timeout(25_000),
    })
    // Se lee el body como texto crudo; ni el body ni los headers se imprimen (traen correo, identificación y datos de tarjeta).
    rawBodyText = await mpResponse.text()
  } catch (e) {
    console.error('Network error / timeout calling Mercado Pago:', (e as Error)?.name)
    return await incierto('mp_network')
  }

  // ── 5. Handle Mercado Pago response ────────────────────────────────────
  const statusCode = mpResponse.status
  console.log(`[PROCESS-PAYMENT][DIAG] MP http_status real=${statusCode}`)

  let responseData: any
  try {
    responseData = JSON.parse(rawBodyText)
  } catch (e) {
    console.error('Mercado Pago response parse error (status=' + statusCode + ')')
    // Un 4xx ilegible no cobró; un 2xx/5xx ilegible puede haber cobrado.
    if (statusCode >= 400 && statusCode < 500) {
      await mc('liberado')
      await intento({ error_code: 'mp_parse', mp_http_status: statusCode, amount: quotedTotal })
      return jsonError('Invalid response from payment provider', 502)
    }
    return await incierto('mp_parse', { mp_http_status: statusCode })
  }

  if (!mpResponse.ok) {
    console.error(`Mercado Pago error (status=${statusCode}):`, JSON.stringify({
      message: responseData?.message,
      error: responseData?.error,
      cause: Array.isArray(responseData?.cause) ? responseData.cause.map((c: any) => ({ code: c?.code, description: c?.description })) : undefined,
    }))
    const primeraCausa = Array.isArray(responseData?.cause) ? responseData.cause[0] : null
    const errInfo = {
      mp_http_status: statusCode,
      error_code: primeraCausa?.code != null ? String(primeraCausa.code) : null,
      error_message: primeraCausa?.description || responseData?.message || null,
    }
    if (statusCode >= 500) return await incierto(errInfo.error_code ?? 'mp_5xx', errInfo)
    // Rechazo definitivo de la solicitud (4xx): no hubo cobro, se puede reintentar.
    await mc('liberado')
    await intento({ ...errInfo, amount: quotedTotal })
    const detail = responseData?.message || responseData?.cause?.[0]?.description || 'Unknown error'
    return jsonError(`Payment provider error: ${detail}`, 502)
  }

  const paymentId = responseData.id
  const mpStatus = responseData.status

  if (!paymentId || !mpStatus) {
    console.error('Mercado Pago response missing id or status; campos recibidos:', Object.keys(responseData ?? {}).join(','))
    return await incierto('mp_missing_fields', { mp_http_status: statusCode })
  }

  return await resolver({
    paymentId: String(paymentId), mpStatus, paidAmount: responseData.transaction_amount, currency: responseData.currency_id,
    extRef: responseData.external_reference, statusCode, detail: responseData.status_detail, tipo: responseData.payment_type_id,
  })
})
