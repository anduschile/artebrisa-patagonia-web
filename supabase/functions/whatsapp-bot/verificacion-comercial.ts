// Lote 6.4 — Confiabilidad comercial del chatbot.
//
// Principio: el modelo NUNCA es la fuente de una afirmación concreta sobre disponibilidad, ocupación, capacidad o precio de una estadía.
// El servidor consulta, valida y registra «hechos verificados» del turno; este módulo (puro, sin red ni base de datos) ofrece:
//   1. validación de fechas y total de personas (adultos + niños que ocupan plaza),
//   2. plantillas determinísticas en español, inglés, alemán y portugués para cada resultado (verificado / no verificable / no cabe…),
//   3. una auditoría estructural del texto que el modelo redacta, contrastada con los hechos verificados (importes, unidades, fechas),
//      más una red de seguridad léxica para afirmaciones sin ninguna verificación y para razonamiento interno expuesto.
// La auditoría decide con DATOS (unidades del catálogo, importes calculados, fechas consultadas); las listas de palabras sólo
// ayudan a reconocer la polaridad de una oración («está disponible» / «no está disponible») y nunca son la única defensa.
import type { Idioma } from './alternativas.ts'
import { rangoLoc } from './alternativas.ts'

// ── 1. Fechas y personas ────────────────────────────────────────────────────

const YMD = /^\d{4}-\d{2}-\d{2}$/

