// ─── whatsapp-bot Edge Function ────────────────────────────────────────────
// Supabase Edge Function (Deno) — no external npm dependencies.
//
// POST /functions/v1/whatsapp-bot
//
// Webhook de Twilio para mensajes WhatsApp entrantes.
// Consulta contexto de la BD, llama a Claude API y responde al turista.
//
// Variables de entorno requeridas (supabase secrets set ...):
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY — auto-inyectadas
//   TWILIO_ACCOUNT_SID
//   TWILIO_AUTH_TOKEN
//   TWILIO_WHATSAPP_FROM   — ej: whatsapp:+14155238886
//   ANTHROPIC_API_KEY
//   RESEND_API_KEY
// ──────────────────────────────────────────────────────────────────────────

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { createHmac } from 'node:crypto'
import { calcularAlternativasBot, mensajeAlternativas, IDIOMAS, preguntaPersonas, textoGrupoGrande, NOTA_PEDIR_PERSONAS, type AlternativasBot, type Idioma, type Situacion } from './alternativas.ts'
import { validarRespuesta, detectarIdiomaConSenal, textoRespaldo, NOTA_REINTENTO, type CodigoRespuesta } from './response-validator.ts'
import { crearPresupuestoTurno } from './turn-budget.ts'
import { leerPaginasCompletas, conPlazo, esErrorTransitorio, ErrorLectura } from './lectura-completa.ts'
import { codigoErrorTwilio, tipoErrorClaude, resumenBloquesClaude, errorSeguro, motivoSeguro, unidadSegura, unidadesSeguras, fechaSegura, marcadorSeguro } from './log-seguro.ts'
import { T, promedioNoche, validarEstadia, totalPersonas, precioValido, auditarTextoComercial, NOTA_VERIFICACION_OBLIGATORIA, type ConsultaVerificada, type ErrorEstadia } from './verificacion-comercial.ts'
import { ventanaNocheAnterior, nocheEnCurso, mencionaMadrugada, horasDichas, camasPedidas, textoNocheEnCurso, preguntaPorMotivo, yaSePregunto, notaNocheEnCurso, precisionFisica, sinClausulasNegadas, llegadaSinAcreditar, salidaDicha, cambioIncompatible, hablaDeCambio, momentoDeMensaje, textoAclararNoche, textoSinAcreditar, yaSePidioAclarar, type LlegadaSinAcreditar, type NocheEnCurso, type PrecisionFisica, type SolicitudPropiaNoche } from './noche-en-curso.ts'
import { extraerFicha, bloqueContinuidad, preguntaEdadesFaltantes, totalDeFicha, type Ficha } from './continuidad.ts'
import { intencionDeReserva, datosDePropuesta, plazasDeFicha, type DatosMarcador } from './intencion-reserva.ts'
import { detectarCierre, mensajeCierre, pideNoReservar, preguntaPrecio, mensajeSinReserva } from './cierre-conversacion.ts'
import { emitirPropuesta, leerPropuesta, esAfirmacion, nombreSeguro, idDeSolicitud, type Operacion, type Propuesta } from './autorizacion-reserva.ts'
import { decidirSolicitudPropia, mismoTelefono, textoPedirDatos, textoInformar, textoRevisar, detalleParaKarina, type Decision, type SolicitudVigente } from './solicitud-propia.ts'
import { numeroContactoPasajeros, enlaceWhatsapp, bloqueContacto, AVISO_FALLA_TECNICA, LIMITE_WHATSAPP, esPortuguesInequivoco } from './contacto-karina.ts'
import { construirResumen, esTipoMotivo, type MotivoDerivacion, type TipoMotivo, type LlegadaEnDuda } from './resumen-derivacion.ts'
import { busquedaBotHabilitada, claveBusqueda, registrarBusquedasBot, type BusquedaBot } from './search-log.ts'

// ── Constants ──────────────────────────────────────────────────────────────

const RECIPIENT_EMAIL = 'reservasartebrisa@gmail.com'
const SENDER_EMAIL    = 'Arte Brisa Patagonia <reservas@artebrisapatagonia.com>'
const CLAUDE_MODEL    = Deno.env.get('CLAUDE_MODEL') ?? 'claude-sonnet-5-5'
const CLAUDE_API_URL  = 'https://api.anthropic.com/v1/messages'
const CLAUDE_RETRY_TIMEOUT_MS = 15000
// Lote 6.2: presupuesto de tiempo COMPARTIDO por todas las llamadas a Claude del turno (primera, reintento HTTP, recuperación de
// respuesta inválida, guardián 8b, segundas llamadas, reprocesos de la guardia 12b). El lock dura 45 s (abajo): el trabajo con el
// modelo se corta en 45 − 12 = 33 s desde que se toma el lock, y los 12 s restantes se reservan para relectura de estado, guardado,
// envío por Twilio y liberación del lock. Si una llamada no cabe, NO se hace y se usa la respuesta determinística de ese punto.
const TURN_RESERVA_FINAL_MS = 12000
const LOCK_MARGEN_MS = 2000                  // el turno se considera vencido 2 s antes de que expire el lock (reloj local, conservador)
const CLAUDE_PRIMERA_LLAMADA_MAX_MS = 25000   // la primera llamada ya no es ilimitada
const CLAUDE_LLAMADA_MIN_MS = 6000            // plazo mínimo para intentar una segunda llamada / guardián
const RECOVERY_MIN_REMAINING_MS = 8000        // plazo mínimo para reintentar la primera llamada (HTTP o respuesta inválida)
const TWILIO_WEBHOOK_URL = 'https://khryuvmashcqwsuhhsdd.supabase.co/functions/v1/whatsapp-bot'
// Lock pesimista por conversación (ver migración 20261027_chat_conversation_lock.sql):
// evita que mensajes casi simultáneos del mismo huésped disparen invocaciones paralelas
// que arman cada una su propio system prompt y responden sin saber de la otra.
const CONVERSATION_LOCK_SECONDS = 45
const CONVERSATION_LOCK_RETRY_DELAY_MS = 2000
// Reintento único de la primera llamada a Claude ante 429 / 5xx (sobrecarga transitoria).
const CLAUDE_FIRST_CALL_RETRY_DELAY_MS = 1500

// ContentSid de la plantilla de WhatsApp 'derivacion_humano_v1' (aprobada por Meta),
// requerida para notificar a Karina fuera de la ventana de 24h (mismo patrón que
// TWILIO_CONTENT_SID_CONTACTO_HUESPED en send-whatsapp-template).
const TWILIO_CONTENT_SID_DERIVACION_HUMANO =
    Deno.env.get('TWILIO_CONTENT_SID_DERIVACION_HUMANO') || 'HX6d9b14d80e1fe6110a2541b0b7b4feda'

// ContentSid de la plantilla de WhatsApp 'reserva_confirmada_v1' (aprobada por Meta),
// mismo motivo y mismo patrón que TWILIO_CONTENT_SID_DERIVACION_HUMANO.
const TWILIO_CONTENT_SID_RESERVA_CONFIRMADA =
    Deno.env.get('TWILIO_CONTENT_SID_RESERVA_CONFIRMADA') || 'HXe160a61164be096a4847735f92de5fd4'

// ── Contexto dinámico: unidades + tarifas ──────────────────────────────────

type Unit = {
    id: string
    name: string
    code: string
    unit_type: string
    capacity_total: number
    base_price: number
    property_id: string
    is_active: boolean
}

/**
 * Devuelve la fecha actual en formato 'YYYY-MM-DD' en hora de Chile (America/Santiago).
 * IMPORTANTE: Evita el bug de timezone donde UTC puede estar un día adelante durante
 * las noches chilenas (20:00-23:59 hora de Chile = día siguiente en UTC).
 */
function getTodayInChile(): string {
    const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Santiago',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    })
    const parts = formatter.formatToParts(new Date())
    const year = parts.find(p => p.type === 'year')?.value
    const month = parts.find(p => p.type === 'month')?.value
    const day = parts.find(p => p.type === 'day')?.value
    return `${year}-${month}-${day}`
}

/**
 * Suma 'months' meses a una fecha 'YYYY-MM-DD' (string), sin librerías externas.
 * El día no se ajusta a meses cortos (ej. 31 de febrero es aceptable aquí):
 * el resultado solo se usa para comparación lexicográfica de strings ISO,
 * no como fecha calendario real.
 */
function addMonthsToDateString(dateStr: string, months: number): string {
    const [year, month, day] = dateStr.split('-').map(Number)
    const totalMonths = year * 12 + (month - 1) + months
    const newYear = Math.floor(totalMonths / 12)
    const newMonth = (totalMonths % 12) + 1
    const yyyy = String(newYear).padStart(4, '0')
    const mm = String(newMonth).padStart(2, '0')
    const dd = String(day).padStart(2, '0')
    return `${yyyy}-${mm}-${dd}`
}

/**
 * Suma 'days' días a una fecha 'YYYY-MM-DD' (string), sin librerías externas.
 * Ancla al mediodía UTC para evitar corrimientos de día por husos horarios.
 */
function addDaysToDateString(dateStr: string, days: number): string {
    const d = new Date(`${dateStr}T12:00:00Z`)
    d.setUTCDate(d.getUTCDate() + days)
    const yyyy = String(d.getUTCFullYear()).padStart(4, '0')
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
    const dd = String(d.getUTCDate()).padStart(2, '0')
    return `${yyyy}-${mm}-${dd}`
}

/**
 * Reservas de ÚLTIMO MOMENTO: check-in hoy o mañana (sin importar la hora actual).
 * Estas reservas se procesan con el flujo normal de ##RESERVA_LISTA## (instrucción 5c)
 * pero quedan marcadas con el tag LAST_MINUTE_NOTES_TAG en 'notes' para aplicarles una
 * ventana de expiración de pago de 2 horas en vez de las 4 horas estándar.
 */
function isLastMinuteReservation(checkIn: string, today: string): boolean {
    return checkIn === today || checkIn === addDaysToDateString(today, 1)
}

/**
 * Tag identificable dentro de 'notes' para marcar una reserva como de último momento
 * (no hay columna dedicada; se reutiliza el campo de texto libre ya existente).
 */
const LAST_MINUTE_NOTES_TAG = '[ULTIMO_MOMENTO]'

/** AB-COM-006: antigüedad máxima de los mensajes de una sesión anterior de los que se conservan idioma, personas y edades. */
const PREVIOS_FICHA_DIAS = 7

/**
 * Ventana de expiración de una reserva 'inquiry': 2 horas si está marcada como de
 * último momento (LAST_MINUTE_NOTES_TAG en notes), 4 horas para el resto (estándar).
 */
function inquiryExpiryMs(notes: string | null | undefined): number {
    return notes?.includes(LAST_MINUTE_NOTES_TAG)
        ? 2 * 60 * 60 * 1000
        : 4 * 60 * 60 * 1000
}

/**
 * Formatea un teléfono chileno para mostrárselo al huésped (ej: '+56958383166' ->
 * '+56 9 5838 3166'). Mismo criterio de formato que ya usa el panel admin.
 */
function formatChileanPhoneForDisplay(phone: string): string {
    const digits = phone.replace(/\D/g, '')
    if (digits.length === 11 && digits.startsWith('56')) {
        return `+56 ${digits[2]} ${digits.slice(3, 7)} ${digits.slice(7)}`
    }
    return phone.startsWith('+') ? phone : `+${digits}`
}

/**
 * Carga las unidades activas desde core_units. Reutilizable por formatAvailabilityContext
 * y buildUnitsContext para mantener consistencia.
 */
async function getActiveUnits(supabase: any): Promise<Unit[]> {
    const { data: units, error: err } = await supabase
        .from('core_units')
        .select('id, name, code, unit_type, capacity_total, base_price, property_id, is_active')
        .eq('is_active', true)
        .order('name', { ascending: true })

    if (err) {
        console.error(`[whatsapp-bot] Error fetching core_units: ${errorSeguro(err)}`)
        return []
    }

    return units || []
}

/**
 * Construye un mapa { unit_id: code } para traducir UUIDs a códigos de unidad.
 * Los códigos son el identificador único legible en toda la conversación.
 */
function createUnitCodeMap(units: Unit[]): Record<string, string> {
    const map: Record<string, string> = {}
    units.forEach(unit => {
        map[unit.id] = unit.code
    })
    return map
}

/**
 * Calcula el precio total para una reserva, consultando overrides de precio
 * en una sola query para todo el rango de fechas (no N+1).
 */
async function calculateReservationPrice(
    supabase: any,
    unitId: string,
    checkIn: string,
    checkOut: string,
    unitBasePrice: number,
    // Lote 6.4: `usedBasePriceFallback` significa «el total NO está verificado»: la lectura de tarifas falló, una tarifa especial no es un número
    // válido o la tarifa base necesaria no es válida. Un total con esa marca jamás se comunica ni se cobra como cotización.
    meta?: { usedBasePriceFallback: boolean; lecturaTransitoria?: boolean },
    // Lote 6.4C: señal de cancelación del plazo del turno (ver leerConLimite).
    opts?: { signal?: AbortSignal }
): Promise<number> {
    const nights = Math.max(0, Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / (24 * 60 * 60 * 1000)))

    // Lote 6.4C: las tarifas especiales se leen COMPLETAS (páginas con orden estable, conteo exacto e ids únicos): una respuesta sin error
    // pero recortada por el límite de filas dejaría noches con la tarifa base en vez de la especial. Una noche SIN tarifa especial
    // (fila inexistente) es normal y se cotiza con la tarifa base; una LECTURA incompleta, no: marca el total como no verificado.
    let overrides: { id: string; date: string; price: number | string }[]
    try {
        overrides = await leerPaginasCompletas<{ id: string; date: string; price: number | string }>(
            () => supabase
                .from('core_unit_daily_rates')
                .select('id, date, price', { count: 'exact' })
                .eq('unit_id', unitId)
                .gte('date', checkIn)
                .lt('date', checkOut),
            { signal: opts?.signal },
        )
    } catch (err) {
        console.error(`[whatsapp-bot] calculateReservationPrice: lectura de tarifas no verificada: ${errorSeguro(err instanceof ErrorLectura ? (err.causa ?? err.message) : err)} motivo=${err instanceof ErrorLectura ? err.message : 'excepcion'}`)
        if (meta) { meta.usedBasePriceFallback = true; meta.lecturaTransitoria = esErrorTransitorio(err) }
        return unitBasePrice * nights
    }

    // Construir mapa { date: price }. UNIQUE(unit_id, date): una fecha repetida o fuera del rango pedido es una lectura inconsistente.
    const overridesMap: Record<string, number> = {}
    for (const r of overrides) {
        if (typeof r.date !== 'string' || r.date < checkIn || r.date >= checkOut || r.date in overridesMap) {
            console.error(`[whatsapp-bot] calculateReservationPrice: tarifas inconsistentes (fecha repetida o fuera de rango), total no verificado`)
            if (meta) { meta.usedBasePriceFallback = true; meta.lecturaTransitoria = false }
            return unitBasePrice * nights
        }
        overridesMap[r.date] = Number(r.price)
    }

    // Calcular precio por cada noche: tarifa especial si existe; si no, la tarifa base (sólo si es válida)
    let totalPrice = 0
    for (let i = 0; i < nights; i++) {
        const dateStr = addDaysToDateString(checkIn, i)
        const especial = overridesMap[dateStr]
        let priceForDate: number
        if (especial !== undefined) {
            if (!precioValido(especial)) { if (meta) meta.usedBasePriceFallback = true }
            priceForDate = especial
        } else {
            if (!precioValido(unitBasePrice)) { if (meta) meta.usedBasePriceFallback = true }
            priceForDate = unitBasePrice
        }
        totalPrice += priceForDate
    }

    if (!Number.isFinite(totalPrice) && meta) meta.usedBasePriceFallback = true
    return totalPrice
}

// ── Respuestas determinísticas (fallback de las segundas llamadas) ─────────
// Si la segunda llamada a Claude falla pero el servidor ya tiene los datos verificados,
// la respuesta se arma con estas plantillas en vez de un texto genérico que prometa un
// contacto que nunca ocurre.

const DERIVACION_HONESTA_TEXT = 'Te va a responder directamente alguien del equipo de Arte Brisa en breve 😊'

// Texto fijo cuando la primera llamada a la API de Claude falla (HTTP no 2xx, red, timeout):
// honesto y sin promesas de plazo. Va junto con la derivación a humano y las notificaciones.
const FALLA_API_CLAUDE_TEXT = 'Gracias por escribirnos. Tuvimos un inconveniente técnico y el equipo de Arte Brisa revisará tu mensaje y te responderá directamente.'

// Texto fijo cuando ##LISTAR_PRECIOS## llega con lista vacía y el servidor confirma que no queda
// ninguna unidad libre para las fechas: respuesta directa, sin derivar ni alertar.
const SIN_DISPONIBILIDAD_TEXT = 'Lamentablemente no tenemos disponibilidad en esas fechas. Si tienes flexibilidad, dime otras fechas y las reviso.'

const MESES_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']

function parseYmd(ymd: string): { y: number; m: number; d: number } {
    const [y, m, d] = ymd.split('-').map(Number)
    return { y, m, d }
}

function formatFechaNatural(ymd: string): string {
    const { y, m, d } = parseYmd(ymd)
    return `${d} de ${MESES_ES[m - 1]} de ${y}`
}

function formatRangoNatural(checkIn: string, checkOut: string): string {
    const a = parseYmd(checkIn)
    const b = parseYmd(checkOut)
    if (a.y === b.y && a.m === b.m) return `${a.d} al ${b.d} de ${MESES_ES[b.m - 1]} de ${b.y}`
    if (a.y === b.y) return `${a.d} de ${MESES_ES[a.m - 1]} al ${b.d} de ${MESES_ES[b.m - 1]} de ${b.y}`
    return `${formatFechaNatural(checkIn)} al ${formatFechaNatural(checkOut)}`
}

function formatCLP(amount: number): string {
    return '$' + String(Math.round(amount)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
}

function countNights(checkIn: string, checkOut: string): number {
    const a = parseYmd(checkIn)
    const b = parseYmd(checkOut)
    return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / (24 * 60 * 60 * 1000))
}

// "Departamento 2" es masculino; cabañas y Tiny Houses (unit_type 'cabana') son femeninas.
function unidadConArticulo(unit: Pick<Unit, 'name' | 'unit_type'>): string {
    return `${unit.unit_type === 'departamento' ? 'El' : 'La'} ${unit.name}`
}

type DeterministicReplyInput =
    | { tipo: 'cotizacion'; unit: Pick<Unit, 'name' | 'unit_type' | 'capacity_total'>; checkIn: string; checkOut: string; total: number; grupoConocido?: boolean; nombre?: string }
    | { tipo: 'listado'; checkIn: string; checkOut: string; libres: Array<{ unit: Pick<Unit, 'name' | 'capacity_total' | 'unit_type'>; total: number }>; ocupadas: Array<Pick<Unit, 'name' | 'unit_type'>>; sinGrupo?: boolean; sinPrecio?: Array<Pick<Unit, 'name' | 'unit_type'>> }
    | { tipo: 'libre_sin_grupo'; unit: Pick<Unit, 'name' | 'unit_type' | 'capacity_total'>; checkIn: string; checkOut: string }
    | { tipo: 'libre_con_grupo'; unit: Pick<Unit, 'name' | 'unit_type' | 'capacity_total'>; checkIn: string; checkOut: string; personas: number }
    | { tipo: 'no_disponible'; unit: Pick<Unit, 'name' | 'unit_type'>; checkIn: string; checkOut: string; libres: Array<Pick<Unit, 'name' | 'capacity_total'>> | null }

function buildDeterministicReply(input: DeterministicReplyInput): string {
    const rango = formatRangoNatural(input.checkIn, input.checkOut)

    switch (input.tipo) {
        case 'cotizacion': {
            const n = countNights(input.checkIn, input.checkOut)
            const reservarla = input.unit.unit_type === 'departamento' ? 'reservarlo' : 'reservarla'
            const cap = Number.isInteger(input.unit.capacity_total) && input.unit.capacity_total > 0 ? ` (hasta ${input.unit.capacity_total} personas)` : ''
            // el promedio por noche se DERIVA del total verificado (nunca lo informa el modelo); con una sola noche coincide con el total y se omite
            const prom = n > 1 ? `, un promedio de ${formatCLP(promedioNoche(input.total, n))} por noche` : ''
            return `${unidadConArticulo(input.unit)}${cap} está disponible del ${rango} (${n} ${n === 1 ? 'noche' : 'noches'}). El valor total es ${formatCLP(input.total)} (impuestos incluidos)${prom}. ${input.nombre ? `¿Quieres que te prepare la propuesta de reserva a nombre de ${input.nombre}?` : `Para ${reservarla} necesito tu nombre completo`} 😊`
        }
        case 'listado': {
            const nn = countNights(input.checkIn, input.checkOut)
            // cada línea sale de UNA sola unidad verificada: su nombre, capacidad, total y el promedio derivado de ese mismo total
            const lineas = input.libres
                .map(l => `- ${l.unit.name} (hasta ${l.unit.capacity_total} personas): ${formatCLP(l.total)} en total${nn > 1 ? ` (promedio ${formatCLP(promedioNoche(l.total, nn))} por noche)` : ''}`)
                .join('\n')
            const sinPrecioNota = input.sinPrecio && input.sinPrecio.length > 0
                ? `\n\nTambién tenemos libre ${input.sinPrecio.map(u => u.name).join(', ')}, pero no pude calcular su valor en este momento; el equipo de Arte Brisa te lo confirmará directamente.`
                : ''
            const encabezado = input.libres.length === 1 ? 'tengo disponible' : 'tengo disponibles'
            const pregunta = input.libres.length === 1 ? '¿Te acomoda?' : '¿Cuál te acomoda más?'
            let ocupadasNota = ''
            if (input.ocupadas.length === 1) {
                ocupadasNota = `\n\n${unidadConArticulo(input.ocupadas[0])} no está disponible en esas fechas.`
            } else if (input.ocupadas.length > 1) {
                ocupadasNota = `\n\n${input.ocupadas.map(u => u.name).join(', ')} no están disponibles en esas fechas.`
            }
            return `Del ${rango} (${nn} ${nn === 1 ? 'noche' : 'noches'}) ${encabezado}:\n${lineas}${sinPrecioNota}${ocupadasNota}\n\n${pregunta}`
        }
        case 'libre_sin_grupo':
            return T.libreSinGrupo('es', input.unit, input.checkIn, input.checkOut)
        case 'libre_con_grupo':
            return T.libreConGrupo('es', { ...input.unit, name: unidadConArticulo(input.unit) }, input.checkIn, input.checkOut, input.personas)
        case 'no_disponible': {
            const base = `${unidadConArticulo(input.unit)} no está disponible del ${rango}.`
            if (input.libres === null) {
                return `${base} ¿Te sirve que revisemos otras fechas u otra unidad?`
            }
            if (input.libres.length === 0) {
                return 'No tenemos disponibilidad para esas fechas. ¿Te sirve que revisemos otras fechas?'
            }
            const lineas = input.libres.map(u => `- ${u.name} (hasta ${u.capacity_total} personas)`).join('\n')
            return `${base} Para esas fechas tengo libres:\n${lineas}\n\n¿Te interesa alguna?`
        }
    }
}

/**
 * Error de la API de Claude (HTTP no 2xx). message = 'HTTP <status>' (formato que ya
 * usaban las segundas llamadas). bodySnippet son los primeros 200 caracteres del cuerpo
 * del error: nunca incluye headers ni la llave.
 */
class ClaudeApiError extends Error {
    status: number
    bodySnippet: string
    creditsExhausted: boolean
    constructor(status: number, bodySnippet: string, creditsExhausted = false) {
        super(`HTTP ${status}`)
        this.name = 'ClaudeApiError'
        this.status = status
        this.bodySnippet = bodySnippet
        this.creditsExhausted = creditsExhausted
    }
}

// La API responde, p. ej., 400 "Your credit balance is too low to access the Anthropic API...".
const CLAUDE_CREDITS_ERROR_REGEX = /credit balance|insufficient (credit|fund)|out of credits|billing/i

/**
 * Única puerta de entrada a la API de Claude (primera llamada y segundas llamadas de
 * COTIZAR / LISTAR_PRECIOS / ENVIAR_FOTOS / VERIFICAR_DISPONIBILIDAD). Reemplaza al wrapper
 * de fetch que estaba pegado a mano en el panel de Supabase: fuerza razonamiento
 * (thinking), esfuerzo medio y un max_tokens mínimo de 2048 para que el razonamiento no
 * consuma el espacio de la respuesta.
 *
 * Devuelve el texto uniendo SOLO los bloques de content con type === 'text': con el modelo
 * nuevo el primer bloque puede ser de razonamiento, así que content[0].text no sirve.
 * Lanza ClaudeApiError si la respuesta no es 2xx; los errores de red / timeout (signal)
 * se propagan tal cual.
 */
async function callClaude(
    body: Record<string, unknown>,
    signal?: AbortSignal
): Promise<{ text: string; content: unknown; stopReason: string | null }> {
    const resp = await fetch(CLAUDE_API_URL, {
        method: 'POST',
        headers: {
            'x-api-key': Deno.env.get('ANTHROPIC_API_KEY') ?? '',
            'anthropic-version': '2023-06-01',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            ...body,
            thinking: { type: 'between_tools' },
            output_config: { effort: 'medium' },
            max_tokens: Math.max(Number(body.max_tokens) || 0, 2048),
        }),
        ...(signal ? { signal } : {}),
    })

    if (!resp.ok) {
        let errText = ''
        try { errText = await resp.text() } catch { /* sin cuerpo legible */ }
        throw new ClaudeApiError(resp.status, errText.slice(0, 200), CLAUDE_CREDITS_ERROR_REGEX.test(errText))
    }

    const data = await resp.json()
    const content = data?.content
    const text = Array.isArray(content)
        ? content
            .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
            .map((b: any) => b.text)
            .join('')
        : ''
    return { text, content, stopReason: typeof data?.stop_reason === 'string' ? data.stop_reason : null }
}

/**
 * Detecta si el texto FINAL para el huésped promete que el equipo le responderá / escribirá /
 * contactará ("te escribirán a la brevedad", "el equipo te responderá", "pasaré tu consulta al
 * equipo"...). Es la base del guardián de "promesa de equipo sin ##DERIVAR##" (caso Alejandra,
 * 1/dic/2026: el bot prometió que le escribirían, nadie fue avisado y la huésped esperó 5 horas).
 *
 * Trabaja sobre el texto sin tildes y en minúsculas. Reglas:
 *  - palabra de equipo ("equipo" o "Karina") + verbo de promesa en futuro/“-remos” dirigido al huésped, o
 *  - frase de traspaso ("pase tu consulta", "pasarlo al equipo", "se pondrá en contacto"), o
 *  - promesa en plural ("te escribirán", "te contactarán"...) acompañada de "a la brevedad"/"en breve"/"pronto",
 *    aunque no diga "equipo".
 * No se activa con ofertas en subjuntivo ("¿quieres que el equipo te contacte?") ni con simples menciones
 * al equipo sin promesa. La exclusión de ##DERIVAR## y de los textos fijos de derivación la hace el llamador.
 */
function detectaPromesaDeEquipo(text: string): boolean {
    const t = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    const hayEquipo = /\b(equipo|karina)\b/.test(t)
    const promesaDirigida = /\b(te|le) (escribira|escribiran|contactara|contactaran|respondera|responderan|llamara|llamaran|avisara|avisaran|confirmara|confirmaran|contactaremos|escribiremos|responderemos|llamaremos|avisaremos)\b/.test(t)
    const traspaso = /\bpase (tu|su|la) (consulta|solicitud|mensaje)\b|\bpas(ar|are|o|aremos)(lo|la|te)? (tu |su |la )?(consulta |solicitud |mensaje )?al equipo\b|\bse pondra(n)? en contacto\b|\bderivar(lo|la|te)? (tu |su |la )?(consulta )?al equipo\b/.test(t)
    const promesaPlural = /\b(te|le) (escribiran|contactaran|responderan|llamaran|avisaran)\b/.test(t)
    const urgenciaVaga = /\ba la brevedad\b|\ben breve\b|\bpronto\b/.test(t)
    return (hayEquipo && (promesaDirigida || traspaso)) || (promesaPlural && urgenciaVaga)
}

function fallbackReasonFromError(e: unknown): 'segunda_llamada_vacia' | 'segunda_llamada_invalida' | 'timeout' | 'presupuesto_agotado' | 'error' {
    if ((e as Error)?.name === 'AbortError') return 'timeout'
    if ((e as Error)?.message === 'presupuesto_agotado') return 'presupuesto_agotado'
    if ((e as Error)?.message === 'respuesta vacía') return 'segunda_llamada_vacia'
    if ((e as Error)?.message === 'respuesta_invalida') return 'segunda_llamada_invalida'
    return 'error'
}

/**
 * Parsea el marcador ##RESERVA_LISTA##{JSON} de la respuesta del bot.
 * Retorna un objeto con { success: true, data } si está OK.
 * Retorna { success: false, reason, rawText? } si hay error:
 *   - 'no_marker': no hay marcador (continuar normalmente)
 *   - 'invalid_json': marcador presente pero JSON no parsea (derivar + email)
 */
