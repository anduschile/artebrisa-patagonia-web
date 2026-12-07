import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { motion, AnimatePresence } from 'framer-motion'
import { getWebChannelId } from '../data/channels'
import { findOrCreateGuest } from '../data/guests'
import { getConflicts, createInquiryReservation } from '../data/reservations'
import { cotizarUnidades, searchAlternatives, alternativasActivas } from '../data/units'
import AlternativasAlojamiento, { AlternativasNoVerificadas, SinAlternativas } from './AlternativasAlojamiento'
import { leerParametrosEstadia } from '../data/estadiaUrl'
import { validarCotizacion, cambioDePrecioPendiente } from '../data/cotizacion'
import { formatCLP } from '../data/unitDefaults'
import { WHATSAPP_NUMBER, buildWaUrl } from '../config/contact'
import { capacidadUnidad, enteroDesde, validarHuespedes } from '../data/capacidad'
import { hoyLocal, mananaLocal } from '../lib/fechaLocal'
import { nuevoIdBusqueda, registrarBusqueda, confirmarPresentacion, tramoAnticipacion, mesEntrada } from '../lib/searchLog'
import { UsdEstimate } from './PriceTag'
import { assertWritable } from '../lib/previewGuard'
import { loadMercadoPago } from '../lib/loadMercadoPago'
import {
    trackBeginCheckout, trackPurchaseOnce, trackWhatsappClick, trackCheckAvailability,
    trackPaymentFormReady, trackPaymentFormError, trackPaymentFormTimeout, trackPaymentAttempt, trackPaymentResult,
} from '../lib/analytics'
import { useLang } from '../i18n/LangContext'

// ─── helpers ────────────────────────────────────────────────
// Fecha comercial en la zona horaria del establecimiento (no UTC, no la del navegador).
function todayStr() {
    return hoyLocal()
}
function tomorrowStr() {
    return mananaLocal()
}
function nightCount(ci, co) {
    if (!ci || !co) return 0
    const diff = (new Date(co) - new Date(ci)) / (1000 * 60 * 60 * 24)
    return Math.max(0, diff)
}
function formatDate(str) {
    if (!str) return ''
    const [y, m, d] = str.split('-')
    return `${d}/${m}/${y}`
}
// Fecha para mostrar al huésped, en el idioma de la página. El mensaje de
// WhatsApp (buildWhatsAppMsg) sigue usando formatDate: es para Karina.
const DATE_LOCALES = { en: 'en-US', de: 'de-DE', pt: 'pt-BR' }
function formatDateLocal(str, lang) {
    if (!str) return ''
    const locale = DATE_LOCALES[lang]
    if (!locale) return formatDate(str)
    return new Date(str + 'T12:00:00').toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' })
}
// Idioma del Brick de Mercado Pago (no soporta alemán -> inglés; pt -> pt-BR).
const MP_LOCALES = { es: 'es-CL', en: 'en-US', de: 'en-US', pt: 'pt-BR' }

// Mensaje para Karina (hispanohablante): SIEMPRE en español, sin importar el
// idioma de la página. No pasar por t().
function buildWhatsAppMsg({ unit, reservation, guest }) {
    const lines = [
        `Hola, acabo de solicitar una reserva en *Arte Brisa Patagonia*:`,
        ``,
        `🏠 *Unidad:* ${unit.name || unit.code || unit.id}`,
        `📅 *Check-in:* ${formatDate(reservation.check_in)}`,
        `📅 *Check-out:* ${formatDate(reservation.check_out)}`,
        `🌙 *Noches:* ${nightCount(reservation.check_in, reservation.check_out)}`,
        `👤 *Huéspedes:* ${reservation.adults} adulto${reservation.adults !== 1 ? 's' : ''}${reservation.children ? `, ${reservation.children} niño${reservation.children !== 1 ? 's' : ''}` : ''}`,
        ...(reservation.quoted_total > 0 ? [`💰 *Total estimado:* ${formatCLP(reservation.quoted_total)}`] : []),
        ``,
        `*Contacto:*`,
        `Nombre: ${guest.full_name}`,
        ...(guest.phone ? [`Tel: ${guest.phone}`] : []),
        ...(guest.email ? [`Email: ${guest.email}`] : []),
        ``,
        `🔑 *ID reserva:* #${reservation.id}`,
    ]
    return encodeURIComponent(lines.join('\n'))
}

function guestsLabel(t, adults, children) {
    const a = t('booking.adultsCount', { count: adults })
    return children > 0 ? `${a}, ${t('booking.childrenCount', { count: children })}` : a
}