/** Fecha de calendario real (rechaza 2026-02-31, que Date normalizaría en silencio). */
export function esFechaReal(ymd: unknown): ymd is string {
    if (typeof ymd !== 'string' || !YMD.test(ymd)) return false
    const d = new Date(`${ymd}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd
}

export type ErrorEstadia = 'formato' | 'orden' | 'pasado' | 'lejano'

/**
 * Valida una estadía pedida por el modelo. `hoy` es la fecha comercial de Puerto Natales y `maxEntrada` el límite de 18 meses.
 * Una salida que coincide con otra entrada NO es un error aquí (el solapamiento se resuelve contra la base de datos).
 */
export function validarEstadia(checkIn: unknown, checkOut: unknown, hoy: string, maxEntrada: string): ErrorEstadia | null {
    if (!esFechaReal(checkIn) || !esFechaReal(checkOut)) return 'formato'
    if (checkIn >= checkOut) return 'orden'
    if (checkIn < hoy) return 'pasado'
    if (checkIn > maxEntrada) return 'lejano'
    return null
}

function enteroPequeno(v: unknown, min: number): number | null {
    const n = typeof v === 'string' && /^\d{1,2}$/.test(v.trim()) ? Number(v) : v
    return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= 99 ? n : null
}

export type Personas = { total: number | null; estado: 'ok' | 'falta' | 'inconsistente' }

/**
 * Total de personas que ocupan plaza. El modelo puede informar `personas` (total) y/o `adultos` + `ninos` (niños que ocupan plaza, es decir
 * mayores de 2 años según la instrucción 6b). Si informa el desglose, el total lo calcula el servidor (adultos + niños) y un `personas`
 * que no coincida se considera inconsistente: no se adivina, se vuelve a preguntar.
 */
export function totalPersonas(d: { personas?: unknown; adultos?: unknown; ninos?: unknown }): Personas {
    const adultos = enteroPequeno(d.adultos, 0)
    const ninos = enteroPequeno(d.ninos, 0)
    const personas = enteroPequeno(d.personas, 1)
    const hayDesglose = d.adultos !== undefined || d.ninos !== undefined
    if (hayDesglose) {
        const alguno = adultos !== null || ninos !== null
        const mal = (d.adultos !== undefined && adultos === null) || (d.ninos !== undefined && ninos === null)
        const suma = (adultos ?? 0) + (ninos ?? 0)
        if (!alguno || mal || suma < 1 || suma > 99) return { total: null, estado: 'inconsistente' }
        if (personas !== null && personas !== suma) return { total: null, estado: 'inconsistente' }
        return { total: suma, estado: 'ok' }
    }
    if (d.personas === undefined || d.personas === null) return { total: null, estado: 'falta' }
    // Un `personas` suelto e inválido (0, 2.5, «cuatro», 100…) equivale a «no se sabe»: no se inventa y se vuelve a preguntar.
    return personas === null ? { total: null, estado: 'falta' } : { total: personas, estado: 'ok' }
}

/** Un precio es utilizable sólo si es un número finito y positivo. */
export const precioValido = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0

// ── 2. Plantillas determinísticas (4 idiomas) ───────────────────────────────

export type UnidadTxt = { name: string; unit_type?: string; capacity_total?: number }

const CLP = (n: number) => '$' + String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
const nochesTxt = (n: number, i: Idioma) => `${n} ${{ es: ['noche', 'noches'], en: ['night', 'nights'], de: ['Nacht', 'Nächte'], pt: ['noite', 'noites'] }[i][n === 1 ? 0 : 1]}`
const nochesEntre = (a: string, b: string) => Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86400000)

export const T = {
    pedirFechas: (i: Idioma) => ({
        es: '¿Me confirmas las fechas exactas de llegada y salida, con el año? Así reviso la disponibilidad al tiro 😊',
        en: 'Could you confirm the exact arrival and departure dates, including the year? Then I will check availability right away 😊',
        de: 'Könnten Sie mir bitte die genauen An- und Abreisedaten mit Jahr bestätigen? Dann prüfe ich sofort die Verfügbarkeit 😊',
        pt: 'Pode me confirmar as datas exatas de chegada e saída, com o ano? Assim verifico a disponibilidade já 😊',
    }[i]),

    pedirPersonas: (i: Idioma) => ({
        es: 'Para confirmar que la unidad les sirva, ¿me cuentas cuántas personas son en total (adultos y niños)? 🙂',
        en: 'To confirm the unit suits you, could you tell me how many people are travelling in total (adults and children)? 🙂',
        de: 'Damit ich prüfen kann, ob die Unterkunft passt, sagen Sie mir bitte, wie viele Personen insgesamt reisen (Erwachsene und Kinder)? 🙂',
        pt: 'Para confirmar que a unidade serve, pode me dizer quantas pessoas são no total (adultos e crianças)? 🙂',
    }[i]),

    /** Falla técnica de verificación: NO es ausencia de disponibilidad y no se afirma nada. */
    noVerificable: (i: Idioma) => ({
        es: 'En este momento no pude verificar la disponibilidad ni el valor de esas fechas, así que prefiero no darte datos sin confirmar. El equipo de Arte Brisa lo revisará y te responderá directamente.',
        en: "Right now I couldn't verify availability or the price for those dates, so I'd rather not give you unconfirmed information. The Arte Brisa team will look into it and reply to you directly.",
        de: 'Im Moment konnte ich Verfügbarkeit und Preis für diese Daten nicht überprüfen und möchte Ihnen daher keine unbestätigten Angaben machen. Das Arte-Brisa-Team prüft das und antwortet Ihnen persönlich.',
        pt: 'Neste momento não consegui verificar a disponibilidade nem o valor dessas datas, então prefiro não lhe dar informações não confirmadas. A equipe da Arte Brisa vai analisar e responder diretamente.',
    }[i]),

    /** Derivación sin falla de verificación (unidad desconocida, grupo grande, etc.). */
    derivacion: (i: Idioma) => ({
        es: 'Te va a responder directamente alguien del equipo de Arte Brisa en breve 😊',
        en: 'Someone from the Arte Brisa team will reply to you directly shortly 😊',
        de: 'Jemand vom Arte-Brisa-Team wird Ihnen in Kürze persönlich antworten 😊',
        pt: 'Alguém da equipe da Arte Brisa vai responder diretamente em breve 😊',
    }[i]),

    noCabe: (i: Idioma, u: UnidadTxt, personas: number, cap: number) => ({
        es: `${u.name} admite hasta ${cap} personas y ustedes son ${personas}, así que no podemos ofrecerla para este grupo. Si quieres, dime otras fechas u otra unidad y la reviso 🙂`,
        en: `${u.name} sleeps up to ${cap} people and your group is ${personas}, so we can't offer it for this group. If you like, tell me other dates or another unit and I'll check 🙂`,
        de: `${u.name} bietet Platz für bis zu ${cap} Personen, Ihre Gruppe hat ${personas}; wir können sie daher für diese Gruppe nicht anbieten. Nennen Sie mir gern andere Daten oder eine andere Unterkunft, dann prüfe ich das 🙂`,
        pt: `${u.name} comporta até ${cap} pessoas e o seu grupo é de ${personas}, então não podemos oferecê-la para este grupo. Se quiser, diga-me outras datas ou outra unidade e eu verifico 🙂`,
    }[i]),

    sinDisponibilidad: (i: Idioma, ci: string, co: string) => {
        const r = rangoLoc(ci, co, i)
        return {
            es: `Lamentablemente no tenemos disponibilidad ${r}. Si tienes flexibilidad, dime otras fechas y las reviso 🙂`,
            en: `Unfortunately we have no availability ${r}. If you have some flexibility, tell me other dates and I'll check them 🙂`,
            de: `Leider haben wir ${r} keine Verfügbarkeit. Wenn Sie flexibel sind, nennen Sie mir andere Daten, dann prüfe ich sie 🙂`,
            pt: `Infelizmente não temos disponibilidade ${r}. Se tiver flexibilidade, diga-me outras datas e eu verifico 🙂`,
        }[i]
    },

    grupoSinUnidad: (i: Idioma, personas: number, ci: string, co: string) => {
        const r = rangoLoc(ci, co, i)
        return {
            es: `Para ${personas} personas no tenemos una unidad libre con capacidad suficiente ${r}. Si quieres, dime otras fechas y las reviso 🙂`,
            en: `For ${personas} guests we have no free unit with enough capacity ${r}. If you like, tell me other dates and I'll check them 🙂`,
            de: `Für ${personas} Personen haben wir ${r} keine freie Unterkunft mit ausreichender Kapazität. Nennen Sie mir gern andere Daten, dann prüfe ich sie 🙂`,
            pt: `Para ${personas} pessoas não temos uma unidade livre com capacidade suficiente ${r}. Se quiser, diga-me outras datas e eu verifico 🙂`,
        }[i]
    },

    cotizacion: (i: Idioma, u: UnidadTxt, ci: string, co: string, total: number) => {
        const n = nochesEntre(ci, co), r = rangoLoc(ci, co, i)
        return {
            es: `${u.name} está disponible ${r} (${nochesTxt(n, i)}). El valor total es ${CLP(total)} (impuestos incluidos). Para reservar necesito tu nombre completo 😊`,
            en: `${u.name} is available ${r} (${nochesTxt(n, i)}). The total price is ${CLP(total)} CLP (taxes included). To book it I need your full name 😊`,
            de: `${u.name} ist ${r} verfügbar (${nochesTxt(n, i)}). Der Gesamtpreis beträgt ${CLP(total)} CLP (inklusive Steuern). Für die Buchung benötige ich Ihren vollständigen Namen 😊`,
            pt: `${u.name} está disponível ${r} (${nochesTxt(n, i)}). O valor total é ${CLP(total)} CLP (impostos incluídos). Para reservar preciso do seu nome completo 😊`,
        }[i]
    },

    /** Disponible, pero las tarifas no se pudieron leer o no son válidas: se afirma la disponibilidad y NO se da ningún importe. */
    disponibleSinPrecio: (i: Idioma, u: UnidadTxt, ci: string, co: string) => {
        const r = rangoLoc(ci, co, i)
        return {
            es: `${u.name} está disponible ${r}. En este momento no pude calcular el valor exacto de esas fechas; el equipo de Arte Brisa te lo confirmará directamente.`,
            en: `${u.name} is available ${r}. Right now I couldn't calculate the exact price for those dates; the Arte Brisa team will confirm it to you directly.`,
            de: `${u.name} ist ${r} verfügbar. Im Moment konnte ich den genauen Preis für diese Daten nicht berechnen; das Arte-Brisa-Team bestätigt ihn Ihnen persönlich.`,
            pt: `${u.name} está disponível ${r}. Neste momento não consegui calcular o valor exato dessas datas; a equipe da Arte Brisa vai confirmá-lo diretamente.`,
        }[i]
    },

    noDisponible: (i: Idioma, u: UnidadTxt, ci: string, co: string) => {
        const r = rangoLoc(ci, co, i)
        return {
            es: `Lamentablemente ${u.name} no está disponible ${r}. Si quieres, dime otras fechas u otra unidad y te cuento qué tenemos libre 🙂`,
            en: `Unfortunately ${u.name} is not available ${r}. If you like, tell me other dates or another unit and I'll tell you what is free 🙂`,
            de: `Leider ist ${u.name} ${r} nicht verfügbar. Nennen Sie mir gern andere Daten oder eine andere Unterkunft, dann sage ich Ihnen, was frei ist 🙂`,
            pt: `Infelizmente ${u.name} não está disponível ${r}. Se quiser, diga-me outras datas ou outra unidade e eu conto o que temos livre 🙂`,
        }[i]
    },

    listado: (i: Idioma, ci: string, co: string, libres: Array<{ unit: UnidadTxt; total: number }>) => {
        const r = rangoLoc(ci, co, i)
        const lineas = libres.map(l => `- ${l.unit.name}${l.unit.capacity_total ? ` (${{ es: 'hasta', en: 'up to', de: 'bis zu', pt: 'até' }[i]} ${l.unit.capacity_total} ${{ es: 'personas', en: 'guests', de: 'Personen', pt: 'pessoas' }[i]})` : ''}: ${CLP(l.total)} CLP ${{ es: 'en total', en: 'total', de: 'insgesamt', pt: 'no total' }[i]}`).join('\n')
        const intro = { es: `Para ${r} tenemos disponible:`, en: `For ${r} we have available:`, de: `Für ${r} haben wir verfügbar:`, pt: `Para ${r} temos disponível:` }[i]
        const cierre = { es: '¿Cuál te acomoda más?', en: 'Which one suits you best?', de: 'Welche gefällt Ihnen am besten?', pt: 'Qual lhe agrada mais?' }[i]
        return `${intro}\n${lineas}\n\n${cierre}`
    },
}

