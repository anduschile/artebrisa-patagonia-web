// Lote 6.6 — Resumen estructurado de atención humana (módulo puro: sin Deno, sin red, sin base de datos).
//
// Cuando una conversación pasa a Karina, el servidor arma —con una plantilla determinística, SIN llamada adicional al modelo— un resumen
// que separa con claridad cuatro clases de información:
//   · PROPORCIONADO por el cliente (explícito en sus mensajes),
//   · INTERPRETADO por el bot (p. ej. «mañana» → fecha),
//   · VERIFICADO por el sistema EN ESTE TURNO (disponibilidad y precio calculados por el servidor),
//   · PENDIENTE (falta, es ambiguo o contradictorio).
// Reglas: no se inventa ni se completa nada; una disponibilidad o precio de un turno anterior no se da por vigente; el estado de
// reserva/pago sólo se informa si el sistema lo conoce de forma confiable (parámetro `reservaPago`); en caso contrario, «no verificado».
// El texto contiene datos personales: va a Karina (correo, plantilla de WhatsApp) y al panel, NUNCA a los logs técnicos.
import type { Ficha } from './continuidad.ts'
import { nochesDeFicha, totalDeFicha, pendientesDeFicha } from './continuidad.ts'
import type { BusquedaBot } from './search-log.ts'

export type TipoMotivo =
    | 'solicitud_modelo'      // el asistente derivó (queja, caso ambiguo, decisión que no puede tomar…)
    | 'grupo_grande'          // supera la capacidad de la unidad individual más grande
    | 'no_verificable'        // no se pudo verificar disponibilidad/tarifas/capacidad automáticamente
    | 'respuesta_invalida'    // el bot no pudo generar una respuesta confiable
    | 'falla_servicio'        // falla del servicio de respuestas automáticas
    | 'reserva_incompleta'    // el huésped ya había confirmado y la reserva no pudo completarse
    | 'promesa_equipo'        // el bot prometió que el equipo respondería
    | 'solicitud_vigente'     // el huésped ya tiene una solicitud que retiene las fechas (AB-COM-006)
    | 'llegada_madrugada'     // pide la noche que ya está en curso (AB-COM-009)
    | 'fechas_sin_resolver'   // la misma aclaración de fechas no bastó (AB-COM-009)
    | 'noche_sin_acreditar'   // llega ya o en un rato y no quedó claro de qué noche habla (AB-COM-009)
    | 'otro'

export interface MotivoDerivacion { tipo: TipoMotivo; detalle?: string }

export const TIPOS_MOTIVO: readonly TipoMotivo[] = ['solicitud_modelo', 'grupo_grande', 'no_verificable', 'respuesta_invalida', 'falla_servicio', 'reserva_incompleta', 'promesa_equipo', 'otro']
export const esTipoMotivo = (v: unknown): v is TipoMotivo => typeof v === 'string' && (TIPOS_MOTIVO as readonly string[]).includes(v)

/** Estado de reserva/pago que el SISTEMA conoce con certeza en este turno (no se deduce de lo que dijo el modelo). */
export type ReservaPago = 'solicitud_creada_pago_pendiente' | 'solicitud_vigente_verificada' | 'sin_reserva_en_este_turno'

export interface EntradaResumen {
    ficha: Ficha
    /** consultas comerciales que el SERVIDOR comprobó en este turno (disponibilidad / precio) */
    busquedas: BusquedaBot[]
    motivo: MotivoDerivacion
    ultimoMensaje: string
    /** nombre del perfil de WhatsApp (no se confunde con el nombre dicho por el cliente) */
    perfil?: string
    telefono?: string
    reservaPago?: ReservaPago
    /** hoy (AAAA-MM-DD), para texto de vigencia; opcional */
    hoy?: string
    /** AB-COM-009: llegada de madrugada. Reemplaza las fechas de la ficha, que no distinguen llegada física de noche comercial */
    llegada?: { checkIn: string; checkOut: string; llegada: string; horaLlegada?: string; horaSalida?: string; verificacion?: string[]; salidaPendiente?: boolean }
    /** mensajes del huésped tal como los escribió (correo y panel), para no perder datos que la ficha no interpreta */
    mensajes?: string[]
    /** AB-COM-009 R7: llegada inmediata sin noche acreditada. Lo dicho y lo interpretado van por separado; no se completa ninguna fecha */
    llegadaEnDuda?: LlegadaEnDuda
}