// ─── Step indicator ──────────────────────────────────────────
function StepDot({ n, active, done }) {
    return (
        <div className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold border-2 transition-colors ${done ? 'bg-green-500 border-green-500 text-white' :
            active ? 'bg-primary-500 border-primary-500 text-white' :
                'bg-white border-slate-300 text-slate-400'
            }`}>
            {done ? '✓' : n}
        </div>
    )
}

// ─── Card Payment Form (Step 3) ──────────────────────────────
function CardPaymentForm({
    reservation_id, priceFirstNight, quotedTotal, unit, guest, checkIn, checkOut,
    adults, children, onPaymentResult, onError, onBack
}) {
    const { t } = useTranslation()
    const lang = useLang()
    const [processing, setProcessing] = useState(false)

    useEffect(() => {
        if (!priceFirstNight) return

        let readyTimer = null
        initializeBrick({
            // Si el formulario no queda listo en 12 s, se mide una sola vez.
            startTimer: () => { readyTimer = setTimeout(() => { readyTimer = null; trackPaymentFormTimeout() }, 12000) },
            stopTimer: () => { if (readyTimer) { clearTimeout(readyTimer); readyTimer = null } },
        })

        return () => {
            if (readyTimer) { clearTimeout(readyTimer); readyTimer = null }
            if (window.cardPaymentBrickController) {
                try {
                    window.cardPaymentBrickController.unmount()
                } catch (e) {
                    console.error('Error unmounting Brick:', e)
                }
            }
        }
    }, [priceFirstNight])

    async function initializeBrick({ startTimer, stopTimer }) {
        const startedAt = performance.now()
        try {
            const mpPublicKey = import.meta.env.VITE_MP_PUBLIC_KEY
            if (!mpPublicKey) {
                trackPaymentFormError({ code: 'missing_public_key' })
                onError(t('booking.errors.mpUnavailable'))
                return
            }

            startTimer()
            await loadMercadoPago()
            window.mp = new window.MercadoPago(mpPublicKey, { locale: MP_LOCALES[lang] || 'es-CL' })

            const bricksBuilder = window.mp.bricks()
            const brickController = await bricksBuilder.create('cardPayment', 'cardPaymentBrick_container', {
                initialization: { amount: quotedTotal },
                customization: {
                    paymentMethods: {
                        excludedPaymentTypes: ['ticket', 'atm'],
                        maxInstallments: 1
                    }
                },
                callbacks: {
                    onReady: () => {
                        stopTimer()
                        trackPaymentFormReady({ ms: performance.now() - startedAt })
                    },
                    onError: (error) => {
                        console.error('Brick error:', error)
                        trackPaymentFormError({ code: error?.type || error?.cause || 'unknown', message: error?.message })
                    },
                    onSubmit: async (cardFormData) => {
                        setProcessing(true)
                        let resultadoReportado = false // evita reportar payment_result dos veces en este intento
                        try {
                            assertWritable() // vista previa: nunca llegar a process-payment
                            const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
                            const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

                            trackPaymentAttempt({
                                payment_method_id: cardFormData.payment_method_id,
                                identification_type: cardFormData.payer?.identification?.type || null,
                            })
                            // Datos de contexto para diagnóstico; un fallo aquí nunca afecta el envío.
                            let clientLang = null
                            let clientTz = null
                            try { clientLang = navigator.language || null } catch (e) { /* noop */ }
                            try { clientTz = Intl.DateTimeFormat().resolvedOptions().timeZone || null } catch (e) { /* noop */ }

                            const res = await fetch(`${supabaseUrl}/functions/v1/process-payment`, {
                                method: 'POST',
                                headers: {
                                    'Authorization': `Bearer ${anonKey}`,
                                    'Content-Type': 'application/json'
                                },
                                body: JSON.stringify({
                                    reservation_id: reservation_id,
                                    token: cardFormData.token,
                                    payment_method_id: cardFormData.payment_method_id,
                                    issuer_id: cardFormData.issuer_id,
                                    installments: cardFormData.installments,
                                    payer_email: guest.email,
                                    identification_type: cardFormData.payer?.identification?.type || null,
                                    identification_number: cardFormData.payer?.identification?.number || null,
                                    client_lang: clientLang,
                                    client_tz: clientTz
                                })
                            })

                            if (!res.ok) {
                                resultadoReportado = true
                                trackPaymentResult({ result: 'http_error', http_status: res.status })
                                const errData = await res.json()
                                // Lote 7: la tarifa cambió desde la cotización → no se cobró nada; se informa el total vigente.
                                if (errData.code === 'price_changed' && errData.current_total) {
                                    onError(t('booking.errors.priceChanged', { amount: formatCLP(errData.current_total, lang) }))
                                    setProcessing(false)
                                    return
                                }
                                onError(t('booking.errors.paymentServer', { message: errData.error || t('booking.errors.paymentUnknown') }))
                                setProcessing(false)
                                return
                            }

                            const result = await res.json()
                            resultadoReportado = true
                            trackPaymentResult({ result: result.status })
                            onPaymentResult(result.status)
                        } catch (e) {
                            if (!resultadoReportado) trackPaymentResult({ result: 'exception' })
                            onError(t('booking.errors.paymentProcess', { message: e.message }))
                            setProcessing(false)
                        }
                    }
                }
            })

            window.cardPaymentBrickController = brickController
        } catch (e) {
            console.error('Error initializing Brick:', e)
            stopTimer()
            trackPaymentFormError({ code: 'init_exception', message: e?.message })
            onError(t('booking.errors.paymentInit', { message: e.message }))
        }
    }

    return (
        <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            className="px-6 pb-6 space-y-4"
        >
            {/* Reservation summary */}
            <div className="bg-slate-50 rounded-xl p-4 text-sm space-y-3 border border-slate-200">
                <div className="font-semibold text-slate-900 mb-3">{guest.fullName}</div>
                <div className="grid grid-cols-2 gap-3 text-xs text-slate-600">
                    <div>
                        <span className="text-slate-500">{t('booking.payment.unit')}</span>
                        <div className="font-semibold text-slate-900">{unit.name || unit.code}</div>
                    </div>
                    <div>
                        <span className="text-slate-500">{t('booking.payment.nights')}</span>
                        <div className="font-semibold text-slate-900">{nightCount(checkIn, checkOut)}</div>
                    </div>
                    <div>
                        <span className="text-slate-500">{t('booking.checkIn')}</span>
                        <div className="font-semibold text-slate-900">{formatDateLocal(checkIn, lang)}</div>
                    </div>
                    <div>
                        <span className="text-slate-500">{t('booking.checkOut')}</span>
                        <div className="font-semibold text-slate-900">{formatDateLocal(checkOut, lang)}</div>
                    </div>
                </div>
                <div className="pt-3 border-t border-slate-200 flex justify-between items-end">
                    <span className="text-slate-500">{t('booking.payment.totalToPay')}</span>
                    <span className="text-2xl font-black text-primary-700">{formatCLP(quotedTotal, lang)}</span>
                </div>
                <UsdEstimate clp={quotedTotal} className="text-right" />
                <p className="text-xs text-slate-500 leading-snug">{t('booking.payment.currencyNote')}</p>
            </div>

            {/* Card Payment Brick container */}
            <div id="cardPaymentBrick_container" />

            {/* Back button */}
            <button
                type="button"
                onClick={onBack}
                disabled={processing}
                className="w-full px-4 py-2.5 border border-slate-300 text-slate-600 text-sm font-semibold rounded-xl hover:bg-slate-50 transition-colors disabled:opacity-50"
            >
                {t('booking.back')}
            </button>
        </motion.div>
    )
}

// ─── Payment Result (Step 3 after payment) ──────────────────
function PaymentResult({ status, onRetry }) {
    const { t } = useTranslation()
    const [emoji, setEmoji] = useState('✓')
    const [title, setTitle] = useState('')
    const [message, setMessage] = useState('')
    const [showRetry, setShowRetry] = useState(false)

    useEffect(() => {
        if (status === 'approved') {
            setEmoji('✓')
            setTitle(t('booking.payment.approvedTitle'))
            setMessage(t('booking.payment.approvedText'))
            setShowRetry(false)
        } else if (status === 'pending') {
            setEmoji('⏱')
            setTitle(t('booking.payment.pendingTitle'))
            setMessage(t('booking.payment.pendingText'))
            setShowRetry(false)
        } else if (status === 'rejected') {
            setEmoji('✕')
            setTitle(t('booking.payment.rejectedTitle'))
            setMessage(t('booking.payment.rejectedText'))
            setShowRetry(true)
        } else {
            setEmoji('⚠')
            setTitle(t('booking.payment.errorTitle'))
            setMessage(t('booking.payment.errorText'))
            setShowRetry(true)
        }
    }, [status, t])

    const bgColor = status === 'approved' ? 'bg-green-100' : status === 'pending' ? 'bg-blue-100' : 'bg-red-100'
    const textColor = status === 'approved' ? 'text-green-600' : status === 'pending' ? 'text-blue-600' : 'text-red-600'
    const dotColor = status === 'approved' ? 'bg-green-500' : status === 'pending' ? 'bg-blue-500' : 'bg-red-500'

    return (
        <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            className="text-center py-6 px-6 space-y-4"
        >
            <div className={`w-14 h-14 ${bgColor} rounded-full flex items-center justify-center mx-auto mb-4`}>
                <div className={`text-2xl ${textColor}`}>{emoji}</div>
            </div>
            <h3 className="text-lg font-black text-slate-900">{title}</h3>
            <p className="text-slate-600 text-sm">{message}</p>
            {showRetry && (
                <button
                    onClick={onRetry}
                    className="w-full py-3 bg-primary-500 hover:bg-primary-600 text-white font-bold rounded-xl transition-colors text-sm"
                >
                    {t('booking.payment.retry')}
                </button>
            )}
        </motion.div>
    )
}

// ─── Confirmation screen ─────────────────────────────────────
function ConfirmationScreen({ reservation, unit, guest }) {
    const { t } = useTranslation()
    const lang = useLang()
    const waMsg = buildWhatsAppMsg({ unit, reservation, guest })

    return (
        <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            className="text-center py-4"
        >
            <div className="w-14 h-14 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#16a34a" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="20 6 9 17 4 12" />
                </svg>
            </div>
            <h3 className="text-lg font-black text-slate-900 mb-1">{t('booking.confirmation.title')}</h3>
            <p className="text-slate-500 text-sm mb-1">
                {t('booking.confirmation.idIntro')}
            </p>
            <p className="font-mono text-primary-600 font-bold text-base mb-4">#{reservation.id}</p>

            <div className="bg-slate-50 rounded-xl p-4 text-left text-sm space-y-1.5 mb-5 border border-slate-200">
                <div className="flex justify-between"><span className="text-slate-500">{t('booking.confirmation.unit')}</span><span className="font-semibold text-slate-800">{unit.name || unit.code}</span></div>
                <div className="flex justify-between"><span className="text-slate-500">{t('booking.checkIn')}</span><span className="font-semibold">{formatDateLocal(reservation.check_in, lang)}</span></div>
                <div className="flex justify-between"><span className="text-slate-500">{t('booking.checkOut')}</span><span className="font-semibold">{formatDateLocal(reservation.check_out, lang)}</span></div>
                <div className="flex justify-between"><span className="text-slate-500">{t('booking.payment.nights')}</span><span className="font-semibold">{nightCount(reservation.check_in, reservation.check_out)}</span></div>
                <div className="flex justify-between"><span className="text-slate-500">{t('booking.confirmation.guests')}</span><span className="font-semibold text-slate-800">{guestsLabel(t, reservation.adults, reservation.children)}</span></div>
                {reservation.quoted_total > 0 && (
                    <div className="flex justify-between pt-2 border-t border-slate-200 mt-1">
                        <span className="text-slate-900 font-bold">{t('booking.estimatedTotal')}</span>
                        <span className="font-black text-primary-700 text-lg">{formatCLP(reservation.quoted_total, lang)}</span>
                    </div>
                )}
            </div>

            <p className="text-xs text-slate-500 mb-4">
                {t('booking.confirmation.contactNote')}
            </p>
            <a
                href={`https://wa.me/${WHATSAPP_NUMBER}?text=${waMsg}`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => trackWhatsappClick('confirmation_screen')}
                className="flex items-center justify-center gap-2 w-full py-3 bg-green-500 hover:bg-green-600 text-white font-bold rounded-xl transition-colors"
            >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M.057 24l1.687-6.163c-1.041-1.804-1.588-3.849-1.587-5.946.003-6.556 5.338-11.891 11.893-11.891 3.181.001 6.167 1.24 8.413 3.488 2.245 2.248 3.481 5.236 3.48 8.414-.003 6.557-5.338 11.892-11.893 11.892-1.99-.001-3.951-.5-5.688-1.448l-6.305 1.654zm6.597-3.807c1.676.995 3.276 1.591 5.392 1.592 5.448 0 9.886-4.434 9.889-9.885.002-5.462-4.415-9.89-9.881-9.892-5.452 0-9.887 4.434-9.889 9.884-.001 2.225.651 3.891 1.746 5.634l-.999 3.648 3.742-.981zm11.387-5.464c-.074-.124-.272-.198-.57-.347-.297-.149-1.758-.868-2.031-.967-.272-.099-.47-.149-.669.149-.198.297-.768.967-.941 1.165-.173.198-.347.223-.644.074-.297-.149-1.255-.462-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.297-.347.446-.521.151-.172.2-.296.3-.495.099-.198.05-.372-.025-.521-.075-.148-.669-1.611-.916-2.206-.242-.579-.487-.501-.669-.51l-.57-.01c-.198 0-.52.074-.792.372s-1.04 1.016-1.04 2.479 1.065 2.876 1.213 3.074c.149.198 2.095 3.2 5.076 4.487.709.306 1.263.489 1.694.626.712.226 1.36.194 1.872.118.571-.085 1.758-.719 2.006-1.413.248-.695.248-1.29.173-1.414z" /></svg>
                {t('booking.confirmation.whatsappCta')}
            </a>
        </motion.div>
    )
}