// ── 3. Auditoría del texto del modelo ───────────────────────────────────────

export type ConsultaVerificada = {
    checkIn: string
    checkOut: string
    /** códigos de unidad verificadas como libres (y, si se conocía el grupo, con capacidad suficiente) */
    libres: Set<string>
    /** códigos verificados como NO ofrecibles para esas fechas / ese grupo */
    noLibres: Set<string>
}

export type UnidadCatalogo = { code: string; name: string; unit_type?: string; base_price?: number }

export type ContextoAuditoria = {
    unidades: UnidadCatalogo[]
    consultas: ConsultaVerificada[]
    /** importes calculados por el servidor para esta consulta (totales y promedio por noche) */
    importesVerificados: Iterable<number>
    /** tarifas base del catálogo: sólo valen como referencia «desde», nunca junto a fechas concretas */
    importesCatalogo?: Iterable<number>
}

export type ResultadoAuditoria = { ok: boolean; motivos: string[] }

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

const MESES: Record<string, number> = {
    enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
    january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
    jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
    januar: 1, februar: 2, marz: 3, mai: 5, juni: 6, juli: 7, oktober: 10, dezember: 12,
    janeiro: 1, fevereiro: 2, junho: 6, julho: 7, setembro: 9, outubro: 10, novembro: 11, dezembro: 12,
}
const MES_RE = Object.keys(MESES).sort((a, b) => b.length - a.length).join('|')
const SEP_RANGO = '(?:al|a|au|to|until|through|bis|ate|-|–|—)'