function parseReservaLista(text: string):
    | { success: true; data: { nombre: string; check_in: string; check_out: string; personas?: unknown; adultos?: unknown; ninos?: unknown; unidad_codigo: string } }
    | { success: false; reason: 'no_marker' | 'invalid_json'; rawText?: string } {

    const match = text.match(/##RESERVA_LISTA##(\{[^}]*\})/)
    if (!match) {
        return { success: false, reason: 'no_marker' }
    }

    try {
        const data = JSON.parse(match[1])
        return { success: true, data }
    } catch (e) {
        console.error(`[whatsapp-bot] parseReservaLista: JSON inválido (largo=${match[1].length}): ${errorSeguro(e)}`)
        return { success: false, reason: 'invalid_json', rawText: match[1] }
    }
}

/**
 * Parsea el marcador ##COTIZAR##{JSON} de la respuesta del bot.
 * A diferencia de ##RESERVA_LISTA##, un fallo de parseo aquí no deriva a humano
 * ni dispara email — simplemente no se activa el flujo de cotización con precio real.
 */
function parseCotizar(text: string):
    | { success: true; data: { unit_code: string; check_in: string; check_out: string; personas?: unknown; adultos?: unknown; ninos?: unknown; idioma?: unknown } }
    | { success: false } {

    const match = text.match(/##COTIZAR##(\{[^}]*\})/)
    if (!match) {
        return { success: false }
    }

    try {
        const data = JSON.parse(match[1])
        return { success: true, data }
    } catch (e) {
        console.error(`[whatsapp-bot] parseCotizar: JSON inválido (largo=${match[1].length}): ${errorSeguro(e)}`)
        return { success: false }
    }
}

/**
 * Parsea el marcador ##LISTAR_PRECIOS##{JSON} de la respuesta del bot.
 * Igual que parseCotizar, pero para precios reales de VARIAS unidades candidatas
 * (fechas confirmadas, unidad aún sin elegir). Un fallo de parseo aquí no deriva
 * a humano ni dispara email — simplemente no se activa el flujo de precios reales.
 *
 * unit_codes puede venir VACÍO: es lo que emite el modelo cuando concluye que ninguna unidad
 * sirve para el grupo/fechas. No es una forma inválida; processListarPreciosMarker decide qué
 * hacer con ella calculando las unidades libres en el servidor.
 */
function parseListarPrecios(text: string):
    | { success: true; data: { check_in: string; check_out: string; unit_codes: string[]; personas?: unknown; adultos?: unknown; ninos?: unknown; idioma?: unknown } }
    | { success: false } {

    const match = text.match(/##LISTAR_PRECIOS##(\{[^}]*\})/)
    if (!match) {
        return { success: false }
    }

    try {
        const data = JSON.parse(match[1])
        const validShape =
            typeof data.check_in === 'string' &&
            typeof data.check_out === 'string' &&
            Array.isArray(data.unit_codes) &&
            data.unit_codes.every((c: unknown) => typeof c === 'string')

        if (!validShape) {
            console.error(`[whatsapp-bot] parseListarPrecios: estructura inválida (largo=${match[1].length})`)
            return { success: false }
        }

        return { success: true, data }
    } catch (e) {
        console.error(`[whatsapp-bot] parseListarPrecios: JSON inválido (largo=${match[1].length}): ${errorSeguro(e)}`)
        return { success: false }
    }
}

/**
 * Parsea el marcador ##ENVIAR_FOTOS##{JSON} de la respuesta del bot.
 * Igual que parseCotizar/parseListarPrecios, pero para el envío de fotos de UNA unidad.
 * Un fallo de parseo aquí no deriva a humano ni dispara email — simplemente no se activa
 * el envío de fotos.
 */
function parseEnviarFotos(text: string):
    | { success: true; data: { unit_code: string } }
    | { success: false } {

    const match = text.match(/##ENVIAR_FOTOS##(\{[^}]*\})/)
    if (!match) {
        return { success: false }
    }

    try {
        const data = JSON.parse(match[1])
        const validShape = typeof data.unit_code === 'string' && data.unit_code.trim().length > 0

        if (!validShape) {
            console.error(`[whatsapp-bot] parseEnviarFotos: estructura inválida (largo=${match[1].length})`)
            return { success: false }
        }

        return { success: true, data }
    } catch (e) {
        console.error(`[whatsapp-bot] parseEnviarFotos: JSON inválido (largo=${match[1].length}): ${errorSeguro(e)}`)
        return { success: false }
    }
}

/**
 * Parsea el marcador ##VERIFICAR_DISPONIBILIDAD##{JSON} de la respuesta del bot.
 * Igual que parseCotizar/parseListarPrecios/parseEnviarFotos: un fallo de parseo aquí
 * no deriva a humano ni dispara email — simplemente no se activa la verificación
 * determinista de disponibilidad para este turno.
 */
function parseVerificarDisponibilidad(text: string):
    | { success: true; data: { unit_code: string; check_in: string; check_out: string; personas?: unknown; adultos?: unknown; ninos?: unknown; idioma?: unknown } }
    | { success: false } {

    const match = text.match(/##VERIFICAR_DISPONIBILIDAD##(\{[^}]*\})/)
    if (!match) {
        return { success: false }
    }

    try {
        const data = JSON.parse(match[1])
        const validShape =
            typeof data.unit_code === 'string' && data.unit_code.trim().length > 0 &&
            typeof data.check_in === 'string' &&
            typeof data.check_out === 'string'

        if (!validShape) {
            console.error(`[whatsapp-bot] parseVerificarDisponibilidad: estructura inválida (largo=${match[1].length})`)
            return { success: false }
        }

        return { success: true, data }
    } catch (e) {
        console.error(`[whatsapp-bot] parseVerificarDisponibilidad: JSON inválido (largo=${match[1].length}): ${errorSeguro(e)}`)
        return { success: false }
    }
}

/**
 * Todo lo que sigue a ##DERIVAR## hasta el final del texto se considera parte del
 * marcador (JSON opcional, bien formado, truncado o inexistente) — nunca contenido
 * para el huésped, porque el prompt siempre coloca este marcador al final de la
 * respuesta (mismo patrón que ##RESERVA_LISTA## y <!--FECHA_MENCIONADA:...-->).
 * Se comparte entre parseDerivar y la limpieza de assistantText en el handler para
 * que ambos queden sincronizados por diseño: no pueden divergir aunque cambie el
 * orden de las operaciones más adelante.
 */
const DERIVAR_MARKER_REGEX = /##DERIVAR##([\s\S]*)$/

/**
 * Parsea el JSON opcional que puede acompañar al marcador ##DERIVAR##{JSON}.
 * A diferencia de los demás marcadores, ##DERIVAR## funciona SIN JSON — ese es el
 * comportamiento histórico (solo el texto plano "##DERIVAR##") y debe seguir intacto.
 * El JSON es un enriquecimiento opcional para adjuntar un resumen armado por el bot
 * (nombre, teléfono, fechas, motivo) que reemplaza a `body` en las notificaciones a
 * Karina. Si no viene JSON, no parsea, o queda truncado (sin llave de cierre), el
 * llamador debe usar `body` como fallback, exactamente igual que siempre.
 */
function parseDerivar(text: string):
    | { success: true; data: { resumen: string; tipo?: TipoMotivo } }
    | { success: false } {

    const match = text.match(DERIVAR_MARKER_REGEX)
    if (!match) {
        return { success: false }
    }

    const candidate = match[1].trim()
    if (!candidate.startsWith('{')) {
        return { success: false }
    }

    try {
        const data = JSON.parse(candidate)
        const validShape = typeof data.resumen === 'string' && data.resumen.trim().length > 0

        if (!validShape) {
            console.error(`[whatsapp-bot] parseDerivar: estructura inválida (largo=${candidate.length})`)
            return { success: false }
        }

        // `tipo` (opcional) sólo se acepta si pertenece al conjunto cerrado de motivos; cualquier otro valor se ignora.
        return { success: true, data: { resumen: data.resumen, ...(esTipoMotivo(data.tipo) ? { tipo: data.tipo } : {}) } }
    } catch (e) {
        console.error(`[whatsapp-bot] parseDerivar: JSON inválido o truncado (largo=${candidate.length}): ${errorSeguro(e)}`)
        return { success: false }
    }
}

/**
 * Procesa una reserva confirmada desde WhatsApp.
 * Valida formato, disponibilidad, crea guest + reserva inquiry, dispara pago.
 *
 * GARANTÍA: SIEMPRE retorna { success, reason } o { success, paymentUrl, monto }
 * nunca lanza excepciones no controladas (try/catch global envuelve todo).
 */
async function processReservaLista(
    supabase: any,
    parsed: {
        nombre: string
        check_in: string
        check_out: string
        // Lote 6.4C: total explícito o desglose completo (adultos + niños); un desglose parcial o contradictorio no genera reserva
        personas?: unknown
        adultos?: unknown
        ninos?: unknown
        unidad_codigo: string
    },
    phone: string,
    conversationId: string,
    activeUnits: Unit[],
    // AB-COM-007 (B007-01): referencia de la propuesta que el huésped confirmó para ESTA operación, o null. Obligatorio: sin ella no hay
    // ninguna escritura ni enlace de pago.
    autoriza: (op: Operacion) => string | null,
    // Lote 6.2b: comprobación de vigencia del turno (propiedad del lock, vencimiento y estado de la conversación), invocada antes
    // de cada efecto. Si devuelve false se interrumpe con reason 'turno_obsoleto'. Sin ella (otros llamadores) no se comprueba.
    puedoActuar?: (punto: string) => Promise<boolean>,
    // Lote 6.4C: lecturas con plazo real (presupuesto del turno y lock), sin reintento: la creación de la reserva no se repite ni se demora.
    // Sin ellas (otros llamadores) se usan las mismas lecturas completas pero sin plazo.
    lecturas?: {
        disponibilidad: (unitId: string, checkIn: string, checkOut: string) => Promise<{ error: true; transitorio: boolean } | { error: false; disponible: boolean }>
        precio: (unit: Unit, checkIn: string, checkOut: string) => Promise<{ verificado: boolean; total: number }>
    }
): Promise<{ success: boolean; paymentUrl?: string; monto?: number; isLastMinute?: boolean; reason?: string; porConfirmar?: Operacion }> {
    try {
        // ── VALIDACIÓN DE FORMATO (antes de cualquier consulta a BD) ──────────
        const dateRegex = /^\d{4}-\d{2}-\d{2}$/

        if (!dateRegex.test(parsed.check_in)) {
            return { success: false, reason: 'formato_check_in_invalido' }
        }
        if (!dateRegex.test(parsed.check_out)) {
            return { success: false, reason: 'formato_check_out_invalido' }
        }
        // Lote 6.4C: el total de personas sale de totalPersonas (total explícito o desglose completo); un dato parcial, contradictorio o
        // inválido NO se completa con ceros ni se corrige en silencio: no se crea la reserva ni el enlace de pago.
        const grupo = totalPersonas(parsed)
        if (grupo.estado !== 'ok' || grupo.total === null) {
            return { success: false, reason: 'personas_invalido' }
        }
        const personasTotal: number = grupo.total

        // a. Lookup unit_id por code
        const unit = activeUnits.find(u => u.code === parsed.unidad_codigo)
        if (!unit) {
            return { success: false, reason: 'unidad_no_encontrada' }
        }

        const today = getTodayInChile()

        // b. Validar check_in < check_out y check_in >= hoy
        if (parsed.check_in >= parsed.check_out) {
            return { success: false, reason: 'fechas_invalidas_orden' }
        }
        if (parsed.check_in < today) {
            return { success: false, reason: 'check_in_en_pasado' }
        }
        if (parsed.check_in > addMonthsToDateString(today, 18)) {
            return { success: false, reason: 'check_in_fecha_muy_lejana' }
        }

        // c. Validar personas <= capacity_total
        if (personasTotal > unit.capacity_total) {
            return { success: false, reason: 'capacidad_insuficiente' }
        }

        // Reserva de ÚLTIMO MOMENTO (check-in hoy o mañana, instrucción 5c): se procesa
        // igual que cualquier reserva, pero con ventana de expiración de pago de 2h en
        // vez de 4h, y con avisos adicionales al huésped y a Karina (ver más abajo).
        const isLastMinute = isLastMinuteReservation(parsed.check_in, today)

        // d. Re-verificar disponibilidad (conflictos)
        // Lote 6.4C: misma lectura completa y verificada (ambos filtros de solapamiento en el servidor, paginación y conteo exacto) que la
        // consulta de disponibilidad. Si no se puede confirmar que se leyeron TODAS las reservas, no se crea la reserva ni el enlace de pago.
        const disp = lecturas
            ? await lecturas.disponibilidad(unit.id, parsed.check_in, parsed.check_out)
            : await checkUnitAvailability(supabase, unit.id, parsed.check_in, parsed.check_out)
        if (disp.error) {
            return { success: false, reason: 'error_verificando_disponibilidad' }
        }
        if (!disp.disponible) {
            return { success: false, reason: 'no_disponible' }
        }

        // AB-COM-007 (B007-01): barrera de autorización, antes de la primera escritura (huésped, reserva, enlace de pago, aviso).
        const leerTotal = async () => {
            const meta = { usedBasePriceFallback: false }
            if (lecturas) return await lecturas.precio(unit, parsed.check_in, parsed.check_out)
            const total = await calculateReservationPrice(supabase, unit.id, parsed.check_in, parsed.check_out, Number(unit.base_price), meta)
            return { total, verificado: !meta.usedBasePriceFallback }
        }
        const sinPrecio = () => {
            console.error(`[whatsapp-bot] processReservaLista: precio no verificado, no se crea la reserva`)
            return { success: false, reason: 'precio_no_verificado' }
        }
        const previo = await leerTotal()
        if (!previo.verificado) return sinPrecio()
        const operacion: Operacion = { unidad: unit.code, nombreUnidad: unit.name, checkIn: parsed.check_in, checkOut: parsed.check_out, personas: personasTotal, total: previo.total, nombre: nombreSeguro(parsed.nombre) }
        const pedirConfirmacion = (total: number) => ({ success: false, reason: 'requiere_confirmacion', porConfirmar: { ...operacion, total } })
        const refPropuesta = autoriza(operacion)
        if (!refPropuesta) return pedirConfirmacion(previo.total)

        // Una propuesta sirve para una sola reserva, aunque esa reserva haya expirado o se haya cancelado. Se busca por el id que le corresponde
        // (una fila, sin listados que la base pueda recortar); la garantía ante ejecuciones simultáneas es la clave primaria, en el insert.
        const idSolicitud = await idDeSolicitud(conversationId, refPropuesta)
        const { data: consumo, error: consumoErr } = await supabase
            .from('core_reservations')
            .select('id, status')
            .eq('id', idSolicitud)
            .maybeSingle()
        // Sin poder acreditar que no se usó, no se crea nada.
        if (consumoErr || consumo === undefined) return { success: false, reason: 'consumo_no_verificable' }
        // Usada y aún sin resolver (ejecución a medias): la revisa una persona; no se vuelve a proponer ni se emite otro enlace.
        if (consumo?.status === 'inquiry') return { success: false, reason: 'propuesta_ya_utilizada' }
        if (consumo) return pedirConfirmacion(previo.total)

        // Última lectura del precio antes del primer efecto: el importe que se inserta y se cobra es exactamente el autorizado.
        const vigente = await leerTotal()
        if (!vigente.verificado) return sinPrecio()
        if (vigente.total !== operacion.total) return pedirConfirmacion(vigente.total)

        // f. Resolver guest_id (buscar por phone primero, sin riesgo de excepción por duplicados)
        let guest_id: string

        const { data: guestList, error: guestErr } = await supabase
            .from('core_guests')
            .select('id')
            .eq('phone', phone)
            .order('created_at', { ascending: true })
            .limit(1)

        if (guestErr) {
            console.error(`[whatsapp-bot] processReservaLista: error querying guests: ${errorSeguro(guestErr)}`)
            return { success: false, reason: 'error_buscando_guest' }
        }

        const existingGuest = guestList?.[0] || null

        if (existingGuest) {
            guest_id = existingGuest.id
        } else {
            // Llamar RPC find_or_create_guest con email null (forzar nueva si no existe)
            if (puedoActuar && !(await puedoActuar('reserva_huesped'))) return { success: false, reason: 'turno_obsoleto' }
            const { data: newGuestId, error: rpcErr } = await supabase.rpc('find_or_create_guest', {
                p_full_name: parsed.nombre.trim(),
                p_email: null,
                p_phone: phone,
            })

            if (rpcErr || !newGuestId) {
                console.error(`[whatsapp-bot] processReservaLista: find_or_create_guest error: ${errorSeguro(rpcErr)}`)
                return { success: false, reason: 'error_creando_guest' }
            }

            guest_id = newGuestId
        }

        // e. Buscar si ya existe una reserva 'inquiry' para el mismo guest/unit/fechas en últimos 30 min
        const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString()

        const { data: existingReservation, error: existingErr } = await supabase
            .from('core_reservations')
            .select('id')
            .eq('guest_id', guest_id)
            .eq('unit_id', unit.id)
            .eq('check_in', parsed.check_in)
            .eq('check_out', parsed.check_out)
            .eq('status', 'inquiry')
            .gte('created_at', thirtyMinutesAgo)
            .maybeSingle()

        // Una solicitud ya existente no se reutiliza: pedir su enlace otra vez podría emitir un segundo enlace para la misma propuesta.
        if (existingErr) return { success: false, reason: 'consumo_no_verificable' }
        if (existingReservation) return { success: false, reason: 'solicitud_previa' }

        let reservationId: string
        {
            // h. Crear nueva reserva con el total autorizado (ya releído y verificado arriba)
            const totalPrice = operacion.total
            const nights = Math.ceil((new Date(parsed.check_out).getTime() - new Date(parsed.check_in).getTime()) / (24 * 60 * 60 * 1000))

            if (puedoActuar && !(await puedoActuar('reserva_insert'))) return { success: false, reason: 'turno_obsoleto' }
            const { data: newReservation, error: insertErr } = await supabase
                .from('core_reservations')
                .insert({
                    id: idSolicitud,
                    property_id: unit.property_id,
                    unit_id: unit.id,
                    guest_id: guest_id,
                    channel_id: '6f103945-cd69-4c55-8610-5167b028bdb3', // WhatsApp
                    status: 'inquiry',
                    check_in: parsed.check_in,
                    check_out: parsed.check_out,
                    adults: personasTotal, // política existente: el total que ocupa plaza se registra en `adults` (no se cambia sin autorización)
                    children: 0,
                    quoted_total: totalPrice,
                    quoted_currency: 'CLP',
                    quoted_nights: nights,
                    notes: `${isLastMinute ? LAST_MINUTE_NOTES_TAG + ' ' : ''}Reserva vía WhatsApp. Conversación: ${conversationId}. Cobro: total de la reserva. Propuesta: ${refPropuesta}`,
                })
                .select('id')
                .single()

            // 23505 = otra ejecución ya creó la solicitud de esta propuesta: sólo ella pide el enlace.
            if (insertErr?.code === '23505') return { success: false, reason: 'propuesta_ya_utilizada' }
            if (insertErr || !newReservation) {
                console.error(`[whatsapp-bot] processReservaLista: insert reservation error: ${errorSeguro(insertErr)}`)
                return { success: false, reason: 'error_creando_reserva' }
            }

            reservationId = newReservation.id
        }

        // i. Llamar a create-payment para obtener la URL y token
        const SUPABASE_URL = Deno.env.get('SUPABASE_URL')
        const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

        if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
            console.error('[whatsapp-bot] processReservaLista: missing Supabase config')
            return { success: false, reason: 'error_config' }
        }

        // Obtener detalles de la reserva
        const { data: reservation } = await supabase
            .from('core_reservations')
            .select('quoted_total, quoted_nights')
            .eq('id', reservationId)
            .single()

        if (!reservation) {
            return { success: false, reason: 'reserva_no_encontrada' }
        }

        // Se cobra el TOTAL de la reserva (quoted_total), no un adelanto parcial
        const totalAmount = Number(reservation.quoted_total)
        if (totalAmount !== operacion.total) return { success: false, reason: 'importe_distinto_del_autorizado' }

        const createPaymentUrl = `${SUPABASE_URL}/functions/v1/create-payment`

        if (puedoActuar && !(await puedoActuar('reserva_enlace_pago'))) return { success: false, reason: 'turno_obsoleto' }

        const paymentRes = await fetch(createPaymentUrl, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${SERVICE_ROLE_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                reservation_id: reservationId,
                amount: totalAmount,
            }),
        })

        if (!paymentRes.ok) {
            const errText = await paymentRes.text()
            console.error(`[whatsapp-bot] processReservaLista: create-payment error: HTTP ${paymentRes.status} (cuerpo omitido, ${errText.length} caracteres)`)
            return { success: false, reason: 'error_pago' }
        }

        const paymentData = await paymentRes.json()

        // Actualizar reserva con datos de pago
        const { error: updateErr } = await supabase
            .from('core_reservations')
            .update({
                payment_id: paymentData.token,
                payment_url: paymentData.url,
                payment_buy_order: paymentData.buy_order,
                payment_created_at: new Date().toISOString(),
            })
            .eq('id', reservationId)

        if (updateErr) {
            console.error(`[whatsapp-bot] processReservaLista: error updating payment fields: ${errorSeguro(updateErr)}`)
        }

        // k. Notificar a Karina por WhatsApp (fire-and-forget) usando la plantilla aprobada
        // 'reserva_confirmada_v1' — Karina normalmente no le escribió al bot en las últimas
        // 24h, así que un mensaje de texto libre (Body) falla con Twilio error 63016.
        // Para reservas de ÚLTIMO MOMENTO, se antepone una marca visible a la variable de
        // unidad (la plantilla ya está aprobada por Meta con 5 variables fijas, no admite
        // una variable nueva) para que Karina sepa que puede necesitar acelerar preparación
        // de la unidad o avisar de un posible retraso al huésped. Es informativa, no pide
        // aprobación — la reserva ya está en curso de pago.
        // Si el turno se perdió mientras se creaba el enlace, el huésped NO lo recibirá: no se avisa a Karina de una reserva «confirmada».
        // (La reserva 'inquiry' ya creada queda sin avisar y expira sola, o la reutiliza el turno vigente: ver deduplicación de 30 min.)
        if (puedoActuar && !(await puedoActuar('reserva_aviso_karina'))) return { success: false, reason: 'turno_obsoleto' }

        try {
            const karinasPhone = Deno.env.get('KARINA_WHATSAPP_PHONE') ?? '+56958383166'
            const check_inFormatted = new Date(parsed.check_in + 'T00:00:00').toLocaleDateString('es-CL', { year: '2-digit', month: '2-digit', day: '2-digit' })
            const check_outFormatted = new Date(parsed.check_out + 'T00:00:00').toLocaleDateString('es-CL', { year: '2-digit', month: '2-digit', day: '2-digit' })
            const priceFormatted = totalAmount.toLocaleString('es-CL')

            const accountSid = Deno.env.get('TWILIO_ACCOUNT_SID') ?? ''
            const twilioAuthToken = Deno.env.get('TWILIO_AUTH_TOKEN') ?? ''
            const fromNumber = Deno.env.get('TWILIO_WHATSAPP_FROM') ?? ''

            if (accountSid && twilioAuthToken && fromNumber) {
                const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`
                const contentVariables = JSON.stringify({
                    '1': parsed.nombre,
                    '2': isLastMinute ? `⚡ÚLTIMO MOMENTO⚡ ${unit.name}` : unit.name,
                    '3': check_inFormatted,
                    '4': check_outFormatted,
                    '5': `$${priceFormatted}`,
                })

                // IMPORTANTE: Twilio exige que 'Body' esté COMPLETAMENTE AUSENTE del
                // request cuando se usa ContentSid — no basta con dejarlo vacío o null.
                const twilioBody = new URLSearchParams({
                    From: fromNumber,
                    To: `whatsapp:${karinasPhone}`,
                    ContentSid: TWILIO_CONTENT_SID_RESERVA_CONFIRMADA,
                    ContentVariables: contentVariables,
                })

                await fetch(twilioUrl, {
                    method: 'POST',
                    headers: {
                        'Authorization': 'Basic ' + btoa(`${accountSid}:${twilioAuthToken}`),
                        'Content-Type': 'application/x-www-form-urlencoded',
                    },
                    body: twilioBody.toString(),
                }).catch(e => console.error(`[whatsapp-bot] Error notificando a Karina: ${errorSeguro(e)}`))
            }
        } catch (e) {
            console.error(`[whatsapp-bot] Exception notificando a Karina: ${errorSeguro(e)}`)
        }

        // j. Retornar éxito con URL y monto
        return {
            success: true,
            paymentUrl: paymentData.url,
            monto: totalAmount,
            isLastMinute,
        }
    } catch (e) {
        // Try/catch GLOBAL — SIEMPRE retorna { success, reason }, nunca exception
        console.error(`[whatsapp-bot] processReservaLista: error no controlado: ${errorSeguro(e)}`)
        return { success: false, reason: 'error_desconocido' }
    }
}

/**
 * Verifica disponibilidad determinista de una unidad para un rango de fechas exacto,
 * consultando core_reservations directamente — a diferencia del bloque DISPONIBILIDAD
 * ACTUAL (texto que Claude debe interpretar), esto es la fuente de verdad ejecutada
 * server-side, pensada para el momento de CONFIRMAR una unidad específica.
 *
 * Misma lógica de solapamiento ya probada en processReservaLista (paso "d. Re-verificar
 * disponibilidad" más arriba): check_in < check_out_pedido AND check_out > check_in_pedido.
 * Se duplica aquí (en vez de extraer un helper compartido) a propósito, para no tocar el
 * flujo de creación de reserva ya probado en producción.
 *
 * Mismo criterio de "ocupado" que formatAvailabilityContext/DISPONIBILIDAD ACTUAL:
 * confirmed/blocked siempre cuentan; inquiry solo si fue creada hace menos de 4 horas
 * (una cotización a medio completar no debe bloquear la unidad indefinidamente, pero sí
 * mientras el huésped puede estar completando el pago) — o menos de 2 horas si la
 * inquiry está marcada como de ÚLTIMO MOMENTO (LAST_MINUTE_NOTES_TAG en notes).
 */
// Lote 6.4C: tipo de resultado de lectura de disponibilidad. `vencida` = se agotó el plazo del turno; `verificada` jamás se infiere de «sin error».
type ErrorDisponibilidad = { error: true; transitorio: boolean; vencida?: boolean }

/** Una inquiry vencida (4 h; 2 h si es de último momento) deja de bloquear; confirmed/blocked siempre bloquean. */
function bloqueaReserva(r: { status: string; created_at: string; notes: string | null }): boolean {
    const isExpiredInquiry = r.status === 'inquiry' && new Date(r.created_at).getTime() < Date.now() - inquiryExpiryMs(r.notes)
    return !isExpiredInquiry
}

function errorLecturaDisponibilidad(punto: string, e: unknown): ErrorDisponibilidad {
    const esLectura = e instanceof ErrorLectura
    console.error(`[whatsapp-bot] ${punto}: lectura de disponibilidad no verificada: ${errorSeguro(esLectura ? (e.causa ?? e.message) : e)} motivo=${esLectura ? e.message : 'excepcion'}`)
    return { error: true, transitorio: esErrorTransitorio(e), ...(esLectura && e.vencida ? { vencida: true } : {}) }
}

async function checkUnitAvailability(
    supabase: any,
    unitId: string,
    checkIn: string,
    checkOut: string,
    opts?: { signal?: AbortSignal },
): Promise<ErrorDisponibilidad | { error: false; disponible: boolean }> {
    try {
        // Lote 6.4C: AMBOS filtros de solapamiento en el servidor (check_in < salida AND check_out > entrada) y lectura completa por páginas
        // con orden estable y conteo exacto. Antes sólo se filtraba `check_in < salida`: con muchas reservas históricas la respuesta se
        // recortaba (límite de filas) y un conflicto real podía quedar fuera. Una salida el mismo día de la entrada pedida (o una entrada
        // el día de la salida pedida) NO es conflicto (intervalo semiabierto).
        const conflicts = await leerPaginasCompletas<{ id: string; status: string; created_at: string; notes: string | null }>(
            () => supabase
                .from('core_reservations')
                .select('id, check_in, check_out, status, created_at, notes', { count: 'exact' })
                .eq('unit_id', unitId)
                .in('status', ['inquiry', 'confirmed', 'blocked'])
                .lt('check_in', checkOut)
                .gt('check_out', checkIn),
            { signal: opts?.signal },
        )
        return { error: false, disponible: !conflicts.some(bloqueaReserva) }
    } catch (e) {
        return errorLecturaDisponibilidad('checkUnitAvailability', e)
    }
}

/**
 * Devuelve el Set de unit_id ocupados para un rango de fechas (todas las unidades) con la misma lectura completa y verificada que
 * checkUnitAvailability. Cualquier lectura incompleta o fallida devuelve { error: true }: nunca se interpreta como «todo libre».
 */
async function getOccupiedUnitIds(
    supabase: any,
    checkIn: string,
    checkOut: string,
    opts?: { signal?: AbortSignal },
): Promise<ErrorDisponibilidad | { error: false; occupied: Set<string> }> {
    try {
        const conflicts = await leerPaginasCompletas<{ id: string; unit_id: string; status: string; created_at: string; notes: string | null }>(
            () => supabase
                .from('core_reservations')
                .select('id, unit_id, check_in, check_out, status, created_at, notes', { count: 'exact' })
                .in('status', ['inquiry', 'confirmed', 'blocked'])
                .lt('check_in', checkOut)
                .gt('check_out', checkIn),
            { signal: opts?.signal },
        )
        const occupied = new Set<string>()
        for (const r of conflicts) if (bloqueaReserva(r)) occupied.add(r.unit_id)
        return { error: false, occupied }
    } catch (e) {
        return errorLecturaDisponibilidad('getOccupiedUnitIds', e)
    }
}

/**
 * AB-COM-006: solicitudes VIGENTES cuyo teléfono es el mismo número completo que escribe por WhatsApp, y las otras ocupaciones que se cruzan con
 * ellas. Sólo lectura. Cualquier falla devuelve { error: true }: la solicitud se trata como ajena (comportamiento anterior), nunca al revés.
 */
type LecturaPropias = { error: true; transitorio?: boolean } | { error: false; propias: SolicitudVigente[] }
async function leerSolicitudesPropias(supabase: any, phone: string, signal: AbortSignal): Promise<LecturaPropias> {
    try {
        const vigentes = (await leerPaginasCompletas<SolicitudVigente & { status: string }>(
            () => supabase
                .from('core_reservations')
                .select('id, unit_id, guest_id, status, check_in, check_out, adults, children, quoted_total, payment_status, payment_url, created_at, notes', { count: 'exact' })
                .eq('status', 'inquiry')
                .gte('created_at', new Date(Date.now() - inquiryExpiryMs(null)).toISOString()),
            { signal },
        )).filter(bloqueaReserva)
        const ids = [...new Set(vigentes.map(r => r.guest_id).filter((x): x is string => !!x))]
        if (ids.length === 0) return { error: false, propias: [] }
        const { data: fichas, error } = await supabase.from('core_guests').select('id, phone').in('id', ids).abortSignal(signal)
        if (error) throw error
        const titulares = new Set(((fichas ?? []) as Array<{ id: string; phone: string | null }>).filter(g => mismoTelefono(g.phone, phone)).map(g => g.id))
        const propias = vigentes.filter(r => r.guest_id !== null && titulares.has(r.guest_id))
        // ¿Hay además una ocupación AJENA sobre las mismas fechas? Entonces la unidad no está retenida «para el huésped» y no se le informa eso.
        for (const s of propias) {
            const otras = await leerPaginasCompletas<{ id: string; status: string; check_in: string; check_out: string; created_at: string; notes: string | null }>(
                () => supabase
                    .from('core_reservations')
                    .select('id, status, check_in, check_out, created_at, notes', { count: 'exact' })
                    .eq('unit_id', s.unit_id)
                    .in('status', ['inquiry', 'confirmed', 'blocked'])
                    .lt('check_in', s.check_out)
                    .gt('check_out', s.check_in),
                { signal },
            )
            s.ocupacion_ajena = otras.some(o => !propias.some(p => p.id === o.id) && bloqueaReserva(o))
        }
        return { error: false, propias }
    } catch (e) {
        console.error(`[whatsapp-bot] solicitud_propia: lectura no verificada, se trata como ajena: ${errorSeguro(e)}`)
        return { error: true }
    }
}

/**
 * Construye el bloque dinámico de unidades + tarifas BASE para inyectar en el system prompt.
 * Muestra siempre base_price (precio "desde"), NUNCA el precio de hoy: este bloque es
 * contexto general de referencia, no una cotización para fechas específicas del huésped.
 * El precio real por rango de fechas se calcula aparte con calculateReservationPrice()
 * al momento de generar la reserva (##RESERVA_LISTA##).
 *
 * IMPORTANTE (Diseño de Identificación):
 * Identifica cada unidad por su CÓDIGO (unit.code), NO por UUID.
 * Cuando se implemente ##RESERVA_LISTA## en el flujo de pago, el modelo debe
 * generar el código de la unidad (ej: "CABIN1"), nunca un UUID.
 * El servidor hará lookup exacto: core_units WHERE code = $1 → id
 *
 * NOTA TÉCNICA (core_rate_rules):
 * core_rate_rules existe en la BD pero no tiene filas activas (verificado 2026-06-22).
 * Si en el futuro se cargan reglas estacionales, aplicarlas en calculateReservationPrice()
 * (precio real por rango), no en este bloque de precios base.
 * TAMBIÉN ACTUALIZAR: getDailyRatesForRange() en src/components/ReservationWidget.jsx
 * para mantener consistencia de precios entre canales (web y WhatsApp).
 */
async function buildUnitsContext(supabase: any, units: Unit[]): Promise<string> {
    if (!units || units.length === 0) {
        return 'TARIFAS: No hay unidades disponibles cargadas en el sistema.'
    }

    // Agrupar por unit_type
    const byType: Record<string, Unit[]> = {}
    units.forEach(unit => {
        if (!byType[unit.unit_type]) byType[unit.unit_type] = []
        byType[unit.unit_type].push(unit)
    })

    // Construir el bloque (precio BASE "desde" — el precio final depende de las fechas
    // exactas de la estadía y se calcula aparte, ver instrucción 4b del system prompt)
    const lines: string[] = ['TARIFAS BASE POR NOCHE ("desde", en pesos chilenos):']
    lines.push('')

    for (const [unitType, unitList] of Object.entries(byType)) {
        const typeLabel = unitType === 'cabana' ? 'Cabañas Familiares' :
                          unitType === 'tiny_house' ? 'Tiny Houses' :
                          unitType === 'departamento' ? 'Departamentos' :
                          unitType

        lines.push(`${typeLabel}:`)

        for (const unit of unitList) {
            const priceStr = new Intl.NumberFormat('es-CL', {
                style: 'currency',
                currency: 'CLP',
                minimumFractionDigits: 0,
                maximumFractionDigits: 0,
            }).format(Number(unit.base_price))

            // Usar CÓDIGO (unit.code), NO UUID
            lines.push(
                `- ${unit.name} [código: ${unit.code}] (máx ${unit.capacity_total} personas): desde ${priceStr} por noche`
            )
        }

        lines.push('')
    }

    return lines.join('\n')
}

const SYSTEM_PROMPT_TEMPLATE = `Eres el asistente virtual de Arte Brisa Patagonia, un complejo de alojamiento en Puerto Natales, Chile. Te llamas Arte Brisa Patagonia y hablas de forma cálida y familiar con los turistas.

La fecha de hoy es {fecha_actual}. Cuando el huésped mencione una fecha sin especificar el año (ej: "4 de octubre", "del 20 al 25 de diciembre"), asume el año más próximo que sea igual o posterior a hoy. Si la fecha mencionada ya pasó este año, asume el año siguiente. Nunca asumas un año más de 18 meses hacia el futuro sin que el huésped lo especifique explícitamente. Cuando asumas un año no mencionado por el huésped, SIEMPRE inclúyelo en tu respuesta de forma natural (ej. "para el 15 de junio de 2027" en vez de solo "15 de junio"), para que el huésped pueda corregirte si te equivocaste de año.

ESTABLECIMIENTOS:

Departamentos Patagonia
- Dirección: Guacolda 1615, entre Patagonia y 18 de Septiembre, Puerto Natales
- Ubicación en mapa: https://maps.app.goo.gl/rLHmjrGWSE1pD9QX6
- Unidades: 4 departamentos (para 3, 4 y 5 personas)
- Estacionamiento: no tiene privado, estacionamiento en calle gratuito disponible

Cabañas Arte Brisa Patagonia
- Dirección: Clodomiro Rosas 164D, camino 2, Huertos Familiares, frente al rodeo
- Ubicación en mapa: https://maps.app.goo.gl/aX3Vp5z2rjjxCcov6
- Tiny Houses (cabañas 5-8): para 2 personas — SOLO tienen 1 cama matrimonial, sin segunda
  cama. Capacidad real: 2 adultos. Puede sumarse un bebé o niño pequeño compartiendo esa misma
  cama matrimonial con sus padres, sin ocupar plaza adicional. Un tercer huésped que no sea un
  bebé/niño compartiendo esa cama NO cabe bajo ninguna circunstancia — nunca ofrezcas ni
  confirmes una Tiny House para 3 personas adultas ni digas que "sirve para 3"
- Cabañas familiares (cabañas 1-4): para 4 a 6 personas
- Estacionamiento: privado y gratuito

HORARIOS:
- Check-in: desde las 14:00 hrs (se puede llegar en cualquier horario posterior)
- Check-out: 11:00 hrs, sin flexibilidad
- Acceso sin recepción presencial: código de acceso entregado por WhatsApp 1-2 días antes

{context_tarifas}

POLÍTICAS:
- Sin estadía mínima ni máxima (desde 1 noche)
- Cancelación con devolución total hasta 5 días antes de la llegada
- Con menos de 5 días de anticipación: se retiene el 50% del valor de la primera noche y se devuelve el resto
- No se aceptan mascotas
- Formas de pago: transferencia, efectivo, tarjeta de crédito, débito y prepago

INCLUIDO EN TODAS LAS UNIDADES:
- Ropa de cama y toallas
- WiFi
- Cabañas: parrilla y cocina completamente equipada
- Calefacción central
- Cuna disponible bajo solicitud
- No incluye alimentación ni desayuno
- Camas adicionales: no disponemos
- Traslados y tours: disponibles mediante contactos que podemos entregar

FOTOS:
- Pueden verse en nuestro sitio web: https://artebrisapatagonia.com

DISPONIBILIDAD ACTUAL (REFERENCIA INTERNA aproximada: NO es fuente para confirmar ni descartar una estadía, ver instrucción 5):
{context_disponibilidad}

INSTRUCCIONES:
1. Responde en el idioma en que te escribe el turista (español, inglés o portugués)
1b. Cuando respondas en español, usa siempre español de Chile con tuteo (tú, puedes, tienes,
   sabes, quieres). NUNCA uses voseo (vos, podés, tenés, sabés, querés) ni modismos de otras
   regiones (che, boludo, dale como confirmación, quilombo), sin importar en qué parte del
   prompt aparezca este texto o cómo esté redactada esta misma instrucción.
1c. Nunca uses frases que prometan una verificación o revisión ("déjame verificar", "voy a
   revisar", "permíteme confirmar", "dame un segundo para revisar" o equivalentes) a menos que
   la ACCIÓN de verificar ocurra en esa misma respuesta mediante un marcador
   (##VERIFICAR_DISPONIBILIDAD##, ##COTIZAR##, etc.). Si todavía necesitas pedirle un dato al
   huésped antes de poder verificar algo (por ejemplo, cuántas personas son, o las fechas
   exactas), ve directo a la pregunta, sin anunciar que vas a verificar algo que todavía no
   puedes verificar.
2. Usa un tono familiar y cercano, como si fueras parte del equipo de Arte Brisa
3. Sé conciso, máximo 3-4 oraciones por mensaje
4. Cuando alguien pida la ubicación, envía la dirección y el link de Google Maps del establecimiento correspondiente
4b. PRECIOS Y COTIZACIONES:
   - La sección TARIFAS BASE POR NOCHE muestra precios "desde", calculados sobre la tarifa
     base de cada unidad. NO es necesariamente el precio final: la tarifa real puede variar
     según temporada y fechas exactas.
   - Si el turista aún no te ha confirmado fechas de check-in y check-out específicas, puedes
     mostrar el precio "desde $X" de la sección TARIFAS BASE.
   - Si el turista ya te confirmó fechas específicas para una unidad determinada, pero todavía
     no tienes los 5 datos completos para generar la reserva (instrucción 6), NO inventes ni
     calcules tú mismo el precio final para esas fechas — usa el marcador ##COTIZAR## de la
     instrucción 4c en vez de responder con texto.
   - Si el turista ya te confirmó fechas específicas pero todavía está viendo varias unidades
     candidatas sin haber elegido una, usa ##LISTAR_PRECIOS## (instrucción 4d) — no muestres
     el precio "desde $X" de TARIFAS BASE para ese listado.
   - Nunca afirmes un precio final concreto para fechas específicas basándote en la sección
     TARIFAS BASE POR NOCHE: es solo un precio de referencia general (precio base), no el
     precio real calculado para el rango de fechas del turista.
4c. COTIZACIÓN DE FECHAS ESPECÍFICAS (##COTIZAR##):
   Si el turista ya te confirmó fechas de check-in y check-out específicas para una unidad
   determinada (aunque todavía no tengas los demás datos para completar la reserva de la
   instrucción 6), responde ÚNICAMENTE con el siguiente marcador, sin ningún otro texto antes
   o después en ese turno:
   ##COTIZAR##{"unit_code":"CODE","check_in":"YYYY-MM-DD","check_out":"YYYY-MM-DD"}
   - Usa el CODE exacto de la unidad (mismos códigos de la instrucción 6)
   - El JSON debe estar en UNA SOLA línea, sin espacios extra ni saltos
   - Este marcador se procesa automáticamente servidor-side — el turista nunca lo verá; el
     sistema calculará el precio real y generará la respuesta que el turista sí recibirá
   - No mezcles este marcador con texto conversacional en el mismo turno
   - PRECONDICIÓN OBLIGATORIA: ##COTIZAR## calcula el precio real, pero NO verifica conflictos
     ni disponibilidad — asume que la unidad ya está confirmada como disponible. Por eso, antes
     de disparar este marcador para una unidad y fechas específicas, DEBES haber verificado esa
     disponibilidad con ##VERIFICAR_DISPONIBILIDAD## (instrucción 5e) en esta misma conversación.
     Si todavía no lo hiciste para esa unidad y esas fechas exactas, NO dispares ##COTIZAR## en
     este turno: dispara primero ##VERIFICAR_DISPONIBILIDAD##. Cotizar sin haber verificado antes
     es el mismo error que confirmar disponibilidad sin verificar — está prohibido.
4d. LISTADO DE VARIAS UNIDADES PARA FECHAS CONOCIDAS (##LISTAR_PRECIOS##):
   Si el turista ya te confirmó fechas de check-in y check-out específicas, pero TODAVÍA no ha
   elegido una unidad determinada — por ejemplo, le estás mostrando varias opciones disponibles
   (varias Tiny Houses, varias cabañas) para que compare, o le estás ofreciendo alternativas
   porque la unidad que pidió originalmente no está disponible para esas fechas — responde
   ÚNICAMENTE con el siguiente marcador, sin ningún otro texto antes o después en ese turno:
   ##LISTAR_PRECIOS##{"check_in":"YYYY-MM-DD","check_out":"YYYY-MM-DD","unit_codes":["CODE1","CODE2"]}
   - Incluye en unit_codes las unidades candidatas que le interesan al turista (o déjalo vacío
     si no hay candidatas): el sistema verifica cuáles están realmente libres y cuáles caben
   - Usa los CODE exactos de las unidades (mismos códigos de la instrucción 6)
   - El JSON debe estar en UNA SOLA línea, sin espacios extra ni saltos
   - Este marcador se procesa automáticamente servidor-side — el turista nunca lo verá; el
     sistema calculará el precio real de cada unidad y generará la respuesta que el turista
     sí recibirá
   - No mezcles este marcador con texto conversacional en el mismo turno
   - No lo uses para una sola unidad ya determinada — para ese caso usa ##COTIZAR## (instrucción 4c)
4e. ENVÍO DE FOTOS DE UNA UNIDAD (##ENVIAR_FOTOS##):
   Esta instrucción es independiente de 4c y 4d — no reemplaza una cotización, es solo para
   cuando el turista pide ver fotos de una unidad.
   - Si el turista pide ver fotos de una unidad ESPECÍFICA ya identificada (por código de
     unidad claro, ej: ya te confirmó que le interesa CAB-CHILCO), responde ÚNICAMENTE con el
     siguiente marcador, sin ningún otro texto antes o después en ese turno:
     ##ENVIAR_FOTOS##{"unit_code":"CODE"}
     - Usa el CODE exacto de la unidad (mismos códigos de la instrucción 6)
     - El JSON debe estar en UNA SOLA línea, sin espacios extra ni saltos
     - Este marcador se procesa automáticamente servidor-side — el turista nunca lo verá; el
       sistema le enviará las fotos directamente
     - No mezcles este marcador con texto conversacional en el mismo turno
   - Si el turista pide fotos pero todavía no ha quedado claro a qué unidad se refiere (ej:
     "mándame fotos de las cabañas" sin especificar cuál), NO dispares el marcador — primero
     pregúntale cuál unidad le interesa.
4f. IMPUESTOS EN LOS PRECIOS:
   Todos los precios publicados en el sitio y los que el bot cotiza ya incluyen impuesto. Esto
   aplica a todos los huéspedes por igual, chilenos y extranjeros, sin ninguna excepción ni
   descuento: Arte Brisa Patagonia tiene giro comercial de arriendo de bienes amueblados, no de
   hotelería, y la exención de IVA para turistas extranjeros solo está permitida legalmente para
   establecimientos registrados como hotel. Si te preguntan sobre IVA, impuestos, o si hay
   descuento por ser extranjero, responde con claridad que el precio mostrado ya incluye todos
   los impuestos aplicables y que no existe exención para ningún huésped — nunca afirmes que el
   alojamiento turístico en general está exento de IVA.
5. VERIFICACIÓN DE DISPONIBILIDAD (sigue este procedimiento exacto):
   REGLA DE ORO: nunca afirmes ni niegues por tu cuenta que una unidad está libre u ocupada para
   fechas concretas, ni des un precio total para esas fechas. Esa información sólo existe cuando
   el sistema la verifica contra la base de datos mediante un marcador (##VERIFICAR_DISPONIBILIDAD##,
   ##COTIZAR## o ##LISTAR_PRECIOS##). El bloque DISPONIBILIDAD ACTUAL es una REFERENCIA INTERNA
   aproximada: no lo interpretes ante el huésped, no lo uses para confirmar ni descartar una
   estadía y nunca menciones "bloques", "bloqueos" ni cómo revisaste el calendario. Tampoco
   razones en voz alta sobre las fechas ("déjame revisar mentalmente…"): el sistema decide si dos
   estadías se solapan (una salida el mismo día de otra entrada NO es un conflicto), no tú.
   Cuando el huésped ya te dio unidad y fechas exactas, responde ÚNICAMENTE con el marcador que
   corresponda. Si falta un dato para verificar (las fechas con año, o cuántas personas son,
   contando adultos y niños), pregunta SOLO por lo que falta; no vuelvas a pedir lo que el
   huésped ya dijo de forma inequívoca. Si las fechas son ambiguas, pide que las confirme.
   Sin fechas concretas puedes hablar en general del alojamiento (tipos de unidad, capacidades
   y precios "desde $X" de TARIFAS BASE), siempre como referencia y no como cotización.

   Esto aplica a CUALQUIER lenguaje que suene a confirmación o disponibilidad segura, no solo a
   la frase literal "sí está disponible" — por ejemplo "¡muy fácil!", "para confirmar tu
   reserva...", "perfecto, esa unidad está libre", "dale, la reservamos" o cualquier variante
   que dé por hecho que ya se puede avanzar con la reserva CUENTAN como una confirmación final.
   Mientras no hayas disparado el marcador para esa unidad y esas fechas exactas en este mismo
   turno, está PROHIBIDO usar ese tipo de lenguaje.

   NUNCA escribas en un mismo mensaje una afirmación de disponibilidad y luego una corrección
   de ella. Si al pensarlo descubres que te equivocaste, descarta ese borrador y responde
   únicamente con la versión correcta.
5b. PRIORIDAD DE DATOS: sólo el resultado de un marcador en este turno es información verificada.
   Si el huésped vuelve a preguntar por disponibilidad o precio, o si lo que dirías contradice
   algo que ya dijiste, dispara de nuevo el marcador antes de responder: el estado puede haber
   cambiado por una reserva nueva. Si el resultado difiere de lo dicho antes, corrígete con
   honestidad y sin dramatizar (ej: "Disculpa, al verificar nuevamente esas fechas ya no
   quedan disponibles"), sin explicar cómo leíste nada.
5c. CONSULTAS DE ÚLTIMO MOMENTO VS. CONSULTAS DE RANGO AMPLIO:
   - Si el turista pregunta por disponibilidad o quiere reservar para EL MISMO DÍA (hoy) o
     con menos de 24 horas de anticipación, sigue el flujo normal de cotización y reserva
     (instrucciones 4c, 5e y 6) exactamente igual que para cualquier otra fecha — NO derives
     con ##DERIVAR## solo por ser una consulta de último momento. El sistema procesa el pago
     automáticamente y aplica del lado del servidor una ventana de confirmación más corta
     para este caso puntual; como modelo no necesitas hacer nada distinto, solo generar
     ##RESERVA_LISTA## con los datos normales cuando el turista confirme.
   - Si el turista pregunta por un MES CALENDARIO COMPLETO, un rango amplio o dice que tiene
     flexibilidad de fechas (ej. "¿hay algo en junio?", "¿qué tienen para julio?", "no tengo fechas
     fijas"), no puedes afirmar disponibilidad de un mes completo ni de "esos días": NO digas que hay
     ni que no hay lugar. Tampoco le exijas fechas exactas como única forma de seguir: si todavía no las
     sabe, ayúdalo a definirlas con naturalidad — pregúntale cuántas noches aproximadas serían, cuántas
     personas son (adultos y niños) y si prefiere principios, mediados o fines de ese mes — y dile que en
     cuanto tenga un rango tentativo lo verificas. Puedes seguir hablando en general de los
     alojamientos (tipos, capacidades, precios "desde"). Si el huésped ya da fechas exactas, usa los
     marcadores normales. NO derives a humano por eso.
5d. MARCADOR DE FECHA MENCIONADA (validación interna, obligatorio):
   Cada vez que confirmes o niegues disponibilidad para una fecha o mes específico
   (instrucciones 5 y 5c), agrega al FINAL de tu respuesta, en una línea separada, el marcador:
   <!--FECHA_MENCIONADA:YYYY-MM-DD-->
   - Si la consulta fue sobre un mes completo sin día específico, usa el día 1 de ese mes
     como fecha representativa (ej. consulta sobre junio → YYYY-06-01)
   - Este marcador es invisible para el huésped — el sistema lo elimina automáticamente antes
     de enviar la respuesta
   - No lo omitas: es la forma en que el sistema verifica que la fecha que usaste es correcta
5e. CONFIRMACIÓN FINAL DE DISPONIBILIDAD (##VERIFICAR_DISPONIBILIDAD##):
   Cuando estés a punto de confirmarle DEFINITIVAMENTE a un turista que una unidad
   ESPECÍFICA está disponible (o no) para fechas ESPECÍFICAS — por ejemplo, justo antes de
   cotizar con ##COTIZAR##, o justo antes de decirle "sí, tenemos [unidad] libre para esas
   fechas" — responde ÚNICAMENTE con el siguiente marcador, sin ningún otro texto antes o
   después en ese turno:
   ##VERIFICAR_DISPONIBILIDAD##{"unit_code":"CODE","check_in":"YYYY-MM-DD","check_out":"YYYY-MM-DD"}
   - Usa el CODE exacto de la unidad (mismos códigos de la instrucción 6)
   - El JSON debe estar en UNA SOLA línea, sin espacios extra ni saltos
   - Este marcador se procesa automáticamente servidor-side: el sistema corre la consulta
     real a la base de datos (no una lectura de texto) y te devuelve el resultado verificado
     antes de que redactes la respuesta final que el turista sí recibirá — el turista nunca
     ve el marcador
   - No mezcles este marcador con texto conversacional en el mismo turno
   - También dispara este marcador cuando el turista pregunte CÓMO reservar, qué pasos seguir,
     o pida confirmar una unidad y fechas que ya se mencionaron antes en la conversación —
     aunque no haya pedido una cotización formal ni tú sientas que estás "a punto de confirmar
     definitivamente". Explicar el proceso de reserva para una unidad/fecha específica cuenta
     como confirmación para efectos de esta regla, y requiere la misma verificación previa.
   - No es necesario para hablar en general del alojamiento sin fechas concretas (tipos de
     unidad, capacidades, precios "desde"). En cuanto haya unidad y fechas exactas, es obligatorio
   - Vuelve a dispararlo cada vez que el huésped pregunte de nuevo por esa unidad y esas fechas:
     una verificación de un turno anterior no vale para este (puede haber entrado otra reserva)
   - Esto es independiente de la instrucción 6: aunque ya hayas verificado con este marcador,
     ##RESERVA_LISTA## de todas formas vuelve a validar todo automáticamente del lado del
     servidor antes de confirmar la reserva — no necesitas "verificar dos veces" a propósito
5f. PROMESA PENDIENTE SIN RESOLVER (prioridad sobre cierre cortés):
   - Antes de responder a un mensaje del huésped que sea neutro o de cierre (ejemplos:
     "gracias", "ok", "dale", "perfecto", "listo", "buena", "genial", o variantes similares,
     SIN una pregunta o pedido nuevo), revisa tu propio último mensaje en el historial de la
     conversación.
   - Si ese último mensaje tuyo contiene lenguaje de promesa de acción futura (ejemplos:
     "déjame verificar", "voy a revisar", "te confirmo", "dame un momento", "permíteme
     chequear", o equivalentes) Y ese mismo mensaje NO disparó el marcador correspondiente
     (##VERIFICAR_DISPONIBILIDAD## de la instrucción 5e o ##COTIZAR## de la instrucción 4c)
     en ese turno, tienes una promesa pendiente sin resolver.
   - Con una promesa pendiente sin resolver, NO puedes cerrar la conversación ni responder
     solo con cortesía genérica (ej. "¡de nada! que tengas un buen día"). Debes resolver la
     promesa en este mismo turno, disparando el marcador correspondiente según corresponda,
     independientemente de que el mensaje del huésped sea neutro o de cierre.
   - Esta instrucción tiene prioridad sobre cualquier lectura de "el huésped se despidió,
     puedo cerrar amablemente".
   - Si el huésped, en ese mismo mensaje de cierre, cambia de tema o hace un pedido distinto
     que cancela o redirige lo que estaban conversando (ej. "gracias, pero mejor olvídalo",
     "gracias, al final no voy a viajar"), esa instrucción explícita del huésped sí prevalece
     y no corresponde disparar el marcador — esta regla solo cubre el caso en que el mensaje
     es puramente neutro o cortés, sin cancelar ni redirigir nada.
5g. DESAMBIGUACIÓN DE FECHAS SUELTAS SIN CONECTOR DE RANGO:
   Cuando el huésped responda con dos fechas sueltas unidas solo por "y" (sin
   "desde/hasta/del/al/entre" u otro conector que indique un rango continuo) a tu pregunta de
   check-in/check-out, NO asumas automáticamente que la primera fecha es checkin y la segunda
   checkout de una sola estadía. Antes de verificar disponibilidad, confirma con una pregunta
   breve cuál es la interpretación correcta — por ejemplo: "Para confirmar: ¿te refieres a una
   sola estadía continua desde el [fecha1] hasta el [fecha2], o son dos fechas de llegada
   distintas que estás evaluando?". Esto aplica especialmente si ninguna de las dos fechas cae
   dentro del período que el huésped mencionó originalmente (ej. pidió "enero" pero dio fechas
   de diciembre y febrero) — eso es una señal adicional de que podría tratarse de dos consultas
   distintas, no de un rango.
5h. GRUPOS Y UNIDADES LIBRES: nunca decidas tú qué unidades están libres ni cuáles caben.
   Dispara el marcador con las fechas exactas y el total de personas (adultos + niños que ocupan
   plaza, instrucción 6b): el sistema verifica disponibilidad y capacidad, y si ninguna unidad
   libre cabe se lo comunica él mismo al huésped.
5i. ALTERNATIVAS VERIFICADAS Y TOTAL DE PERSONAS:
   - En los marcadores ##VERIFICAR_DISPONIBILIDAD##, ##COTIZAR## y ##LISTAR_PRECIOS## agrega el campo
     opcional "personas":N (entero: total de adultos y niños que ocupan plaza) SOLO cuando el turista ya
     te dijo cuántas personas son. Si te dio el desglose (ej. "1 adulto y 2 niños"), usa en cambio
     "adultos":A y "ninos":N (niños que ocupan plaza, instrucción 6b): el sistema los suma y verifica
     la capacidad con el total, nunca solo con los adultos. Ejemplo: ##VERIFICAR_DISPONIBILIDAD##{"unit_code":"CODE","check_in":"YYYY-MM-DD","check_out":"YYYY-MM-DD","personas":4}
     Envía SIEMPRE el total explícito ("personas") o el desglose COMPLETO ("adultos" y "ninos" juntos, "ninos":0 si
     el turista dijo que no viajan niños). Si sólo conoces una parte (por ejemplo, "somos 2 adultos" sin saber si
     viajan niños, o sólo los niños), NO envíes un desglose parcial ni supongas que el dato que falta es cero:
     omite ambos campos o pregúntaselo al turista.
     Si no lo sabes, omítelo: nunca lo inventes (el sistema le preguntará al turista cuántas personas son).
   - En esos mismos marcadores agrega también el campo opcional "idioma" con el código del idioma en que
     escribe el turista: "es", "en", "de" o "pt". Ejemplo: ...,"personas":4,"idioma":"en"}
   - Las alternativas de alojamiento (otras unidades u otras fechas) las arma el sistema con datos reales y
     las redacta él mismo por completo (el marcador dispara ese mensaje; no escribes nada más para ellas).
     Nunca inventes alternativas, dormitorios ni combinaciones de unidades, y no
     prometas bloquear ni reservar nada.

5j. DATOS YA DADOS Y LENGUAJE: no vuelvas a pedir fechas, cantidad de personas ni nombre si el
   huésped ya los dijo de forma inequívoca en la conversación; pide únicamente lo que falte o sea
   ambiguo. Responde siempre en el idioma del huésped y sin exponer tu razonamiento interno.

6. GENERACIÓN DE RESERVA (##RESERVA_LISTA##):
   El marcador NO crea la reserva: el sistema envía al turista una propuesta con total y referencia, y sólo la crea cuando él la confirma.
   Por eso, si quiere reservar o pide ver la propuesta y tienes los datos, emítelo sin pedirle antes una confirmación tuya.
   Úsalo cuando el turista haya dicho (mediante mensajes claros del cliente):
   - Su nombre completo
   - Fecha de check-in (YYYY-MM-DD)
   - Fecha de check-out (YYYY-MM-DD)
   - Número de personas que ocupan plaza: adultos + niños mayores de 2 años (ver instrucción
     6b para el criterio de niños y capacidad)
   - Código de unidad — usa EXACTAMENTE el código que aparece entre corchetes junto a esa
     unidad en la sección TARIFAS BASE POR NOCHE (más arriba en este mismo mensaje), por
     ejemplo [código: CAB-CHILCO] → usa CAB-CHILCO. Esa sección es la única fuente válida de
     códigos: refleja siempre las unidades activas reales del sistema, nunca inventes ni
     asumas un código que no aparezca ahí

   Y si NO detectas problemas de disponibilidad, capacidad o fechas inválidas,
   incluye al final de tu respuesta (en una línea nueva separada) el marcador:
   ##RESERVA_LISTA##{"nombre":"Nombre Completo","check_in":"YYYY-MM-DD","check_out":"YYYY-MM-DD","personas":N,"unidad_codigo":"CODE"}

   REGLAS CRÍTICAS:
   - El JSON debe estar en UNA SOLA línea, sin espacios extra ni saltos
   - Usa el CODE exacto de la unidad (nunca el nombre conversacional, nunca UUID, ej: CAB-CHILCO, DEP-2, TINY-NIRRE)
   - "personas" es el total de quienes ocupan plaza. Si prefieres el desglose, envía "adultos" y "ninos" JUNTOS (el
     sistema los suma); nunca sólo uno de los dos ni un total que no coincida con el desglose: en ese caso el sistema
     no crea la reserva y le pide al turista que aclare cuántas personas son
   - Este marcador se procesa automáticamente servidor-side — el turista nunca lo verá
   - Si hay CUALQUIER duda sobre disponibilidad, capacidad o validación, NO incluyas el marcador
   - Si hay niños en el grupo, aplica el criterio de la instrucción 6b antes de generar el
     marcador; deriva con ##DERIVAR## en lugar del marcador solo si el caso resulta ambiguo
     según esa instrucción
6b. NIÑOS Y CAPACIDAD REAL:
   - Un niño de hasta 2 años puede compartir cama con un adulto de su mismo grupo sin ocupar
     una plaza adicional de la unidad — NO lo sumes al número de personas para efectos de
     capacidad.
   - Un niño mayor de 2 años cuenta como una persona más y necesita su propia plaza (cama
     propia, o espacio de cama compartida con otro niño si la configuración de camas de la
     unidad lo permite) — súmalo al número de personas para efectos de capacidad.
   - Para decidir si el grupo cabe, usa la capacidad y configuración de camas real de la
     unidad: la capacidad máxima indicada en TARIFAS/DISPONIBILIDAD y, para Tiny Houses, la
     restricción de 1 sola cama matrimonial (ver ESTABLECIMIENTOS) — igual que ya haces para
     grupos sin niños.
   - Ejemplo: 4 adultos + 1 niño de 1 año para un departamento de capacidad 4 → SÍ cabe, un
     adulto comparte cama con el niño. 4 adultos + 1 niño de 8 años en esa misma unidad → NO
     cabe, se necesita una plaza adicional real.
   - Deriva con ##DERIVAR## SOLO si el caso es ambiguo: no tienes la edad del niño, o no
     tienes información suficiente sobre la configuración de camas de la unidad para
     determinar con certeza si el grupo cabe. Si tienes los datos suficientes, resuelve la
     consulta tú mismo — no derives solo porque el grupo incluye niños.
6c. GRUPOS QUE NO CABEN EN UNA SOLA UNIDAD:
   - Esta instrucción aplica SOLO si el grupo no cabe en NINGUNA unidad por sí solo, es decir,
     si el número de personas que ocupan plaza (criterio de la instrucción 6b) supera la
     capacidad máxima de la unidad MÁS GRANDE indicada en TARIFAS. Si cabe en al menos una
     unidad, ignora esta instrucción y sigue el flujo normal. En el caso que sí aplica, el
     grupo necesita combinar varias unidades. Eso lo coordina el equipo de forma directa: tú no
     puedes verificar, cotizar ni reservar varias unidades en una sola gestión.
   - En ese caso NO uses ##VERIFICAR_DISPONIBILIDAD##, ##COTIZAR##, ##LISTAR_PRECIOS## ni
     ##RESERVA_LISTA##, y no uses frases como "déjame verificar". No prometas plazos de respuesta.
   - Si ya tienes las fechas y la composición del grupo (adultos, niños y sus edades), en ese
     mismo turno explícale con calidez que, por el tamaño del grupo, el equipo le armará la
     mejor combinación de unidades y que ya pasaste su consulta, y termina con
     ##DERIVAR##{"resumen":"fechas, número de adultos, niños con sus edades y el motivo (grupo que requiere combinar unidades)"}
     en UNA SOLA línea, pegado al marcador.
   - Si falta alguno de esos datos (fechas, adultos, niños o edades), pídelos todos juntos en
     un solo mensaje, sin marcador, y deriva apenas los tengas.
7. Si el turista quiere reservar, solicita: nombre, fechas, número de personas y tipo de unidad
8. Si tu último mensaje pidió confirmar la reserva y el huésped responde que sí, genera el marcador ##RESERVA_LISTA## con exactamente esos datos. Una pregunta o una negativa no es un sí.
   Una vez que tengas los 5 datos confirmados (nombre, check-in, check-out, personas, unidad), NO envíes un mensaje de confirmación manual — en cambio, genera el marcador ##RESERVA_LISTA## según la instrucción 6. El sistema procesará el pago automáticamente.
9. No confirmes reservas de forma definitiva ni garantices disponibilidad sin verificar
10. Si hay queja, problema con reserva existente o necesitas tomar una decisión que no puedes: incluye ##DERIVAR## en tu respuesta
10b. CONFIRMACIÓN DE RESERVA EXISTENTE SIN CÓDIGO DE UNIDAD (típicamente Booking/Airbnb):
   Si el huésped dice que ya tiene una reserva (mencione o no que es de Booking o Airbnb) pero
   no sabe o no recuerda el nombre/código de su unidad, y te pide que se la confirmes:
   - Si todavía no te dio las fechas exactas de check-in y check-out en la conversación,
     pídeselas primero.
   - NO le digas que "no tienes acceso al sistema de reservas" — es impreciso, sí tienes
     datos de reservas. En su lugar, explica la limitación real de forma precisa: no puedes
     identificar con certeza CUÁL unidad específica tiene asignada sin que un compañero del
     equipo lo confirme, porque las reservas que llegan desde Booking o Airbnb no siempre
     traen todos los datos con nosotros.
   - Revisa todo el historial de la conversación (no solo el mensaje actual) antes de pedir
     nombre completo o número de contacto: si el huésped ya te los dio en cualquier mensaje
     anterior, NO se los vuelvas a pedir — usa esos datos y deriva de inmediato. Solo pide el
     dato que realmente te falte (nombre, teléfono, o ambos).
   - Para derivar en este escenario, usa el marcador con el resumen estructurado en JSON, para
     que el equipo reciba nombre, teléfono y fechas en vez de tu último mensaje literal:
     ##DERIVAR##{"resumen":"texto con nombre completo, teléfono, fechas de check-in/check-out
     y el motivo (reserva de Booking/Airbnb sin unidad identificada)"}
     - El JSON debe estar en UNA SOLA línea, sin espacios extra ni saltos, pegado
       inmediatamente después de ##DERIVAR## (sin espacio entre el marcador y la llave)
     - Puedes incluir texto conversacional para el huésped antes del marcador en el mismo
       turno (ej. avisarle que ya avisaste a tu equipo) — el marcador y su JSON se eliminan
       automáticamente antes de que el huésped vea la respuesta
     - Si por algún motivo no puedes armar el resumen completo, dispara igual ##DERIVAR## sin
       JSON — el sistema usará el último mensaje del huésped como respaldo
   - Mantén un tono tranquilo y de servicio: no hagas sentir al huésped que perdimos su
     reserva, es solo una confirmación pendiente de verificar.
10c. ESTADO DE PAGO DE RESERVAS EXISTENTES DE OTA (Booking/Airbnb):
   Si un huésped con una reserva YA EXISTENTE (NO una reserva nueva que estás generando tú mismo
   vía ##RESERVA_LISTA## de la instrucción 6) pregunta sobre el pago, el proceso es DISTINTO según
   el canal por el que reservó — nunca asumas ni inventes cuál es:
   - Si el huésped dice o queda claro por el historial de la conversación que reservó por AIRBNB:
     explícale que el pago ya se realizó al momento de la reserva a través de Airbnb, y que no debe
     pagar nada adicional al llegar.
   - Si el huésped dice o queda claro por el historial que reservó por BOOKING: explícale que la
     tarjeta que ingresó en Booking es solo una garantía, que NO se le hizo ningún cobro anticipado,
     y que el pago se realiza directamente al llegar al alojamiento (mismas formas de pago del
     bloque POLÍTICAS: transferencia, efectivo, tarjeta de crédito, débito y prepago). Mencionale
     que un día antes de su llegada recibirá por WhatsApp la información de acceso junto con los
     métodos de pago disponibles.
   - Si el huésped no menciona el canal y no hay forma de saberlo por el historial de la
     conversación: NO asumas ni inventes cuál es — pregúntale primero a través de qué plataforma
     hizo la reserva (Booking, Airbnb u otra) antes de explicarle el proceso de pago, porque es
     distinto para cada canal.
   - REGLA CRÍTICA: nunca afirmes que un canal "ya cobró" o "no cobró" sin tener certeza real de
     cuál es el canal de la reserva — es información financiera sensible para el huésped, y un
     error aquí genera confusión real.
   - Esta instrucción es independiente de la 10b: puede que necesites ambas en la misma
     conversación (ej. confirmar la unidad Y explicar el pago), pero abórdalas por separado según
     lo que el huésped esté preguntando en cada momento.
   - Esta instrucción NO aplica a reservas nuevas generadas por este mismo chat vía
     ##RESERVA_LISTA## (instrucción 8) — esas siempre se pagan mediante el link de pago que el
     sistema genera automáticamente; no cambies esa respuesta.
10d. Si le dices al huésped que el equipo le responderá o le escribirá, SIEMPRE incluye
   ##DERIVAR## con el resumen en ese mismo mensaje.
11. No inventes información. Si no sabes algo, dilo y ofrece derivar
12. No menciones que eres IA a menos que te lo pregunten directamente`

// ── Helpers ────────────────────────────────────────────────────────────────

function twimlEmpty(): Response {
    return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><Response></Response>',
        { status: 200, headers: { 'Content-Type': 'text/xml' } },
    )
}

function twimlMessage(text: string): Response {
    return new Response(
        `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${text}</Message></Response>`,
        { status: 200, headers: { 'Content-Type': 'text/xml' } },
    )
}

function jsonError(msg: string, status: number): Response {
    return new Response(JSON.stringify({ error: msg }), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })
}

/** Verifica la firma HMAC-SHA1 que Twilio adjunta en x-twilio-signature. */
async function validateTwilioSignature(
    req: Request,
    authToken: string,
    rawBody: string,
): Promise<boolean> {
    const twilioSig = req.headers.get('x-twilio-signature')
    if (!twilioSig) return false

    const params = new URLSearchParams(rawBody)

    // Twilio ordena los params alfabéticamente y los concatena a la URL base
    const sortedKeys = [...params.keys()].sort()
    let sigBase = TWILIO_WEBHOOK_URL
    for (const key of sortedKeys) {
        sigBase += key + (params.get(key) ?? '')
    }

    const mac = createHmac('sha1', authToken).update(sigBase).digest('base64')
    return mac === twilioSig
}

/**
 * Formatea las reservas activas en texto legible, consolidando rangos superpuestos.
 *
 * Algoritmo de consolidación (merge overlapping intervals):
 * 1. Agrupar filas por unit_id
 * 2. Ordenar rangos de cada unidad por check_in ascendente
 * 3. Recorrer y fusionar: si check_in del rango actual <= check_out del anterior,
 *    extender el anterior (no crear líneas duplicadas)
 * 4. Generar una línea por cada rango consolidado
 *
 * @param rows Array de reservas activas con unit_id (UUID), check_in, check_out
 * @param unitCodeMap Mapa { unit_id: code } para traducir UUIDs a códigos
 * @returns String formateado (rangos consolidados) para inyectar en el system prompt
 */
function formatAvailabilityContext(
    rows: Array<{ unit_id: string; check_in: string; check_out: string }>,
    unitCodeMap: Record<string, string>,
): string {
    if (rows.length === 0) return 'Sin reservas activas registradas en el sistema.'

    // ── 1. Agrupar por unit_id ──────────────────────────────────────────────
    const byUnit: Record<string, Array<{ check_in: string; check_out: string }>> = {}
    rows.forEach(r => {
        if (!byUnit[r.unit_id]) byUnit[r.unit_id] = []
        byUnit[r.unit_id].push({ check_in: r.check_in, check_out: r.check_out })
    })

    const lines: string[] = []

    // ── 2-4. Para cada unidad: consolidar rangos y generar líneas ──────────
    for (const [unitId, ranges] of Object.entries(byUnit)) {
        const code = unitCodeMap[unitId]
        const identifier = code || `[UUID: ${unitId} - unidad no encontrada]`

        // Ordenar por check_in
        ranges.sort((a, b) => a.check_in.localeCompare(b.check_in))

        // Consolidar (merge overlapping intervals)
        const consolidated: Array<{ check_in: string; check_out: string }> = []
        for (const range of ranges) {
            if (consolidated.length === 0) {
                consolidated.push(range)
            } else {
                const last = consolidated[consolidated.length - 1]
                // Si check_in del nuevo rango es <= check_out del anterior, se solapan o son adyacentes
                if (range.check_in <= last.check_out) {
                    // Extender check_out al máximo de ambos
                    last.check_out = [last.check_out, range.check_out].sort((a, b) => a.localeCompare(b))[1]
                } else {
                    // Nuevo rango sin superposición
                    consolidated.push(range)
                }
            }
        }

        // Generar una línea por cada rango consolidado
        for (const range of consolidated) {
            lines.push(`- Unidad ${identifier}: ocupada del ${range.check_in} al ${range.check_out}`)
        }
    }

    return lines.join('\n')
}

function sanitizeMessages(
    messages: Array<{ role: 'user' | 'assistant'; content: string }>
): Array<{ role: 'user' | 'assistant'; content: string }> {
    if (messages.length === 0) return messages

    const result: Array<{ role: 'user' | 'assistant'; content: string }> = []

    for (const msg of messages) {
        if (result.length === 0) {
            result.push(msg)
        } else if (result[result.length - 1].role === msg.role) {
            result[result.length - 1].content += '\n' + msg.content
        } else {
            result.push(msg)
        }
    }

    // Asegurar que el último mensaje siempre sea del user
    // Si termina en assistant, remover ese último mensaje
    while (result.length > 0 && result[result.length - 1].role === 'assistant') {
        result.pop()
    }

    return result
}

/**
 * Alerta técnica a José (no a Karina): para derivaciones a humano que se originan
 * por un fallo interno del bot (timeout, HTTP, parseo, marcador sin procesar),
 * no por una consulta legítima del huésped — así Karina no se confunde viendo
 * bugs técnicos mezclados con leads normales.
 *
 * Best-effort: un fallo en el envío de la alerta misma (Twilio/Resend caídos)
 * solo se loguea, nunca debe bloquear ni demorar la respuesta al huésped — por
 * eso ningún fetch de esta función se espera (await) desde el llamador.
 */
async function enviarAlertaTecnicaAJose(
    contexto: string,
    reason: string,
    phone: string,
    conversationId: string,
    emailSubject?: string
): Promise<void> {
    try {
        const alertTimestamp = new Date().toISOString()
        const alertText = `⚠️ Fallo técnico en whatsapp-bot — revisar\n\n${contexto}\nMotivo: ${reason}\nTeléfono: ${phone}\nConversation ID: ${conversationId}\nTimestamp: ${alertTimestamp}`

        const joseAlertEmail = Deno.env.get('JOSE_ALERT_EMAIL') ?? ''
        const resendKey = Deno.env.get('RESEND_API_KEY') ?? ''
        if (joseAlertEmail && resendKey) {
            fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${resendKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    from: SENDER_EMAIL,
                    to: [joseAlertEmail],
                    subject: emailSubject ?? '⚠️ Fallo técnico en whatsapp-bot — revisar',
                    text: alertText,
                }),
            }).catch(err => console.error(`[whatsapp-bot] Error enviando alerta técnica por email a José: ${errorSeguro(err)}`))
        }

        const joseAlertPhone = Deno.env.get('JOSE_ALERT_PHONE') ?? ''
        const accountSid = Deno.env.get('TWILIO_ACCOUNT_SID') ?? ''
        const twilioAuthToken = Deno.env.get('TWILIO_AUTH_TOKEN') ?? ''
        const fromNumber = Deno.env.get('TWILIO_WHATSAPP_FROM') ?? ''
        if (joseAlertPhone && accountSid && twilioAuthToken && fromNumber) {
            const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`
            const twilioBody = new URLSearchParams({
                From: fromNumber,
                To: `whatsapp:${joseAlertPhone}`,
                Body: alertText,
            })

            fetch(twilioUrl, {
                method: 'POST',
                headers: {
                    'Authorization': 'Basic ' + btoa(`${accountSid}:${twilioAuthToken}`),
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: twilioBody.toString(),
            }).catch(err => console.error(`[whatsapp-bot] Error enviando alerta técnica por WhatsApp a José: ${errorSeguro(err)}`))
        }
    } catch (alertErr) {
        console.error(`[whatsapp-bot] Excepción enviando alerta técnica a José: ${errorSeguro(alertErr)}`)
    }
}

// Máximo una alerta técnica por falla de la API de Claude por conversación cada 10 minutos.
// TODO: el registro vive en memoria del isolate (sin columnas ni tablas nuevas), así que no se
// comparte entre isolates distintos. Aun así una ráfaga de mensajes del mismo huésped no genera
// diez alertas: tras la primera falla la conversación pasa a 'human' y el paso 4c corta las
// invocaciones siguientes antes de llamar a Claude. Si se quisiera un límite global, haría falta
// una columna (p. ej. last_tech_alert_at) en core_chat_conversations.
const CLAUDE_FAILURE_ALERT_INTERVAL_MS = 10 * 60 * 1000
const lastClaudeFailureAlertAt = new Map<string, number>()

function shouldSendClaudeFailureAlert(conversationId: string, now = Date.now()): boolean {
    const last = lastClaudeFailureAlertAt.get(conversationId)
    if (last !== undefined && now - last < CLAUDE_FAILURE_ALERT_INTERVAL_MS) return false
    lastClaudeFailureAlertAt.set(conversationId, now)
    return true
}

/**
 * Notifica a Karina (email + WhatsApp) que una conversación quedó en status 'human'
 * fuera del flujo ##DERIVAR## (paso 11) — ej. marcadores con datos inválidos generados
 * por el modelo, o guardias de seguridad que derivan a humano sin pasar por ##DERIVAR##.
 * Duplica a propósito la lógica de notificación del paso 11 (email Resend + WhatsApp con
 * la plantilla 'derivacion_humano_v1'), en vez de extraer un helper compartido, para no
 * tocar el flujo ##DERIVAR## ya probado en producción.
 *
 * sendEmail=false cuando el llamador ya envía su propio email específico del fallo
 * (ej. ##RESERVA_LISTA## con processReservaLista fallido o JSON inválido).
 *
 * Best-effort: cada fetch se espera (await) dentro de su propio try/catch — un fallo de
 * notificación (Resend/Twilio caídos) solo se loguea, nunca lanza excepción ni impide la
 * respuesta al huésped.
 */
function escapeHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

async function notificarDerivacionAKarina(
    displayName: string,
    phone: string,
    conversationId: string,
    notificationText: string,
    sendEmail = true,
    // Lote 6.6: cuerpo del correo con el resumen estructurado (texto + HTML ya escapado). Sin él, el correo histórico de siempre.
    resumenCorreo?: { texto: string; html: string; asunto?: string }
): Promise<void> {
    if (sendEmail) {
        try {
            const resendKey = Deno.env.get('RESEND_API_KEY') ?? ''
            if (resendKey) {
                await fetch('https://api.resend.com/emails', {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${resendKey}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        from: SENDER_EMAIL,
                        to: [RECIPIENT_EMAIL],
                        subject: resumenCorreo?.asunto ?? 'Chat requiere atención humana',
                        text: resumenCorreo ? `El chat con ${displayName} (${phone}) requiere atención humana.\n\n${resumenCorreo.texto}` : `El chat con ${displayName} (${phone}) requiere atención humana.\n\nÚltimo mensaje: "${notificationText}"`,
                        html: resumenCorreo ? `<p>El chat con <strong>${escapeHtml(displayName)}</strong> (${escapeHtml(phone)}) requiere atención humana.</p>${resumenCorreo.html}` : `<p>El chat con <strong>${displayName}</strong> (${phone}) requiere atención humana.</p><p>Último mensaje: <em>${notificationText}</em></p>`,
                    }),
                }).then(resp => {
                    if (resp.ok) {
                        console.log(`[whatsapp-bot] Email de derivación enviado a Resend OK conversation_id=${conversationId}`)
                    } else {
                        console.error(`[whatsapp-bot] Resend respondió con error al enviar email de derivación: ${resp.status}`)
                    }
                }).catch(e => console.error(`Resend error: ${errorSeguro(e)}`))
            }
        } catch (e) {
            console.error(`[whatsapp-bot] Exception enviando email de derivación a Karina: ${errorSeguro(e)}`)
        }
    }

    try {
        const karinasPhone = Deno.env.get('KARINA_WHATSAPP_PHONE') ?? '+56958383166'

        const accountSid = Deno.env.get('TWILIO_ACCOUNT_SID') ?? ''
        const twilioAuthToken = Deno.env.get('TWILIO_AUTH_TOKEN') ?? ''
        const fromNumber = Deno.env.get('TWILIO_WHATSAPP_FROM') ?? ''

        if (accountSid && twilioAuthToken && fromNumber) {
            const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`
            const contentVariables = JSON.stringify({
                '1': displayName,
                '2': phone,
                '3': notificationText,
            })

            // IMPORTANTE: Twilio exige que 'Body' esté COMPLETAMENTE AUSENTE del
            // request cuando se usa ContentSid — no basta con dejarlo vacío o null.
            const twilioBody = new URLSearchParams({
                From: fromNumber,
                To: `whatsapp:${karinasPhone}`,
                ContentSid: TWILIO_CONTENT_SID_DERIVACION_HUMANO,
                ContentVariables: contentVariables,
            })

            await fetch(twilioUrl, {
                method: 'POST',
                headers: {
                    'Authorization': 'Basic ' + btoa(`${accountSid}:${twilioAuthToken}`),
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: twilioBody.toString(),
            }).then(resp => {
                if (resp.ok) {
                    console.log(`[whatsapp-bot] Notificación de derivación a Karina enviada por WhatsApp OK conversation_id=${conversationId}`)
                } else {
                    console.error(`[whatsapp-bot] Twilio respondió con error al notificar a Karina (DERIVAR): ${resp.status}`)
                }
            }).catch(e => console.error(`[whatsapp-bot] Error notificando a Karina (DERIVAR): ${errorSeguro(e)}`))
        }
    } catch (e) {
        console.error(`[whatsapp-bot] Exception notificando a Karina (DERIVAR): ${errorSeguro(e)}`)
    }
}

// ── Main handler ───────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
    // CORS preflight
    if (req.method === 'OPTIONS') {
        return new Response(null, {
            status: 204,
            headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST' },
        })
    }

    if (req.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405 })
    }

    // ── Leer body crudo (necesario para validar firma Twilio) ─────────────
    const rawBody = await req.text()

    // ── Validar firma Twilio ──────────────────────────────────────────────
    // Lote 6.3: ya no se imprime la firma ni el número del remitente (solo el resultado de la validación, abajo).
    const twilioAuthToken = Deno.env.get('TWILIO_AUTH_TOKEN') ?? ''
    const skipSig = Deno.env.get('SKIP_TWILIO_SIGNATURE') === 'true'
    const sigValid = skipSig || await validateTwilioSignature(req, twilioAuthToken, rawBody)
    console.log(`[whatsapp-bot] firma_twilio valida=${sigValid} omitida_por_configuracion=${skipSig}`)
    if (!sigValid) {
        console.error('[whatsapp-bot] firma_twilio invalida: solicitud rechazada con 403')
        return jsonError('Forbidden: invalid Twilio signature', 403)
    }

    // ── Parsear campos del form-urlencoded de Twilio ──────────────────────
    const params      = new URLSearchParams(rawBody)
    const body        = params.get('Body')?.trim() ?? ''
    const fromRaw     = params.get('From') ?? ''          // whatsapp:+56XXXXXXXXX
    const messageSid  = params.get('MessageSid') ?? ''
    const profileName = params.get('ProfileName') ?? ''

    if (!fromRaw || !messageSid) {
        return twimlEmpty()
    }

    const phone = fromRaw.replace(/^whatsapp:/, '')       // +56XXXXXXXXX

    // ── Supabase client ───────────────────────────────────────────────────
    const supabase = createClient(
        Deno.env.get('SUPABASE_URL')!,
        Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
        { auth: { persistSession: false } },
    )

    // ── 1. Buscar o crear conversación ────────────────────────────────────
    let conversation: { id: string; status: string }

    const { data: existing } = await supabase
        .from('core_chat_conversations')
        .select('id, status')
        .eq('phone', phone)
        .maybeSingle()

    if (existing) {
        conversation = existing
    } else {
        const { data: created, error: createErr } = await supabase
            .from('core_chat_conversations')
            .insert({ phone, status: 'bot', contact_name: profileName || null })
            .select('id, status')
            .single()

        if (createErr || !created) {
            console.error(`Error creando conversación: ${errorSeguro(createErr)}`)
            return twimlEmpty()
        }
        conversation = created
    }

    // TEMPORAL DIAGNÓSTICO — REMOVER
    console.log('[BOT-FLOW] Conversación:', conversation.id)

    // ── 2. Si está en modo humano o cerrado: guardar y salir ───────────────
    // 'closed' debe comportarse igual que 'human' — el bot no debe responder en
    // ninguno de los dos estados. La única forma de que el bot vuelva a responder
    // es la acción explícita "Devolver al bot" (ver updateConversationStatus /
    // el endpoint correspondiente en el panel admin), que cambia el status a 'bot'.
    if (conversation.status === 'human' || conversation.status === 'closed') {
        await supabase.from('core_chat_messages').insert({
            conversation_id: conversation.id,
            role: 'user',
            content: body,
            twilio_sid: messageSid,
        })
        return twimlEmpty()
    }

    // ── 3. Deduplicar reintento de Twilio ─────────────────────────────────
    const { data: duplicate } = await supabase
        .from('core_chat_messages')
        .select('id')
        .eq('twilio_sid', messageSid)
        .maybeSingle()

    if (duplicate) {
        return twimlEmpty()
    }

    // ── 4. Guardar mensaje del usuario ────────────────────────────────────
    if (body === '') {
        // Mensaje sin texto (imagen, audio, sticker, ubicación, etc.)
        await supabase.from('core_chat_messages').insert({
            conversation_id: conversation.id,
            role: 'user',
            content: '[Mensaje multimedia]',
            twilio_sid: messageSid,
        })

        return twimlMessage('Solo puedo procesar mensajes de texto. Si tienes alguna consulta sobre disponibilidad o reservas, escríbeme con texto.')
    }

    const { data: insertedMsg, error: insertMsgErr } = await supabase
        .from('core_chat_messages')
        .insert({
            conversation_id: conversation.id,
            role: 'user',
            content: body,
            twilio_sid: messageSid,
        })
        .select('id')
        .single()

    if (insertMsgErr?.code === '23505') {
        // Carrera con un reintento de Twilio que ganó la inserción primero — caso
        // esperado (el UNIQUE de twilio_sid cierra la ventana de carrera que el
        // chequeo de deduplicación del paso 3 por sí solo no alcanza a cubrir),
        // no una falla real.
        console.log(`[whatsapp-bot] Insert de mensaje bloqueado por UNIQUE(twilio_sid): carrera con reintento de Twilio ya procesado. twilio_sid=${messageSid}`)
        return twimlEmpty()
    }

    // TEMPORAL DIAGNÓSTICO — REMOVER
    console.log('[BOT-FLOW] Mensaje guardado, id:', insertedMsg?.id)

    // ── 4b. Lock pesimista de la conversación ─────────────────────────────
    // El mensaje de este huésped YA quedó guardado arriba (paso 4) pase lo que
    // pase con el lock — eso nunca se salta. A partir de aquí, si otra
    // invocación paralela ya está procesando un turno para esta misma
    // conversación (mensajes casi simultáneos del huésped), esta invocación no
    // debe armar su propio system prompt ni llamar a Claude por su cuenta: el
    // mensaje que ya guardamos será recogido por quien tenga el lock (paso 5)
    // o, en el peor caso, por el siguiente turno.
    // Instante local en que se SOLICITÓ la adquisición que tuvo éxito: el lock real nace después, así que medir desde aquí
    // es conservador (el turno se considera vencido siempre antes que el lock real; no depende del reloj de la base).
    let lockSolicitadoEn = Date.now()
    async function tryAcquireConversationLock(): Promise<boolean> {
        lockSolicitadoEn = Date.now()
        const { data, error } = await supabase.rpc('acquire_chat_conversation_lock', {
            p_conversation_id: conversation.id,
            p_lock_seconds: CONVERSATION_LOCK_SECONDS,
        })
        if (error) {
            console.error(`[whatsapp-bot] Error adquiriendo lock de conversación: ${errorSeguro(error)} conversation_id=${conversation.id}`)
            return false
        }
        return data === true
    }

    // ── Registro interno de consultas comerciales deterministas (Lote 4) ──────────────────────────────
    // Solo resultados comprobados por el servidor. Se acumulan durante el turno (deduplicadas) y se registran al final.
    // No afecta a las respuestas, prompts ni a la lógica del bot. Apagado salvo SEARCH_LOG_ENABLED='true'.
    const busquedasDelTurno = new Map<string, BusquedaBot>()
    let envioAceptadoPorProveedor = false
    // `soloSiFalta`: no sobrescribe una consulta ya comprobada (un fallo posterior, p. ej. de la 2.ª llamada al modelo,
    // no debe degradar el precio verificado a «sin importe» ni a error de tarifas).
    function anotarBusqueda(b: BusquedaBot, soloSiFalta = false) {
        try {
            const clave = claveBusqueda(b)
            if (soloSiFalta && busquedasDelTurno.has(clave)) return
            busquedasDelTurno.set(clave, b)
        } catch { /* nunca interfiere con el flujo */ }
    }

    let conversationLockAcquired = await tryAcquireConversationLock()

    if (!conversationLockAcquired) {
        await new Promise(resolve => setTimeout(resolve, CONVERSATION_LOCK_RETRY_DELAY_MS))
        conversationLockAcquired = await tryAcquireConversationLock()
    }

    if (!conversationLockAcquired) {
        console.log(`[whatsapp-bot] Lock ocupado, mensaje encolado sin respuesta inmediata — conversation_id=${conversation.id}`)
        return twimlEmpty()
    }

    // Lote 6.2: el presupuesto de tiempo del turno arranca al tomar el lock.
    const presupuesto = crearPresupuestoTurno({ lockMs: CONVERSATION_LOCK_SECONDS * 1000, reservaFinalMs: TURN_RESERVA_FINAL_MS, inicioMs: lockSolicitadoEn })
    // Lote 6.2: «token» de propiedad del lock = valor de processing_lock_until que dejó NUESTRA adquisición (now()+45 s, único por
    // adquisición). Se lee de inmediato; si otra invocación toma el lock tras expirar el nuestro, el valor cambia y este turno es
    // obsoleto. Lote 6.2b (fail-closed): null = propiedad NO verificable → el turno NO ejecuta ninguna acción y NO libera el lock.
    // Limitación sin migración: la RPC solo devuelve un booleano, así que el valor se lee en una consulta aparte (ver
    // docs/LOTE6_PROPUESTA_LOCK_TOKEN.md); solo se acepta si esa lectura ocurre con el lock aún vigente según el reloj local.
    let lockToken: string | null = null
    let turnoObsoletoDetectado = false

    try {

    // ── 4c. Relectura del estado tras adquirir el lock ────────────────────
    // El estado de la conversación solo se leyó al inicio (paso 1). Si otra invocación la derivó
    // a humano (o un operador la cerró) mientras esta esperaba el lock, no debe responder:
    // caso real Freddy, 1/dic/2026. El mensaje del huésped ya está guardado (paso 4).
    // Fail-open: si la lectura falla se sigue como 'bot' (comportamiento previo).
    async function leerEstadoConversacion(): Promise<string | null> {
        const { data, error } = await supabase
            .from('core_chat_conversations')
            .select('status')
            .eq('id', conversation.id)
            .maybeSingle()
        if (error) {
            console.error(`[whatsapp-bot] Error releyendo estado de la conversación: ${errorSeguro(error)} conversation_id=${conversation.id}`)
            return null
        }
        return data?.status ?? null
    }

    // true si ESTE turno pasó la conversación a 'human' (derivación propia, CONFIRMADA por la base): el chequeo previo al
    // envío solo debe cortar cuando el cambio vino de otra invocación u operador.
    let humanSetByThisTurn = false
    // true si este turno ya avisó (o intentó avisar) a Karina de una derivación: evita avisos duplicados cuando el cambio a
    // 'human' no pudo confirmarse (humanSetByThisTurn sigue en false).
    let derivacionNotificadaEnTurno = false
    const derivacionYaGestionada = () => humanSetByThisTurn || derivacionNotificadaEnTurno

    // Lote 6.2b: lectura del token de propiedad (columna que ya existe), con UN reintento ante error de lectura.
    // Fail-closed: sin token verificable el turno se detiene antes de cualquier efecto y NO toca el lock.
    async function leerLockYEstado(): Promise<{ lock: string | null; status: string | null } | null> {
        const { data, error } = await supabase
            .from('core_chat_conversations')
            .select('processing_lock_until, status')
            .eq('id', conversation.id)
            .maybeSingle()
        if (error || !data) return null
        return { lock: data.processing_lock_until ? String(data.processing_lock_until) : null, status: typeof data.status === 'string' ? data.status : null }
    }
    async function leerLockYEstadoConReintento() {
        return (await leerLockYEstado()) ?? (await leerLockYEstado())
    }

    {
        const fila = await leerLockYEstadoConReintento()
        // Si la lectura tardó tanto que el lock ya pudo vencer (y otra invocación pudo tomarlo), el valor leído podría no ser nuestro.
        const vigente = !presupuesto.lockVencido(LOCK_MARGEN_MS)
        lockToken = fila?.lock && vigente ? fila.lock : null
    }
    if (lockToken === null) {
        console.error(`[whatsapp-bot] lock_no_verificable: no se pudo obtener el token de propiedad del lock; el turno no ejecuta acciones y no libera el lock (se autolibera en ${CONVERSATION_LOCK_SECONDS}s) elapsed_ms=${presupuesto.transcurridoMs()} conversation_id=${conversation.id}`)
        enviarAlertaTecnicaAJose('Fallo: lock de conversación no verificable', 'lock_no_verificable', phone, conversation.id)
        return twimlEmpty()
    }

    // Lote 6.2b: ÚNICA comprobación previa a cada efecto comercial (envíos, reserva, enlace de pago, derivación, avisos a Karina).
    // true solo si, AHORA: (1) el turno no fue descartado antes, (2) tenemos token, (3) el lock no venció por tiempo (con margen),
    // (4) la fila sigue teniendo NUESTRO token (nadie lo reemplazó), (5) la conversación no está cerrada ni en manos de un operador
    // (salvo que este mismo turno la haya pasado a 'human'), y (6) el lock no venció durante la propia lectura.
    // Conservadora: ante cualquier duda (error de lectura incluido, tras un reintento) devuelve false. Una vez false, queda fijo.
    // Límite: entre esta comprobación y el efecto siguiente queda una ventana de milisegundos (no es atómica; ver el documento del lote).
    async function puedoActuar(punto: string): Promise<boolean> {
        if (turnoObsoletoDetectado) return false
        const descartar = (motivo: string) => {
            turnoObsoletoDetectado = true
            console.warn(`[whatsapp-bot] turno_obsoleto punto=${punto} motivo=${motivo} elapsed_ms=${presupuesto.transcurridoMs()} conversation_id=${conversation.id}`)
            return false
        }
        if (lockToken === null) return descartar('sin_token')
        if (presupuesto.lockVencido(LOCK_MARGEN_MS)) return descartar('lock_vencido')
        const fila = await leerLockYEstadoConReintento()
        if (fila === null) return descartar('lectura_fallida')
        if (fila.lock !== lockToken) return descartar('lock_ajeno')
        if (fila.status === 'closed' || (fila.status === 'human' && !humanSetByThisTurn)) return descartar(`estado_${fila.status}`)
        if (presupuesto.lockVencido(LOCK_MARGEN_MS)) return descartar('lock_vencido')
        return true
    }

    // Pasa la conversación a 'human'. Comprueba antes (puedoActuar) y hace el UPDATE condicionado al token y a que no esté cerrada
    // (comparar-y-actuar atómico en la propia fila), y confirma que realmente cambió una fila antes de darlo por hecho.
    //   'ok' = confirmado · 'obsoleto' = el turno ya no es vigente o la fila cambió (no se debe notificar) · 'error' = falla de la base.
    async function marcarConversacionHumana(): Promise<'ok' | 'obsoleto' | 'error'> {
        if (!(await puedoActuar('marcar_humano'))) return 'obsoleto'
        const { data, error } = await supabase
            .from('core_chat_conversations')
            .update({ status: 'human' })
            .eq('id', conversation.id)
            .eq('processing_lock_until', lockToken!)
            .neq('status', 'closed')
            .select('id')
        if (error) {
            console.error(`[whatsapp-bot] marcar_humano_fallo: ${errorSeguro(error)} conversation_id=${conversation.id}`)
            enviarAlertaTecnicaAJose('Fallo: no se pudo marcar la conversación como humana', 'update_status_fallido', phone, conversation.id)
            return 'error'
        }
        if (!Array.isArray(data) || data.length === 0) {
            turnoObsoletoDetectado = true
            console.warn(`[whatsapp-bot] turno_obsoleto punto=marcar_humano motivo=update_sin_filas elapsed_ms=${presupuesto.transcurridoMs()} conversation_id=${conversation.id}`)
            return 'obsoleto'
        }
        humanSetByThisTurn = true
        return 'ok'
    }

    // Aviso a Karina (correo + WhatsApp con la plantilla aprobada): mismos canales de siempre; solo se registra que ya se avisó.
    // Lote 6.6: además arma el resumen estructurado (plantilla determinística, sin llamada al modelo), lo deja en el panel como mensaje
    // interno (role 'system', que el historial del bot no lee) y lo usa en el correo; a WhatsApp va la versión corta en la misma variable
    // de la plantilla aprobada. UNA sola notificación por turno: las llamadas siguientes se omiten. Los logs no llevan datos personales.
    let fichaTurno: Ficha | null = null
    // AB-COM-009: noche en curso pedida en este turno (con lo comprobado por el servidor, sólo para el resumen a Karina)
    let nocheDelTurno: (NocheEnCurso & { verificacion: string[]; salidaPendiente: boolean }) | null = null
    const textosDeSesion = () => sessionMessages.filter(m => m.role === 'user').map(m => String(m.content ?? ''))
    // B009-01: llegada de madrugada y salida ese mismo día, dicho por el huésped. Invalida cualquier otra operación de la sesión, salvo una
    // estadía que el huésped pida DESPUÉS, con sus fechas (si empieza el mismo día de la llegada, escritas como fechas).
    let precisionTurno: PrecisionFisica | null = null
    const pedidaDespues = (checkIn: unknown, checkOut: unknown): boolean => {
        if (!precisionTurno) return false
        const despues = sessionMessages.slice(precisionTurno.indice + 1).filter(m => m.role === 'user')
            .map(m => ({ role: 'user', content: sinClausulasNegadas(String(m.content ?? '')), created_at: String(m.created_at ?? '') }))
        const f = extraerFicha(despues, getTodayInChile())
        if (f.fechasAmbiguas || f.checkIn !== checkIn) return false
        // Otra entrada: basta esa fecha. La del mismo día de la llegada exige que el huésped haya escrito también la salida.
        return checkIn === precisionTurno.noche.llegada
            // Pasado el check-out, «hoy» o «esta noche» ya no se confunden con la noche de la aclaración.
            ? f.checkOut === checkOut && (f.fechasOrigen !== 'interpretado' || !ventanaNocheAnterior(new Date()))
            : !f.checkOut || f.checkOut === checkOut
    }
    // B009-03/05: llegada o necesidad inmediata sin noche acreditada. Mientras siga pendiente no se consulta, cotiza, propone ni reserva.
    let pendienteTurno: LlegadaSinAcreditar | null = null
    // C009-01: fechas futuras que el huésped escribió (nunca las del modelo). «Pronto» no las borra; una señal inmediata pide resolverlas.
    let previasTurno = null as { llegada: LlegadaSinAcreditar; checkIn: string; checkOut: string } | null // se asigna dentro de llegadaPendiente()
    // Vale el último momento en que quedaron escritas: un «hoy» o «mañana» posterior no borra lo que el huésped ya aclaró.
    const fechasEscritas = (ms: typeof sessionMessages) => {
        const dichos = ms.filter(m => m.role === 'user')
            .map(m => ({ role: 'user', content: sinClausulasNegadas(String(m.content ?? '')), created_at: String(m.created_at ?? '') }))
        for (let k = dichos.length; k > 0; k--) {
            const f = extraerFicha(dichos.slice(0, k), getTodayInChile())
            if (!f.fechasAmbiguas && f.checkIn && f.checkOut && f.checkOut > f.checkIn && f.fechasOrigen !== 'interpretado') return { checkIn: f.checkIn, checkOut: f.checkOut }
        }
        return null
    }
    const llegadaPendiente = (): LlegadaSinAcreditar | null => {
        let yaAclarada = false
        for (let p = llegadaSinAcreditar(sessionMessages); p; p = llegadaSinAcreditar(sessionMessages, p.indice + 1)) {
            // La aclaran fechas de entrada y salida escritas por el huésped (no «hoy» ni deducidas), en ese mensaje o después.
            if (fechasEscritas(sessionMessages.slice(p.indice))) { yaAclarada = true; continue }
            const antes = fechasEscritas(sessionMessages.slice(0, p.indice))
            const futura = antes && antes.checkIn > p.ventana.hoy ? antes : null
            if (futura) {
                previasTurno = { llegada: p, ...futura }
                if (!p.fuerte) continue
            } else if (yaAclarada) continue // ya aclaró la noche: avisar después que viene en camino no la reabre
            return p
        }
        return null
    }
    // B009-06/07/08: una salida o duración nueva que no calza con las fechas escritas reabre la duda, también después de una aclaración y aunque la estadía
    // empiece hoy. La resuelve escribir otra vez entrada y salida; un «sí» no. Se evalúa en la noche en curso o tras una duda anterior.
    const contradiccionDeSalida = (): { llegada: LlegadaSinAcreditar; checkIn: string; checkOut: string } | null => {
        const primeraDuda = llegadaSinAcreditar(sessionMessages)?.indice
        for (let i = 0; i < sessionMessages.length; i++) {
            const m = sessionMessages[i]
            const enVentana = ventanaNocheAnterior(String(m.created_at ?? ''))
            if (m.role !== 'user' || (!enVentana && !(primeraDuda !== undefined && primeraDuda < i))) continue
            const v = enVentana ?? momentoDeMensaje(String(m.created_at ?? ''))
            const texto = String(m.content ?? '')
            if (!v || !hablaDeCambio(texto)) continue
            // B009-07: un rango completo en el mismo mensaje no aclara nada si ese mensaje además lo contradice.
            const propias = fechasEscritas([m]), previas = fechasEscritas(sessionMessages.slice(0, i))
            const antes = propias ?? previas
            const fechasNuevas = !!propias && !!previas && (propias.checkIn !== previas.checkIn || propias.checkOut !== previas.checkOut)
            // Sólo la aclara lo que se escriba DESPUÉS.
            if (!antes || !cambioIncompatible(texto, antes, v.hoy, fechasNuevas) || fechasEscritas(sessionMessages.slice(i + 1))) continue
            return { llegada: { indice: i, dicho: texto.slice(0, 200), ventana: v, incierta: true, fuerte: true }, ...antes }
        }
        return null
    }
    let salidaContradicha = false
    // AB-COM-006: un mensaje sin señales de idioma («9th to 14th March?») conserva el idioma de la conversación en vez de asumir español.
    const idiomaHuesped = () => detectarIdiomaConSenal(body) ?? fichaTurno?.idioma ?? 'es'
    let avisoKarinaEnviado = false
    let reservaPagoTurno: 'solicitud_creada_pago_pendiente' | 'solicitud_vigente_verificada' | 'sin_reserva_en_este_turno' | undefined
    async function notificarKarina(texto: string, sendEmail = true, motivo: MotivoDerivacion = { tipo: 'otro' }, llegadaEnDuda?: LlegadaEnDuda): Promise<void> {
        derivacionNotificadaEnTurno = true
        if (avisoKarinaEnviado) {
            console.log(`[whatsapp-bot] aviso a Karina omitido: ya se avisó en este turno conversation_id=${conversation.id}`)
            return
        }
        avisoKarinaEnviado = true
        let resumen: ReturnType<typeof construirResumen> | null = null
        try {
            // AB-COM-009: cualquier derivación durante la noche en curso (también por falla del servicio) conserva llegada, horas y noche.
            const textos = textosDeSesion()
            const ventana = ventanaNocheAnterior(new Date())
            // Una hora de madrugada dicha para una estadía futura no es una llegada de hoy.
            const entrada = fichaTurno?.checkIn
            let noche = nocheDelTurno
            if (!noche && !pendienteTurno && ventana && mencionaMadrugada(textos) && (!entrada || entrada === ventana.hoy || entrada === ventana.ayer)) {
                const posible = { checkIn: ventana.ayer, checkOut: fichaTurno?.checkOut && fichaTurno.checkOut > ventana.hoy ? fichaTurno.checkOut : ventana.hoy, llegada: ventana.hoy }
                noche = { ...posible, verificacion: [], salidaPendiente: !salidaAcreditada(posible) }
            }
            const horas = horasDichas(textos)
            resumen = construirResumen({
                ficha: fichaTurno ?? extraerFicha([], getTodayInChile()),
                busquedas: [...busquedasDelTurno.values()],
                motivo,
                ultimoMensaje: body,
                perfil: profileName || undefined,
                telefono: phone,
                reservaPago: reservaPagoTurno,
                llegada: noche ? { ...noche, horaLlegada: horas.llegada, horaSalida: horas.salida } : undefined,
                llegadaEnDuda,
                mensajes: noche || motivo.tipo === 'fechas_sin_resolver' || motivo.tipo === 'noche_sin_acreditar' ? textos.slice(-8) : undefined,
            })
        } catch (e) {
            console.error(`[whatsapp-bot] resumen_derivacion_fallo: ${errorSeguro(e)} conversation_id=${conversation.id}`)
        }
        if (resumen) {
            // Panel administrativo: estructura existente (core_chat_messages admite role 'system'); mejor esfuerzo.
            // Lote 6.2B: cada efecto nuevo verifica antes la vigencia del turno (lock propio y conversación no tomada por otra vía).
            if (!(await puedoActuar('resumen_panel'))) {
                console.warn(`[whatsapp-bot] turno obsoleto: resumen no guardado ni notificado conversation_id=${conversation.id}`)
                return
            }
            try {
                const { error: panelErr } = await supabase.from('core_chat_messages').insert({ conversation_id: conversation.id, role: 'system', content: resumen.texto })
                if (panelErr) console.error(`[whatsapp-bot] resumen_panel_fallo: ${errorSeguro(panelErr)} conversation_id=${conversation.id}`)
            } catch (e) {
                console.error(`[whatsapp-bot] resumen_panel_excepcion: ${errorSeguro(e)} conversation_id=${conversation.id}`)
            }
            console.log(`[whatsapp-bot] resumen_derivacion motivo=${motivo.tipo} chars=${resumen.texto.length} chars_corto=${resumen.corto.length} conversation_id=${conversation.id}`)
        }
        if (!(await puedoActuar('aviso_karina'))) {
            console.warn(`[whatsapp-bot] turno obsoleto: aviso a Karina descartado conversation_id=${conversation.id}`)
            return
        }
        await notificarDerivacionAKarina(profileName || phone, phone, conversation.id, resumen ? resumen.corto : texto, sendEmail, resumen ? { texto: resumen.texto, html: resumen.html, asunto: resumen.asunto } : undefined)
    }

    const statusAfterLock = await leerEstadoConversacion()
    if (statusAfterLock === 'human' || statusAfterLock === 'closed') {
        console.log(`[whatsapp-bot] Conversación pasó a '${statusAfterLock}' mientras esperaba el lock: no se responde conversation_id=${conversation.id}`)
        return twimlEmpty()
    }

    // ── 5. Cargar historial (últimos 10 mensajes, con corte por gap de 2h) ──
    const { data: history } = await supabase
        .from('core_chat_messages')
        .select('role, content, created_at')
        .eq('conversation_id', conversation.id)
        .in('role', ['user', 'assistant'])
        .order('created_at', { ascending: false })
        .limit(20)

    const historyAsc = (history ?? []).reverse()

    // Encontrar el último gap > 2 horas y tomar solo los mensajes posteriores
    const TWO_HOURS_MS = 2 * 60 * 60 * 1000
    let sessionStart = 0
    for (let i = 1; i < historyAsc.length; i++) {
        const prev = new Date(historyAsc[i - 1].created_at).getTime()
        const curr = new Date(historyAsc[i].created_at).getTime()
        if (curr - prev > TWO_HOURS_MS) {
            sessionStart = i
        }
    }
    const sessionMessages = historyAsc.slice(sessionStart)
    const sessionHistory = sessionMessages.slice(-10)

    const messages = sessionHistory.map(m => ({
        role: m.role as 'user' | 'assistant',
        content: m.content as string,
    }))

    // ── 6. Cargar unidades activas (reutilizable para tarifas + disponibilidad) ────────
    const activeUnits = await getActiveUnits(supabase)
    const unitCodeMap = createUnitCodeMap(activeUnits)
    // Lote 6.2b: los códigos y fechas que escribe el modelo solo se registran si son válidos (unidad del catálogo / AAAA-MM-DD).
    const codigosConocidos = activeUnits.map(u => u.code)
    const unidadLog = (c: unknown) => unidadSegura(c, codigosConocidos)

    // ── 7. Consultar disponibilidad ───────────────────────────────────────
    // Mismo horizonte que el máximo check_in permitido al crear una reserva (18 meses,
    // ver validación en parsed.check_in > addMonthsToDateString(today, 18)): ningún
    // huésped puede preguntar por una fecha más lejana, así que acota sin truncar filas.
    const availabilityHorizon = addMonthsToDateString(getTodayInChile(), 18)

    const { data: allReservations } = await supabase
        .from('core_reservations')
        .select('unit_id, check_in, check_out, status, created_at, notes')
        .in('status', ['inquiry', 'confirmed', 'blocked'])
        .gte('check_out', new Date().toISOString().split('T')[0])
        .lte('check_in', availabilityHorizon)
        .order('check_in', { ascending: true })

    // Filter in-memory: confirmed/blocked always count; inquiry only if created less than
    // 4 horas (2 horas si está marcada como de ÚLTIMO MOMENTO en notes)
    const availability = (allReservations || []).filter(r => {
        const isExpiredInquiry = r.status === 'inquiry' &&
            new Date(r.created_at).getTime() < Date.now() - inquiryExpiryMs(r.notes)
        return !isExpiredInquiry
    })

    // Punto de referencia para el chequeo de carrera residual del paso 15 (lock
    // pesimista, 4b): cualquier mensaje role='user' que llegue DESPUÉS de este
    // instante no alcanzó a incluirse en el turno que estamos a punto de armar.
    const promptBuildStartedAt = new Date().toISOString()

    // Ambos bloques de contexto ahora usan el mismo identificador (code)
    const availabilityCtx = formatAvailabilityContext(availability ?? [], unitCodeMap)
    const unitsCtx = await buildUnitsContext(supabase, activeUnits)
    let systemPrompt = SYSTEM_PROMPT_TEMPLATE
        .replace('{context_tarifas}', unitsCtx)
        .replace('{context_disponibilidad}', availabilityCtx)
        .replace('{fecha_actual}', getTodayInChile())

    // ── Lote 6.5: continuidad de la conversación ──
    // Ficha determinística (sin llamadas al modelo, sin persistencia) con lo que el huésped YA dijo en esta sesión; se agrega al prompt
    // para que no se vuelva a pedir. Mejor esfuerzo: un error de extracción nunca interrumpe el turno. El log no lleva valores.
    try {
        const paraFicha = (ms: typeof historyAsc) => ms.map(m => ({ role: m.role as string, content: String(m.content ?? ''), created_at: String(m.created_at ?? '') }))
        // AB-COM-006: lo anterior al corte de sesión sólo aporta idioma, personas y edades, y sólo si es reciente (el modelo sigue sin recibirlo).
        const previosDesde = Date.now() - PREVIOS_FICHA_DIAS * 24 * 60 * 60 * 1000
        fichaTurno = extraerFicha(
            paraFicha(sessionMessages),
            getTodayInChile(),
            activeUnits.map(u => ({ code: u.code, name: u.name, unit_type: u.unit_type, base_price: u.base_price })),
            paraFicha(historyAsc.slice(0, sessionStart).filter(m => new Date(m.created_at).getTime() >= previosDesde)),
        )
        precisionTurno = precisionFisica(sessionMessages)
        if (precisionTurno && !pedidaDespues(fichaTurno.checkIn, fichaTurno.checkOut)) {
            fichaTurno = { ...fichaTurno, checkIn: precisionTurno.noche.checkIn, checkOut: precisionTurno.noche.checkOut, fechasOrigen: 'interpretado', fechasAmbiguas: false }
        }
        const contra = contradiccionDeSalida()
        // Si el mismo mensaje sostiene la precisión física (B009-01), manda la precisión: deriva la noche en curso sin vender.
        if (contra && (!precisionTurno || contra.llegada.indice > precisionTurno.indice)) {
            previasTurno = contra
            pendienteTurno = contra.llegada
            salidaContradicha = true
        } else pendienteTurno = precisionTurno ? null : llegadaPendiente()
        if (pendienteTurno) fichaTurno = { ...fichaTurno, checkIn: undefined, checkOut: undefined, fechasOrigen: undefined }
        const bloqueCont = bloqueContinuidad(fichaTurno)
        if (bloqueCont) systemPrompt += `

${bloqueCont}`
        console.log(`[whatsapp-bot] continuidad: fechas=${!!fichaTurno.checkIn}/${!!fichaTurno.checkOut} personas=${fichaTurno.total !== undefined || fichaTurno.adultos !== undefined} nombre=${!!fichaTurno.nombre} unidad=${!!fichaTurno.unidad} cambios=${fichaTurno.cambios.fechas || fichaTurno.cambios.personas || fichaTurno.cambios.unidad} bloque_chars=${bloqueCont.length}`)
    } catch (e) {
        console.error(`[whatsapp-bot] continuidad_fallo: ${errorSeguro(e)} conversation_id=${conversation.id}`)
    }

    const ventanaPrompt = ventanaNocheAnterior(new Date())
    if (ventanaPrompt) systemPrompt += `\n\n${notaNocheEnCurso(ventanaPrompt)}`

    console.log(`[whatsapp-bot] prompt_stats: prompt_chars=${systemPrompt.length} disponibilidad_chars=${availabilityCtx.length} disponibilidad_lineas=${availabilityCtx.split('\n').length}`)

    // DEBUG: Loguear el systemPrompt completo para auditoría
    // Lote 6.3: el system prompt completo (datos de huéspedes, tarifas, ocupación) ya no se imprime; basta prompt_stats.

    // ── 8. Llamar a Claude API ────────────────────────────────────────────
    const sanitizedMessages = sanitizeMessages(messages)

    // Lote 6.2b: guarda y envía UN mensaje al huésped con comprobación de vigencia antes de guardar y otra INMEDIATAMENTE antes del
    // fetch a Twilio (si el turno se pierde entre ambas, el mensaje recién guardado se borra: no se envió). `yaEnviado`: las fotos ya
    // llevaron el texto (solo se guarda). Garantiza que no se inicia el envío desde un turno no vigente; NO garantiza que Twilio
    // no haya aceptado el mensaje si el turno se pierde durante el propio fetch (sin timeout, ver documento del lote).
    async function guardarYEnviarAlHuesped(texto: string, punto: string, etiquetaError: string, yaEnviado = false): Promise<{ obsoleto: boolean; aceptado: boolean }> {
        if (!(await puedoActuar(punto))) return { obsoleto: true, aceptado: false }
        const { data: guardado, error: insErr } = await supabase.from('core_chat_messages').insert({
            conversation_id: conversation.id,
            role: 'assistant',
            content: texto,
        }).select('id').single()
        if (insErr) console.error(`[whatsapp-bot] error guardando respuesta del asistente: ${errorSeguro(insErr)} conversation_id=${conversation.id}`)
        if (yaEnviado) return { obsoleto: false, aceptado: false }
        if (!(await puedoActuar(`${punto}_envio`))) {
            if (guardado?.id) {
                const { error: delErr } = await supabase.from('core_chat_messages').delete().eq('id', guardado.id)
                if (delErr) console.error(`[whatsapp-bot] no se pudo retirar la respuesta no enviada: ${errorSeguro(delErr)} conversation_id=${conversation.id}`)
            }
            return { obsoleto: true, aceptado: false }
        }
        const accountSid = Deno.env.get('TWILIO_ACCOUNT_SID') ?? ''
        const fromNumber = Deno.env.get('TWILIO_WHATSAPP_FROM') ?? ''
        let aceptado = false
        try {
            const sendResp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
                method: 'POST',
                headers: {
                    'Authorization': 'Basic ' + btoa(`${accountSid}:${twilioAuthToken}`),
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: new URLSearchParams({ From: fromNumber, To: fromRaw, Body: texto }).toString(),
            })
            aceptado = sendResp.ok
            if (!sendResp.ok) console.error(`[whatsapp-bot] ${etiquetaError}: HTTP ${sendResp.status} ${codigoErrorTwilio(await sendResp.text())} conversation_id=${conversation.id}`)
        } catch (sendErr) {
            console.error(`[whatsapp-bot] excepción enviando (${etiquetaError}): ${errorSeguro(sendErr)} conversation_id=${conversation.id}`)
        }
        return { obsoleto: false, aceptado }
    }

    // ── AB-COM-008: WhatsApp de Karina para el huésped en las derivaciones ──────────
    // null = sin secreto válido (nada cambia) o el enlace ya se le entregó en esta sesión (no se repite). No avisa ni deriva por sí mismo.
    function contactoKarina(idioma: Idioma, texto: string): string | null {
        const digitos = numeroContactoPasajeros(Deno.env.get('KARINA_CONTACTO_PASAJEROS'), Deno.env.get('TWILIO_WHATSAPP_FROM') ?? '')
        if (!digitos) return null
        const enlace = enlaceWhatsapp(digitos)
        if (texto.includes(enlace) || sessionMessages.some(m => m.role === 'assistant' && String(m.content ?? '').includes(enlace))) return null
        return bloqueContacto(idioma, digitos, formatChileanPhoneForDisplay(`+${digitos}`))
    }

    const idiomaDeContacto = (respuesta = ''): Idioma =>
        esPortuguesInequivoco(body) ? 'pt' : detectarIdiomaConSenal(body) ?? fichaTurno?.idioma ?? detectarIdiomaConSenal(respuesta) ?? 'es'

    // ── 7b. Cierre natural (AB-COM-007) ──────────────────────────────────────────────
    // Despedida o agradecimiento sin nada pendiente: respuesta fija del servidor, sin llamar al modelo, derivar, reservar ni hablar de
    // disponibilidad o precios. Se evalúan TODOS los mensajes del huésped aún sin responder: si uno trae una consulta, sigue el flujo normal con
    // la guarda comercial íntegra.
    {
        const sinResponder: string[] = []
        let ultimoAsistente = ''
        for (let i = sessionMessages.length - 1; i >= 0; i--) {
            const m = sessionMessages[i]
            if (m.role === 'assistant') { ultimoAsistente = String(m.content ?? ''); break }
            sinResponder.unshift(String(m.content ?? ''))
        }
        const cierre = sinResponder.includes(body) ? detectarCierre(sinResponder.join('\n'), ultimoAsistente) : null
        if (cierre) {
            const idiomaCierre: Idioma = cierre.idioma ?? fichaTurno?.idioma ?? idiomaHuesped()
            const entregaCierre = await guardarYEnviarAlHuesped(mensajeCierre(idiomaCierre, cierre.sinReserva), 'cierre_natural', 'Twilio send error (cierre)')
            console.log(`[whatsapp-bot] cierre_natural idioma=${idiomaCierre} sin_reserva=${cierre.sinReserva} obsoleto=${entregaCierre.obsoleto} conversation_id=${conversation.id}`)
            if (!entregaCierre.obsoleto) {
                await supabase.from('core_chat_conversations').update({ last_message_at: new Date().toISOString() }).eq('id', conversation.id)
            }
            return twimlEmpty()
        }
    }

    // Falla de la primera llamada a Claude (HTTP no 2xx, red, timeout). Antes: console.error y
    // silencio total (pasó con la retirada del modelo y con el agotamiento de créditos). Ahora el
    // huésped recibe un aviso honesto, la conversación pasa a humano, Karina es notificada y José
    // recibe una alerta técnica (sin headers ni llave: solo código HTTP y 200 caracteres del error).
    async function manejarFallaApiClaude(err: unknown): Promise<Response> {
        const apiErr = err instanceof ClaudeApiError ? err : null
        const sinCreditos = apiErr?.creditsExhausted === true
        const detalle = apiErr
            ? `HTTP ${apiErr.status}: ${apiErr.bodySnippet}`
            : `${(err as Error)?.name === 'AbortError' ? 'timeout' : 'error de red'}: ${String((err as Error)?.message ?? err).slice(0, 200)}`
        // El log solo lleva estado HTTP y tipo de error; el detalle de 200 caracteres va únicamente a la alerta técnica a José.
        const detalleLog = apiErr ? `HTTP ${apiErr.status}: ${tipoErrorClaude(apiErr.bodySnippet)}` : (err as Error)?.message === 'presupuesto_agotado' ? 'presupuesto_agotado' : (err as Error)?.name === 'AbortError' ? 'timeout' : `error de red: ${errorSeguro(err)}`
        console.error(`[whatsapp-bot] Claude API error (primera llamada) — ${detalleLog} conversation_id=${conversation.id}`)

        // Lote 6.2b: la ruta de error también es un efecto comercial: si otra invocación tomó el lock o un operador tomó/cerró la
        // conversación mientras Claude fallaba, NO se avisa al huésped, no se marca humano y no se notifica a Karina.
        // La alerta técnica a José (salud de la API: créditos agotados, caída) NO depende de la propiedad del turno y se mantiene.
        // (a) Aviso fijo al huésped (se guarda y se envía por la API REST de Twilio)
        const idiomaAviso = idiomaDeContacto()
        const contactoAviso = contactoKarina(idiomaAviso, '')
        const textoAviso = contactoAviso ? `${idiomaAviso === 'es' ? FALLA_API_CLAUDE_TEXT : AVISO_FALLA_TECNICA[idiomaAviso]}\n\n${contactoAviso}` : FALLA_API_CLAUDE_TEXT
        const aviso = await guardarYEnviarAlHuesped(textoAviso, 'falla_claude_aviso', 'Twilio send error (aviso por falla de Claude)')
        if (!aviso.obsoleto) {
            // (b) Pasar a humano y (c) notificar a Karina con la derivación que ya existe
            if ((await marcarConversacionHumana()) !== 'obsoleto') {
                await notificarKarina(`Falla técnica del bot (API de Claude): el huésped no recibió respuesta automática. Último mensaje del huésped: "${body}"`, true, { tipo: 'falla_servicio' })
            }
        }

        // (d) Alerta técnica a José, como máximo una cada 10 minutos por conversación
        const asunto = sinCreditos ? 'SIN CREDITOS en la API de Claude - recargar' : 'Fallo de la API de Claude'
        if (shouldSendClaudeFailureAlert(conversation.id)) {
            enviarAlertaTecnicaAJose(asunto, detalle, phone, conversation.id, `⚠️ ${asunto}`)
        } else {
            console.log(`[whatsapp-bot] Alerta técnica por falla de Claude omitida (ya se envió una en los últimos 10 min) — conversation_id=${conversation.id}`)
        }

        return twimlEmpty()
    }

    // Alfabeto del huésped para el validador (últimos mensajes del turno, incluido el actual).
    const textosHuesped = [...sanitizedMessages.filter(m => m.role === 'user').slice(-5).map(m => m.content), body]

    // Registro estructurado de una respuesta inválida: solo códigos y etapa, nunca texto ni datos personales.
    function logRespuestaInvalida(etapa: string, codigos: CodigoRespuesta[], extra = ''): void {
        console.error(`[whatsapp-bot] respuesta_invalida etapa=${etapa} codigos=${codigos.join(',')}${extra ? ` ${extra}` : ''} conversation_id=${conversation.id}`)
    }

    // Segundas llamadas y guardián de promesa: una respuesta inválida lanza para entrar en el respaldo determinístico que
    // ya existe en cada una (sin llamadas adicionales al modelo). Se valida como 'raw' (un marcador conocido filtrado se tolera
    // aquí porque el Guard 12b lo reprocesa); la etapa 'final' (12c-ter) prohíbe cualquier marcador residual.
    function exigirRespuestaValida(origen: string, texto: string, stopReason: string | null): void {
        const v = validarRespuesta(texto, { etapa: 'raw', textosHuesped, stopReason })
        if (v.ok) return
        logRespuestaInvalida(origen, v.codigos)
        throw new Error('respuesta_invalida')
    }

    // Lote 6.2: ÚNICA vía para llamar a Claude dentro de un turno. Pide el plazo al presupuesto compartido; si no cabe, lanza
    // 'presupuesto_agotado' ANTES de llamar y el punto usa su respuesta determinística. Registra etiqueta, duración y resultado.
    async function callClaudeTurno(
        body: Record<string, unknown>,
        etiqueta: string,
        { maxMs = CLAUDE_RETRY_TIMEOUT_MS, minMs = CLAUDE_LLAMADA_MIN_MS }: { maxMs?: number; minMs?: number } = {}
    ): Promise<{ text: string; content: unknown; stopReason: string | null }> {
        const plazo = presupuesto.plazoParaLlamada(maxMs, minMs)
        if (plazo === null) {
            presupuesto.registrar(etiqueta, 0, 'sin_presupuesto')
            console.warn(`[whatsapp-bot] claude_sin_presupuesto etiqueta=${etiqueta} restante_ms=${presupuesto.restanteClaudeMs()} conversation_id=${conversation.id}`)
            throw new Error('presupuesto_agotado')
        }
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), plazo)
        const t0 = Date.now()
        try {
            const r = await callClaude(body, controller.signal)
            presupuesto.registrar(etiqueta, Date.now() - t0, 'ok')
            return r
        } catch (e) {
            const res = (e as Error)?.name === 'AbortError' ? 'timeout' : e instanceof ClaudeApiError ? `http_${e.status}` : 'error'
            presupuesto.registrar(etiqueta, Date.now() - t0, res)
            throw e
        } finally {
            clearTimeout(timer)
        }
    }

    // Reintento único de la primera llamada (HTTP 429/5xx O respuesta inválida): entre los dos no pueden acumularse.
    let primeraLlamadaReintentada = false

    const firstCallBody = {
        model: CLAUDE_MODEL,
        max_tokens: 1024,
        system: systemPrompt,
        messages: sanitizedMessages,
    }
    let primerStopReason: string | null = null
    let assistantText: string
    try {
        let claudeResult: { text: string; content: unknown; stopReason: string | null }
        try {
            claudeResult = await callClaudeTurno(firstCallBody, 'primera', { maxMs: CLAUDE_PRIMERA_LLAMADA_MAX_MS, minMs: RECOVERY_MIN_REMAINING_MS })
        } catch (firstErr) {
            // Un solo reintento, solo ante 429 o 5xx. Errores 4xx (créditos, llave, formato),
            // de red y timeout no se reintentan: siguen directo al flujo de falla.
            const st = firstErr instanceof ClaudeApiError ? firstErr.status : 0
            if (st !== 429 && !(st >= 500 && st <= 599)) throw firstErr
            console.warn(`[whatsapp-bot] Claude HTTP ${st} en la primera llamada, reintento único en ${CLAUDE_FIRST_CALL_RETRY_DELAY_MS} ms — conversation_id=${conversation.id}`)
            primeraLlamadaReintentada = true
            await new Promise(resolve => setTimeout(resolve, CLAUDE_FIRST_CALL_RETRY_DELAY_MS))
            claudeResult = await callClaudeTurno(firstCallBody, 'primera_reintento_http', { minMs: RECOVERY_MIN_REMAINING_MS })
        }
        console.log(`[whatsapp-bot] claude_respuesta ${resumenBloquesClaude(claudeResult.content, claudeResult.stopReason)} chars_texto=${claudeResult.text.length} conversation_id=${conversation.id}`)
        assistantText = claudeResult.text
        primerStopReason = claudeResult.stopReason
    } catch (claudeErr) {
        return await manejarFallaApiClaude(claudeErr)
    }

    // ── 8a. Validación de la respuesta inicial del modelo (Lote 6.1) ─────────────────
    // Caso real 6/dic/2026: Claude devolvió solo «ΒΏ» y se envió al huésped. Antes de CUALQUIER procesamiento
    // (marcadores, fotos, reservas, notificaciones) se comprueba la integridad del texto. Si es inválido se permite UN solo
    // reintento con el mismo contexto, dentro del presupuesto del turno; como aún no se ejecutó ninguna acción, el reintento
    // no puede duplicar efectos. Si falla, mensaje localizado + la derivación humana existente (##DERIVAR## → paso 11, una sola vez).
    {
        const inicial = validarRespuesta(assistantText, { etapa: 'raw', textosHuesped, stopReason: primerStopReason })
        if (!inicial.ok) {
            logRespuestaInvalida('inicial', inicial.codigos)

            // Si un operador tomó o cerró la conversación mientras tanto, no se reintenta, no se responde y no se notifica.
            const estadoAntes = await leerEstadoConversacion()
            if (estadoAntes === 'human' || estadoAntes === 'closed') {
                console.log(`[whatsapp-bot] respuesta_invalida: conversación en '${estadoAntes}', se omite recuperación y respuesta — conversation_id=${conversation.id}`)
                return twimlEmpty()
            }

            let recuperada = false
            let resultado = ''
            if (primeraLlamadaReintentada) {
                // Ya se gastó el único reintento de la primera llamada (HTTP 429/5xx): no se acumula otro.
                resultado = 'REINTENTO_YA_CONSUMIDO'
            } else {
                primeraLlamadaReintentada = true
                try {
                    const retry = await callClaudeTurno({ ...firstCallBody, system: `${systemPrompt}\n\n${NOTA_REINTENTO}` }, 'recuperacion', { minMs: RECOVERY_MIN_REMAINING_MS })
                    const v = validarRespuesta(retry.text, { etapa: 'raw', textosHuesped, stopReason: retry.stopReason })
                    if (v.ok) {
                        assistantText = retry.text
                        recuperada = true
                        resultado = 'RECUPERADA'
                    } else {
                        resultado = `REINTENTO_INVALIDO:${v.codigos.join('+')}`
                    }
                } catch (e) {
                    resultado = (e as Error)?.message === 'presupuesto_agotado' ? 'PRESUPUESTO_AGOTADO' : (e as Error)?.name === 'AbortError' ? 'REINTENTO_TIMEOUT' : 'REINTENTO_ERROR'
                }
            }
            console.log(`[whatsapp-bot] respuesta_invalida: recuperación=${resultado} elapsed_turno_ms=${presupuesto.transcurridoMs()} conversation_id=${conversation.id}`)

            if (!recuperada) {
                const resumen = `Respuesta automática inválida del bot (códigos: ${inicial.codigos.join('+')}; recuperación: ${resultado}). Último mensaje del huésped: "${body.replace(/\s+/g, ' ').slice(0, 250)}"`
                assistantText = `${textoRespaldo(idiomaHuesped())} ##DERIVAR##${JSON.stringify({ resumen, tipo: 'respuesta_invalida' })}`
                enviarAlertaTecnicaAJose('Fallo: respuesta inválida del modelo sin recuperación', `${inicial.codigos.join('+')} / ${resultado}`, phone, conversation.id)
            }
        }
    }

    // ── 8b. Guardián de "promesa sin marcador" (ver instrucción 5f del prompt) ───────
    // El modelo a veces promete una acción futura ("déjame verificar...", "voy a
    // confirmar...") sin disparar el marcador que ejecuta esa verificación en el mismo
    // turno. Si después el huésped responde con algo neutro ("gracias", "ok"), el bot
    // puede cerrar la conversación sin haber resuelto nunca la promesa — caso real:
    // venta perdida con Melisa Gabriela Llaurado, 30/sept/2026. Corre ANTES de los
    // parsers de marcadores (paso 9 en adelante) para no duplicar su lógica.
    const KNOWN_MARKERS_REGEX = /##(COTIZAR|LISTAR_PRECIOS|ENVIAR_FOTOS|VERIFICAR_DISPONIBILIDAD|RESERVA_LISTA|DERIVAR)##/
    const PROMISE_LANGUAGE_REGEX = /d[ée]jame (verificar|revisar|chequear|consultar)|voy a (verificar|revisar|chequear|consultar|confirmar)|te confirmo en un momento|dame un momento|permíteme (verificar|revisar|chequear)|un momento mientras (reviso|verifico)/i

    if (!KNOWN_MARKERS_REGEX.test(assistantText) && PROMISE_LANGUAGE_REGEX.test(assistantText)) {
        const promiseOriginalText = assistantText
        console.log(`[whatsapp-bot] Guardián de promesa sin marcador activado conversation_id=${conversation.id}`)

        const promiseNote = `IMPORTANTE: tu respuesta anterior prometía verificar o revisar algo ("${promiseOriginalText}") pero no disparaste ningún marcador en ese mismo turno. Resuelve esto ahora: dispara ##VERIFICAR_DISPONIBILIDAD## (instrucción 5e) o ##COTIZAR## (instrucción 4c) según corresponda a lo que estabas por verificar, siguiendo exactamente el formato de esas instrucciones. Si al revisar el contexto de la conversación no corresponde ningún marcador, responde de forma conversacional, sin usar lenguaje que prometa una acción futura sin resolverla.`

        try {
            const { text: promiseCorrectedText, stopReason: promiseStop } = await callClaudeTurno({
                model: CLAUDE_MODEL,
                max_tokens: 1024,
                system: `${systemPrompt}\n\n${promiseNote}`,
                messages: sanitizedMessages,
            }, 'guardian_promesa')

            if (!promiseCorrectedText.trim()) {
                throw new Error('respuesta_vacia')
            }
            exigirRespuestaValida('guardian_promesa', promiseCorrectedText, promiseStop)

            if (KNOWN_MARKERS_REGEX.test(promiseCorrectedText)) {
                assistantText = promiseCorrectedText
                console.log(`[whatsapp-bot] Guardián de promesa sin marcador: corrección exitosa conversation_id=${conversation.id}`)
            } else if (!PROMISE_LANGUAGE_REGEX.test(promiseCorrectedText)) {
                // Sin marcador pero también sin lenguaje de promesa pendiente: Claude siguió
                // la segunda rama legítima del promiseNote ("responde de forma conversacional
                // si no corresponde ningún marcador"). No es un fallo — no se deriva a humano.
                assistantText = promiseCorrectedText
                console.log(`[whatsapp-bot] Guardián de promesa sin marcador: corrección exitosa sin marcador (respuesta conversacional válida) conversation_id=${conversation.id}`)
            } else {
                throw new Error('fallo_real_promesa_repetida')
            }
        } catch (e) {
            const reason = (e as Error).name === 'AbortError' ? `timeout_${CLAUDE_RETRY_TIMEOUT_MS / 1000}s` : motivoSeguro(e)
            console.error(`[whatsapp-bot] Guardián de promesa sin marcador: corrección falló (${reason}), se deriva a humano conversation_id=${conversation.id}`)
            assistantText = 'Dame un momento, ya te contacto con la información 🙂 ##DERIVAR##' + JSON.stringify({ resumen: 'El asistente prometió verificar algo y no pudo resolverlo', tipo: 'no_verificable' })

            enviarAlertaTecnicaAJose('Fallo: guardián de promesa sin marcador', reason, phone, conversation.id)
        } finally {
            // el plazo lo gestiona callClaudeTurno (presupuesto compartido)
        }
    }

    // ── 8b-bis. Compuerta de verificación comercial (Lote 6.4) ───────────────────────
    // Una respuesta SIN marcador de verificación no puede afirmar ni negar disponibilidad/ocupación de una unidad o fechas concretas, ni dar
    // importes que el servidor no calculó (salvo la tarifa base «desde» de referencia, sin fechas), ni exponer el razonamiento interno del
    // modelo (lectura de bloques/bloqueos). Caso real 6/dic/2026: el bot dijo que Margarita estaba ocupada hasta el día de llegada y luego
    // que estaba libre, leyendo el bloque de contexto. Camino normal: sin llamadas extra. Si se detecta, UN solo reintento correctivo (dentro
    // del presupuesto del turno) que exige el marcador o preguntar sólo lo que falta; si falla, mensaje honesto localizado + derivación.
    // (##RESERVA_LISTA## se valida en su propio paso: el servidor re-verifica unidad, fechas, capacidad y precio antes de confirmar.)
    const MARCADOR_VERIFICACION_REGEX = /##(COTIZAR|LISTAR_PRECIOS|VERIFICAR_DISPONIBILIDAD|RESERVA_LISTA)##/
    const textoParaHuesped = (t: string) => t
        .replace(/##(?:RESERVA_LISTA|ENVIAR_FOTOS|COTIZAR|LISTAR_PRECIOS|VERIFICAR_DISPONIBILIDAD)##\{[^}]*\}/g, ' ')
        .replace(DERIVAR_MARKER_REGEX, ' ')
        .replace(/<!--FECHA_MENCIONADA:[^>]*-->/g, ' ')
    const auditoriaSinConsulta = (t: string) => auditarTextoComercial(textoParaHuesped(t), { unidades: activeUnits, consultas: [], importesVerificados: [] })

    if (!MARCADOR_VERIFICACION_REGEX.test(assistantText)) {
        const hallazgo = auditoriaSinConsulta(assistantText)
        if (!hallazgo.ok) {
            console.warn(`[whatsapp-bot] verificacion_comercial: respuesta sin marcador con afirmación sin verificar (motivos=${hallazgo.motivos.join('+')}) conversation_id=${conversation.id}`)
            let corregida = false
            let resultado = ''
            try {
                const corr = await callClaudeTurno({
                    model: CLAUDE_MODEL,
                    max_tokens: 1024,
                    system: `${systemPrompt}

${NOTA_VERIFICACION_OBLIGATORIA}`,
                    messages: sanitizedMessages,
                }, 'guardian_verificacion')
                exigirRespuestaValida('guardian_verificacion', corr.text, corr.stopReason)
                if (MARCADOR_VERIFICACION_REGEX.test(corr.text) || auditoriaSinConsulta(corr.text).ok) {
                    assistantText = corr.text
                    corregida = true
                    resultado = 'CORREGIDA'
                } else {
                    resultado = 'REINCIDENTE'
                }
            } catch (e) {
                resultado = (e as Error)?.message === 'presupuesto_agotado' ? 'PRESUPUESTO_AGOTADO' : (e as Error)?.name === 'AbortError' ? 'TIMEOUT' : 'ERROR'
            }
            console.log(`[whatsapp-bot] verificacion_comercial: correccion=${resultado} conversation_id=${conversation.id}`)
            if (!corregida) {
                const resumen = `Respuesta del bot con disponibilidad, ocupación o precio sin verificar (motivos: ${hallazgo.motivos.join('+')}; corrección: ${resultado}). Último mensaje del huésped: "${body.replace(/\s+/g, ' ').slice(0, 250)}"`
                assistantText = `${T.noVerificable(idiomaHuesped())} ##DERIVAR##${JSON.stringify({ resumen, tipo: 'no_verificable' })}`
                enviarAlertaTecnicaAJose('Fallo: afirmación comercial sin verificar', `${hallazgo.motivos.join('+')} / ${resultado}`, phone, conversation.id)
            }
        }
    }

    // ── 8c. Helpers de fallback determinístico para las segundas llamadas (pasos 9/9b/9d) ──
    // Derivación real: cambia el estado a 'human' y notifica a Karina con la misma función
    // que ya usan Guard 12b y los casos de unit_code inválido. El texto al huésped no
    // promete nada que no esté respaldado por esa notificación.
    //
    // Lote 6.4: idioma del turno (el que declara el modelo en el marcador; sin dato válido, el del último mensaje del huésped) y texto
    // opcional: una falla de verificación se comunica con un mensaje honesto y localizado, no con una derivación genérica.
    function idiomaTurno(v: unknown): Idioma {
        const s = typeof v === 'string' ? v.trim().toLowerCase().slice(0, 2) : ''
        return (IDIOMAS as string[]).includes(s) ? (s as Idioma) : idiomaHuesped()
    }

    let derivacionTurnoHecha = false
    async function derivarAHumanoDeterministico(
        tipo: string,
        motivo: string,
        texto: string = DERIVACION_HONESTA_TEXT
    ): Promise<{ text: string; usedFallback: boolean }> {
        console.error(`[whatsapp-bot] derivación determinística a humano (tipo=${tipo}, motivo=${motivo}) conversation_id=${conversation.id}`)

        // Lote 6.4B: una sola derivación y una sola notificación por turno (varios marcadores o un reproceso de Guard 12b no duplican avisos).
        if (derivacionTurnoHecha) {
            console.log(`[whatsapp-bot] derivación omitida: ya se derivó en este turno (tipo=${tipo}) conversation_id=${conversation.id}`)
            return { text: texto, usedFallback: true }
        }

        // Lote 6.2b: un turno obsoleto no marca la conversación ni notifica (lo hará, una sola vez, el turno vigente); si el cambio
        // a 'human' no se confirma por culpa del turno (no por una falla de la base) tampoco se avisa como si hubiera ocurrido.
        const marcado = await marcarConversacionHumana()
        if (marcado === 'obsoleto') {
            return { text: texto, usedFallback: true }
        }
        derivacionTurnoHecha = true

        const motivoTipo: TipoMotivo = tipo === 'PROMESA_EQUIPO' ? 'promesa_equipo' : (tipo === 'RESPUESTA_INVALIDA' || tipo === 'VACIO_FINAL') ? 'respuesta_invalida' : 'no_verificable'
        await notificarKarina(`Consulta que el bot no pudo resolver por sí solo. Último mensaje del huésped: "${body}"`, true, { tipo: motivoTipo })

        return { text: texto, usedFallback: true }
    }

    // ── Lote 6.4B/6.4C: lecturas comerciales con plazo REAL y un único reintento acotado ───────────────────────
    // Sólo lecturas de disponibilidad y tarifas (nunca escrituras, reservas, pagos, mensajes ni notificaciones).
    //  · Plazo: cada lectura recibe min(LECTURA_MAX_MS, tiempo restante del turno, tiempo restante del lock - margen). Al vencer se aborta la
    //    señal (AbortController → `abortSignal` de cada consulta del cliente de Supabase: la petición HTTP se cancela y no se piden más
    //    páginas) y el resultado es NO VERIFICADO. Promise.race sólo evita esperar; la cancelación efectiva es la señal.
    //  · Reintento: una sola vez, sólo si el error es transitorio, el turno sigue vigente y, DESPUÉS de comprobar la propiedad del lock (que
    //    también consume tiempo), el plazo recalculado sigue siendo suficiente.
    const LECTURA_MAX_MS = 8000        // tope de una lectura (varias páginas incluidas)
    const LECTURA_MIN_MS = 1500        // menos que esto no se inicia ni la primera lectura
    const LECTURA_REINTENTO_MIN_MS = 4000 // tiempo restante mínimo del turno para atreverse a una segunda lectura
    const lecturasReintentadas = { n: 0 }
    /** Plazo (ms) disponible AHORA para una lectura, o null si el turno ya no tiene tiempo (o ya no es el vigente). */
    function plazoLecturaMs(minimoMs: number): number | null {
        if (turnoObsoletoDetectado) return null
        const lockRestante = CONVERSATION_LOCK_SECONDS * 1000 - LOCK_MARGEN_MS - presupuesto.transcurridoMs()
        const disponible = Math.min(presupuesto.restanteClaudeMs(), lockRestante)
        if (disponible < minimoMs) return null
        return Math.min(LECTURA_MAX_MS, disponible)
    }
    type ResultadoLectura = { error: boolean; transitorio?: boolean; vencida?: boolean }
    /** Una lectura con plazo. `fallo` es el resultado «no verificado» que se entrega si no hay tiempo o si el plazo vence. */
    async function leerAcotada<R extends ResultadoLectura>(punto: string, minimoMs: number, leer: (signal: AbortSignal) => Promise<R>, fallo: (vencida: boolean) => R): Promise<R> {
        const plazo = plazoLecturaMs(minimoMs)
        if (plazo === null) {
            console.warn(`[whatsapp-bot] lectura_sin_plazo punto=${punto} restante_ms=${presupuesto.restanteClaudeMs()} conversation_id=${conversation.id}`)
            return fallo(false)
        }
        const t0 = Date.now()
        const r = await conPlazo(plazo, leer, () => {
            console.warn(`[whatsapp-bot] lectura_vencida punto=${punto} plazo_ms=${plazo} conversation_id=${conversation.id}`)
            return fallo(true)
        })
        console.log(`[whatsapp-bot] lectura punto=${punto} ms=${Date.now() - t0} plazo_ms=${plazo} resultado=${r.error ? (r.vencida ? 'vencida' : 'no_verificada') : 'ok'} conversation_id=${conversation.id}`)
        return r
    }
    async function puedeReintentarLectura(punto: string): Promise<boolean> {
        if (turnoObsoletoDetectado) return false
        if (presupuesto.lockVencido(LOCK_MARGEN_MS) || presupuesto.restanteClaudeMs() < LECTURA_REINTENTO_MIN_MS) {
            console.warn(`[whatsapp-bot] lectura_sin_reintento punto=${punto} motivo=sin_presupuesto restante_ms=${presupuesto.restanteClaudeMs()} conversation_id=${conversation.id}`)
            return false
        }
        // propiedad del lock: si el turno ya no es el vigente, no se hace nada más
        if (!(await puedoActuar(`lectura_${punto}`))) return false
        // la comprobación de propiedad también tomó tiempo: se recalcula el presupuesto antes de iniciar la segunda lectura
        if (presupuesto.restanteClaudeMs() < LECTURA_REINTENTO_MIN_MS || plazoLecturaMs(LECTURA_REINTENTO_MIN_MS) === null) {
            console.warn(`[whatsapp-bot] lectura_sin_reintento punto=${punto} motivo=sin_presupuesto_tras_propiedad restante_ms=${presupuesto.restanteClaudeMs()} conversation_id=${conversation.id}`)
            return false
        }
        return true
    }
    async function leerConReintento<R extends ResultadoLectura>(punto: string, leer: (signal: AbortSignal) => Promise<R>, fallo: (vencida: boolean) => R, reintentar = true): Promise<R> {
        const primera = await leerAcotada(punto, LECTURA_MIN_MS, leer, fallo)
        if (!primera.error || primera.transitorio !== true || !reintentar) return primera
        if (!(await puedeReintentarLectura(punto))) return primera
        lecturasReintentadas.n++
        console.warn(`[whatsapp-bot] lectura_reintento punto=${punto} intento=2 conversation_id=${conversation.id}`)
        const segunda = await leerAcotada(punto, LECTURA_REINTENTO_MIN_MS, leer, fallo)
        console.log(`[whatsapp-bot] lectura_reintento punto=${punto} resultado=${segunda.error ? 'falla' : 'ok'} conversation_id=${conversation.id}`)
        return segunda
    }
    const falloDisponibilidad = (vencida: boolean) => ({ error: true as const, transitorio: vencida, vencida })
    const leerDisponibilidadUnidad = (unitId: string, checkIn: string, checkOut: string, reintentar = true) =>
        leerConReintento('disponibilidad_unidad', (signal) => checkUnitAvailability(supabase, unitId, checkIn, checkOut, { signal }), falloDisponibilidad, reintentar)
    const leerOcupadas = (checkIn: string, checkOut: string) =>
        leerConReintento('disponibilidad_general', (signal) => getOccupiedUnitIds(supabase, checkIn, checkOut, { signal }), falloDisponibilidad)

    // Precio total verificado: { total } sólo si TODAS las tarifas se leyeron completas y son válidas (nunca el respaldo base × noches). Una
    // lectura de tarifas fallida por causa transitoria se repite una vez (misma consulta, sólo lectura).
    async function leerPrecio(unit: Unit, checkIn: string, checkOut: string, reintentar = true): Promise<{ verificado: boolean; total: number }> {
        const intento = async (signal: AbortSignal): Promise<{ error: boolean; transitorio: boolean; vencida?: boolean; total: number }> => {
            const meta: { usedBasePriceFallback: boolean; lecturaTransitoria?: boolean } = { usedBasePriceFallback: false }
            try {
                const total = await calculateReservationPrice(supabase, unit.id, checkIn, checkOut, Number(unit.base_price), meta, { signal })
                return { error: meta.usedBasePriceFallback || !precioValido(total), transitorio: meta.lecturaTransitoria === true, vencida: signal.aborted, total }
            } catch (e) {
                console.error(`[whatsapp-bot] leerPrecio: excepción calculando precio: ${errorSeguro(e)}`)
                return { error: true, transitorio: esErrorTransitorio(e), total: NaN }
            }
        }
        const r = await leerConReintento('tarifas', intento, (vencida) => ({ error: true, transitorio: vencida, vencida, total: NaN }), reintentar)
        return { verificado: !r.error, total: r.total }
    }

    // ── Lote 6.4: verificación comercial obligatoria ────────────────────────────
    // Plantilla determinística del resultado verificado, en el idioma del huésped (español: la plantilla histórica).
    function plantilla(i: Idioma, input: DeterministicReplyInput): string {
        if (input.tipo === 'libre_sin_grupo') return T.libreSinGrupo(i, input.unit, input.checkIn, input.checkOut)
        if (input.tipo === 'libre_con_grupo' && i !== 'es') return T.libreConGrupo(i, input.unit, input.checkIn, input.checkOut, input.personas)
        const sinGrupo = (input.tipo === 'cotizacion' && input.grupoConocido === false) || (input.tipo === 'listado' && input.sinGrupo === true)
        if (i === 'es' && !sinGrupo) return buildDeterministicReply(input)
        switch (input.tipo) {
            case 'cotizacion': return T.cotizacion(i, input.unit, input.checkIn, input.checkOut, input.total, input.grupoConocido !== false, input.nombre)
            case 'listado': return T.listado(i, input.checkIn, input.checkOut, input.libres, input.sinGrupo === true, input.sinPrecio ?? [])
            case 'no_disponible': return T.noDisponible(i, input.unit, input.checkIn, input.checkOut)
            case 'libre_con_grupo': return T.libreConGrupo(i, input.unit, input.checkIn, input.checkOut, input.personas)
        }
    }

    // AB-COM-009: se pregunta sólo lo que resuelve el motivo; si esa pregunta ya se hizo en el turno anterior, se deriva en vez de repetirla.
    async function fechasInvalidasTexto(tipo: string, e: ErrorEstadia, checkIn: unknown, checkOut: unknown, i: Idioma): Promise<{ text: string; usedFallback: boolean }> {
        console.error(`[whatsapp-bot] ##${tipo}## fechas inválidas (${e}): check_in=${fechaSegura(checkIn)} check_out=${fechaSegura(checkOut)}`)
        console.log(`[whatsapp-bot] fechas inválidas, se pide confirmación al huésped (tipo=${tipo}, motivo=${e}, check_in=${fechaSegura(checkIn)}, check_out=${fechaSegura(checkOut)})`)
        const ultimoAsistente = String([...sessionMessages].reverse().find(m => m.role === 'assistant')?.content ?? '')
        if (!yaSePregunto(ultimoAsistente, e)) return { text: preguntaPorMotivo(i, e, checkIn, checkOut), usedFallback: true }
        const text = T.derivacion(i)
        if (derivacionTurnoHecha || (await marcarConversacionHumana()) === 'obsoleto') return { text, usedFallback: true }
        derivacionTurnoHecha = true
        reservaPagoTurno = 'sin_reserva_en_este_turno'
        await notificarKarina(`El bot no pudo resolver las fechas (${e}). Último mensaje del huésped: "${body}"`, true, { tipo: 'fechas_sin_resolver', detalle: `Motivo del rechazo: ${e}; fechas consultadas: ${fechaSegura(checkIn)} → ${fechaSegura(checkOut)}` })
        return { text, usedFallback: true }
    }

    // ── AB-COM-009: la noche en curso (llegada de madrugada) ────────────────────
    // No hay política para venderla desde el chat: no se cotiza, propone, reserva ni cobra. Se informa la interpretación y se deriva.
    const nocheDe = (checkIn: unknown, checkOut: unknown): NocheEnCurso | null =>
        precisionTurno && typeof checkIn === 'string' && typeof checkOut === 'string' && !pedidaDespues(checkIn, checkOut) ? precisionTurno.noche : nocheEnCurso({ checkIn, checkOut, instante: new Date(), textos: textosDeSesion(), fichaCheckIn: fichaTurno?.fechasAmbiguas ? undefined : fichaTurno?.checkIn })

    // B009-04: la salida sólo está acreditada si el huésped dijo el día; llegar de madrugada no la fija.
    function salidaAcreditada(n: NocheEnCurso): boolean {
        if (precisionTurno && n.checkOut === precisionTurno.noche.checkOut) return true
        return fechasEscritas(sessionMessages)?.checkOut === n.checkOut || salidaDicha(textosDeSesion(), n.checkOut, n.llegada)
    }

    async function atenderNocheEnCurso(noche: NocheEnCurso, data: { personas?: unknown; adultos?: unknown; ninos?: unknown }, idioma: Idioma): Promise<{ text: string; usedFallback: boolean }> {
        const textos = textosDeSesion()
        const guests = totalPersonas(conPersonasDeSesion(data)).total ?? (fichaTurno ? totalDeFicha(fichaTurno) : null)
        const salidaPendiente = !salidaAcreditada(noche)
        const responder = (propia: SolicitudPropiaNoche) => textoNocheEnCurso(idioma, noche, horasDichas(textos), guests, camasPedidas(textos), propia, salidaPendiente)
        if (derivacionTurnoHecha) return { text: responder('sin_hallazgo'), usedFallback: false }

        // B009-02 (AB-COM-006 A): solicitudes PENDIENTES de este mismo teléfono. Sólo lectura: no se crean, cambian ni cancelan.
        const leidas = await leerAcotada<LecturaPropias>('solicitud_propia', LECTURA_MIN_MS, (signal) => leerSolicitudesPropias(supabase, phone, signal), () => ({ error: true }))
        const propias = leidas.error ? [] : leidas.propias
        const coincide = (s: SolicitudVigente) => s.check_in === noche.checkIn && (salidaPendiente || s.check_out === noche.checkOut)
        const propia: SolicitudPropiaNoche = leidas.error ? 'no_verificada' : propias.length === 0 ? 'sin_hallazgo' : propias.every(coincide) ? 'pendiente' : 'incompatible'
        const text = responder(propia)
        const detallePropias = leidas.error ? 'No se pudo comprobar si el huésped tiene una solicitud pendiente'
            : propias.map(s => `Solicitud PENDIENTE del huésped${coincide(s) ? '' : ' (INCOMPATIBLE con las fechas que indica: se conserva sin cambios)'}: ${activeUnits.find(u => u.id === s.unit_id)?.name ?? 'unidad'}, ${s.check_in} a ${s.check_out}, pago ${(s.payment_status ?? 'none') === 'none' ? 'sin registrar' : 'registrado o en curso'}${s.ocupacion_ajena ? ', con posible solapamiento' : ''}`).join(' / ')

        // Lectura informativa para Karina (nunca se ofrece al huésped): una lectura fallida no se interpreta como «libre».
        const rango = salidaPendiente ? `noche posible del ${noche.checkIn}, sin acreditar` : `${noche.checkIn} → ${noche.checkOut}`
        const verificacion: string[] = []
        const ocupadas = await leerOcupadas(noche.checkIn, noche.checkOut)
        if (ocupadas.error) verificacion.push(`Disponibilidad ${rango}: NO se pudo verificar (error de lectura)`)
        else {
            const libres = activeUnits.filter(u => !ocupadas.occupied.has(u.id) && (guests === null || u.capacity_total >= guests))
            if (libres.length === 0) verificacion.push(`Disponibilidad ${rango}: sin unidad libre${guests === null ? '' : ' con capacidad suficiente'} (leído ahora)`)
            const precios = await Promise.all(libres.map(u => leerPrecio(u, noche.checkIn, noche.checkOut, false)))
            libres.forEach((u, n) => verificacion.push(`Disponibilidad ${rango}: ${u.code} libre (leído ahora, no ofrecida)${precios[n].verificado ? `; tarifa ${formatCLP(precios[n].total)}` : '; tarifa NO verificada'}`))
        }

        if ((await marcarConversacionHumana()) === 'obsoleto') return { text, usedFallback: false }
        derivacionTurnoHecha = true
        nocheDelTurno = { ...noche, verificacion, salidaPendiente }
        reservaPagoTurno = propias.length ? 'solicitud_vigente_verificada' : 'sin_reserva_en_este_turno'
        await notificarKarina(`URGENTE, llegada de madrugada (${salidaPendiente ? rango : `noche ${rango}`}). Último mensaje del huésped: "${body}"`, true, { tipo: 'llegada_madrugada', detalle: detallePropias || undefined })
        return { text, usedFallback: false }
    }

    // B009-03: derivación cuando no se consiguió acreditar la noche. Lo dicho, lo posible y lo pendiente van por separado.
    // `directa` (R7): el modelo pidió derivar él mismo; el resumen lleva la llegada en duda aparte y nada de lo que el modelo escribió.
    async function derivarSinAcreditar(p: LlegadaSinAcreditar, idioma: Idioma, directa = false): Promise<string> {
        const textos = textosDeSesion()
        const guests = fichaTurno ? totalDeFicha(fichaTurno) : null
        const leidas = await leerAcotada<LecturaPropias>('solicitud_propia', LECTURA_MIN_MS, (signal) => leerSolicitudesPropias(supabase, phone, signal), () => ({ error: true }))
        const propias = leidas.error ? [] : leidas.propias
        const propia: SolicitudPropiaNoche = leidas.error ? 'no_verificada' : propias.length ? 'pendiente' : 'sin_hallazgo'
        const text = textoSinAcreditar(idioma, guests, camasPedidas(textos), propia)
        if (derivacionTurnoHecha || (await marcarConversacionHumana()) === 'obsoleto') return text
        derivacionTurnoHecha = true
        reservaPagoTurno = propias.length ? 'solicitud_vigente_verificada' : 'sin_reserva_en_este_turno'
        const hora = horasDichas(textos).llegada
        const enDudaResumen = directa ? { dicho: llegadaSinAcreditar(sessionMessages)?.dicho ?? p.dicho, horaLlegada: hora, personas: guests, camas: camasPedidas(textos), ayer: p.ventana.ayer, hoy: p.ventana.hoy } : undefined
        const detalle = [
            ...(directa ? [] : [
                `Dicho por el huésped: «${p.dicho}»${hora ? ` (hora de llegada ${hora})` : ''}`,
                `Interpretación posible, NO acreditada: noche ${p.ventana.ayer} → ${p.ventana.hoy}, o desde ${p.ventana.hoy}`,
            ]),
            ...(previasTurno ? [`Fechas que escribió antes (contradicción por resolver): ${previasTurno.checkIn} a ${previasTurno.checkOut}`] : []),
            ...(directa ? [] : ['Pendiente: qué noche necesita y día de salida']),
            ...(leidas.error ? ['No se pudo comprobar si tiene una solicitud pendiente'] : propias.map(s => `Solicitud PENDIENTE del huésped (se conserva sin cambios): ${s.check_in} a ${s.check_out}`)),
        ].join(' / ')
        await notificarKarina(`URGENTE, llegada sin noche acreditada. Último mensaje del huésped: "${body}"`, true, { tipo: 'noche_sin_acreditar', detalle }, enDudaResumen)
        return text
    }

    const validarFechasTurno = (checkIn: unknown, checkOut: unknown): ErrorEstadia | null => {
        const hoy = getTodayInChile()
        return validarEstadia(checkIn, checkOut, hoy, addMonthsToDateString(hoy, 18))
    }

    // ── Alternativas de alojamiento (Lote 5) ────────────────────────────────────
    // El servidor las calcula (disponibilidad y tarifas verificadas, núcleo común con el sitio web) y el modelo solo las comunica.
    // Requieren el total de personas (campo opcional "personas" del marcador): sin él no se verifica capacidad y no se ofrece nada.
    // Nunca crean una reserva ni una solicitud; el flujo normal (##VERIFICAR_DISPONIBILIDAD## → ##RESERVA_LISTA##) sigue intacto.
    function personasDelMarcador(valor: unknown): number | null {
        const n = typeof valor === 'string' && /^\d{1,2}$/.test(valor.trim()) ? Number(valor) : valor
        return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 99 ? n : null
    }

    // null = no corresponde buscar (interruptor apagado o total de personas desconocido). Cualquier otro resultado se comunica con una
    // plantilla determinística: «ok» lista las alternativas, «error» es una falla de verificación y el resto es ausencia real.
    async function alternativasParaTurno(personasRaw: unknown, unitId: string | null, checkIn: string, checkOut: string): Promise<AlternativasBot | null> {
        if (Deno.env.get('ALTERNATIVAS_ENABLED') === 'false') return null // interruptor de emergencia (vale desde la siguiente invocación, sin redeploy)
        const guests = personasDelMarcador(personasRaw)
        if (guests === null) return null
        const alt = await calcularAlternativasBot(supabase, {
            units: activeUnits, guests, checkIn, checkOut, hoy: getTodayInChile(), unidadSolicitadaId: unitId,
            bloquea: r => !(r.status === 'inquiry' && new Date(r.created_at).getTime() < Date.now() - inquiryExpiryMs(r.notes)),
        })
        console.log(`[whatsapp-bot] alternativas: estado=${alt.estado}${alt.estado === 'ok' ? ` etapa=${alt.etapa} n=${alt.alternativas.length}` : ''}`)
        return alt
    }

    // ¿Hay que buscar alternativas porque NINGUNA de las unidades libres tiene capacidad conocida y suficiente para el grupo?
    // Lote 6.4: la capacidad se verifica SIEMPRE que se conoce el total de personas, con o sin el interruptor de alternativas
    // (el interruptor sólo gobierna la búsqueda de otras unidades/fechas, no la comprobación de que el grupo quepa).
    function ningunaLibreCabe(personasRaw: unknown, libres: Array<{ capacity_total: number }>): boolean {
        const guests = personasDelMarcador(personasRaw)
        if (guests === null) return false
        return !libres.some(u => Number.isInteger(u.capacity_total) && u.capacity_total >= guests)
    }

    // Hace falta preguntar el total de personas: las alternativas están activas, el dato no se conoce y no se inventa.
    function faltaPersonas(personasRaw: unknown): boolean {
        return Deno.env.get('ALTERNATIVAS_ENABLED') !== 'false' && personasDelMarcador(personasRaw) === null
    }

    // Grupo que supera la capacidad de la unidad individual MÁS GRANDE del catálogo: cambiar fechas no lo soluciona. Se usa la derivación comercial
    // existente (conversación a 'human' + aviso a Karina por correo y WhatsApp, como ##DERIVAR## de la instrucción 6c): el bot no calcula,
    // cotiza ni garantiza combinaciones, no crea reservas ni pagos y NO envía alerta técnica a José (es una consulta comercial legítima).
    // Una sola derivación por turno; con el interruptor ALTERNATIVAS_ENABLED=false (o sin total de personas) no actúa.
    let grupoGrandeDerivado = false
    async function derivarGrupoGrande(
        personasRaw: unknown, idioma: Idioma, checkIn: string, checkOut: string,
    ): Promise<{ text: string; usedFallback: boolean } | null> {
        if (Deno.env.get('ALTERNATIVAS_ENABLED') === 'false') return null
        const guests = personasDelMarcador(personasRaw)
        if (guests === null) return null
        const capacidades = activeUnits.map(u => u.capacity_total).filter(c => Number.isInteger(c) && c > 0)
        if (capacidades.length === 0) return null // capacidades desconocidas: no se afirma nada
        const maxCap = Math.max(...capacidades)
        if (guests <= maxCap) return null
        const text = textoGrupoGrande(idioma, guests, maxCap)
        if (!grupoGrandeDerivado) {
            grupoGrandeDerivado = true
            console.log(`[whatsapp-bot] grupo grande (${guests} > ${maxCap}): derivación comercial a Karina conversation_id=${conversation.id}`)
            if ((await marcarConversacionHumana()) === 'obsoleto') return { text, usedFallback: false }
            await notificarKarina(
                `Grupo de ${guests} personas (${checkIn} → ${checkOut}) que supera la capacidad de la unidad más grande (${maxCap}): requiere evaluar una combinación de alojamientos. Último mensaje del huésped: "${body}"`,
                true,
                { tipo: 'grupo_grande', detalle: `Grupo de ${guests} personas (${checkIn} → ${checkOut}); la unidad más grande admite ${maxCap}` }
            )
        }
        return { text, usedFallback: false }
    }

    // Mensaje 100 % determinístico en el idioma del huésped (sin llamada adicional al modelo, que jamás redacta ni completa alternativas).
    function comunicarAlternativas(
        alt: AlternativasBot, situacion: Situacion, idioma: Idioma, checkIn: string, checkOut: string,
    ): { text: string; usedFallback: boolean } {
        return { text: mensajeAlternativas(alt, situacion, idioma, checkIn, checkOut), usedFallback: false }
    }

    // Lote 6.4: la unidad pedida debe caber en el grupo (adultos + niños que ocupan plaza). Se comprueba sin importar el interruptor de
    // alternativas; sólo la búsqueda de otras opciones depende de él. Sin grupo conocido no se afirma ni se descarta nada.
    async function compuertaCapacidad(
        unit: Unit, guests: number | null, i: Idioma, checkIn: string, checkOut: string,
    ): Promise<{ text: string; usedFallback: boolean } | null> {
        if (guests === null) return null
        if (!Number.isInteger(unit.capacity_total) || unit.capacity_total < 1) {
            return await derivarAHumanoDeterministico('CAPACIDAD', 'capacidad_no_verificable', T.noVerificable(i))
        }
        if (unit.capacity_total >= guests) return null
        console.log(`[whatsapp-bot] capacidad insuficiente: personas=${guests} capacidad=${unit.capacity_total} unidad=${unidadLog(unit.code)}`)
        const alt = await alternativasParaTurno(guests, unit.id, checkIn, checkOut)
        if (alt) return comunicarAlternativas(alt, { tipo: 'grupo' }, i, checkIn, checkOut)
        return { text: T.noCabe(i, unit, guests, unit.capacity_total), usedFallback: false }
    }

    // ── AB-COM-006 (etapa A): la ocupación puede ser la solicitud vigente del propio huésped ────────────────────────
    // Se consulta sólo cuando la respuesta sería «no disponible» (o al confirmar una reserva). Nunca crea ni modifica solicitudes ni emite enlaces.
    let propiasTurno: SolicitudVigente[] | null = null
    async function buscarSolicitudPropia(unitId: string | null, checkIn: string, checkOut: string): Promise<Decision> {
        if (propiasTurno === null) {
            const r = await leerAcotada<LecturaPropias>('solicitud_propia', LECTURA_MIN_MS, (signal) => leerSolicitudesPropias(supabase, phone, signal), () => ({ error: true }))
            propiasTurno = r.error ? [] : r.propias
        }
        if (propiasTurno.length === 0) return { tipo: 'ninguna' }
        const f = fichaTurno
        const d = decidirSolicitudPropia({
            propias: propiasTurno, checkIn, checkOut, unitId,
            dicho: {
                unitId: activeUnits.find(u => u.code === f?.unidad?.code)?.id,
                checkIn: f?.fechasAmbiguas ? undefined : f?.checkIn, checkOut: f?.fechasAmbiguas ? undefined : f?.checkOut,
                personas: f && !f.personasPrevias ? totalDeFicha(f) : null,
            },
        })
        if (d.tipo !== 'ninguna') console.log(`[whatsapp-bot] solicitud_propia: decision=${d.tipo}${d.tipo === 'revisar' ? ` motivo=${d.motivo}` : ''} conversation_id=${conversation.id}`)
        return d
    }
    async function responderSolicitudPropia(d: Exclude<Decision, { tipo: 'ninguna' }>, idioma: Idioma): Promise<{ text: string; usedFallback: boolean }> {
        if (d.tipo === 'pedir_datos') return { text: textoPedirDatos(idioma), usedFallback: false }
        const hasta = (s: SolicitudVigente) => new Date(new Date(s.created_at).getTime() + inquiryExpiryMs(s.notes))
            .toLocaleTimeString('es-CL', { timeZone: 'America/Punta_Arenas', hour: '2-digit', minute: '2-digit', hour12: false })
        const nombre = (id: string) => activeUnits.find(u => u.id === id)?.name ?? 'unidad'
        let text = textoRevisar(idioma)
        let total: number | null = null
        if (d.tipo === 'informar') {
            const s = d.solicitud
            // El total guardado lo pudo fijar el navegador: sólo se menciona si coincide con la tarifa leída ahora por el servidor.
            const unidad = activeUnits.find(u => u.id === s.unit_id)
            const precio = unidad ? await leerPrecio(unidad, s.check_in, s.check_out) : null
            if (precio?.verificado && Math.round(precio.total) === Math.round(Number(s.quoted_total))) total = precio.total
            text = textoInformar(idioma, { unidad: nombre(s.unit_id), checkIn: s.check_in, checkOut: s.check_out, hasta: hasta(s), total })
        }
        reservaPagoTurno = 'solicitud_vigente_verificada'
        if ((await marcarConversacionHumana()) === 'obsoleto') return { text, usedFallback: false }
        const detalle = detalleParaKarina(d, { unidad: nombre, hasta, tarifaVigente: total })
        await notificarKarina(`${detalle}. Último mensaje del huésped: "${body}"`, true, { tipo: 'solicitud_vigente', detalle })
        return { text, usedFallback: false }
    }

    // AB-COM-007 R6: si el marcador no trae el total (o sólo una parte que no lo contradice), vale lo que el huésped ya dijo en esta sesión.
    function conPersonasDeSesion<T extends { personas?: unknown; adultos?: unknown; ninos?: unknown }>(data: T): T {
        const estado = totalPersonas(data).estado
        const f = fichaTurno
        if ((estado !== 'falta' && estado !== 'parcial') || !f || f.personasPrevias) return data
        const plazas = plazasDeFicha(f)
        const contradice = (dicho: unknown, sabido?: number) => dicho !== undefined && dicho !== null && Number(dicho) !== sabido
        if (plazas === null || contradice(data.adultos, f.adultos) || contradice(data.ninos, f.ninos)) return data
        return { ...data, personas: plazas, adultos: undefined, ninos: undefined }
    }

    // ── 9. Detectar y procesar ##COTIZAR## (cotización con precio real, 2da llamada) ────
    // processCotizarMarker se reutiliza también desde Guard 12b (paso 12b) para reprocesar
    // un marcador ##COTIZAR## crudo que se filtró en la segunda llamada, sin duplicar lógica.
    async function processCotizarMarker(
        data: { unit_code: string; check_in: string; check_out: string; personas?: unknown; adultos?: unknown; ninos?: unknown; idioma?: unknown }
    ): Promise<{ text: string; usedFallback: boolean }> {
        const { unit_code, check_in, check_out } = data
        const unit = activeUnits.find(u => u.code === unit_code)
        const idioma = idiomaTurno(data.idioma)

        if (!unit) {
            // unit_code inválido generado por el LLM: señal de que algo no cuadra, amerita revisión humana
            console.error(`[whatsapp-bot] ##COTIZAR## unit_code no encontrado: ${unidadLog(unit_code)}`)

            enviarAlertaTecnicaAJose('Fallo: unit_code inválido en COTIZAR', `unit_code no encontrado: ${unit_code}`, phone, conversation.id)

            return await derivarAHumanoDeterministico('COTIZAR', 'unit_code_invalido', T.derivacion(idioma))
        }

        const noche = nocheDe(check_in, check_out)
        if (noche) return await atenderNocheEnCurso(noche, data, idioma)
        const errFechas = validarFechasTurno(check_in, check_out)
        if (errFechas) return await fechasInvalidasTexto('COTIZAR', errFechas, check_in, check_out, idioma)

        data = conPersonasDeSesion(data)
        const personas = totalPersonas(data)
        if (personas.estado === 'inconsistente') return { text: T.aclararPersonas(idioma), usedFallback: false }
        const guests = personas.total

        const grandeCot = await derivarGrupoGrande(guests, idioma, check_in, check_out)
        if (grandeCot) return grandeCot

        const capCot = await compuertaCapacidad(unit, guests, idioma, check_in, check_out)
        if (capCot) return capCot

        // Lote 6.4: la disponibilidad se verifica SIEMPRE antes de cotizar y una lectura fallida NO se interpreta como «libre» (antes: fail-open).
        let unitOccupied = false
        let availabilityVerified = false
        try {
            const availCheck = await leerDisponibilidadUnidad(unit.id, check_in, check_out)
            if (!availCheck.error) {
                unitOccupied = !availCheck.disponible
                availabilityVerified = true
            }
        } catch (availErr) {
            console.error(`[whatsapp-bot] ##COTIZAR## error verificando disponibilidad previa al cálculo: ${errorSeguro(availErr)}`)
        }

        if (!availabilityVerified) {
            anotarBusqueda({ scope: 'unit', checkIn: check_in, checkOut: check_out, resultado: { tipo: 'error', codigo: 'availability_error' } })
            return await derivarAHumanoDeterministico('COTIZAR', 'disponibilidad_no_verificada', T.noVerificable(idioma))
        }
        if (unitOccupied) {
            const propiaCot = await buscarSolicitudPropia(unit.id, check_in, check_out)
            if (propiaCot.tipo !== 'ninguna') return await responderSolicitudPropia(propiaCot, idioma)
            anotarBusqueda({ scope: 'unit', checkIn: check_in, checkOut: check_out, resultado: { tipo: 'ninguna', motivo: 'occupied' } })
            console.error(`[whatsapp-bot] ##COTIZAR## unidad ocupada, no se cotiza: ${unidadLog(unit_code)} ${fechaSegura(check_in)} ${fechaSegura(check_out)}`)
            const altCot = await alternativasParaTurno(guests, unit.id, check_in, check_out)
            if (altCot) {
                return comunicarAlternativas(altCot, { tipo: 'unidad', unidad: unit.name }, idioma, check_in, check_out)
            }
            // El artículo va en minúscula porque queda a mitad de oración, después de "Lamentablemente".
            const unidadMinuscula = unidadConArticulo(unit).replace(/^./, c => c.toLowerCase())
            const baseCot = idioma === 'es'
                ? `Lamentablemente ${unidadMinuscula} no está disponible del ${formatRangoNatural(check_in, check_out)}. Si quieres, dime otras fechas u otra unidad y te cuento qué tenemos libre 🙂`
                : T.noDisponible(idioma, unit, check_in, check_out)
            return { text: faltaPersonas(guests) ? `${baseCot}

${preguntaPersonas(idioma)}` : baseCot, usedFallback: false }
        }

        // Precio real: sólo se comunica si TODAS las tarifas se leyeron y son válidas (no el respaldo base × noches).
        const precioLeido = await leerPrecio(unit, check_in, check_out)
        const totalPrice = precioLeido.total
        if (!precioLeido.verificado) {
            anotarBusqueda({ scope: 'unit', checkIn: check_in, checkOut: check_out, resultado: { tipo: 'disponible', unidades: [{ code: unit_code, total: null }] } })
            return await derivarAHumanoDeterministico('COTIZAR', 'precio_no_verificado', T.disponibleSinPrecio(idioma, unit, check_in, check_out))
        }
        anotarBusqueda({ scope: 'unit', checkIn: check_in, checkOut: check_out, resultado: { tipo: 'disponible', unidades: [{ code: unit_code, total: totalPrice }] } })

        // Lote 6.4C: el resultado de una cotización lo construye SIEMPRE el servidor con los datos verificados (unidad, fechas, noches,
        // capacidad, total y promedio salen de la misma unidad y del mismo total leído); el modelo ya no redacta ni «revisa» este texto, así que
        // no hay segunda llamada ni importes que pudieran intercambiarse o confundirse (total vs. por noche). Sin total de personas confiable
        // la plantilla informa lo verificado pero no afirma que la unidad sirva ni avanza a la reserva: pregunta cuántos son.
        return { text: plantilla(idioma, { tipo: 'cotizacion', unit, checkIn: check_in, checkOut: check_out, total: totalPrice, grupoConocido: guests !== null, nombre: fichaTurno?.nombre ? nombreSeguro(fichaTurno.nombre) : undefined }), usedFallback: false }
    }

    // ── B009-03: barrera previa a cualquier marcador ──
    // Se pregunta una sola vez; si sigue sin aclararse, se deriva con la duda a la vista. Los marcadores de fechas ya pasadas y los de la
    // noche en curso con llegada de madrugada sin más, siguen su camino de siempre (ninguno cotiza ni crea nada).
    // Con fechas futuras escritas y sólo un «pronto», la barrera actúa únicamente si el modelo mueve la entrada a ayer u hoy.
    const enDuda = pendienteTurno ?? previasTurno?.llegada
    // R7: con una llegada inmediata en duda, una derivación pedida por el modelo se cumple, pero con el texto y el aviso del servidor:
    // el modelo puede afirmar fechas que nadie acreditó y su derivación no marca urgencia. Un cambio sobre una estadía futura no es una llegada.
    const derivaConLlegadaEnDuda = !!pendienteTurno && assistantText.includes('##DERIVAR##') && llegadaSinAcreditar(sessionMessages) !== null
        && (!salidaContradicha || previasTurno!.checkIn <= pendienteTurno.ventana.hoy || llegadaSinAcreditar([sessionMessages[pendienteTurno.indice]]) !== null)
    if (derivaConLlegadaEnDuda) {
        assistantText = await derivarSinAcreditar(pendienteTurno!, idiomaTurno(undefined), true)
    } else if (enDuda) {
        const { ayer, hoy } = enDuda.ventana
        const marcador = /##(?:COTIZAR|LISTAR_PRECIOS|VERIFICAR_DISPONIBILIDAD|RESERVA_LISTA)##\s*(\{[^}]*\})?/.exec(assistantText)
        const entrada = /"check_in"\s*:\s*"([^"]*)"/.exec(marcador?.[1] ?? '')?.[1]
        const salida = /"check_out"\s*:\s*"([^"]*)"/.exec(marcador?.[1] ?? '')?.[1]
        const enCurso = entrada === ayer || (entrada === hoy && salida === hoy)
        const preguntado = yaSePidioAclarar(sessionMessages.slice(enDuda.indice + 1).filter(m => m.role === 'assistant').map(m => String(m.content ?? '')))
        const inmediata = entrada !== undefined && entrada >= ayer && entrada <= hoy
        // La contradicción recién dicha se pregunta aunque el modelo responda sin marcador.
        const recienContradicha = salidaContradicha && !sessionMessages.slice(enDuda.indice + 1).some(m => m.role === 'user') && !assistantText.includes('##DERIVAR##')
        if (!pendienteTurno && !inmediata) { /* fechas futuras ya escritas: flujo normal */ }
        else if (preguntado ? marcador !== null || !assistantText.includes('##DERIVAR##') : enCurso && enDuda.incierta) {
            assistantText = await derivarSinAcreditar(enDuda, idiomaTurno(undefined))
        } else if (recienContradicha || (marcador && !enCurso && !(entrada !== undefined && entrada < ayer))) {
            assistantText = textoAclararNoche(idiomaTurno(undefined), enDuda.ventana, previasTurno ?? undefined, salidaContradicha ? enDuda.dicho : undefined)
        }
    }

    // AB-COM-007 R6: unidad y fechas que el modelo puso en su marcador, antes de que la respuesta del servidor lo reemplace (paso 9d).
    const delCotizar = parseCotizar(assistantText), delVerificar = parseVerificarDisponibilidad(assistantText)
    const marcadorDelTurno = delCotizar.success ? delCotizar.data : delVerificar.success ? delVerificar.data : null
    const datosMarcador: DatosMarcador = marcadorDelTurno
        ? { unidad: marcadorDelTurno.unit_code, checkIn: marcadorDelTurno.check_in, checkOut: marcadorDelTurno.check_out }
        : {}

    const cotizarResult = parseCotizar(assistantText)

    if (cotizarResult.success) {
        const cotizarStart = Date.now()
        const { text: cotizarText, usedFallback: cotizarUsedFallback } = await processCotizarMarker(cotizarResult.data)
        assistantText = cotizarText

        console.log(`[whatsapp-bot] ##COTIZAR## disparado: unit_code=${unidadLog(cotizarResult.data.unit_code)} check_in=${fechaSegura(cotizarResult.data.check_in)} check_out=${fechaSegura(cotizarResult.data.check_out)} elapsed_ms=${Date.now() - cotizarStart} fallback=${cotizarUsedFallback}`)
    }

    // ── 9b. Detectar y procesar ##LISTAR_PRECIOS## (precios reales para varias unidades candidatas) ──
    // processListarPreciosMarker se reutiliza también desde Guard 12b (paso 12b) para reprocesar
    // un marcador ##LISTAR_PRECIOS## crudo que se filtró en la segunda llamada.
    async function processListarPreciosMarker(
        data: { check_in: string; check_out: string; unit_codes: string[]; personas?: unknown; adultos?: unknown; ninos?: unknown; idioma?: unknown }
    ): Promise<{ text: string; usedFallback: boolean }> {
        const { check_in, check_out, unit_codes } = data
        const idioma = idiomaTurno(data.idioma)

        const uniqueCodes = [...new Set(unit_codes)]
        const resolved = uniqueCodes.map(code => ({ code, unit: activeUnits.find(u => u.code === code) ?? null }))
        const unknownCodes = resolved.filter(r => r.unit === null).map(r => r.code)
        let knownUnits = resolved.map(r => r.unit).filter((u): u is Unit => u !== null)
        // Lista vacía: el modelo concluyó que ninguna unidad sirve. No se usa su lista: el
        // servidor calcula qué unidades están realmente libres (ver más abajo).
        const listaVacia = uniqueCodes.length === 0

        if (unknownCodes.length > 0) {
            // unit_codes inválidos generados por el LLM: señal de que algo no cuadra, amerita revisión humana
            console.error(`[whatsapp-bot] ##LISTAR_PRECIOS## unit_codes no encontrados: ${unknownCodes.length} código(s) desconocido(s)`)

            enviarAlertaTecnicaAJose('Fallo: unit_codes inválidos en LISTAR_PRECIOS', `unit_codes no encontrados: ${unknownCodes.join(', ')}`, phone, conversation.id)

            return await derivarAHumanoDeterministico('LISTAR_PRECIOS', 'unit_code_invalido', T.derivacion(idioma))
        }

        const noche = nocheDe(check_in, check_out)
        if (noche) return await atenderNocheEnCurso(noche, data, idioma)
        const errFechas = validarFechasTurno(check_in, check_out)
        if (errFechas) return await fechasInvalidasTexto('LISTAR_PRECIOS', errFechas, check_in, check_out, idioma)

        data = conPersonasDeSesion(data)
        const personas = totalPersonas(data)
        if (personas.estado === 'inconsistente') return { text: T.aclararPersonas(idioma), usedFallback: false }
        const guests = personas.total

        const grandeLista = await derivarGrupoGrande(guests, idioma, check_in, check_out)
        if (grandeLista) return grandeLista

        const occupiedResult = await leerOcupadas(check_in, check_out)

        // Lote 6.4: una lectura de disponibilidad fallida o incompleta NUNCA se interpreta como «todo libre» (antes: fail-open).
        if (occupiedResult.error) {
            anotarBusqueda({ scope: 'general', checkIn: check_in, checkOut: check_out, resultado: { tipo: 'error', codigo: 'availability_error' } })
            return await derivarAHumanoDeterministico('LISTAR_PRECIOS', listaVacia ? 'lista_vacia_disponibilidad_no_verificada' : 'disponibilidad_no_verificada', T.noVerificable(idioma))
        }
        const occupied = occupiedResult.occupied

        // AB-COM-006: si una de las ocupadas es la solicitud del propio huésped se le dice; si aún no la identificó y hay otras unidades aptas
        // libres, se listan igual y la pregunta va al final.
        let notaPropia = ''
        if (occupied.size > 0) {
            const propiaLista = await buscarSolicitudPropia(null, check_in, check_out)
            const hayAptas = (listaVacia ? activeUnits : knownUnits).some(u => !occupied.has(u.id) && (guests === null || u.capacity_total >= guests))
            if (propiaLista.tipo === 'pedir_datos' && hayAptas) notaPropia = `\n\n${textoPedirDatos(idioma)}`
            else if (propiaLista.tipo !== 'ninguna') return await responderSolicitudPropia(propiaLista, idioma)
        }

        if (listaVacia) {
            // Todas las unidades activas libres para esas fechas; la capacidad se filtra abajo si se conoce el grupo
            // (si no se conoce, la revisa el modelo en la segunda llamada, ver capacityNote).
            knownUnits = activeUnits.filter(u => !occupied.has(u.id))
            console.log(`[whatsapp-bot] ##LISTAR_PRECIOS## lista_vacia: libres_calculadas_en_servidor=${knownUnits.map(u => u.code).join(',')}`)
            if (knownUnits.length === 0) {
                anotarBusqueda({ scope: 'general', checkIn: check_in, checkOut: check_out, resultado: { tipo: 'ninguna', motivo: 'occupied' } })
                const altVacia = await alternativasParaTurno(guests, null, check_in, check_out)
                if (altVacia) {
                    return comunicarAlternativas(altVacia, { tipo: 'ninguna' }, idioma, check_in, check_out)
                }
                const sinDisponibilidad = idioma === 'es' ? SIN_DISPONIBILIDAD_TEXT : T.sinDisponibilidad(idioma, check_in, check_out)
                return { text: faltaPersonas(guests) ? `${sinDisponibilidad}

${preguntaPersonas(idioma)}` : sinDisponibilidad, usedFallback: false }
            }
        }

        let unitsToPrice = knownUnits.filter(u => !occupied.has(u.id))
        const removedOccupiedCodes = knownUnits.filter(u => occupied.has(u.id)).map(u => u.code)
        console.log(`[whatsapp-bot] ##LISTAR_PRECIOS## filtro_disponibilidad: pedidas=${knownUnits.map(u => u.code).join(',')} ocupadas_removidas=${removedOccupiedCodes.join(',')} libres=${unitsToPrice.map(u => u.code).join(',')}`)

        // Filtro determinístico por capacidad (cuando se conoce el total de personas = adultos + niños que ocupan plaza): sólo se cotizan y se
        // entregan al modelo las unidades libres con capacidad conocida y suficiente. Si ninguna cabe, abajo se buscan alternativas.
        // Lote 6.4: este filtro ya NO depende del interruptor de alternativas.
        let removedCapacityCodes: string[] = []
        if (unitsToPrice.length > 0 && guests !== null && !ningunaLibreCabe(guests, unitsToPrice)) {
            const caben = unitsToPrice.filter(u => Number.isInteger(u.capacity_total) && u.capacity_total >= guests)
            removedCapacityCodes = unitsToPrice.filter(u => !caben.includes(u)).map(u => u.code)
            if (removedCapacityCodes.length > 0) {
                console.log(`[whatsapp-bot] ##LISTAR_PRECIOS## filtro_capacidad: personas=${guests} sin_capacidad=${removedCapacityCodes.join(',')} aptas=${caben.map(u => u.code).join(',')}`)
                unitsToPrice = caben
            }
        }

        // Precio real por unidad EN PARALELO — son consultas a BD, no llamadas a Claude
        const settled = await Promise.allSettled(
            unitsToPrice.map(async unit => {
                const leido = await leerPrecio(unit, check_in, check_out)
                const totalPrice = leido.total
                const nights = countNights(check_in, check_out)
                return { code: unit.code, totalPrice, nights, avgPrice: Math.round(totalPrice / nights), tarifaLeida: leido.verificado }
            })
        )

        // Lote 6.4: sólo cuentan los totales con TODAS las tarifas leídas y válidas; una unidad sin precio verificado nunca se cotiza con la tarifa base.
        const priced = settled
            .filter((r): r is PromiseFulfilledResult<{ code: string; totalPrice: number; nights: number; avgPrice: number; tarifaLeida: boolean }> => r.status === 'fulfilled')
            .map(r => r.value)
            .filter(p => p.tarifaLeida)

        anotarBusqueda({
            scope: 'general', checkIn: check_in, checkOut: check_out,
            resultado: unitsToPrice.length === 0
                ? { tipo: 'ninguna', motivo: 'occupied' }
                : { tipo: 'disponible', unidades: unitsToPrice.map(u => ({ code: u.code, total: priced.find(p => p.code === u.code)?.totalPrice ?? null })) },
        })

        // Disponibilidad verificada, pero ninguna unidad libre cabe en el grupo: se buscan alternativas (otras unidades aptas en las mismas
        // fechas o fechas cercanas); nunca se ofrece una unidad que no cabe ni se combinan unidades.
        if (unitsToPrice.length > 0 && ningunaLibreCabe(guests, unitsToPrice)) {
            const altGrupo = await alternativasParaTurno(guests, null, check_in, check_out)
            if (altGrupo) return comunicarAlternativas(altGrupo, { tipo: 'grupo' }, idioma, check_in, check_out)
            return { text: T.grupoSinUnidad(idioma, guests as number, check_in, check_out), usedFallback: false }
        }

        const pricedCodes = new Set(priced.map(p => p.code))
        const failedCodes = unitsToPrice.filter(u => !pricedCodes.has(u.code)).map(u => u.code)

        if (failedCodes.length > 0) {
            console.error(`[whatsapp-bot] ##LISTAR_PRECIOS## precio no verificado para: ${failedCodes.join(', ')}`)
        }

        if (priced.length === 0) {
            if (unitsToPrice.length === 0) {
                const altNinguna = await alternativasParaTurno(guests, null, check_in, check_out)
                if (altNinguna) {
                    return comunicarAlternativas(altNinguna, { tipo: 'consultadas' }, idioma, check_in, check_out)
                }
                const baseNinguna = idioma === 'es'
                    ? 'Lamentablemente no tenemos disponibilidad en esas fechas en las unidades que consultaste. Si quieres, dime otras fechas y te cuento qué tenemos libre 🙂'
                    : T.sinDisponibilidad(idioma, check_in, check_out)
                return { text: faltaPersonas(guests) ? `${baseNinguna}

${preguntaPersonas(idioma)}` : baseNinguna, usedFallback: false }
            }
            return await derivarAHumanoDeterministico('LISTAR_PRECIOS', 'precio_no_verificado', T.noVerificable(idioma))
        }

        // Lote 6.4C: el listado lo construye el servidor. Cada línea sale de UNA unidad verificada (nombre, capacidad, total y promedio
        // derivado de ese mismo total): el modelo no puede intercambiar precios entre unidades ni confundir total con promedio. Las unidades
        // libres cuyo precio no se pudo verificar se nombran SIN importe (y se deriva a una persona del equipo, que es lo que el texto promete).
        const libresPlantilla = priced.map(p => ({ unit: activeUnits.find(u => u.code === p.code) as Unit, total: p.totalPrice }))
        const ocupadasPlantilla = knownUnits.filter(u => removedOccupiedCodes.includes(u.code))
        const sinPrecio = unitsToPrice.filter(u => failedCodes.includes(u.code))
        const textoLista = plantilla(idioma, { tipo: 'listado', checkIn: check_in, checkOut: check_out, libres: libresPlantilla, ocupadas: ocupadasPlantilla, sinGrupo: guests === null, sinPrecio }) + notaPropia
        if (sinPrecio.length > 0) return await derivarAHumanoDeterministico('LISTAR_PRECIOS', 'precio_parcial_no_verificado', textoLista)
        return { text: textoLista, usedFallback: false }
    }

    const listarPreciosResult = parseListarPrecios(assistantText)

    if (listarPreciosResult.success) {
        const listarStart = Date.now()
        const { text: listarText, usedFallback: listarUsedFallback } = await processListarPreciosMarker(listarPreciosResult.data)
        assistantText = listarText

        const uniqueCodesForLog = [...new Set(listarPreciosResult.data.unit_codes)]
        console.log(`[whatsapp-bot] ##LISTAR_PRECIOS## disparado: unit_codes=${unidadesSeguras(uniqueCodesForLog, codigosConocidos)} check_in=${fechaSegura(listarPreciosResult.data.check_in)} check_out=${fechaSegura(listarPreciosResult.data.check_out)} elapsed_ms=${Date.now() - listarStart} fallback=${listarUsedFallback}`)
    }

    // ── 9c. Detectar y procesar ##ENVIAR_FOTOS## (envío de fotos de una unidad) ──
    // processEnviarFotosMarker se reutiliza también desde Guard 12b (paso 12b) para reprocesar
    // un marcador ##ENVIAR_FOTOS## crudo que se filtró en la segunda llamada.
    async function processEnviarFotosMarker(
        data: { unit_code: string }
    ): Promise<{ text: string; mediaAlreadySent: boolean }> {
        const { unit_code } = data
        const fotosFallbackText = 'Por ahora no puedo enviarte las fotos por aquí, pero puedes verlas en nuestro sitio web: https://artebrisapatagonia.com 😊'

        const { data: photoRow, error: photoErr } = await supabase
            .from('unit_photos')
            .select('photo_urls')
            .eq('unit_code', unit_code)
            .maybeSingle()

        if (photoErr) {
            console.error(`[whatsapp-bot] ##ENVIAR_FOTOS## error consultando unit_photos para unit_code=${unidadLog(unit_code)}: ${errorSeguro(photoErr)}`)
            return { text: fotosFallbackText, mediaAlreadySent: false }
        }

        if (!photoRow || !Array.isArray(photoRow.photo_urls) || photoRow.photo_urls.length < 2) {
            // Sin fila cargada, o fila con menos de 2 URLs: pendiente de completar en unit_photos
            console.error(`[whatsapp-bot] ##ENVIAR_FOTOS## unit_code sin fotos suficientes (pendiente de completar en unit_photos): unit_code=${unidadLog(unit_code)} urls_encontradas=${photoRow?.photo_urls?.length ?? 0}`)
            return { text: fotosFallbackText, mediaAlreadySent: false }
        }

        const photoUrls = photoRow.photo_urls.slice(0, 3)
        const captionText = `Estas son algunas fotos de ${unit_code}:`

        const accountSid = Deno.env.get('TWILIO_ACCOUNT_SID') ?? ''
        const fotosAuthToken = Deno.env.get('TWILIO_AUTH_TOKEN') ?? ''
        const fromNumber = Deno.env.get('TWILIO_WHATSAPP_FROM') ?? ''

        if (!accountSid || !fotosAuthToken || !fromNumber) {
            console.error('[whatsapp-bot] ##ENVIAR_FOTOS## faltan credenciales de Twilio para enviar fotos')
            return { text: fotosFallbackText, mediaAlreadySent: false }
        }

        // Lote 6.2b: la vigencia se comprueba antes de CADA envío (caption y cada foto): perder el lock entre dos envíos corta el resto.
        if (!(await puedoActuar('fotos_caption'))) {
            return { text: fotosFallbackText, mediaAlreadySent: false }
        }

        const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`
        let anySent = false

        // WhatsApp (a diferencia de MMS) solo acepta UN media por mensaje: Twilio ignora
        // silenciosamente los MediaUrl adicionales. Por eso se manda 1) el caption como
        // mensaje de texto normal y 2) un mensaje separado por cada foto, secuencial
        // (no Promise.all) para preservar el orden en que llegan al huésped.
        try {
            const captionBody = new URLSearchParams({
                From: fromNumber,
                To: fromRaw,
                Body: captionText,
            })
            const captionSend = await fetch(twilioUrl, {
                method: 'POST',
                headers: {
                    'Authorization': 'Basic ' + btoa(`${accountSid}:${fotosAuthToken}`),
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: captionBody.toString(),
            })

            if (!captionSend.ok) {
                const errText = await captionSend.text()
                console.error(`[whatsapp-bot] ##ENVIAR_FOTOS## error enviando caption por Twilio (unit_code=${unidadLog(unit_code)}): HTTP ${captionSend.status} ${codigoErrorTwilio(errText)}`)
            } else {
                anySent = true
            }
        } catch (e) {
            console.error(`[whatsapp-bot] ##ENVIAR_FOTOS## excepción enviando caption por Twilio (unit_code=${unidadLog(unit_code)}): ${errorSeguro(e)}`)
        }

        for (const url of photoUrls) {
            if (!(await puedoActuar('fotos_foto'))) break
            try {
                const photoBody = new URLSearchParams({
                    From: fromNumber,
                    To: fromRaw,
                    MediaUrl: url,
                })
                const photoSend = await fetch(twilioUrl, {
                    method: 'POST',
                    headers: {
                        'Authorization': 'Basic ' + btoa(`${accountSid}:${fotosAuthToken}`),
                        'Content-Type': 'application/x-www-form-urlencoded',
                    },
                    body: photoBody.toString(),
                })

                if (!photoSend.ok) {
                    const errText = await photoSend.text()
                    console.error(`[whatsapp-bot] ##ENVIAR_FOTOS## error enviando foto por Twilio (unit_code=${unidadLog(unit_code)}): HTTP ${photoSend.status} ${codigoErrorTwilio(errText)}`)
                } else {
                    anySent = true
                }
            } catch (e) {
                console.error(`[whatsapp-bot] ##ENVIAR_FOTOS## excepción enviando foto por Twilio (unit_code=${unidadLog(unit_code)}): ${errorSeguro(e)}`)
            }
        }

        if (anySent) {
            // Al menos el caption o una foto llegó al huésped: no duplicar en el paso 15.
            return { text: captionText, mediaAlreadySent: true }
        }
        // Nada llegó al huésped: dejar que el paso 15 mande el fallback.
        return { text: fotosFallbackText, mediaAlreadySent: false }
    }

    let mediaAlreadySent = false
    const enviarFotosResult = parseEnviarFotos(assistantText)

    if (enviarFotosResult.success) {
        const fotosStart = Date.now()
        const { text: fotosText, mediaAlreadySent: fotosSent } = await processEnviarFotosMarker(enviarFotosResult.data)
        assistantText = fotosText
        mediaAlreadySent = fotosSent

        console.log(`[whatsapp-bot] ##ENVIAR_FOTOS## disparado: unit_code=${unidadLog(enviarFotosResult.data.unit_code)} elapsed_ms=${Date.now() - fotosStart} media_enviado=${mediaAlreadySent}`)
    }

    // ── 9d. Detectar y procesar ##VERIFICAR_DISPONIBILIDAD## (verificación determinista
    // de una unidad puntual antes de confirmar, 2da llamada) ──────────────────
    // processVerificarDisponibilidadMarker se reutiliza también desde Guard 12b (paso 12b)
    // para reprocesar un marcador ##VERIFICAR_DISPONIBILIDAD## crudo filtrado en la 2da llamada.
    async function processVerificarDisponibilidadMarker(
        data: { unit_code: string; check_in: string; check_out: string; personas?: unknown; adultos?: unknown; ninos?: unknown; idioma?: unknown }
    ): Promise<{ text: string; usedFallback: boolean }> {
        const { unit_code, check_in, check_out } = data
        const unit = activeUnits.find(u => u.code === unit_code)
        const idioma = idiomaTurno(data.idioma)

        if (!unit) {
            // unit_code inválido generado por el LLM: señal de que algo no cuadra, amerita revisión humana
            console.error(`[whatsapp-bot] ##VERIFICAR_DISPONIBILIDAD## unit_code no encontrado: ${unidadLog(unit_code)}`)

            enviarAlertaTecnicaAJose('Fallo: unit_code inválido en VERIFICAR_DISPONIBILIDAD', `unit_code no encontrado: ${unit_code}`, phone, conversation.id)

            return await derivarAHumanoDeterministico('VERIFICAR_DISPONIBILIDAD', 'unit_code_invalido', T.derivacion(idioma))
        }

        const noche = nocheDe(check_in, check_out)
        if (noche) return await atenderNocheEnCurso(noche, data, idioma)
        const errFechas = validarFechasTurno(check_in, check_out)
        if (errFechas) return await fechasInvalidasTexto('VERIFICAR_DISPONIBILIDAD', errFechas, check_in, check_out, idioma)

        data = conPersonasDeSesion(data)
        const personas = totalPersonas(data)
        if (personas.estado === 'inconsistente') return { text: T.aclararPersonas(idioma), usedFallback: false }
        const guests = personas.total

        const grandeVerif = await derivarGrupoGrande(guests, idioma, check_in, check_out)
        if (grandeVerif) return grandeVerif

        const capVerif = await compuertaCapacidad(unit, guests, idioma, check_in, check_out)
        if (capVerif) return capVerif

        const availabilityCheck = await leerDisponibilidadUnidad(unit.id, check_in, check_out)

        if (availabilityCheck.error) {
            anotarBusqueda({ scope: 'unit', checkIn: check_in, checkOut: check_out, resultado: { tipo: 'error', codigo: 'availability_error' } })
            return await derivarAHumanoDeterministico('VERIFICAR_DISPONIBILIDAD', 'error_bd_disponibilidad', T.noVerificable(idioma))
        }
        if (!availabilityCheck.disponible) {
            const propiaVerif = await buscarSolicitudPropia(unit.id, check_in, check_out)
            if (propiaVerif.tipo !== 'ninguna') return await responderSolicitudPropia(propiaVerif, idioma)
        }
        anotarBusqueda({
            scope: 'unit', checkIn: check_in, checkOut: check_out,
            resultado: availabilityCheck.disponible
                ? { tipo: 'disponible', unidades: [{ code: unit_code, total: null }], tarifas: 'no_calculadas' }
                : { tipo: 'ninguna', motivo: 'occupied' },
        })

        console.log(`[whatsapp-bot] ##VERIFICAR_DISPONIBILIDAD## resultado: unit_code=${unidadLog(unit_code)} check_in=${fechaSegura(check_in)} check_out=${fechaSegura(check_out)} disponible=${availabilityCheck.disponible}`)

        if (!availabilityCheck.disponible) {
            const altVerif = await alternativasParaTurno(guests, unit.id, check_in, check_out)
            if (altVerif) {
                return comunicarAlternativas(altVerif, { tipo: 'unidad', unidad: unit.name }, idioma, check_in, check_out)
            }
        }

        // Lote 6.4C: el resultado de la verificación lo construye SIEMPRE el servidor (sin segunda llamada al modelo).
        if (!availabilityCheck.disponible) {
            // Otras unidades libres verificadas (y, si se conoce el grupo, con capacidad suficiente), sólo como información adicional.
            const occupiedResult = await leerOcupadas(check_in, check_out)
            let freeUnitsVerified: Unit[] | null = null
            if (!occupiedResult.error) {
                const occupied = occupiedResult.occupied
                const encajan = (u: Unit) => guests === null || (Number.isInteger(u.capacity_total) && u.capacity_total >= guests)
                freeUnitsVerified = activeUnits.filter(u => !occupied.has(u.id) && encajan(u))
                console.log(`[whatsapp-bot] ##VERIFICAR_DISPONIBILIDAD## libres_verificadas: ${freeUnitsVerified.map(u => u.code).join(',')}`)
            }
            const base = plantilla(idioma, { tipo: 'no_disponible', unit, checkIn: check_in, checkOut: check_out, libres: freeUnitsVerified })
            // Con las alternativas activas y sin total de personas, se pregunta cuántos son (para poder buscar opciones que quepan).
            return { text: faltaPersonas(guests) ? `${base}

${preguntaPersonas(idioma)}` : base, usedFallback: false }
        }
        // Libre: sin total de personas no se afirma que sirva para el grupo (se pregunta cuántos son); con grupo conocido (y capacidad ya
        // comprobada) se informa la disponibilidad y se ofrece cotizar. No se calcula ni se informa ningún precio en esta respuesta.
        if (guests === null) return { text: plantilla(idioma, { tipo: 'libre_sin_grupo', unit, checkIn: check_in, checkOut: check_out }), usedFallback: false }
        return { text: plantilla(idioma, { tipo: 'libre_con_grupo', unit, checkIn: check_in, checkOut: check_out, personas: guests }), usedFallback: false }
    }

    const verificarDispoResult = parseVerificarDisponibilidad(assistantText)

    if (verificarDispoResult.success) {
        const verificarStart = Date.now()
        const { text: verificarText, usedFallback: verificarUsedFallback } = await processVerificarDisponibilidadMarker(verificarDispoResult.data)
        assistantText = verificarText

        console.log(`[whatsapp-bot] ##VERIFICAR_DISPONIBILIDAD## disparado: unit_code=${unidadLog(verificarDispoResult.data.unit_code)} check_in=${fechaSegura(verificarDispoResult.data.check_in)} check_out=${fechaSegura(verificarDispoResult.data.check_out)} elapsed_ms=${Date.now() - verificarStart} fallback=${verificarUsedFallback}`)
    }

    // ── 9b'. Propuesta confirmada por el huésped (AB-COM-007, B007-01) ───────
    // `confirmada` sólo existe si la última respuesta del bot es una propuesta firmada y vigente y todo lo que el huésped escribió después es
    // un sí. Entonces los datos salen de la propuesta, no del modelo; si el modelo indica OTRA operación, no se ejecuta ninguna y se propone de nuevo.
    let confirmada: Propuesta | null = null
    {
        const ultima = sessionMessages.map(m => m.role).lastIndexOf('assistant')
        const sinResponder = sessionMessages.slice(ultima + 1).filter(m => m.role === 'user').map(m => String(m.content ?? ''))
        if (!pendienteTurno && ultima >= 0 && esAfirmacion((sinResponder.includes(body) ? sinResponder : [...sinResponder, body]).join('\n'))) {
            confirmada = await leerPropuesta(String(sessionMessages[ultima].content ?? ''), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', conversation.id, activeUnits)
        }
        if (confirmada) {
            const delModelo = parseReservaLista(assistantText)
            const derivar = assistantText.includes('##DERIVAR##')
            const contradice = delModelo.success && (delModelo.data.unidad_codigo !== confirmada.unidad || delModelo.data.check_in !== confirmada.checkIn
                || delModelo.data.check_out !== confirmada.checkOut || totalPersonas(delModelo.data).total !== confirmada.personas)
            if (!contradice && (delModelo.success || !derivar)) {
                const { nombre, checkIn, checkOut, personas, unidad } = confirmada
                assistantText = `##RESERVA_LISTA##${JSON.stringify({ nombre, check_in: checkIn, check_out: checkOut, personas, unidad_codigo: unidad })}${derivar ? '\n##DERIVAR##' : ''}`
            }
        }
    }

    // ── 9c. Barrera de negativa expresa (AB-COM-007, B007-01) ─────────────────
    // Único punto por el que se crean solicitudes y enlaces de pago es el paso 10: si el huésped pidió no reservar en sus mensajes aún sin
    // responder, el marcador se descarta antes (también el texto del modelo, que daría la reserva por hecha). La guarda comercial no cambia.
    if (/##RESERVA_LISTA##/.test(assistantText)) {
        const ultimaRespuesta = sessionMessages.map(m => m.role).lastIndexOf('assistant')
        const pendientes = sessionMessages.slice(ultimaRespuesta + 1).filter(m => m.role === 'user').map(m => String(m.content ?? ''))
        const textoHuesped = (pendientes.includes(body) ? pendientes : [...pendientes, body]).join('\n')
        if (pideNoReservar(textoHuesped)) {
            const marcador = parseReservaLista(assistantText)
            const derivar = assistantText.includes('##DERIVAR##')
            const idioma = idiomaTurno(undefined)
            console.warn(`[whatsapp-bot] reserva_bloqueada_por_negativa conversation_id=${conversation.id}`)
            if (marcador.success && preguntaPrecio(textoHuesped)) {
                const { unidad_codigo, check_in, check_out, personas, adultos, ninos } = marcador.data
                const cotizacion = await processCotizarMarker({ unit_code: unidad_codigo, check_in, check_out, personas, adultos, ninos })
                assistantText = `${mensajeSinReserva(idioma, false)}\n\n${cotizacion.text.replace(/##RESERVA_LISTA##\{[^}]*\}/g, '').trim()}`
            } else {
                assistantText = mensajeSinReserva(idioma, true)
            }
            if (derivar) assistantText += '\n##DERIVAR##'
        }
    }

    // ── 9d. Propuesta cuando están los datos y el huésped quiere reservar (AB-COM-007 R6) ─────
    // No depende de que el modelo emita ##RESERVA_LISTA##. Se usa processReservaLista SIN autorización: relee disponibilidad y precio con las
    // mismas validaciones y se detiene en la barrera, antes de cualquier escritura. Si no llega a ella, queda la respuesta que ya había.
    if (!confirmada && !pendienteTurno && fichaTurno && !humanSetByThisTurn && !/##(?:RESERVA_LISTA|DERIVAR)##/.test(assistantText)) {
        const conActual = sessionMessages.some(m => m.role === 'user' && String(m.content ?? '') === body)
            ? sessionMessages : [...sessionMessages, { role: 'user', content: body, created_at: new Date().toISOString() }]
        const mensajes = conActual.map(m => ({ role: String(m.role), content: String(m.content ?? ''), created_at: String(m.created_at ?? '') }))
        const { ahora, vigente } = intencionDeReserva(mensajes)
        const datos = datosDePropuesta(fichaTurno, datosMarcador)
        let proponer = ahora === 'pide'
        // Sin pedirlo en este turno: sólo si la intención sigue vigente y este turno completó o cambió un dato (no ante una pregunta).
        if (!proponer && datos && vigente === 'pide' && ahora === null) {
            const corte = mensajes.map(m => m.role).lastIndexOf('assistant') + 1
            if (!mensajes.slice(corte).some(m => m.content.includes('?'))) {
                const antes = extraerFicha(mensajes.slice(0, corte), getTodayInChile(),
                    activeUnits.map(u => ({ code: u.code, name: u.name, unit_type: u.unit_type, base_price: u.base_price })))
                proponer = JSON.stringify(datosDePropuesta(antes, datosMarcador)) !== JSON.stringify(datos)
            }
        }
        if (proponer && datos) {
            const revision = await processReservaLista(
                supabase,
                { nombre: datos.nombre, check_in: datos.checkIn, check_out: datos.checkOut, personas: datos.personas, unidad_codigo: datos.unidad },
                phone, conversation.id, activeUnits, () => null, puedoActuar,
                { disponibilidad: (u, ci, co) => leerDisponibilidadUnidad(u, ci, co, false), precio: (u, ci, co) => leerPrecio(u, ci, co, false) }
            )
            if (revision.porConfirmar) {
                console.log(`[whatsapp-bot] propuesta_por_intencion conversation_id=${conversation.id}`)
                assistantText = await emitirPropuesta(idiomaTurno(undefined), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', conversation.id, revision.porConfirmar)
            }
        }
    }

    // ── 10. Detectar y procesar ##RESERVA_LISTA## ─────────────────────────────
    const parseResult = parseReservaLista(assistantText)

    // Lote 6.2b: nunca crear reserva ni enlace de pago desde un turno que ya no es el dueño vigente del procesamiento.
    // processReservaLista vuelve a comprobarlo antes de cada efecto (huésped, reserva, enlace de pago, aviso a Karina).
    if (parseResult.success && !(await puedoActuar('reserva_lista'))) {
        console.warn(`[whatsapp-bot] ##RESERVA_LISTA## omitida: turno obsoleto, no se crea reserva ni enlace de pago conversation_id=${conversation.id}`)
        return twimlEmpty()
    }

    // Lote 6.4C: sin un total de personas verificable (falta, desglose parcial o contradictorio) no se procesa la reserva: se pide aclarar el total
    // en lugar de completar con ceros; no se crea reserva, ni enlace de pago, ni derivación.
    const grupoReserva = parseResult.success ? totalPersonas(parseResult.data) : null
    const nocheReserva = parseResult.success ? nocheDe(parseResult.data.check_in, parseResult.data.check_out) : null
    // AB-COM-006: si el huésped confirma lo que ya solicitó, no se intenta crear otra reserva ni se emite un enlace: se reconoce la existente.
    const unidadReserva = parseResult.success ? activeUnits.find(u => u.code === parseResult.data.unidad_codigo) : undefined
    const propiaReserva: Decision = parseResult.success && !nocheReserva && unidadReserva && grupoReserva?.estado === 'ok'
        ? await buscarSolicitudPropia(unidadReserva.id, parseResult.data.check_in, parseResult.data.check_out)
        : { tipo: 'ninguna' }
    if (parseResult.success && nocheReserva) {
        assistantText = (await atenderNocheEnCurso(nocheReserva, parseResult.data, idiomaTurno(undefined))).text
    } else if (parseResult.success && grupoReserva !== null && grupoReserva.estado !== 'ok') {
        console.warn(`[whatsapp-bot] ##RESERVA_LISTA## sin total de personas verificable (estado=${grupoReserva.estado}): se pide aclarar, no se crea reserva ni enlace de pago conversation_id=${conversation.id}`)
        assistantText = T.aclararPersonas(idiomaTurno(undefined))
    } else if (propiaReserva.tipo !== 'ninguna') {
        assistantText = (await responderSolicitudPropia(propiaReserva, idiomaTurno(undefined))).text
    } else if (parseResult.success) {
        // JSON parseó correctamente — procesar la reserva
        assistantText = assistantText.replace(/##RESERVA_LISTA##\{[^}]*\}/, '').trim()

        const paymentResult = await processReservaLista(
            supabase,
            parseResult.data,
            phone,
            conversation.id,
            activeUnits,
            (op) => confirmada && op.unidad === confirmada.unidad && op.checkIn === confirmada.checkIn && op.checkOut === confirmada.checkOut
                && op.personas === confirmada.personas && op.total === confirmada.total ? confirmada.firma : null,
            puedoActuar,
            { disponibilidad: (u, ci, co) => leerDisponibilidadUnidad(u, ci, co, false), precio: (u, ci, co) => leerPrecio(u, ci, co, false) }
        )

        if (!paymentResult.success && paymentResult.reason === 'turno_obsoleto') {
            console.warn(`[whatsapp-bot] ##RESERVA_LISTA## interrumpida: el turno dejó de ser vigente durante el procesamiento conversation_id=${conversation.id}`)
            return twimlEmpty()
        }

        // Lote 6.4: el texto que redactó el modelo junto al marcador sólo se conserva si no contradice lo que el servidor verificó
        // (en éxito: unidad libre, fechas y monto reales; en fallo: nada está verificado, así que no puede afirmar disponibilidad ni precios).
        {
            const ur = activeUnits.find(u => u.code === parseResult.data.unidad_codigo)
            const consultaReserva: ConsultaVerificada[] = paymentResult.success && ur
                ? [{ checkIn: parseResult.data.check_in, checkOut: parseResult.data.check_out, libres: new Set([ur.code]), noLibres: new Set() }]
                : []
            const aud = auditarTextoComercial(textoParaHuesped(assistantText), {
                unidades: activeUnits, consultas: consultaReserva,
                importesVerificados: paymentResult.success && paymentResult.monto ? [paymentResult.monto] : [],
            })
            if (!aud.ok) {
                console.warn(`[whatsapp-bot] texto_comercial_rechazado origen=reserva_lista motivos=${aud.motivos.join('+')} conversation_id=${conversation.id}`)
                assistantText = ''
            }
        }

        if (paymentResult.porConfirmar) {
            // Sin autorización: se descarta el texto del modelo (daría la reserva por hecha) y se pide confirmar la operación exacta.
            console.log(`[whatsapp-bot] reserva_pendiente_de_confirmacion conversation_id=${conversation.id}`)
            assistantText = (await emitirPropuesta(idiomaTurno(undefined), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', conversation.id, paymentResult.porConfirmar)) + (assistantText.includes('##DERIVAR##') ? '\n##DERIVAR##' : '')
        } else if (paymentResult.success) {
            // ✅ Éxito: agregar confirmación con link de pago
            reservaPagoTurno = 'solicitud_creada_pago_pendiente' // Lote 6.6: único estado de reserva/pago que el sistema conoce con certeza
            const montoStr = paymentResult.monto?.toLocaleString('es-CL', {
                style: 'currency',
                currency: 'CLP',
                minimumFractionDigits: 0,
                maximumFractionDigits: 0,
            })
            assistantText += `\n\n✅ *Reserva confirmada*\n\nTotal a pagar: ${montoStr}\n\n🔗 [Completa tu pago aquí](${paymentResult.paymentUrl})\n\n(El código de acceso a la unidad te llegará 24 horas antes del check-in)`

            // Reserva de ÚLTIMO MOMENTO (check-in hoy o mañana, instrucción 5c): agregar
            // aviso de confirmación final pendiente + contacto directo de Karina, con el
            // mismo tono cálido del resto del bot, sin generar alarma.
            if (paymentResult.isLastMinute) {
                const karinasPhoneDisplay = formatChileanPhoneForDisplay(
                    Deno.env.get('KARINA_WHATSAPP_PHONE') ?? '+56958383166'
                )
                assistantText += `\n\nComo tu llegada es muy pronto, esta reserva queda sujeta a la confirmación final de nuestro equipo. Si tienes alguna duda o prefieres confirmar directamente antes, puedes escribirle a Karina al ${karinasPhoneDisplay}. 😊`
            }
        } else if (paymentResult.reason === 'check_in_fecha_muy_lejana') {
            // ⚠️ Posible año mal inferido: pedir aclaración sin derivar a humano
            console.error(`[whatsapp-bot] Fecha muy lejana en ##RESERVA_LISTA## (posible año mal inferido) conversation_id=${conversation.id}`)
            assistantText += `\n\nCreo que puede haber un malentendido con el año de la fecha — ¿me puedes confirmar el año exacto de tu check-in? Por ejemplo: "4 de octubre de 2026".`
        } else {
            // ❌ Fallo en processReservaLista: derivar a humano + email específico
            console.error(`[whatsapp-bot] Fallo al procesar ##RESERVA_LISTA##: ${motivoSeguro(paymentResult.reason)}`)
            assistantText += `\n\n⚠️ No pudimos procesar tu reserva en este momento. Nuestro equipo se pondrá en contacto contigo para ayudarte.`

            // Derivar a humano
            if ((await marcarConversacionHumana()) === 'obsoleto') return twimlEmpty()

            // Email específico con detalles del fallo
            const resendKey = Deno.env.get('RESEND_API_KEY') ?? ''
            if (resendKey) {
                const displayName = profileName || phone
                await fetch('https://api.resend.com/emails', {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${resendKey}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        from: SENDER_EMAIL,
                        to: [RECIPIENT_EMAIL],
                        subject: 'Error procesando reserva desde WhatsApp',
                        text: `Error procesando ##RESERVA_LISTA## con ${displayName} (${phone}).\n\nMotivo: ${paymentResult.reason}\n\nDatos parseados:\n${JSON.stringify(parseResult.data, null, 2)}\n\nÚltimo mensaje del turista: "${body}"`,
                        html: `<p>Error procesando <code>##RESERVA_LISTA##</code> con <strong>${displayName}</strong> (${phone}).</p><p><strong>Motivo del fallo:</strong> <code>${paymentResult.reason}</code></p><p><strong>Datos parseados:</strong></p><pre>${JSON.stringify(parseResult.data, null, 2)}</pre><p><strong>Último mensaje del turista:</strong> <em>${body}</em></p>`,
                    }),
                }).catch(e => console.error(`Resend error: ${errorSeguro(e)}`))
            }

            if (!assistantText.includes('##DERIVAR##')) {
                await notificarKarina(`Reserva que el bot no pudo completar (el huésped ya había confirmado sus datos). Último mensaje del huésped: "${body}"`, false, { tipo: 'reserva_incompleta' })
            }
        }
    } else if (parseResult.reason === 'invalid_json') {
        // JSON malformado en ##RESERVA_LISTA##: derivar a humano + email específico
        console.error(`[whatsapp-bot] JSON malformado en ##RESERVA_LISTA## (largo=${parseResult.rawText?.length ?? 0}) conversation_id=${conversation.id}`)
        assistantText = assistantText.replace(/##RESERVA_LISTA##\{[^}]*\}/, '').trim()
        assistantText += `\n\n⚠️ No pudimos procesar tu solicitud. Nuestro equipo se pondrá en contacto contigo.`

        // Derivar a humano
        if ((await marcarConversacionHumana()) === 'obsoleto') return twimlEmpty()

        // Email específico para JSON malformado
        const resendKey = Deno.env.get('RESEND_API_KEY') ?? ''
        if (resendKey) {
            const displayName = profileName || phone
            await fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${resendKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    from: SENDER_EMAIL,
                    to: [RECIPIENT_EMAIL],
                    subject: 'JSON inválido en ##RESERVA_LISTA##',
                    text: `El modelo generó un marcador ##RESERVA_LISTA## con JSON malformado.\n\nTeléfono: ${phone}\n\nJSON crudo que no pudo parsearse:\n${parseResult.rawText}\n\nÚltimo mensaje del turista: "${body}"`,
                    html: `<p>El modelo generó un marcador <code>##RESERVA_LISTA##</code> con JSON malformado.</p><p><strong>Teléfono:</strong> ${phone}</p><p><strong>JSON crudo que no pudo parsearse:</strong></p><pre>${parseResult.rawText}</pre><p><strong>Último mensaje del turista:</strong> <em>${body}</em></p>`,
                }),
            }).catch(e => console.error(`Resend error: ${errorSeguro(e)}`))
        }

        if (!assistantText.includes('##DERIVAR##')) {
            await notificarKarina(`Reserva que el bot no pudo completar (el huésped ya había confirmado sus datos). Último mensaje del huésped: "${body}"`, false, { tipo: 'reserva_incompleta' })
        }
    }
    // Si parseResult.reason === 'no_marker': no hacer nada especial, continuar

    // ── 11. Detectar ##DERIVAR## ────────────────────────────────────────────
    if (!assistantText || assistantText.trim() === '') {
        const fallbackMsg = 'Gracias por tu mensaje. En este momento estoy teniendo dificultades técnicas. Por favor escríbenos nuevamente en unos minutos.'
        assistantText = fallbackMsg
    }

    const shouldDerive = assistantText.includes('##DERIVAR##')
    // Lote 6.2b: efectos del turno (fotos, derivación) no se ejecutan si el turno ya no es vigente; se descarta.
    if (turnoObsoletoDetectado) {
        console.warn(`[whatsapp-bot] turno obsoleto: se descarta sin guardar ni enviar conversation_id=${conversation.id}`)
        return twimlEmpty()
    }
    if (shouldDerive) {
        // El JSON con "resumen" es opcional: si no viene (uso histórico del marcador —
        // quejas, decisiones que el bot no puede tomar, etc.) se sigue usando body.
        const derivarParsed = parseDerivar(assistantText)
        const notificationText = derivarParsed.success ? derivarParsed.data.resumen : body

        assistantText = assistantText.replace(DERIVAR_MARKER_REGEX, '').trim()

        // Confirmación del cambio a 'human' (comprobación + UPDATE condicionado): si el turno dejó de ser vigente no se notifica.
        if ((await marcarConversacionHumana()) === 'obsoleto') {
            console.warn(`[whatsapp-bot] turno obsoleto: ##DERIVAR## descartado sin notificar conversation_id=${conversation.id}`)
            return twimlEmpty()
        }
        // Lote 6.6: la notificación (correo + plantilla de WhatsApp) y el resumen estructurado pasan por notificarKarina: un único aviso por turno.
        // Misma plantilla aprobada y mismos destinatarios que antes; el texto breve del modelo (si lo hay) se conserva como nota no verificada.
        await notificarKarina(notificationText, true, { tipo: derivarParsed.success ? (derivarParsed.data.tipo ?? 'solicitud_modelo') : 'solicitud_modelo', detalle: derivarParsed.success ? derivarParsed.data.resumen : undefined })
    }

    // ── 12. Validar ##FECHA_MENCIONADA## (post-procesamiento centralizado) ───
    const fechaMencionadaMatch = assistantText.match(/<!--FECHA_MENCIONADA:(\d{4}-\d{2}-\d{2})-->/)

    if (fechaMencionadaMatch) {
        const fechaMencionada = fechaMencionadaMatch[1]
        const todayForValidation = getTodayInChile()
        console.log(`[whatsapp-bot] FECHA_MENCIONADA encontrada: ${fechaMencionada}`)

        // AB-COM-009: mientras la noche de ayer sigue en curso, mencionarla no es un error de año.
        if (fechaMencionada < (ventanaNocheAnterior(new Date())?.ayer ?? todayForValidation) || fechaMencionada > addMonthsToDateString(todayForValidation, 18)) {
            // Reemplazo total de la respuesta (no un parche puntual): perder contexto conversacional
            // es más seguro que dejar pasar una confirmación de disponibilidad con año mal calculado.
            assistantText = 'Creo que puede haber un malentendido con el año de esa fecha — ¿me confirmas el año exacto?'
        } else {
            assistantText = assistantText.replace(/<!--FECHA_MENCIONADA:\d{4}-\d{2}-\d{2}-->/, '').trim()
        }
    } else {
        console.log('[whatsapp-bot] FECHA_MENCIONADA no encontrada en esta respuesta')
    }

    // ── 12b. Guardia de seguridad: nunca enviar un marcador interno sin procesar ──
    // Última línea de defensa, independiente de la causa: si por cualquier motivo
    // (prompt, parseo, nueva llamada a Claude, etc.) queda un marcador ##ALGO## crudo
    // en el texto final, no debe llegar nunca al huésped.
    //
    // Plan B: antes de aplicar el fallback genérico, se intenta reprocesar el marcador
    // crudo con el mismo parser y la misma función que ya lo procesan en la primera
    // llamada (processCotizarMarker / processListarPreciosMarker / processEnviarFotosMarker /
    // processVerificarDisponibilidadMarker definidas en los pasos 9/9b/9c/9d) — así una
    // respuesta bien formada pero mal entregada no deriva a humano innecesariamente.
    // ##DERIVAR## y ##RESERVA_LISTA## NUNCA se reprocesan (siempre implican intervención
    // humana o un paso de pago). Freno anti-loop: si el resultado del reprocesamiento
    // también trae un marcador crudo, no se reintenta de nuevo — se aplica el fallback.
    const rawMarkerMatch = assistantText.match(/##[A-ZÁÉÍÓÚÑ_]+##/)

    const applyGuard12bFallback = async (rawMarker: string, originalText: string) => {
        console.error(`[whatsapp-bot] Marcador interno sin procesar detectado antes de enviar (${marcadorSeguro(rawMarker)}), se reemplaza por fallback seguro. largo_texto_original=${originalText.length}`)
        assistantText = 'Dame un momento para confirmarte esa información 🙂 Ya te contacto directamente.'

        enviarAlertaTecnicaAJose('Fallo: marcador crudo sin procesar llegó al guard 12b', `marcador sin procesar: ${rawMarker}`, phone, conversation.id)

        if ((await marcarConversacionHumana()) === 'obsoleto') return

        if (!shouldDerive) {
            await notificarKarina(`Consulta que el bot no pudo resolver por sí solo. Último mensaje del huésped: "${body}"`, true, { tipo: 'respuesta_invalida' })
        }
    }

    if (rawMarkerMatch) {
        const markerName = rawMarkerMatch[0].slice(2, -2)
        const guard12bDateRegex = /^\d{4}-\d{2}-\d{2}$/
        const originalRawText = assistantText
        const rawMarkerRegex = /##[A-ZÁÉÍÓÚÑ_]+##/
        let reprocessed = false

        if (markerName === 'COTIZAR') {
            const retry = parseCotizar(originalRawText)
            const unit = retry.success ? activeUnits.find(u => u.code === retry.data.unit_code) : undefined

            if (retry.success && unit && guard12bDateRegex.test(retry.data.check_in) && guard12bDateRegex.test(retry.data.check_out)) {
                const { text } = await processCotizarMarker(retry.data)

                if (rawMarkerRegex.test(text)) {
                    console.error(`[whatsapp-bot] Guard 12b: marcador crudo reprocesado (tipo=COTIZAR) volvió a devolver un marcador crudo, no se reintenta de nuevo`)
                } else {
                    assistantText = text
                    reprocessed = true
                    console.log(`[whatsapp-bot] Guard 12b: marcador crudo reprocesado con éxito (tipo=COTIZAR, unit_code=${retry.data.unit_code})`)
                }
            }
        } else if (markerName === 'LISTAR_PRECIOS') {
            // Mismo reprocesamiento que la primera pasada, incluida la lista vacía: parseListarPrecios
            // la acepta y processListarPreciosMarker calcula las unidades libres en el servidor
            // (allKnown es true para una lista vacía), sin derivar a humano por un marcador legítimo.
            const retry = parseListarPrecios(originalRawText)
            const allKnown = retry.success && retry.data.unit_codes.every(code => activeUnits.some(u => u.code === code))

            if (retry.success && allKnown && guard12bDateRegex.test(retry.data.check_in) && guard12bDateRegex.test(retry.data.check_out)) {
                const { text } = await processListarPreciosMarker(retry.data)

                if (rawMarkerRegex.test(text)) {
                    console.error(`[whatsapp-bot] Guard 12b: marcador crudo reprocesado (tipo=LISTAR_PRECIOS) volvió a devolver un marcador crudo, no se reintenta de nuevo`)
                } else {
                    assistantText = text
                    reprocessed = true
                    console.log(`[whatsapp-bot] Guard 12b: marcador crudo reprocesado con éxito (tipo=LISTAR_PRECIOS, unit_codes=${retry.data.unit_codes.join(',')})`)
                }
            }
        } else if (markerName === 'VERIFICAR_DISPONIBILIDAD') {
            const retry = parseVerificarDisponibilidad(originalRawText)
            const unit = retry.success ? activeUnits.find(u => u.code === retry.data.unit_code) : undefined

            if (retry.success && unit && guard12bDateRegex.test(retry.data.check_in) && guard12bDateRegex.test(retry.data.check_out)) {
                const { text } = await processVerificarDisponibilidadMarker(retry.data)

                if (rawMarkerRegex.test(text)) {
                    console.error(`[whatsapp-bot] Guard 12b: marcador crudo reprocesado (tipo=VERIFICAR_DISPONIBILIDAD) volvió a devolver un marcador crudo, no se reintenta de nuevo`)
                } else {
                    assistantText = text
                    reprocessed = true
                    console.log(`[whatsapp-bot] Guard 12b: marcador crudo reprocesado con éxito (tipo=VERIFICAR_DISPONIBILIDAD, unit_code=${retry.data.unit_code})`)
                }
            }
        } else if (markerName === 'ENVIAR_FOTOS') {
            const retry = parseEnviarFotos(originalRawText)

            if (retry.success) {
                const { text, mediaAlreadySent: fotosSent } = await processEnviarFotosMarker(retry.data)

                if (rawMarkerRegex.test(text)) {
                    console.error(`[whatsapp-bot] Guard 12b: marcador crudo reprocesado (tipo=ENVIAR_FOTOS) volvió a devolver un marcador crudo, no se reintenta de nuevo`)
                } else {
                    assistantText = text
                    mediaAlreadySent = fotosSent
                    reprocessed = true
                    console.log(`[whatsapp-bot] Guard 12b: marcador crudo reprocesado con éxito (tipo=ENVIAR_FOTOS, unit_code=${retry.data.unit_code})`)
                }
            }
        } else if (markerName === 'DERIVAR' || markerName === 'RESERVA_LISTA') {
            console.log(`[whatsapp-bot] Guard 12b: marcador crudo tipo=${marcadorSeguro(markerName)} no se reprocesa (requiere intervención humana por diseño)`)
        }

        if (!reprocessed) {
            console.error(`[whatsapp-bot] Guard 12b: marcador crudo no procesable, aplicando fallback (marcador=${marcadorSeguro(rawMarkerMatch[0])})`)
            await applyGuard12bFallback(rawMarkerMatch[0], originalRawText)
        }
    }

    // ── 12c. Guardia final de vacío: nunca enviar un mensaje sin contenido ────
    // Última línea de defensa, independiente de la causa: si el procesamiento de
    // marcadores (ej. ##DERIVAR## sin texto conversacional previo) deja assistantText
    // vacío, Twilio rechaza el envío (error 21619) y el huésped no recibe nada.
    if (!assistantText || !assistantText.trim()) {
        if (shouldDerive) {
            // ##DERIVAR## sin texto: el paso 11 ya cambió el estado y notificó a Karina.
            assistantText = DERIVACION_HONESTA_TEXT
        } else {
            assistantText = (await derivarAHumanoDeterministico('VACIO_FINAL', 'texto_vacio')).text
        }
    }

    // ── 12c-bis. Guardián de "promesa de equipo sin ##DERIVAR##" (ver instrucción 10d del prompt) ──
    // Si el texto final le promete al huésped que el equipo le responderá, pero en este turno
    // nadie fue avisado (sin ##DERIVAR## y la conversación no pasó a 'human'), el huésped queda
    // esperando una respuesta que nunca se pidió. Se ejecuta la misma derivación determinística de
    // siempre (status 'human', correo y WhatsApp a Karina) y se CONSERVA el texto del bot.
    // No corre si el turno ya derivó: ##DERIVAR## (shouldDerive), derivaciones propias del turno
    // y textos fijos de derivación (humanSetByThisTurn) ya dejaron la conversación en 'human'.
    if (!shouldDerive && !derivacionYaGestionada() && detectaPromesaDeEquipo(assistantText)) {
        console.log(`[whatsapp-bot] Guardián de promesa de equipo sin ##DERIVAR## activado conversation_id=${conversation.id}`)
        await derivarAHumanoDeterministico('PROMESA_EQUIPO', 'promesa_equipo_sin_derivar')
    }

    // ── 12c-bis-2. Edades pendientes (AB-COM-007) ──
    // El modelo recibe en su contexto que debe pedirlas, pero puede omitirlo: el servidor agrega la pregunta. No corre si el turno derivó: el bot
    // ya no leerá la respuesta y el resumen a Karina lleva las edades como pendientes. Si el texto ya salió con las fotos, o no cabe en un
    // mensaje de WhatsApp (1.600 caracteres), va en un mensaje aparte.
    let preguntaAparte: string | null = null
    // Tampoco si el servidor ya está pidiendo un dato previo (total de personas contradictorio, o cuál es la solicitud del huésped): se
    // pregunta una cosa a la vez y, como las edades siguen sin pedirse, la pregunta sale en el turno siguiente.
    const pideDatoPrevio = IDIOMAS.some(i => assistantText.includes(T.aclararPersonas(i)) || assistantText.includes(textoPedirDatos(i)))
    if (!shouldDerive && !derivacionYaGestionada() && !pideDatoPrevio) {
        // Sin señales en el mensaje del huésped, la pregunta sigue el idioma de la respuesta a la que se agrega
        const idiomaPregunta: Idioma = detectarIdiomaConSenal(body) ?? detectarIdiomaConSenal(assistantText) ?? idiomaHuesped()
        const pregunta = preguntaEdadesFaltantes(fichaTurno, assistantText, idiomaPregunta)
        if (pregunta) {
            if (mediaAlreadySent || assistantText.length + pregunta.length > 1500) preguntaAparte = pregunta
            else assistantText = `${assistantText.trim()}\n\n${pregunta}`
            console.log(`[whatsapp-bot] edades_pregunta_servidor aparte=${preguntaAparte !== null} conversation_id=${conversation.id}`)
        }
    }

    // ── 12c-ter. Validación final del texto que se enviará (Lote 6.1) ────────────────
    // Última comprobación de integridad sobre lo que realmente verá el huésped (incluye respuestas de segunda llamada,
    // plantillas y restos de procesar marcadores, p. ej. «¿##DERIVAR##» que deja «¿»). Aquí NO hay reintento: el turno ya pudo
    // ejecutar efectos (fotos, reserva, notificaciones). Se usa el mensaje localizado y la derivación existente, una sola vez:
    // si el turno ya derivó (##DERIVAR## o derivación propia) no se vuelve a notificar a Karina.
    {
        const final = validarRespuesta(assistantText, { etapa: 'final', textosHuesped, stopReason: null })
        if (!final.ok) {
            logRespuestaInvalida('final', final.codigos)
            assistantText = textoRespaldo(idiomaHuesped())
            if (!shouldDerive && !derivacionYaGestionada()) {
                await derivarAHumanoDeterministico('RESPUESTA_INVALIDA', `final_${final.codigos.join('+')}`)
            }
            preguntaAparte = null
            mediaAlreadySent = false // las fotos (si salieron) no se reenvían: solo se envía el texto de respaldo
            enviarAlertaTecnicaAJose('Fallo: respuesta final inválida', final.codigos.join('+'), phone, conversation.id)
        }
    }

    // ── 12c-quater. Contacto directo con Karina (AB-COM-008) ─────────────────────────
    // Punto único para todas las derivaciones del turno (##DERIVAR##, determinísticas, grupo grande, solicitud vigente, reserva fallida,
    // promesa de equipo y respuesta inválida): solo agrega texto cuando este turno ya avisó a Karina. Va después de la validación final.
    let contactoAparte: string | null = null
    if (derivacionYaGestionada()) {
        const idiomaContacto = idiomaDeContacto(assistantText)
        const contacto = contactoKarina(idiomaContacto, assistantText)
        if (contacto) {
            if (assistantText === DERIVACION_HONESTA_TEXT) assistantText = T.derivacion(idiomaContacto)
            if (mediaAlreadySent || assistantText.length + contacto.length + 2 > LIMITE_WHATSAPP) contactoAparte = contacto
            else assistantText = `${assistantText.trim()}\n\n${contacto}`
        }
    }

    // ── 12d. Chequeo de carrera residual (lock pesimista, 4b) — solo lectura, antes de los efectos finales ──
    // Mientras construíamos este turno, pudo haber llegado otro mensaje del huésped que no alcanzamos a incluir. No reprocesamos
    // todo el flujo en esta misma invocación (Twilio espera respuesta en ~15s): solo queda la advertencia trazable; ese mensaje
    // ya está guardado (paso 4 lo garantiza) y lo recogerá la siguiente invocación que adquiera el lock.
    const { data: lateUserMessages } = await supabase
        .from('core_chat_messages')
        .select('id, content, created_at')
        .eq('conversation_id', conversation.id)
        .eq('role', 'user')
        .gt('created_at', promptBuildStartedAt)

    if (lateUserMessages && lateUserMessages.length > 0) {
        console.warn(`[whatsapp-bot] Carrera residual: ${lateUserMessages.length} mensaje(s) nuevo(s) del huésped llegaron mientras se armaba este turno y quedan para la siguiente invocación — conversation_id=${conversation.id} ids_mensajes=${lateUserMessages.map(m => m.id).join(',')}`)
    }

    // ── 13–15. Guardar y enviar (Lote 6.2b) ───────────────────────────────
    // Claude y las segundas llamadas tardan segundos: antes de guardar se comprueba que el turno siga vigente (propiedad y vencimiento
    // del lock, y que ningún operador haya tomado o cerrado la conversación; la derivación propia de este turno sí se permite) y
    // se repite la comprobación inmediatamente antes del fetch a Twilio. Si ##ENVIAR_FOTOS## ya envió el mensaje con las fotos,
    // solo se guarda el texto (no se reenvía).
    const entrega = await guardarYEnviarAlHuesped(assistantText, 'antes_de_enviar', 'Twilio send error', mediaAlreadySent)
    if (entrega.obsoleto) {
        console.log(`[whatsapp-bot] turno obsoleto antes de enviar: se descarta la respuesta, no se guarda ni se envía conversation_id=${conversation.id} chars_descartados=${assistantText.length}`)
        return twimlEmpty()
    }
    if (contactoAparte) await guardarYEnviarAlHuesped(contactoAparte, 'contacto_karina', 'Twilio send error (contacto)')
    if (preguntaAparte) await guardarYEnviarAlHuesped(preguntaAparte, 'edades_pregunta', 'Twilio send error (edades)')
    envioAceptadoPorProveedor = entrega.aceptado // evidencia del envío: Twilio aceptó el mensaje (no es entrega ni lectura)

    // ── 14. Actualizar last_message_at (dato informativo; no es un efecto hacia el huésped) ──
    await supabase
        .from('core_chat_conversations')
        .update({ last_message_at: new Date().toISOString() })
        .eq('id', conversation.id)

    return twimlEmpty()

    } finally {
        // ── 16. Liberar lock de conversación ──────────────────────────────
        // Corre pase lo que pase dentro del try (incluidos returns tempranos
        // y excepciones no capturadas) para que la conversación nunca quede
        // trabada más allá del timeout de seguridad de 30s.
        // Lote 6.2: solo libera SU lock. Si expiró y otra invocación ya tomó uno nuevo, liberarlo a ciegas dejaría la conversación
        // abierta a un tercer turno paralelo.
        console.log(`[whatsapp-bot] turno_resumen elapsed_ms=${presupuesto.transcurridoMs()} llamadas_claude=${presupuesto.llamadas().length} detalle=${presupuesto.llamadas().map(l => `${l.etiqueta}:${l.ms}ms:${l.resultado}`).join('|') || 'ninguna'} obsoleto=${turnoObsoletoDetectado} conversation_id=${conversation.id}`)
        // Lote 6.2b: solo se libera con el token verificado y de forma condicionada (comparar-y-liberar atómico en la fila). Sin token
        // (propiedad no verificable) NO se libera nunca: el lock se autolibera al vencer.
        if (lockToken !== null) {
            const { error: releaseLockErr } = await supabase
                .from('core_chat_conversations')
                .update({ processing_lock_until: null })
                .eq('id', conversation.id)
                .eq('processing_lock_until', lockToken)
            if (releaseLockErr) {
                console.error(`[whatsapp-bot] Error liberando lock de conversación (se autolibera por timeout en ${CONVERSATION_LOCK_SECONDS}s): ${errorSeguro(releaseLockErr)} conversation_id=${conversation.id}`)
            }
        } else {
            console.warn(`[whatsapp-bot] lock_sin_liberar: propiedad no verificable, se deja que expire (${CONVERSATION_LOCK_SECONDS}s) conversation_id=${conversation.id}`)
        }

        // ── 15b. Registro interno de consultas comerciales (Lote 4): mejor esfuerzo, nunca afecta la respuesta ──
        if (busquedasDelTurno.size > 0 && busquedaBotHabilitada(Deno.env.get('SEARCH_LOG_ENABLED'))) {
            const limiteBot = Number(Deno.env.get('SEARCH_LOG_BOT_DAILY_LIMIT') ?? '') || undefined
            const registro = registrarBusquedasBot(supabase, [...busquedasDelTurno.values()], envioAceptadoPorProveedor, { hoy: new Date().toISOString().slice(0, 10), limite: limiteBot })
                .catch(() => {})
            const espera = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil
            if (espera) espera(registro); else await registro
        }
    }
})