// ─── Main widget ─────────────────────────────────────────────
export default function ReservationWidget({ unit }) {
    const { t } = useTranslation()
    const lang = useLang()
    const [step, setStep] = useState(1) // 1=dates, 2=guest, 3=payment
    // Continuidad desde el buscador: fechas y total de personas llegan por URL (validados); lo inválido se descarta.
    const { search: urlSearch } = useLocation()
    const [prefill] = useState(() => leerParametrosEstadia(urlSearch, todayStr()))
    const prefillOk = prefill?.ok ? prefill : null
    const [checkIn, setCheckIn] = useState(prefillOk?.checkIn ?? tomorrowStr())
    const [checkOut, setCheckOut] = useState(prefillOk?.checkOut ?? '')
    // El buscador solo conoce el total de personas: no se inventa la distribución; todos entran como adultos
    // (mínimo válido) y el visitante indica cuántos son niños, manteniendo el total solicitado.
    const [totalFijo, setTotalFijo] = useState(prefillOk?.guests ?? null)
    const [adults, setAdults] = useState(prefillOk?.guests ?? 1)
    const [children, setChildren] = useState(0)
    const [avisoUrl, setAvisoUrl] = useState(() => prefill && !prefill.ok)
    const [precioAceptado, setPrecioAceptado] = useState(null) // { unitId, checkIn, checkOut, total } exactos aceptados
    const [reintentoTarifas, setReintentoTarifas] = useState(0)
    const [fullName, setFullName] = useState('')
    const [email, setEmail] = useState('')
    const [phone, setPhone] = useState('')
    const [notes, setNotes] = useState('')
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState(null)
    const [conflictMsg, setConflictMsg] = useState(null)
    const [capacityMax, setCapacityMax] = useState(null) // capacidad de la unidad cuando se excede
    const [quoteState, setQuoteState] = useState(null) // { key, status: 'loading'|'ok'|'error', data }
    const [fieldErrors, setFieldErrors] = useState({ phone: null, email: null })
    const [done, setDone] = useState(null) // { reservation, guest }
    const [reservationId, setReservationId] = useState(null)
    const [priceFirstNight, setPriceFirstNight] = useState(null)
    const [paymentResult, setPaymentResult] = useState(null)

    const nights = nightCount(checkIn, checkOut)

    // purchase — SOLO cuando el pago queda definitivamente aprobado y el
    // huésped lo ve en este mismo paso (Card Payment Brick, flujo síncrono).
    useEffect(() => {
        if (paymentResult === 'approved' && reservationId) {
            trackPurchaseOnce({
                transactionId: reservationId,
                value: quote.total,
                items: [{ item_id: unit.id, item_name: unit.name }],
            })
        }
    }, [paymentResult, reservationId])

    // Cotización: lógica común con el buscador (src/data/cotizacion.js). Solo vale el resultado de la consulta
    // vigente (la clave coincide con las fechas actuales): un cambio rápido de fechas descarta respuestas viejas.
    const quoteKey = `${unit.id}|${checkIn}|${checkOut}`
    useEffect(() => {
        if (!(nights > 0) || !unit.id) { setQuoteState(null); return }
        let vigente = true
        setQuoteState({ key: quoteKey, status: 'loading', data: null })
        cotizarUnidades([unit], { check_in: checkIn, check_out: checkOut })
            .then(m => {
                const d = m.get(unit.id) ?? null
                // La cotización lleva la unidad y las fechas con que se calculó: se revalida antes de usarla.
                if (vigente) setQuoteState({ key: quoteKey, status: 'ok', data: d ? { ...d, unitId: unit.id, checkIn, checkOut } : null })
            })
            .catch(err => {
                console.error('Error calculating price:', err)
                if (vigente) setQuoteState({ key: quoteKey, status: 'error', data: null })
            })
        return () => { vigente = false }
    }, [checkIn, checkOut, unit.id, reintentoTarifas])

    const quoteActual = quoteState && quoteState.key === quoteKey ? quoteState : null
    const quote = {
        loading: nights > 0 && (!quoteActual || quoteActual.status === 'loading'),
        error: quoteActual?.status === 'error',
        total: quoteActual?.data?.total ?? 0,
        avg: quoteActual?.data?.avg ?? 0,
        nights: quoteActual?.data?.nights ?? 0,
        perNight: quoteActual?.data?.perNight ?? [],
    }
    // Validación integral: sin ella (tarifa base 0/ausente, noches sin precio, datos de otra unidad o fechas)
    // no hay cotización utilizable: no se avanza, no se escribe nada y no se inventa un precio.
    const validez = nights > 0 && !quote.loading && !quote.error
        ? validarCotizacion(quoteActual?.data, { unitId: unit.id, checkIn, checkOut }) : { ok: false, motivo: 'pendiente' }
    quote.valida = validez.ok
    quote.invalida = nights > 0 && !quote.loading && !quote.error && !validez.ok
    if (!quote.valida) { quote.total = 0; quote.avg = 0; quote.perNight = [] }

    // Si el total ya no coincide con el de la búsqueda (mismas fechas), se informa antes de continuar.
    // La aceptación vale solo para unidad, fechas e importe exactos: si cambia la cotización, se vuelve a pedir.
    const cambioPrecio = quote.valida
        ? cambioDePrecioPendiente({ prefill: prefillOk, vigente: { unitId: unit.id, checkIn, checkOut, total: quote.total }, aceptada: precioAceptado })
        : null

    // Estado vigente para descartar respuestas asíncronas de otro rango o de otra cantidad de personas.
    const claveDisp = `${unit.id}|${checkIn}|${checkOut}|${Number(adults)}|${Number(children)}`
    const claveDispRef = useRef(claveDisp)
    claveDispRef.current = claveDisp
    // Generación incremental: cada consulta toma un número y solo vale mientras siga siendo el vigente. Así una
    // respuesta vieja se descarta aunque el visitante vuelva a las mismas fechas (A → B → A tiene la misma clave).
    const generacionRef = useRef(0)
    const [presentacion, setPresentacion] = useState(null) // { id, gen, registrada }: resultado de «Verificar disponibilidad» ya mostrado
    const enviandoRef = useRef(false) // envío de la solicitud en curso (síncrono: cubre doble clic y Enter repetido)
    // Alternativas (Lote 5): solo cuando la unidad no está disponible o no cabe el grupo. { estado, etapa, alternativas, gen }
    const [alt, setAlt] = useState(null)
    const [avisoFechas, setAvisoFechas] = useState(false) // se acaban de cargar fechas alternativas: falta verificarlas
    const seleccionRef = useRef(false)
    // Cada cálculo toma además un número propio: consultas repetidas dentro de la MISMA generación (p. ej. varios clics por exceso de
    // capacidad) no pueden pisarse con una respuesta antigua. Las alternativas llevan la clave (unidad, fechas, personas) de su cálculo.
    const altTokenRef = useRef(0)
    async function cargarAlternativasFicha({ gen, checkIn: ci, checkOut: co, guests }) {
        if (!alternativasActivas()) return // interruptor VITE_ALTERNATIVAS=false: comportamiento previo
        const token = ++altTokenRef.current
        const clave = claveDispRef.current
        const vigente = () => token === altTokenRef.current && gen === generacionRef.current && clave === claveDispRef.current
        setAlt({ estado: 'cargando', gen, clave })
        try {
            const r = await searchAlternatives({ checkIn: ci, checkOut: co, guests, hoy: todayStr(), unidadSolicitadaId: unit.id })
            if (!vigente()) return // el visitante ya cambió fechas o personas, o hay una consulta más nueva: respuesta obsoleta
            setAlt({ estado: r.estado === 'ok' ? 'ok' : r.estado === 'sin_alternativas' ? 'sin_alternativas' : 'nada', etapa: r.etapa, alternativas: r.alternativas, gen, clave, huespedes: guests, entrada: ci, salida: co }) // 'nada': capacidad o entrada inválida (ya informadas arriba)
        } catch (err) {
            console.error('No se pudieron verificar las alternativas:', err)
            if (vigente()) setAlt({ estado: 'error', gen, clave, huespedes: guests, entrada: ci, salida: co })
        }
    }
    // Solo se muestran las alternativas calculadas para la unidad, fechas y personas vigentes.
    const altVigente = alt && alt.clave === claveDisp ? alt : null
    // Fechas alternativas de ESTA unidad: se cargan en el formulario; el visitante vuelve a verificar con el botón habitual.
    function seleccionarAlternativa(a) {
        seleccionRef.current = true
        setError(null); setCapacityMax(null)
        setCheckIn(a.checkIn); setCheckOut(a.checkOut)
    }
    // Confirmación de presentación (Lote 4): después de que React pintó el resultado (paso 2, «no disponible», error o
    // exceso de capacidad) y solo si ninguna fecha ni persona cambió desde entonces (misma generación).
    useEffect(() => {
        if (!presentacion || presentacion.gen !== generacionRef.current) return
        confirmarPresentacion(presentacion.id, presentacion.registrada)
    }, [presentacion])

    useEffect(() => {
        // Cualquier cambio de fechas o personas invalida avisos y consultas de disponibilidad anteriores.
        generacionRef.current += 1
        altTokenRef.current += 1
        setConflictMsg(null)
        setAlt(null)
        setAvisoFechas(seleccionRef.current)
        seleccionRef.current = false
        if (step === 1) setLoading(false)
    }, [claveDisp])

    // Al llegar desde el buscador se vuelven a verificar capacidad y disponibilidad (misma lógica del Lote 2).
    useEffect(() => {
        if (!prefillOk || !unit.id) return
        let vigente = true
        const err = validateDates()
        if (err) {
            const g = validarHuespedes({ adults, children, capacidad: capacidadUnidad(unit) })
            if (!g.ok && g.motivo === 'excede') {
                setCapacityMax(g.max)
                cargarAlternativasFicha({ gen: generacionRef.current, checkIn: prefillOk.checkIn, checkOut: prefillOk.checkOut, guests: Number(adults) + Number(children) })
            }
            setError(err)
            return
        }
        const clave = claveDispRef.current
        const gen = generacionRef.current
        const vigenteAun = () => vigente && claveDispRef.current === clave && generacionRef.current === gen
        getConflicts({ unit_id: unit.id, check_in: prefillOk.checkIn, check_out: prefillOk.checkOut })
            .then(c => {
                if (!vigenteAun() || c.length === 0) return
                setConflictMsg(t('booking.errors.unavailable'))
                cargarAlternativasFicha({ gen, checkIn: prefillOk.checkIn, checkOut: prefillOk.checkOut, guests: Number(adults) + Number(children) })
            })
            .catch(e => { if (vigenteAun()) setError(t('booking.errors.availability', { message: e.message })) })
        return () => { vigente = false }
    }, [unit.id])

    // Step 1 validation
    function validateDates() {
        if (!checkIn) return t('booking.errors.checkInRequired')
        if (!checkOut) return t('booking.errors.checkOutRequired')
        if (checkOut <= checkIn) return t('booking.errors.dateOrder')
        const g = validarHuespedes({ adults, children, capacidad: capacidadUnidad(unit) })
        if (!g.ok) {
            if (g.motivo === 'adultos') return t('booking.errors.adultsMin')
            if (g.motivo === 'ninos') return t('booking.errors.childrenMin')
            if (g.motivo === 'desconocida') return t('booking.errors.capacityUnknown')
            if (g.motivo === 'excede') return t('booking.errors.overCapacity', { max: g.max })
            return t('booking.errors.guestsInvalid')
        }
        return null
    }

    async function handleCheckAvailability(e) {
        e.preventDefault()
        const err = validateDates()
        setCapacityMax(null)
        if (err) {
            const g = validarHuespedes({ adults, children, capacidad: capacidadUnidad(unit) })
            if (!g.ok && g.motivo === 'excede') {
                setCapacityMax(g.max)
                // Exceso de capacidad con fechas válidas: búsqueda iniciada por el visitante, sin disponibilidad por capacidad
                // (distinto de ocupación y de un error técnico). Se registra una vez por intento explícito.
                if (nights > 0) {
                    const id = nuevoIdBusqueda()
                    const registrada = registrarBusqueda({ id, source: 'web_unit', scope: 'unit', lang, checkIn, checkOut, guests: Number(adults) + Number(children), resultado: { tipo: 'ninguna', motivo: 'capacity' } })
                    setError(err)
                    setPresentacion({ id, gen: generacionRef.current, registrada })
                    cargarAlternativasFicha({ gen: generacionRef.current, checkIn, checkOut, guests: Number(adults) + Number(children) })
                    return
                }
            }
            setError(err)
            return
        }
        // Búsqueda explícita que NO llega a comprobar disponibilidad (Lote 4): se registra como «disponibilidad no verificada»,
        // distinguiendo la causa. No se afirma disponibilidad ni se inventa ningún importe. El comportamiento del formulario no cambia.
        const noVerificada = codigo => {
            const id = nuevoIdBusqueda()
            const registrada = registrarBusqueda({ id, source: 'web_unit', scope: 'unit', lang, checkIn, checkOut, guests: Number(adults) + Number(children), resultado: { tipo: 'error', codigo } })
            setPresentacion({ id, gen: generacionRef.current, registrada })
        }
        if (quote.loading) { setError(t('booking.errors.quoteLoading')); noVerificada('availability_unverified'); return }
        if (quote.error) { setError(t('booking.errors.quoteError')); noVerificada('rates_error'); return }
        if (!quote.valida) { setError(t('booking.errors.quoteInvalid')); noVerificada('quote_invalid'); return }
        if (cambioPrecio) { setError(null); noVerificada('availability_unverified'); return } // el aviso de cambio de precio está a la vista: debe aceptarse
        setError(null)
        setConflictMsg(null)
        setLoading(true)
        const clave = claveDispRef.current
        const gen = ++generacionRef.current
        const vigenteAun = () => claveDispRef.current === clave && generacionRef.current === gen
        // Registro interno (Lote 4): una fila por búsqueda iniciada con este botón, con el resultado real.
        // No se registran la comprobación automática de llegada ni la doble verificación previa al pago.
        const id = nuevoIdBusqueda()
        const meta = { id, source: 'web_unit', scope: 'unit', lang, checkIn, checkOut, guests: Number(adults) + Number(children) }
        let registrada = Promise.resolve(false), yaRegistrada = false
        const registrar = resultado => { if (yaRegistrada) return; yaRegistrada = true; registrada = registrarBusqueda({ ...meta, resultado }) }
        try {
            const conflicts = await getConflicts({ unit_id: unit.id, check_in: checkIn, check_out: checkOut })
            // Si mientras tanto cambiaron fechas o personas (aunque hayan vuelto a las mismas) o hay una consulta más
            // nueva, esta respuesta es obsoleta: se descarta.
            registrar(conflicts.length > 0
                ? { tipo: 'ninguna', motivo: 'occupied' }
                : { tipo: 'disponible', unidades: [{ code: unit.code, total: quote.total }] }) // obsoleta o no, se registra lo comprobado
            if (!vigenteAun()) return
            trackCheckAvailability({
                unitId: unit.id,
                unitName: unit.name,
                guests: Number(adults) + Number(children),
                nights,
                available: conflicts.length === 0,
                resultCount: conflicts.length === 0 ? 1 : 0,
                pageType: 'unit_detail',
                checkInMonth: mesEntrada(checkIn),
                leadTimeBucket: tramoAnticipacion(checkIn, todayStr()),
                searchSource: 'web_unit',
            })
            if (conflicts.length > 0) {
                setConflictMsg(t('booking.errors.unavailable'))
                cargarAlternativasFicha({ gen, checkIn, checkOut, guests: Number(adults) + Number(children) })
            } else {
                setStep(2)
            }
            setPresentacion({ id, gen, registrada })
        } catch (e) {
            registrar({ tipo: 'error', codigo: 'availability_error' })
            if (vigenteAun()) {
                setError(t('booking.errors.availability', { message: e.message }))
                setPresentacion({ id, gen, registrada })
            }
        } finally {
            if (vigenteAun()) setLoading(false)
        }
    }

    async function handleSubmit(e) {
        e.preventDefault()
        if (enviandoRef.current) return // ya hay un envío en curso desde este formulario
        if (!unit?.id) { setError(t('booking.errors.noUnit')); return }
        if (!validarHuespedes({ adults, children, capacidad: capacidadUnidad(unit) }).ok) { setStep(1); setError(validateDates() || t('booking.errors.guestsInvalid')); return }
        if (quote.loading || quote.error) { setStep(1); setError(t(quote.error ? 'booking.errors.quoteError' : 'booking.errors.quoteLoading')); return }
        // Antes de CUALQUIER escritura (huésped o reserva): cotización válida y cambio de precio aceptado.
        if (!quote.valida) { setStep(1); setError(t('booking.errors.quoteInvalid')); return }
        if (cambioPrecio) { setStep(1); setError(null); return }
        if (!fullName.trim()) { setError(t('booking.errors.nameRequired')); return }

        // Teléfono y email son obligatorios: sin al menos uno de los dos no hay
        // forma de contactar al huésped para coordinar check-in/pago (caso real
        // que ya ocurrió). Se valida acá, junto al campo, antes de intentar nada.
        const phoneErr = !phone.trim() ? t('booking.errors.phoneRequired') : null
        const emailErr = !email.trim() ? t('booking.errors.emailRequired') : null
        if (phoneErr || emailErr) {
            setFieldErrors({ phone: phoneErr, email: emailErr })
            setError(t('booking.errors.completeContact'))
            return
        }
        setFieldErrors({ phone: null, email: null })
        setError(null)
        enviandoRef.current = true
        setLoading(true)
        const claveEnvio = claveDispRef.current
        const montoEnvio = quote.total
        const primeraNoche = quote.perNight[0]
        try {
            const [channel_id, guest_id] = await Promise.all([
                getWebChannelId(),
                findOrCreateGuest({ full_name: fullName, email, phone }),
            ])

            // Double-check availability before inserting
            const conflicts = await getConflicts({ unit_id: unit.id, check_in: checkIn, check_out: checkOut })
            // La reserva solo se crea con la misma estadía y el mismo importe que se validaron al enviar.
            if (claveDispRef.current !== claveEnvio) { setStep(1); setLoading(false); return }
            if (conflicts.length > 0) {
                setConflictMsg(t('booking.errors.justTaken'))
                setStep(1)
                setLoading(false)
                cargarAlternativasFicha({ gen: generacionRef.current, checkIn, checkOut, guests: Number(adults) + Number(children) })
                return
            }

            const reservation = await createInquiryReservation({
                unit,
                guest_id,
                channel_id,
                check_in: checkIn,
                check_out: checkOut,
                adults,
                children,
                notes,
                quoted_total: montoEnvio,
                quoted_nights: quote.nights,
                quoted_currency: 'CLP'
            })

            trackBeginCheckout({
                value: quote.total,
                items: [{ item_id: unit.id, item_name: unit.name }],
            })

            // Primera noche de la misma cotización verificada (sin consultas aparte ni respaldo silencioso a la tarifa base)
            const priceFirstNight = primeraNoche

            // Save reservation ID and price, advance to step 3 (payment with Card Payment Brick)
            setReservationId(reservation.id)
            setPriceFirstNight(priceFirstNight)
            setStep(3)
        } catch (e) {
            // Lote 7: la base rechaza (23P01) una ocupación incompatible si otra reserva se adelantó entre la verificación y el insert.
            const precioNuevo = /PRECIO_CAMBIADO:(\d+)/.exec(e.message || '')
            if (/RESERVA_CONFLICTO/.test(e.message || '') || /23P01/.test(e.code || '')) {
                setConflictMsg(t('booking.errors.justTaken'))
                setStep(1)
            } else if (precioNuevo) {
                // Lote 7B: la tarifa vigente difiere del total que el huésped aceptó: no se creó la reserva ni se cobró nada.
                setError(t('booking.errors.priceChanged', { amount: formatCLP(Number(precioNuevo[1]), lang) }))
                setStep(1)
            } else {
                setError(t('booking.errors.createReservation', { message: e.message }))
            }
        } finally {
            enviandoRef.current = false
            setLoading(false)
        }
    }

    if (done) {
        return (
            <div className="bg-white rounded-2xl shadow-xl p-6 border border-slate-100">
                <ConfirmationScreen reservation={done.reservation} unit={unit} guest={done.guest} />
            </div>
        )
    }

    return (
        <div className="bg-white rounded-2xl shadow-xl border border-slate-100 overflow-hidden">
            {/* Header */}
            <div className="bg-gradient-to-r from-primary-600 to-primary-500 px-6 py-4">
                <p className="text-primary-100 text-xs font-semibold uppercase tracking-wider mb-0.5">{t('booking.eyebrow')}</p>
                <h3 className="text-white font-black text-lg leading-tight">{unit.name || unit.code}</h3>
            </div>

            {/* Step indicators */}
            <div className="flex items-center gap-2 px-6 pt-4 pb-2">
                <StepDot n={1} active={step === 1} done={step > 1} />
                <div className="flex-1 h-0.5 bg-slate-200">
                    <div className={`h-full bg-primary-400 transition-all duration-300 ${step > 1 ? 'w-full' : 'w-0'}`} />
                </div>
                <StepDot n={2} active={step === 2} done={step > 2} />
                <div className="flex-1 h-0.5 bg-slate-200">
                    <div className={`h-full bg-primary-400 transition-all duration-300 ${step > 2 ? 'w-full' : 'w-0'}`} />
                </div>
                <StepDot n={3} active={step === 3} done={false} />
            </div>
            <div className="flex justify-between px-6 pb-3 text-[11px] text-slate-400 font-medium">
                <span>{t('booking.stepDates')}</span>
                <span>{t('booking.stepGuest')}</span>
                <span>{t('booking.stepPayment')}</span>
            </div>

            {/* Error / conflict banner */}
            <AnimatePresence>
                {(error || conflictMsg) && (
                    <motion.div
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: 'auto' }}
                        exit={{ opacity: 0, height: 0 }}
                        className="mx-6 mb-3 px-4 py-2.5 bg-red-50 border border-red-200 rounded-xl text-red-700 text-sm"
                    >
                        {error || conflictMsg}
                        {capacityMax !== null && step === 1 && (
                            <a
                                href={buildWaUrl(`Hola! Quisiera consultar por un grupo de ${Number(adults) + Number(children)} personas (${unit.name || unit.code}).`)}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="block mt-1.5 font-semibold underline"
                            >
                                {t('search.overCapacityCta')}
                            </a>
                        )}
                    </motion.div>
                )}
            </AnimatePresence>

            {/* ── Step 1: Dates ── */}
            {step === 1 && (
                <form onSubmit={handleCheckAvailability} className="px-6 pb-6 space-y-4">
                    <div className="grid grid-cols-2 gap-3">
                        <div>
                            <label className="block text-xs font-semibold text-slate-600 mb-1">{t('booking.checkIn')}</label>
                            <input
                                type="date"
                                value={checkIn}
                                min={todayStr()}
                                onChange={e => { setCheckIn(e.target.value); setConflictMsg(null) }}
                                className="w-full border border-slate-300 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-400 focus:border-transparent"
                                required
                            />
                        </div>
                        <div>
                            <label className="block text-xs font-semibold text-slate-600 mb-1">{t('booking.checkOut')}</label>
                            <input
                                type="date"
                                value={checkOut}
                                min={checkIn || todayStr()}
                                onChange={e => { setCheckOut(e.target.value); setConflictMsg(null) }}
                                className="w-full border border-slate-300 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-400 focus:border-transparent"
                                required
                            />
                        </div>
                    </div>

                    {avisoUrl && (
                        <p role="status" data-testid="aviso-url" className="text-xs bg-amber-50 border border-amber-200 text-amber-800 rounded-lg px-3 py-2">{t('booking.urlInvalid')}</p>
                    )}

                    {avisoFechas && (
                        <p role="status" data-testid="aviso-fechas-alternativas" className="text-xs bg-primary-50 border border-primary-100 text-primary-700 rounded-lg px-3 py-2">{t('alternatives.datesApplied')}</p>
                    )}

                    {nights > 0 && (
                        <div className="space-y-2">
                            <p className="text-xs text-primary-600 font-semibold text-center bg-primary-50 rounded-lg py-1.5 line-clamp-1">
                                {t('booking.nights', { count: nights })}
                            </p>

                            <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 flex justify-between items-center">
                                <span className="text-xs font-bold text-slate-500 uppercase tracking-wider">{t('booking.estimatedTotal')}</span>
                                {quote.loading ? (
                                    <span className="text-xs text-slate-400 animate-pulse">{t('booking.calculating')}</span>
                                ) : quote.total > 0 ? (
                                    <div className="text-right">
                                        <div data-testid="total-estimado" className="text-lg font-black text-primary-700 leading-none">{formatCLP(quote.total, lang)}</div>
                                        <div className="text-[10px] text-slate-400 font-bold uppercase mt-0.5">
                                            {t('booking.average', { price: formatCLP(quote.avg, lang) })}
                                        </div>
                                    </div>
                                ) : quote.error ? (
                                    <div className="text-right" data-testid="cotizacion-error">
                                        <span className="block text-xs font-semibold text-amber-700">{t('booking.quoteFailedInline')}</span>
                                        <button type="button" onClick={() => setReintentoTarifas(n => n + 1)} className="text-xs font-bold text-primary-600 underline">{t('booking.quoteRetry')}</button>
                                    </div>
                                ) : (
                                    <span className="text-xs font-bold text-primary-600">{t('booking.consult')}</span>
                                )}
                            </div>
                            {quote.invalida && (
                                <div role="alert" data-testid="cotizacion-invalida" className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-800 space-y-1.5">
                                    <p>{t('booking.errors.quoteInvalid')}</p>
                                    <a
                                        href={buildWaUrl(`Hola! Quisiera consultar el precio de ${unit.name || unit.code} del ${checkIn} al ${checkOut} para ${Number(adults) + Number(children)} personas.`)}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="block font-semibold underline"
                                    >
                                        {t('booking.errors.quoteInvalidCta')}
                                    </a>
                                </div>
                            )}
                            {!quote.loading && quote.total > 0 && <UsdEstimate clp={quote.total} showCharge />}
                            {cambioPrecio && (
                                <div role="alert" data-testid="cambio-precio" className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-800 space-y-2">
                                    <p>{t('booking.priceChanged', { before: formatCLP(cambioPrecio.before, lang), after: formatCLP(cambioPrecio.after, lang) })}</p>
                                    <button type="button" onClick={() => setPrecioAceptado({ unitId: unit.id, checkIn, checkOut, total: cambioPrecio.after })} className="font-bold underline">{t('booking.priceChangedAck')}</button>
                                </div>
                            )}
                        </div>
                    )}

                    <div className="grid grid-cols-2 gap-3">
                        <div>
                            <label className="block text-xs font-semibold text-slate-600 mb-1">{t('booking.adults')}</label>
                            <input
                                type="number"
                                value={adults}
                                min={1}
                                step={1}
                                readOnly={totalFijo !== null}
                                onChange={e => setAdults(enteroDesde(e.target.value, 1))}
                                className="w-full border border-slate-300 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-400 focus:border-transparent"
                            />
                        </div>
                        <div>
                            <label className="block text-xs font-semibold text-slate-600 mb-1">{t('booking.children')}</label>
                            <input
                                type="number"
                                value={children}
                                min={0}
                                step={1}
                                onChange={e => {
                                    const c = enteroDesde(e.target.value, 0)
                                    if (totalFijo === null) { setChildren(c); return }
                                    // Total fijo (viene de la búsqueda): los niños salen del total, nunca lo superan.
                                    const n = Math.min(c, totalFijo - 1)
                                    setChildren(n); setAdults(totalFijo - n)
                                }}
                                className="w-full border border-slate-300 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-400 focus:border-transparent"
                            />
                        </div>
                    </div>
                    {totalFijo !== null && (
                        <p className="text-xs text-slate-500" data-testid="total-fijo">
                            {t('booking.guestsFromSearch', { count: totalFijo })}{' '}
                            <button type="button" onClick={() => setTotalFijo(null)} className="font-semibold text-primary-600 underline">{t('booking.changeTotal')}</button>
                        </p>
                    )}

                    <button
                        type="submit"
                        disabled={loading}
                        className="w-full py-3 bg-primary-500 hover:bg-primary-600 disabled:opacity-50 text-white font-bold rounded-xl transition-colors text-sm"
                    >
                        {loading ? t('booking.verifying') : t('booking.checkAvailability')}
                    </button>

                    {altVigente?.estado === 'cargando' && (
                        <p className="text-xs text-slate-500 animate-pulse" data-testid="alternativas-cargando">{t('booking.verifying')}</p>
                    )}
                    {altVigente?.estado === 'ok' && (
                        <AlternativasAlojamiento
                            alternativas={altVigente.alternativas} etapa={altVigente.etapa} huespedes={altVigente.huespedes}
                            fuente="web_unit" claveMedicion={`ficha-${altVigente.gen}`} unidadActualId={unit.id}
                            onSeleccionar={seleccionarAlternativa} etiquetaSeleccion={t('alternatives.selectDates')}
                        />
                    )}
                    {altVigente?.estado === 'sin_alternativas' && <SinAlternativas />}
                    {altVigente?.estado === 'error' && (
                        <AlternativasNoVerificadas mensajeWhatsApp={`Hola! Quisiera consultar alternativas para ${unit.name || unit.code} cerca del ${altVigente.entrada} al ${altVigente.salida}, para ${altVigente.huespedes} personas.`} />
                    )}
                </form>
            )}

            {/* ── Step 2: Guest data ── */}
            {step === 2 && (
                <form onSubmit={handleSubmit} className="px-6 pb-6 space-y-4">
                    {/* Summary */}
                    <div className="bg-slate-50 rounded-xl p-3 text-xs text-slate-600 flex flex-col gap-1 border border-slate-200">
                        <div className="flex justify-between">
                            <span>{formatDateLocal(checkIn, lang)} → {formatDateLocal(checkOut, lang)}</span>
                            <span className="font-semibold text-primary-600">{t('booking.nights', { count: nights })} · {guestsLabel(t, adults, children)}</span>
                        </div>
                        {quote.total > 0 && (
                            <div className="flex justify-between pt-1 border-t border-slate-200 mt-1">
                                <span className="font-bold text-slate-500 uppercase text-[10px]">{t('booking.estimatedTotal')}</span>
                                <span className="font-black text-slate-900 text-sm">{formatCLP(quote.total, lang)}</span>
                            </div>
                        )}
                        {quote.total > 0 && (
                            <div className="flex justify-end">
                                <UsdEstimate clp={quote.total} />
                            </div>
                        )}
                    </div>

                    <div>
                        <label className="block text-xs font-semibold text-slate-600 mb-1">{t('booking.fullName')}</label>
                        <input
                            type="text"
                            value={fullName}
                            onChange={e => setFullName(e.target.value)}
                            placeholder={t('booking.fullNamePlaceholder')}
                            className="w-full border border-slate-300 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-400 focus:border-transparent"
                            required
                        />
                    </div>

                    <div>
                        <label className="block text-xs font-semibold text-slate-600 mb-1">{t('booking.phone')}</label>
                        <input
                            type="tel"
                            value={phone}
                            onChange={e => { setPhone(e.target.value); setFieldErrors(fe => ({ ...fe, phone: null })) }}
                            placeholder={t('booking.phonePlaceholder')}
                            aria-invalid={!!fieldErrors.phone}
                            className={`w-full border rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-400 focus:border-transparent ${fieldErrors.phone ? 'border-red-400' : 'border-slate-300'}`}
                        />
                        {fieldErrors.phone && <p className="text-xs text-red-600 mt-1">{fieldErrors.phone}</p>}
                    </div>

                    <div>
                        <label className="block text-xs font-semibold text-slate-600 mb-1">{t('booking.email')}</label>
                        <input
                            type="email"
                            value={email}
                            onChange={e => { setEmail(e.target.value); setFieldErrors(fe => ({ ...fe, email: null })) }}
                            placeholder={t('booking.emailPlaceholder')}
                            aria-invalid={!!fieldErrors.email}
                            className={`w-full border rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-400 focus:border-transparent ${fieldErrors.email ? 'border-red-400' : 'border-slate-300'}`}
                        />
                        {fieldErrors.email && <p className="text-xs text-red-600 mt-1">{fieldErrors.email}</p>}
                    </div>

                    <div>
                        <label className="block text-xs font-semibold text-slate-600 mb-1">{t('booking.notes')}</label>
                        <textarea
                            value={notes}
                            onChange={e => setNotes(e.target.value)}
                            rows={2}
                            placeholder={t('booking.notesPlaceholder')}
                            className="w-full border border-slate-300 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-400 focus:border-transparent resize-none"
                        />
                    </div>

                    <div className="flex gap-2">
                        <button
                            type="button"
                            onClick={() => { if (enviandoRef.current) return; setStep(1); setError(null) }}
                            disabled={loading}
                            className="px-4 py-2.5 disabled:opacity-50 border border-slate-300 text-slate-600 text-sm font-semibold rounded-xl hover:bg-slate-50 transition-colors"
                        >
                            {t('booking.back')}
                        </button>
                        <button
                            type="submit"
                            disabled={loading || !fullName.trim()}
                            className="flex-1 py-2.5 bg-primary-500 hover:bg-primary-600 disabled:opacity-50 text-white font-bold rounded-xl transition-colors text-sm"
                        >
                            {loading ? t('booking.sending') : t('booking.continueToPayment')}
                        </button>
                    </div>
                </form>
            )}

            {/* ── Step 3: Card Payment Brick ── */}
            {step === 3 && paymentResult === null && (
                <CardPaymentForm
                    reservation_id={reservationId}
                    priceFirstNight={priceFirstNight}
                    quotedTotal={quote.total}
                    unit={unit}
                    guest={{fullName, email, phone}}
                    checkIn={checkIn}
                    checkOut={checkOut}
                    adults={adults}
                    children={children}
                    onPaymentResult={setPaymentResult}
                    onError={setError}
                    onBack={() => { setStep(2); setError(null) }}
                />
            )}

            {/* ── Step 3: Payment Result ── */}
            {step === 3 && paymentResult !== null && (
                <PaymentResult
                    status={paymentResult}
                    onRetry={() => setPaymentResult(null)}
                />
            )}
        </div>
    )
}