/** Pares mes-día (MM-DD) mencionados en un texto, en los cuatro idiomas y en formato ISO / d/m. */
export function fechasMencionadas(texto: string): Set<string> {
    const t = norm(texto)
    const out = new Set<string>()
    const add = (m: number, d: number) => { if (m >= 1 && m <= 12 && d >= 1 && d <= 31) out.add(`${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`) }
    for (const x of t.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) add(+x[2], +x[3])
    for (const x of t.matchAll(/\b(\d{1,2})[\/.](\d{1,2})(?:[\/.]\d{2,4})?\b/g)) if (+x[1] <= 31 && +x[2] <= 12) add(+x[2], +x[1])
    for (const x of t.matchAll(new RegExp(`\\b(\\d{1,2})(?:o|st|nd|rd|th|\\.)?\\s*${SEP_RANGO}\\s*(\\d{1,2})(?:o|st|nd|rd|th|\\.)?\\s*(?:de |of |del )?(${MES_RE})\\b`, 'g'))) { add(MESES[x[3]], +x[1]); add(MESES[x[3]], +x[2]) }
    for (const x of t.matchAll(new RegExp(`\\b(${MES_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:${SEP_RANGO}\\s*(\\d{1,2}))?\\b`, 'g'))) { add(MESES[x[1]], +x[2]); if (x[3]) add(MESES[x[1]], +x[3]) }
    for (const x of t.matchAll(new RegExp(`\\b(\\d{1,2})(?:o|st|nd|rd|th|\\.)?\\s*(?:de |of |del )?(${MES_RE})\\b`, 'g'))) add(MESES[x[2]], +x[1])
    return out
}