export interface LlegadaEnDuda { dicho: string; horaLlegada?: string; personas: number | null; camas: number | null; ayer: string; hoy: string }

export interface ResumenDerivacion {
    /** completo, multilínea: correo y panel */
    texto: string
    /** una sola línea sin saltos, ≤ 700 caracteres: variable de la plantilla aprobada de WhatsApp */
    corto: string
    /** HTML escapado del texto completo */
    html: string
    /** asunto del correo, sólo cuando no es el de siempre */
    asunto?: string
}

const IDIOMA: Record<string, string> = { es: 'español', en: 'inglés', de: 'alemán', pt: 'portugués' }
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']
const fecha = (y: string) => { const [a, m, d] = y.split('-'); return `${Number(d)} ${MESES[Number(m) - 1]} ${a}` }
const clp = (n: number) => '$' + String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
const limpiar = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().slice(0, max)

const MOTIVO: Record<TipoMotivo, string> = {
    solicitud_modelo: 'El asistente automático derivó la conversación (consulta que no puede resolver por sí solo)',
    grupo_grande: 'Grupo mayor a la capacidad de la unidad individual más grande: hay que evaluar una combinación de alojamientos',
    no_verificable: 'No se pudo verificar automáticamente la disponibilidad, la capacidad o las tarifas',
    respuesta_invalida: 'El asistente automático no pudo generar una respuesta confiable',
    falla_servicio: 'El servicio de respuestas automáticas no estuvo disponible: el cliente no recibió respuesta automática',
    reserva_incompleta: 'El cliente ya había confirmado sus datos y la reserva no pudo completarse automáticamente',
    promesa_equipo: 'El asistente prometió que el equipo respondería',
    solicitud_vigente: 'El huésped tiene una solicitud vigente que retiene las fechas',
    llegada_madrugada: 'URGENTE: llegada de madrugada, pide la noche que ya está en curso. El bot no puede venderla',
    fechas_sin_resolver: 'No se pudieron resolver las fechas de la estadía tras pedir aclaración',
    noche_sin_acreditar: 'URGENTE: llegada inminente, sin saber qué noche necesita ni qué día sale',
    otro: 'Consulta que el asistente automático no pudo resolver por sí solo',
}

/** Lo que el servidor verificó en ESTE turno para las fechas de la ficha (o, si no hay ficha de fechas, las consultadas). */
function verificado(busquedas: BusquedaBot[]): string[] {
    if (busquedas.length === 0) return []
    const out: string[] = []
    for (const b of busquedas) {
        const rango = `${fecha(b.checkIn)} → ${fecha(b.checkOut)}`
        const r = b.resultado
        if (r.tipo === 'error') { out.push(`Disponibilidad ${rango}: NO se pudo verificar (error de lectura)`); continue }
        if (r.tipo === 'ninguna') { out.push(`Disponibilidad ${rango}: ${r.motivo === 'capacity' ? 'sin unidad con capacidad suficiente' : 'sin disponibilidad'} (verificado ahora)`); continue }
        for (const u of r.unidades) {
            const precio = typeof u.total === 'number' && Number.isFinite(u.total) && u.total > 0 ? `; precio total ${clp(u.total)} CLP` : '; precio no calculado'
            out.push(`Disponibilidad ${rango}: ${u.code} libre (verificado ahora)${precio}`)
        }
    }
    return [...new Set(out)]
}

