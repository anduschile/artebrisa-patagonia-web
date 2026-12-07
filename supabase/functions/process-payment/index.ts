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
import { consultaVencida, totalVerificado, mismoImporte, esConflictoDeReserva, esViolacionUnica, alertarOperacion, huellaCorta } from '../_shared/reservas-pago.ts'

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

  const unitCode = Array.isArray(reservation.core_units)
    ? reservation.core_units[0]?.code
    : reservation.core_units?.code

  // ── 3. Prepare Mercado Pago payment payload ────────────────────────────
  const mpAccessToken = Deno.env.get('MP_ACCESS_TOKEN')
  const mpWebhookUrl = Deno.env.get('MP_WEBHOOK_URL')

  if (!mpAccessToken || !mpWebhookUrl) {
    console.error('Missing Mercado Pago configuration secrets')
    return jsonError('Server misconfiguration', 500)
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

  console.log(`[PROCESS-PAYMENT] Iniciando pago: reservation_id=${reservation_id}, amount=${quotedTotal}`)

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

  // ── 4. Call Mercado Pago API ───────────────────────────────────────────
  let mpResponse: Response
  try {
    mpResponse = await fetch(MP_API_ENDPOINT, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${mpAccessToken}`,
        'X-Idempotency-Key': `${reservation_id}:${await huellaCorta(token)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(paymentPayload),
    })
  } catch (e) {
    console.error('Network error calling Mercado Pago:', e)
    await intento({ error_code: 'mp_network', amount: quotedTotal })
    return jsonError('Failed to connect to payment provider', 502)
  }

  // ── 5. Handle Mercado Pago response ────────────────────────────────────
  const statusCode = mpResponse.status

  // Leemos el body como texto crudo ANTES de intentar parsearlo. Solo se loguea
  // el http_status real que devolvió Mercado Pago: ni el body ni los headers se
  // imprimen (traen correo, identificación y datos parciales de la tarjeta).
  const rawBodyText = await mpResponse.text()
  console.log(`[PROCESS-PAYMENT][DIAG] MP http_status real=${statusCode}`)

  let responseData: any

  try {
    responseData = JSON.parse(rawBodyText)
  } catch (e) {
    console.error('Mercado Pago response parse error (status=' + statusCode + '):', e)
    await intento({ error_code: 'mp_parse', mp_http_status: statusCode, amount: quotedTotal })
    return jsonError('Invalid response from payment provider', 502)
  }

  if (!mpResponse.ok) {
    console.error(`Mercado Pago error (status=${statusCode}):`, JSON.stringify({
      message: responseData?.message,
      error: responseData?.error,
      cause: Array.isArray(responseData?.cause) ? responseData.cause.map((c: any) => ({ code: c?.code, description: c?.description })) : undefined,
    }))
    const primeraCausa = Array.isArray(responseData?.cause) ? responseData.cause[0] : null
    await intento({
      mp_http_status: statusCode,
      amount: quotedTotal,
      error_code: primeraCausa?.code != null ? String(primeraCausa.code) : null,
      error_message: primeraCausa?.description || responseData?.message || null,
    })
    const detail = responseData?.message || responseData?.cause?.[0]?.description || 'Unknown error'
    return jsonError(`Payment provider error: ${detail}`, 502)
  }

  const paymentId = responseData.id
  const mpStatus = responseData.status

  if (!paymentId || !mpStatus) {
    console.error('Mercado Pago response missing id or status; campos recibidos:', Object.keys(responseData ?? {}).join(','))
    await intento({ error_code: 'mp_missing_fields', mp_http_status: statusCode, amount: quotedTotal })
    return jsonError('Invalid payment provider response', 502)
  }

  const paidAmount = responseData.transaction_amount

  // ── 6. Map Mercado Pago status to our database schema ──────────────────
  let dbStatus: string
  let paymentStatus: string

  if (mpStatus === 'approved') {
    dbStatus = 'confirmed'
    paymentStatus = 'paid'
  } else if (mpStatus === 'in_process' || mpStatus === 'pending') {
    dbStatus = 'inquiry'
    paymentStatus = 'pending'
  } else if (mpStatus === 'rejected') {
    dbStatus = 'inquiry'
    paymentStatus = 'failed'
  } else {
    dbStatus = 'inquiry'
    paymentStatus = 'unknown'
  }

  // ── 7. Update reservation with payment info ────────────────────────────
  const updatePayload: any = {
    status: dbStatus,
    payment_status: paymentStatus,
    payment_method: 'mercadopago',
    payment_id: paymentId,
  }

  if (paymentStatus === 'paid') {
    updatePayload.paid_amount = quotedTotal
  }

  // Guard atómico: solo se modifica una reserva que sigue en 'inquiry'. Una 'confirmed' (p. ej. ya confirmada por el webhook),
  // 'blocked' o 'cancelled' nunca se pisa. Además el trigger de la base rechaza (23P01) confirmar una ocupación que ya tomó otra reserva.
  let { data: updatedRows, error: updateErr } = await supabase
    .from('core_reservations')
    .update(updatePayload)
    .eq('id', reservation_id)
    .eq('status', 'inquiry')
    .select('id')

  let enRevision: 'conflicto' | 'pago_duplicado' | 'estado_inesperado' | null = null
  if (mpStatus === 'approved' && updateErr && esConflictoDeReserva(updateErr)) {
    // Pago aprobado que NO puede confirmar la reserva porque las fechas ya las ocupa otra: queda identificado para resolución
    // manual (reembolso o reubicación) y SIN ocupar la unidad por segunda vez.
    enRevision = 'conflicto'
    const r2 = await supabase.from('core_reservations')
      .update({ status: 'inquiry', payment_status: 'paid_conflict', payment_method: 'mercadopago', payment_id: paymentId, paid_amount: Math.round(Number(paidAmount) || quotedTotal), payment_url: null })
      .eq('id', reservation_id).eq('status', 'inquiry').select('id')
    updateErr = r2.error
    updatedRows = r2.data
  } else if (mpStatus === 'approved' && updateErr && esViolacionUnica(updateErr)) {
    enRevision = 'pago_duplicado'
  } else if (mpStatus === 'approved' && !updateErr && (updatedRows?.length ?? 0) === 0) {
    // Nadie modificó la reserva: ya estaba confirmada por el webhook (normal) o cambió de estado (cancelada, retenida…).
    const { data: actual } = await supabase.from('core_reservations').select('status, payment_status').eq('id', reservation_id).maybeSingle()
    if (!(actual?.status === 'confirmed' && actual?.payment_status === 'paid')) enRevision = 'estado_inesperado'
  }

  if (enRevision) {
    console.error(`[PROCESS-PAYMENT] PAGO APROBADO EN REVISIÓN (${enRevision}): reservation_id=${reservation_id}, payment_id=${paymentId}`)
    await alertarOperacion(
      'Pago aprobado que requiere resolución manual',
      `Reserva: ${reservation_id}
Pago Mercado Pago: ${paymentId}
Monto: ${paidAmount} CLP
Motivo: ${enRevision}
` +
      'La reserva NO se confirmó automáticamente y no ocupa la unidad una segunda vez. Resolver a mano: reembolsar o reubicar al huésped.',
    )
  }

  const justConfirmed = dbStatus === 'confirmed' && !enRevision && (updatedRows?.length ?? 0) > 0

  // ── 8. Correo de confirmación al huésped (fire-and-forget) ─────────────────────────────────
  // Solo con el pago realmente aplicado: ya sea por esta invocación o porque el webhook lo confirmó un instante antes.
  if (mpStatus === 'approved' && !enRevision) {
    sendGuestConfirmationEmail(supabase, reservation_id, payer_email, paidAmount)
      .catch(err => console.error('[GUEST-EMAIL] Unhandled error:', err))
  }

  // ── 8b. Aviso a Karina — solo la primera vez que la reserva pasa a 'confirmed'/'paid' (no si el webhook ya la confirmó) ──
  if (justConfirmed) {
    notifyKarinaConfirmed(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      reservation_id,
    ).catch(err => console.error('[PROCESS-PAYMENT] Unhandled notify error:', err))
  }

  if (updateErr && !enRevision) {
    console.error('Failed to update reservation:', reservation_id, updateErr)
    // Still return success to client because the payment was processed
    console.warn('Returning payment result to client despite DB error — may need manual reconciliation')
  }

  console.log(`[PROCESS-PAYMENT] Pago procesado: reservation_id=${reservation_id}, payment_id=${paymentId}, status=${mpStatus}`)

  // Registro del intento al final: nunca antes de confirmar la reserva en la base.
  await intento({
    mp_http_status: statusCode,
    mp_status: mpStatus,
    mp_status_detail: responseData.status_detail,
    mp_payment_id: paymentId,
    payment_type_id: responseData.payment_type_id,
    amount: quotedTotal,
  })

  return jsonOk({
    status: enRevision ? 'pending' : mpStatus === 'approved' ? 'approved' : mpStatus === 'in_process' || mpStatus === 'pending' ? 'pending' : mpStatus === 'rejected' ? 'rejected' : 'unknown',
    payment_id: paymentId,
    amount: quotedTotal,
  })
})