/** Importes (CLP/USD/EUR) escritos en el texto, como enteros. Sólo cuenta cifras con marca de moneda ($, CLP, pesos, USD…). */
export function importesEnTexto(texto: string): number[] {
    const out: number[] = []
    const num = (s: string) => Number(s.replace(/[.,\s]/g, ''))
    for (const x of texto.matchAll(/(?:US\$|\$|CLP|USD|EUR|€)\s*(\d{1,3}(?:[.,\s]\d{3})+|\d+)(?:[.,]\d{1,2}\b)?/gi)) out.push(num(x[1]))
    for (const x of texto.matchAll(/(\d{1,3}(?:[.,]\d{3})+|\d{4,})(?:[.,]\d{1,2})?\s*(?:CLP|pesos|USD|d[oó]lares|dollars|euros?)/gi)) out.push(num(x[1]))
    return out.filter(n => Number.isFinite(n) && n > 0)
}

const AVAIL = /\b(disponib\w*|disponiv\w*|libres?|livres?|availab\w*|vacan\w*|verfugbar\w*|frei|freie[nrsm]?|buchbar\w*|(?:is|are|still|now) free|free (?:for|on|from|between|during))\b/
const OCUPADA = /\b(ocupad\w*|occupied|booked|belegt|ausgebucht|agotad\w*|sold out|completo|llena|lleno|fully booked|bloquead\w*)\b/
const NEG_AVAIL = /\b(no|nao|not|nicht|kein\w*|sin|never|nunca|ni)\s+(?:\w+\s+){0,2}(disponib\w*|libres?|livres?|availab\w*|verfugbar\w*|frei\w*|vacan\w*)|\b(indisponiv\w*|indisponible\w*|unavailable|nicht verfugbar|no hay)\b/
const NEG_AVAIL_PT = /\b(nao)\s+(?:\w+\s+){0,2}(disponiv\w*)/
const LAMENTA = /\b(lament\w+|unfortunately|leider|infelizmente)\b/

type Polaridad = 'positiva' | 'negativa' | null