export function construirResumen(e: EntradaResumen): ResumenDerivacion {
    const f = e.ficha
    const noches = nochesDeFicha(f)
    const total = totalDeFicha(f)
    const pend = pendientesDeFicha(f)
    const ll = e.llegada
    const duda = e.llegadaEnDuda
    const ver = [...verificado(e.busquedas), ...(ll?.verificacion ?? [])]

    // ── Proporcionado / interpretado ──
    const dado: string[] = []
    const interpretado: string[] = []
    if (f.nombre) dado.push(`Nombre: ${f.nombre}`)
    if (duda) {
        dado.push(`Llegada expresada (textual): «${limpiar(duda.dicho, 200)}»`)
        if (duda.horaLlegada) dado.push(`Hora de llegada: ${duda.horaLlegada}`)
        interpretado.push(`Llegada inmediata; noche NO acreditada: podría ser la que empezó el ${fecha(duda.ayer)} o desde el ${fecha(duda.hoy)}`)
    }
    if (ll) {
        dado.push(`Llegada física: ${fecha(ll.llegada)}${ll.horaLlegada ? ` a las ${ll.horaLlegada}` : ' (hora no informada)'}`)
        if (ll.horaSalida) dado.push(ll.salidaPendiente ? `Hora de salida: ${ll.horaSalida} (día no informado)` : `Salida: ${fecha(ll.checkOut)} a las ${ll.horaSalida}`)
        // B009-04: sin día de salida no hay estadía que anotar, sólo una noche posible.
        interpretado.push(ll.salidaPendiente ? `Noche posible, NO acreditada: la que empezó el ${fecha(ll.checkIn)}` : `Noche comercial: ${fecha(ll.checkIn)} → ${fecha(ll.checkOut)}`)
    } else if (f.checkIn && !f.fechasAmbiguas) {
        const t = `Fechas: ${fecha(f.checkIn)}${f.checkOut ? ` → ${fecha(f.checkOut)}${noches ? ` (${noches} noche${noches === 1 ? '' : 's'})` : ''}` : ' (salida pendiente)'}`
        ;(f.fechasOrigen === 'interpretado' ? interpretado : dado).push(t)
    }
    if (!f.personasAmbiguas) {
        if (f.adultos !== undefined) dado.push(`Adultos: ${f.adultos}`)
        if (f.ninos !== undefined) dado.push(`Niños: ${f.ninos}${(f.ninos ?? 0) > 0 && !f.edadesNinos ? ' (edades no informadas)' : f.edades ? ` (edades: ${f.edades.join(', ')})` : ''}`)
        if (total !== null) dado.push(`Total de huéspedes: ${total}`)
    }
    if (duda && (total === null || f.personasAmbiguas) && duda.personas !== null) dado.push(`Total de huéspedes: ${duda.personas}`)
    if (duda && duda.camas !== null && !f.preferencias.some(p => / camas? \(/.test(` ${p}`))) dado.push(`Camas solicitadas: ${duda.camas} (sin comprobar)`)
    if (f.unidad) dado.push(`Unidad de interés: ${f.unidad.name} (mencionada por el cliente)`)
    if (f.preferencias.length) dado.push(`Preferencias: ${f.preferencias.join(', ')}`)

    // ── Estado de reserva y pago ──
    const reserva = e.reservaPago === 'solicitud_creada_pago_pendiente'
        ? 'Solicitud de reserva creada en este turno; pago PENDIENTE (no hay pago confirmado)'
        : e.reservaPago === 'solicitud_vigente_verificada'
        ? 'Solicitud vigente comprobada en el sistema (ver motivo); el bot no creó reservas ni enlaces de pago'
        : e.reservaPago === 'sin_reserva_en_este_turno'
            ? 'No se creó reserva ni pago en este turno'
            : 'No verificado por el sistema (no afirmar que hay reserva ni pago confirmados)'

    // ── Motivo ──
    const etiqueta = ll?.salidaPendiente && e.motivo.tipo === 'llegada_madrugada'
        ? 'URGENTE: llegada de madrugada; falta confirmar qué noche necesita y qué día sale. El bot no puede venderla'
        : MOTIVO[e.motivo.tipo]
    let motivo = etiqueta
    // El detalle (nota del asistente o motivo que fijó el servidor) se conserva siempre: es el contrato previo del aviso a Karina.
    const detalle = e.motivo.detalle ? limpiar(e.motivo.detalle, 400) : ''
    if (detalle) motivo += e.motivo.tipo === 'solicitud_modelo' ? `. Nota del asistente (no verificada): ${detalle}` : `. ${detalle}`


    // ── Pendiente y próxima acción ──
    // con la llegada de madrugada resuelta, las fechas no están pendientes
    const pendientes = ll ? pend.filter(p => !p.startsWith('fecha')) : [...pend]
    if (ll?.salidaPendiente) pendientes.unshift('día de salida', 'confirmar qué noche necesita')
    if (duda) pendientes.splice(0, pendientes.length, 'noche que necesita', 'día de salida', ...pendientes.filter(p => !p.startsWith('fecha')))
    if (!f.nombre) pendientes.push('nombre del cliente (sólo necesario para reservar)')
    if (ver.length === 0 || ver.some(l => /NO se pudo verificar/.test(l))) pendientes.push('verificar disponibilidad y tarifas actuales en el sistema')
    const cambio = f.cambios.fechas || f.cambios.personas || f.cambios.unidad
    let accion: string
    if (ll?.salidaPendiente) accion = 'URGENTE: contactar ahora al cliente, confirmar qué noche necesita y qué día sale (el bot no creó solicitud ni pago; antes de crear nada, revisar si ya existe una solicitud o reserva)'
    else if (ll) accion = 'URGENTE: contactar ahora al cliente y decidir si se le puede alojar en la noche en curso (el bot no creó solicitud ni pago; antes de crear nada, revisar si ya existe una solicitud o reserva)'
    else if (e.motivo.tipo === 'grupo_grande') accion = 'Contactar al cliente y armar una combinación de unidades (el bot no verificó ni cotizó nada para este grupo)'
    else if (e.motivo.tipo === 'solicitud_vigente') accion = 'Escribir al cliente antes de que venza la retención y completar la solicitud existente (no crear otra)'
    else if (e.motivo.tipo === 'falla_servicio') accion = 'Responder cuanto antes al cliente: no recibió respuesta automática'
    else if (e.motivo.tipo === 'noche_sin_acreditar') accion = 'URGENTE: contactar ahora al cliente y aclarar qué noche necesita y qué día sale (el bot no creó solicitud ni pago; antes de crear nada, revisar si ya existe una solicitud o reserva)'
    else if (e.motivo.tipo === 'fechas_sin_resolver') accion = 'Aclarar las fechas directamente con el cliente y responder'
    else if (cambio) accion = 'El cliente cambió las condiciones de la estadía: volver a verificar disponibilidad y precio antes de confirmar cualquier cifra anterior'
    else if (pend.length > 0) accion = `Pedir al cliente: ${pend.join('; ')}`
    else if (ver.length === 0 || ver.some(l => /NO se pudo verificar/.test(l))) accion = 'Verificar disponibilidad y tarifas en el sistema y responder al cliente'
    else if (e.motivo.tipo === 'reserva_incompleta') accion = 'Revisar la reserva en el panel y contactar al cliente para completarla'
    else accion = 'Responder al cliente y, si desea reservar, confirmar sus datos y gestionar la reserva (todavía no hay reserva ni pago confirmados)'

    const lineas: string[] = [
        ...(duda ? ['URGENTE: LLEGADA INMEDIATA'] : []),
        'RESUMEN PARA ATENCIÓN HUMANA',
        `Cliente: ${f.nombre ?? 'nombre no informado'}${e.perfil ? ` · perfil de WhatsApp: ${limpiar(e.perfil, 60)}` : ''}${e.telefono ? ` · ${e.telefono}` : ''}`,
        `Idioma: ${IDIOMA[f.idioma] ?? 'español'}`,
        '',
        'PROPORCIONADO POR EL CLIENTE',
        ...(dado.length ? dado.map(d => `- ${d}`) : ['- (sin datos de estadía)']),
    ]
    if (interpretado.length) lineas.push('', 'INTERPRETADO POR EL BOT (confirmar con el cliente)', ...interpretado.map(d => `- ${d}`))
    lineas.push('', 'VERIFICADO POR EL SISTEMA EN ESTE TURNO')
    if (ver.length) lineas.push(...ver.map(d => `- ${d}`))
    else lineas.push('- Disponibilidad y precio: NO verificados en este turno. Cualquier verificación anterior de la conversación puede no estar vigente.')
    lineas.push(`- Reserva y pago: ${reserva}`)
    lineas.push('', `MOTIVO DE DERIVACIÓN: ${motivo}`)
    if (cambio) lineas.push('AVISO: el cliente modificó fechas, personas o alojamiento durante la conversación; las cifras previas no son vigentes.')
    lineas.push('', 'PENDIENTE', ...(pendientes.length ? pendientes.map(d => `- ${d}`) : ['- Nada pendiente de los datos de estadía']))
    lineas.push('', `PRÓXIMA ACCIÓN SUGERIDA: ${accion}`)
    const dichos = (e.mensajes ?? []).map(m => limpiar(m, 200)).filter(Boolean)
    if (dichos.length) lineas.push('', 'MENSAJES DEL CLIENTE (textuales)', ...dichos.map(m => `- "${m}"`))
    const ultimo = limpiar(e.ultimoMensaje, 300)
    if (ultimo) lineas.push('', `Último mensaje del cliente: "${ultimo}"`)
    const texto = lineas.join('\n')

    // ── Versión corta: una variable de la plantilla de WhatsApp (sin saltos de línea ni tabuladores) ──
    const partes = [
        ll ? `URGENTE madrugada: llega ${fecha(ll.llegada)}${ll.horaLlegada ? ` ${ll.horaLlegada}` : ''}, ${ll.salidaPendiente ? `noche posible del ${fecha(ll.checkIn)} (salida sin confirmar)` : `noche ${fecha(ll.checkIn)}→${fecha(ll.checkOut)}`}${ll.horaSalida ? `, sale ${ll.horaSalida}` : ''}` : null,
        `Cliente: ${f.nombre ?? 'sin nombre'}`,
        IDIOMA[f.idioma] ?? 'español',
        ll ? null : f.checkIn && !f.fechasAmbiguas ? `${fecha(f.checkIn)}${f.checkOut ? `→${fecha(f.checkOut)}` : ' (salida pendiente)'}${noches ? ` ${noches}n` : ''}${f.fechasOrigen === 'interpretado' ? ' (interpretado)' : ''}` : 'fechas pendientes',
        total !== null ? `${f.adultos !== undefined && f.ninos !== undefined ? `${f.adultos}A+${f.ninos}N=` : ''}${total} pers.` : 'personas pendientes',
        f.unidad ? f.unidad.name : null,
        ll ? f.preferencias.find(p => / camas? \(/.test(` ${p}`)) ?? null : null,
        ver.length ? ver.slice(0, 2).map(l => l.replace(/^Disponibilidad /, 'Disp ').replace(' (verificado ahora)', '')).join(' / ') : 'Disp./precio NO verificados ahora',
        `Reserva/pago: ${e.reservaPago === 'solicitud_creada_pago_pendiente' ? 'pago pendiente' : e.reservaPago === 'solicitud_vigente_verificada' ? 'solicitud vigente' : e.reservaPago === 'sin_reserva_en_este_turno' ? 'sin reserva' : 'no verificado'}`,
        `Motivo: ${limpiar(etiqueta, 90)}${detalle ? ` — ${limpiar(detalle, 260)}` : ''}`,
        pendientes.length ? `Falta: ${limpiar(pendientes.slice(0, 3).join('; '), 140)}` : null,
        `Acción: ${limpiar(accion, 110)}`,
    ].filter(Boolean) as string[]
    // R7: la plantilla corta empieza por la urgencia y los datos dichos, para que el recorte a 700 caracteres no los pierda.
    const personas = duda?.personas ?? total
    const corto = limpiar((duda ? [
        'URGENTE: llegada inmediata',
        `Dijo: «${limpiar(duda.dicho, 160)}»`,
        duda.horaLlegada ? `Hora de llegada: ${duda.horaLlegada}` : null,
        personas !== null ? `${personas} pers.` : 'personas pendientes',
        duda.camas !== null ? `pide ${duda.camas} cama${duda.camas > 1 ? 's' : ''} (sin comprobar)` : null,
        'Noche y día de salida: PENDIENTES',
        `Cliente: ${f.nombre ?? 'sin nombre'}`,
        IDIOMA[f.idioma] ?? 'español',
        `Reserva/pago: ${e.reservaPago === 'solicitud_vigente_verificada' ? 'solicitud vigente' : 'sin reserva'}`,
        detalle ? limpiar(detalle, 160) : null,
        'Acción: contactar al cliente y aclarar noche y salida',
    ].filter(Boolean) as string[] : partes).join(' | '), 700)

    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${esc(texto).split('\n').map(l => l === '' ? '<br>' : /^[A-ZÁÉÍÓÚ ]{6,}(:.*)?$/.test(l) && !l.startsWith('-') ? `<strong>${l}</strong>` : l).join('<br>')}</div>`
    return { texto, corto, html, ...(duda ? { asunto: 'URGENTE: llegada inmediata. Chat requiere atención humana' } : {}) }
}