/** Polaridad de una oración que habla de disponibilidad (null si no habla de ella o es una pregunta). */
function polaridad(oracion: string): Polaridad {
    const s = norm(oracion)
    if (/\?\s*$/.test(s.trim()) || /^\s*¿/.test(s)) return null
    const habla = AVAIL.test(s) || OCUPADA.test(s)
    if (!habla) return null
    if (NEG_AVAIL.test(s) || NEG_AVAIL_PT.test(s) || OCUPADA.test(s) || (LAMENTA.test(s) && AVAIL.test(s))) return 'negativa'
    return 'positiva'
}

const GENERICOS = new Set(['tiny', 'house', 'tinyhouse', 'cabana', 'cabin', 'cabanas', 'departamento', 'apartamento', 'apartment', 'wohnung', 'apto', 'dpto', 'depto', 'casa', 'la', 'el', 'de', 'the'])

/** Códigos de unidad nombrados en un texto: por nombre completo, por código o por su rasgo distintivo («Margarita», «Departamento 3»). */
export function unidadesMencionadas(texto: string, unidades: UnidadCatalogo[]): Set<string> {
    const t = norm(texto)
    const out = new Set<string>()
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    for (const u of unidades) {
        const nombre = norm(u.name).replace(/\s+/g, ' ').trim()
        const code = norm(u.code)
        if (nombre && new RegExp(`\\b${esc(nombre)}\\b`).test(t)) { out.add(u.code); continue }
        if (code && new RegExp(`(^|[^a-z0-9])${esc(code)}([^a-z0-9]|$)`).test(t)) { out.add(u.code); continue }
        const rasgos = nombre.split(' ').filter(w => w && !GENERICOS.has(w))
        const distintivo = rasgos.filter(w => !/^\d+$/.test(w))
        if (distintivo.length > 0) {
            if (distintivo.some(w => w.length >= 4 && new RegExp(`\\b${esc(w)}\\b`).test(t))) out.add(u.code)
        } else {
            const n = rasgos.find(w => /^\d+$/.test(w))
            // «Departamento 3» / «Apartment 3» / «Wohnung 3»: sólo con el sinónimo del MISMO tipo de unidad (una «Tiny House 1» no es la «Cabaña 1»).
            const grupo = /departamento|apartamento|apartment|wohnung|apto|dpto|depto/.test(nombre) ? 'departamento|apartamento|apartment|wohnung|apto|dpto|depto'
                : /tiny/.test(nombre) ? 'tiny house|tinyhouse|tiny'
                : /cabana|cabin|cabanha/.test(nombre) ? 'cabana|cabanas|cabin|cabanha'
                : ''
            if (n && grupo && new RegExp(`\\b(${grupo})\\s*(n[°º.]?\\s*)?${n}\\b`).test(t)) out.add(u.code)
        }
    }
    return out
}

const RAZONAMIENTO = /\b(mentalmente|mentally|im kopf|revisando (?:el )?(?:calendario|bloque|bloqueo|mis notas)|let me (?:re-?check|double[- ]check) (?:the )?(?:calendar|block)|bloque de disponibilidad|availability block|disponibilidad actual|mi lectura|mi contexto|segun (?:el|mi) (?:bloque|calendario interno)|bloqueos? (?:del|de|desde|entre))\b/

/** ¿El texto expone razonamiento interno (lectura de bloques, «revisando mentalmente»…) ante el huésped? Red de seguridad léxica. */
export function exponeRazonamiento(texto: string): boolean {
    return RAZONAMIENTO.test(norm(texto))
}

// Oraciones y cláusulas contrastadas («X está ocupada, pero Y está disponible»): cada cláusula se evalúa por separado.
const oraciones = (texto: string) => texto
    .split(/(?<=[.!?])\s+|\n+|\s*;\s*|\s*,?\s+\b(?:pero|sin embargo|mas|but|however|aber|jedoch|sondern|por[eé]m|contudo)\b\s+/i)
    .map(s => s.trim()).filter(Boolean)

/**
 * Audita el texto redactado por el modelo contra los hechos verificados del turno. Motivos (códigos controlados):
 *  - importe_no_verificado: una cifra con moneda que el servidor no calculó (ni tarifa base «desde» sin fechas);
 *  - unidad_no_verificada: dice que una unidad está disponible sin que el servidor la haya verificado libre;
 *  - niega_unidad_libre: dice que una unidad verificada como libre está ocupada/no disponible;
 *  - fecha_no_verificada: una afirmación de disponibilidad cita fechas distintas de las consultadas;
 *  - afirmacion_sin_verificar: afirma o niega disponibilidad de una unidad o fechas concretas sin ninguna consulta del turno;
 *  - razonamiento_expuesto: muestra la lectura interna de bloques/calendario.
 */
export function auditarTextoComercial(texto: string, ctx: ContextoAuditoria): ResultadoAuditoria {
    const motivos = new Set<string>()
    const verificados = new Set(ctx.importesVerificados)
    const catalogo = new Set(ctx.importesCatalogo ?? ctx.unidades.map(u => Number(u.base_price)).filter(n => Number.isFinite(n) && n > 0))
    const libres = new Set<string>(), noLibres = new Set<string>()
    const fechasOk = new Set<string>()
    for (const c of ctx.consultas) {
        c.libres.forEach(x => libres.add(x)); c.noLibres.forEach(x => noLibres.add(x))
        fechasOk.add(c.checkIn.slice(5)); fechasOk.add(c.checkOut.slice(5))
    }
    const hayConsulta = ctx.consultas.length > 0

    if (exponeRazonamiento(texto)) motivos.add('razonamiento_expuesto')

    for (const o of oraciones(texto)) {
        const fechas = fechasMencionadas(o)
        for (const imp of importesEnTexto(o)) {
            if (verificados.has(imp)) continue
            if (fechas.size === 0 && catalogo.has(imp)) continue // tarifa base «desde» de referencia general, sin fechas
            motivos.add('importe_no_verificado')
        }
        const pol = polaridad(o)
        if (!pol) continue
        const nombradas = unidadesMencionadas(o, ctx.unidades)
        if (!hayConsulta) {
            if (nombradas.size > 0 || fechas.size > 0) motivos.add('afirmacion_sin_verificar')
            continue
        }
        for (const code of nombradas) {
            if (pol === 'positiva' && !libres.has(code)) motivos.add('unidad_no_verificada')
            if (pol === 'negativa' && libres.has(code)) motivos.add('niega_unidad_libre')
        }
        if (pol === 'positiva') for (const f of fechas) if (!fechasOk.has(f)) motivos.add('fecha_no_verificada')
    }
    return { ok: motivos.size === 0, motivos: [...motivos] }
}

/** Nota para el único reintento correctivo del modelo (camino excepcional: el camino normal no agrega llamadas). */
export const NOTA_VERIFICACION_OBLIGATORIA =
    'IMPORTANTE: tu respuesta anterior afirmaba o negaba disponibilidad, ocupación, capacidad o un precio para fechas concretas SIN haber ejecutado la verificación del servidor, ' +
    'o dejaba ver tu razonamiento interno. Corrígelo ahora, en el idioma del huésped y sin mencionar este aviso: ' +
    '(a) si ya conoces la unidad y las fechas exactas, responde ÚNICAMENTE con el marcador que corresponda (##VERIFICAR_DISPONIBILIDAD##, ##COTIZAR## o ##LISTAR_PRECIOS##, con "personas" o "adultos" y "ninos" si ya los sabes); ' +
    '(b) si falta algún dato (fechas con año, o cuántas personas son), pregunta SOLO por lo que falta y no afirmes nada sobre disponibilidad, ocupación ni precios; ' +
    '(c) nunca expliques cómo leíste el calendario ni menciones bloques o bloqueos.'
