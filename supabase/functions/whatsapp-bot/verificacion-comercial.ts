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

/** Entero 1..99 (o `min`..99) sólo si el dato ES un entero: «2.5», «-1», «cuatro», NaN, 100 → null. */
function enteroPequeno(v: unknown, min: number): number | null {
    const n = typeof v === 'string' && /^\d{1,2}$/.test(v.trim()) ? Number(v) : v
    return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= 99 ? n : null
}

/**
 * 'ok' = total confiable (total explícito o desglose COMPLETO de adultos y niños); 'falta' = el modelo no informó ninguna cantidad (se
 * pregunta); 'parcial' = sólo informó adultos o sólo niños, sin total explícito: el dato omitido NO se supone cero (el total es
 * desconocido y se pregunta); 'inconsistente' = hay cantidades pero son inválidas (negativas, fraccionarias, no numéricas), contradictorias
 * (adultos + niños ≠ personas, más adultos que el total) o imposibles (niños sin adulto): se pide SÓLO la aclaración del total, nunca se
 * adivina ni se corrige en silencio.
 */
export type Personas = { total: number | null; estado: 'ok' | 'falta' | 'parcial' | 'inconsistente' }

/**
 * Total de personas que ocupan plaza. El modelo puede informar `personas` (total) y/o `adultos` + `ninos` (niños que ocupan plaza, es decir
 * mayores de 2 años según la instrucción 6b). Si informa el desglose COMPLETO, el total lo calcula el servidor (adultos + niños) y un
 * `personas` que no coincida se considera inconsistente. Un desglose PARCIAL sin total explícito deja el total desconocido ('parcial').
 */
export function totalPersonas(d: { personas?: unknown; adultos?: unknown; ninos?: unknown }): Personas {
    const definido = (v: unknown) => v !== undefined && v !== null
    const hayPersonas = definido(d.personas), hayAdultos = definido(d.adultos), hayNinos = definido(d.ninos)
    if (!hayPersonas && !hayAdultos && !hayNinos) return { total: null, estado: 'falta' }
    const personas = enteroPequeno(d.personas, 1)
    const adultos = enteroPequeno(d.adultos, 0)
    const ninos = enteroPequeno(d.ninos, 0)
    const malo = (hayPersonas && personas === null) || (hayAdultos && adultos === null) || (hayNinos && ninos === null)
    if (malo) return { total: null, estado: 'inconsistente' }
    if (hayAdultos && hayNinos) {
        // desglose COMPLETO: el total lo calcula el servidor
        const a = adultos as number, n = ninos as number, suma = a + n
        if (suma < 1 || suma > 99 || a < 1) return { total: null, estado: 'inconsistente' } // sin adultos no hay quien reserve
        if (personas !== null && personas !== suma) return { total: null, estado: 'inconsistente' }
        return { total: suma, estado: 'ok' }
    }
    if (hayAdultos || hayNinos) {
        // desglose PARCIAL: el campo omitido no es cero, es desconocido
        if (personas !== null) {
            // con total explícito sólo se comprueba la coherencia de lo informado; el total es el explícito
            if (hayAdultos && ((adultos as number) < 1 || (adultos as number) > personas)) return { total: null, estado: 'inconsistente' }
            if (hayNinos && (ninos as number) >= personas) return { total: null, estado: 'inconsistente' } // no quedaría ningún adulto
            return { total: personas, estado: 'ok' }
        }
        if (hayAdultos && (adultos as number) < 1) return { total: null, estado: 'inconsistente' }
        return { total: null, estado: 'parcial' }
    }
    return { total: personas, estado: 'ok' }
}

/** Un precio es utilizable sólo si es un número finito y positivo. */
export const precioValido = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0

// ── 2. Plantillas determinísticas (4 idiomas) ───────────────────────────────

export type UnidadTxt = { name: string; unit_type?: string; capacity_total?: number }

const CLP = (n: number) => '$' + String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
const nochesTxt = (n: number, i: Idioma) => `${n} ${{ es: ['noche', 'noches'], en: ['night', 'nights'], de: ['Nacht', 'Nächte'], pt: ['noite', 'noites'] }[i][n === 1 ? 0 : 1]}`
const nochesEntre = (a: string, b: string) => Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86400000)

/** « (hasta N personas)» sólo si la capacidad es un entero válido. */
const capacidadTxt = (u: UnidadTxt, i: Idioma) => Number.isInteger(u.capacity_total) && (u.capacity_total as number) > 0
    ? ` (${{ es: 'hasta', en: 'up to', de: 'bis zu', pt: 'até' }[i]} ${u.capacity_total} ${{ es: 'personas', en: 'guests', de: 'Personen', pt: 'pessoas' }[i]})`
    : ''
/** Promedio por noche DERIVADO del total verificado (nunca informado por el modelo). Con una sola noche coincide con el total y se omite. */
export const promedioNoche = (total: number, noches: number) => noches > 0 ? Math.round(total / noches) : total
const promedioTxt = (total: number, n: number, i: Idioma) => n > 1
    ? ({ es: `, un promedio de ${CLP(promedioNoche(total, n))} por noche`, en: `, an average of ${CLP(promedioNoche(total, n))} CLP per night`, de: `, durchschnittlich ${CLP(promedioNoche(total, n))} CLP pro Nacht`, pt: `, em média ${CLP(promedioNoche(total, n))} CLP por noite` }[i])
    : ''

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

    /** Cantidades de huéspedes contradictorias o inválidas: se pide SÓLO el total, sin suponer ninguna. */
    aclararPersonas: (i: Idioma) => ({
        es: 'Para estar seguro de la capacidad, ¿me confirmas cuántas personas viajan en total, contando adultos y niños? 🙂',
        en: 'To be sure about capacity, could you confirm how many people are travelling in total, counting adults and children? 🙂',
        de: 'Um die Kapazität sicher zu prüfen: Wie viele Personen reisen insgesamt, Erwachsene und Kinder zusammengezählt? 🙂',
        pt: 'Para ter certeza da capacidade, pode confirmar quantas pessoas viajam no total, contando adultos e crianças? 🙂',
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

    /**
     * Cotización verificada. Con el grupo conocido (y ya comprobado contra la capacidad) se pide el nombre para reservar; SIN grupo no se
     * afirma que la unidad les sirva ni se avanza a la reserva: se pregunta primero cuántas personas son.
     */
    cotizacion: (i: Idioma, u: UnidadTxt, ci: string, co: string, total: number, grupoConocido = true, nombre?: string) => {
        const n = nochesEntre(ci, co), r = rangoLoc(ci, co, i)
        const cierre = !grupoConocido ? T.pedirPersonas(i) : nombre ? {
            es: `¿Quieres que te prepare la propuesta de reserva a nombre de ${nombre}? 😊`,
            en: `Would you like me to prepare the booking proposal in the name of ${nombre}? 😊`,
            de: `Soll ich den Reservierungsvorschlag auf den Namen ${nombre} vorbereiten? 😊`,
            pt: `Quer que eu prepare a proposta de reserva em nome de ${nombre}? 😊`,
        }[i] : {
            es: 'Para reservar necesito tu nombre completo 😊',
            en: 'To book it I need your full name 😊',
            de: 'Für die Buchung benötige ich Ihren vollständigen Namen 😊',
            pt: 'Para reservar preciso do seu nome completo 😊',
        }[i]
        const cap = capacidadTxt(u, i), prom = promedioTxt(total, n, i)
        return {
            es: `${u.name}${cap} está disponible ${r} (${nochesTxt(n, i)}). El valor total es ${CLP(total)} (impuestos incluidos)${prom}. ${cierre}`,
            en: `${u.name}${cap} is available ${r} (${nochesTxt(n, i)}). The total price is ${CLP(total)} CLP (taxes included)${prom}. ${cierre}`,
            de: `${u.name}${cap} ist ${r} verfügbar (${nochesTxt(n, i)}). Der Gesamtpreis beträgt ${CLP(total)} CLP (inklusive Steuern)${prom}. ${cierre}`,
            pt: `${u.name}${cap} está disponível ${r} (${nochesTxt(n, i)}). O valor total é ${CLP(total)} CLP (impostos incluídos)${prom}. ${cierre}`,
        }[i]
    },

    /** Unidad libre y grupo conocido (la capacidad ya se comprobó): disponibilidad verificada, sin precio calculado; se ofrece cotizar. */
    libreConGrupo: (i: Idioma, u: UnidadTxt, ci: string, co: string, personas: number) => {
        const n = nochesEntre(ci, co), r = rangoLoc(ci, co, i), cap = capacidadTxt(u, i)
        return {
            es: `${u.name}${cap} está disponible ${r} (${nochesTxt(n, i)}) para ${personas} ${personas === 1 ? 'persona' : 'personas'}. ¿Quieres que te cotice el valor total de la estadía? 😊`,
            en: `${u.name}${cap} is available ${r} (${nochesTxt(n, i)}) for ${personas} ${personas === 1 ? 'guest' : 'guests'}. Would you like me to quote the total price of the stay? 😊`,
            de: `${u.name}${cap} ist ${r} verfügbar (${nochesTxt(n, i)}) für ${personas} ${personas === 1 ? 'Person' : 'Personen'}. Soll ich Ihnen den Gesamtpreis des Aufenthalts nennen? 😊`,
            pt: `${u.name}${cap} está disponível ${r} (${nochesTxt(n, i)}) para ${personas} ${personas === 1 ? 'pessoa' : 'pessoas'}. Quer que eu cote o valor total da estadia? 😊`,
        }[i]
    },

    /** Unidad libre en las fechas consultadas, sin total de personas: no se afirma que sirva para el grupo; se pregunta cuántos son. */
    libreSinGrupo: (i: Idioma, u: UnidadTxt, ci: string, co: string) => {
        const r = rangoLoc(ci, co, i)
        return {
            es: `${u.name} está disponible ${r}. ${T.pedirPersonas(i)}`,
            en: `${u.name} is available ${r}. ${T.pedirPersonas(i)}`,
            de: `${u.name} ist ${r} verfügbar. ${T.pedirPersonas(i)}`,
            pt: `${u.name} está disponível ${r}. ${T.pedirPersonas(i)}`,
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

    listado: (i: Idioma, ci: string, co: string, libres: Array<{ unit: UnidadTxt; total: number }>, sinGrupo = false, sinPrecio: UnidadTxt[] = []) => {
        const r = rangoLoc(ci, co, i), n = nochesEntre(ci, co)
        // Cada línea sale de UNA sola unidad verificada: nombre, capacidad, total y promedio por noche derivados de ese mismo total.
        const lineas = libres.map(l => `- ${l.unit.name}${capacidadTxt(l.unit, i)}: ${CLP(l.total)} CLP ${{ es: 'en total', en: 'total', de: 'insgesamt', pt: 'no total' }[i]}${promedioTxt(l.total, n, i)}`).join('\n')
        const sinPrecioTxt = sinPrecio.length === 0 ? '' : '\n\n' + {
            es: `También tenemos libre ${sinPrecio.map(u => u.name).join(', ')}, pero no pude calcular su valor en este momento; el equipo de Arte Brisa te lo confirmará directamente.`,
            en: `${sinPrecio.map(u => u.name).join(', ')} ${sinPrecio.length === 1 ? 'is' : 'are'} also free, but I couldn't calculate the price right now; the Arte Brisa team will confirm it to you directly.`,
            de: `Frei ist außerdem: ${sinPrecio.map(u => u.name).join(', ')}; den Preis konnte ich im Moment nicht berechnen, das Arte-Brisa-Team bestätigt ihn Ihnen persönlich.`,
            pt: `Também temos livre: ${sinPrecio.map(u => u.name).join(', ')}, mas não consegui calcular o valor neste momento; a equipe da Arte Brisa vai confirmá-lo diretamente.`,
        }[i]
        // `r` ya trae su preposición («del 6 al 8…», «from … to …», «vom … bis …», «de … a …»): sin «Para/For/Für» delante.
        const R = r.charAt(0).toUpperCase() + r.slice(1)
        const intro = { es: `${R} (${nochesTxt(n, i)}) tenemos disponible:`, en: `${R} (${nochesTxt(n, i)}) we have available:`, de: `${R} (${nochesTxt(n, i)}) haben wir verfügbar:`, pt: `${R} (${nochesTxt(n, i)}) temos disponível:` }[i]
        const cierre = sinGrupo ? T.pedirPersonas(i) : { es: '¿Cuál te acomoda más?', en: 'Which one suits you best?', de: 'Welche gefällt Ihnen am besten?', pt: 'Qual lhe agrada mais?' }[i]
        return `${intro}\n${lineas}${sinPrecioTxt}\n\n${cierre}`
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

/** Palabras-número (es/en/de/pt) que, junto a un multiplicador («cincuenta mil», «fifty thousand», «fünfzigtausend»), expresan un importe. */
const NUM_PALABRA = 'un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|veinte|veinti[a-z]+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento|doscientos?|trescientos?|cuatrocientos?|quinientos?|seiscientos?|setecientos?|ochocientos?|novecientos?|' +
    'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|' +
    'ein|eine|zwei|drei|vier|funf|sechs|sieben|acht|neun|zehn|zwolf|zwanzig|dreissig|vierzig|funfzig|sechzig|siebzig|achtzig|neunzig|hundert|' +
    'um|uma|dois|duas|quatro|sete|oito|nove|dez|onze|doze|quinze|vinte|trinta|quarenta|cinquenta|sessenta|oitenta|cem|cento|duzentos?|trezentos?|quatrocentos?|quinhentos?|seiscentos?|setecentos?|oitocentos?|novecentos?'
const MULT = 'mil|thousand|tausend|million|millones|millon|milhao|milhoes|mille'

/**
 * Importes (CLP/USD/EUR) escritos en el texto, como enteros: «$50.000», «50.000 pesos», «50 mil», «50k», «50 lucas», «50 thousand».
 * Los importes escritos con palabras («cincuenta mil») NO se convierten: los detecta `importeEnPalabras` y siempre se tratan como no verificados.
 */
export function importesEnTexto(texto: string): number[] {
    const out: number[] = []
    const num = (s: string) => Number(s.replace(/[.,\s]/g, ''))
    const t = norm(texto)
    for (const x of texto.matchAll(/(?:US\$|\$|CLP|USD|EUR|€)\s*(\d{1,3}(?:[.,\s]\d{3})+|\d+)(?:[.,]\d{1,2}\b)?/gi)) out.push(num(x[1]))
    for (const x of texto.matchAll(/(\d{1,3}(?:[.,]\d{3})+|\d{4,})(?:[.,]\d{1,2})?\s*(?:CLP|pesos|USD|d[oó]lares|dollars|euros?)/gi)) out.push(num(x[1]))
    // «50 mil», «50k», «50 lucas», «1,5 millones», «50 thousand»: la cifra sin moneda es ambigua, así que se trata como importe
    for (const x of t.matchAll(/\b(\d{1,3}(?:[.,]\d+)?)\s*(k|lucas?|luca|mil|thousand|tausend|mille|millones|million|millon|milhao|milhoes)\b/g)) {
        const base = Number(x[1].replace(',', '.'))
        const f = /^(k|lucas?|luca|mil|thousand|tausend|mille)$/.test(x[2]) ? 1000 : 1_000_000
        if (Number.isFinite(base)) out.push(Math.round(base * f))
    }
    return out.filter(n => Number.isFinite(n) && n > 0)
}

/** ¿Hay un importe escrito con palabras («cincuenta mil pesos», «fifty thousand», «fünfzigtausend»)? Nunca coincide con un importe verificado. */
export function importeEnPalabras(texto: string): boolean {
    const t = norm(texto)
    if (new RegExp(`\\b(?:${NUM_PALABRA})\\s+(?:y\\s+[a-z]+\\s+)?(?:${MULT})\\b`).test(t)) return true
    return /\b[a-z]+tausend\b/.test(t) // alemán compuesto: «fünfzigtausend»
}

const AVAIL = /\b(disponib\w*|disponiv\w*|libres?|livres?|availab\w*|vacan\w*|verfugbar\w*|frei|freie[nrsm]?|buchbar\w*|(?:is|are|still|now) free|free (?:for|on|from|between|during))\b/
const OCUPADA = /\b(ocupad\w*|occupied|booked|belegt|ausgebucht|agotad\w*|sold out|completo|llena|lleno|fully booked|bloquead\w*)\b/
const NEG_AVAIL = /\b(no|nao|not|nicht|kein\w*|sin|never|nunca|ni)\s+(?:\w+\s+){0,2}(disponib\w*|libres?|livres?|availab\w*|verfugbar\w*|frei\w*|vacan\w*)|\b(indisponiv\w*|indisponible\w*|unavailable|nicht verfugbar|no hay)\b/
const NEG_AVAIL_PT = /\b(nao)\s+(?:\w+\s+){0,2}(disponiv\w*)/
const LAMENTA = /\b(lament\w+|unfortunately|leider|infelizmente)\b/

// Afirmaciones INDIRECTAS (sin decir «disponible»): «puedes quedarte esas noches», «hay espacio», «we can host you», «es passt», «pode ficar».
// Texto ya normalizado (sin tildes, minúsculas). Es una red léxica de apoyo: la defensa principal son los datos verificados y las plantillas.
const INDIRECTA_POS = new RegExp('\\b(?:' + [
    'puedes quedarte', 'pueden quedarse', 'te puedes quedar', 'se pueden quedar', 'pueden alojarse', 'puedes alojarte', 'te esperamos esas', 'los esperamos esas',
    'hay (?:lugar|espacio|cupo|pieza|habitacion)', 'tenemos (?:lugar|espacio|cupo)', 'queda(?:n)? libres?', 'te la (?:dejo|reservo|guardo)', 'te lo (?:dejo|reservo|guardo)',
    'esas (?:noches|fechas) (?:estan|sirven|funcionan|quedan|calzan)', 'esas fechas si', 'sin problema (?:para|con) esas', 'no hay problema (?:para|con) esas', 'si se puede', 'se puede reservar',
    'you (?:can|could) (?:[a-z]+ ){0,2}stay', 'you can book', 'we can host', 'we can accommodate', 'we have (?:room|space|a (?:cabin|unit))', 'there(?: is|\'s) (?:room|space)', 'room (?:is )?available', 'is open', 'are open',
    'those (?:dates|nights) (?:work|are fine|are ok|are open)', 'that works', 'it works', 'all set for those',
    'sie konnen (?:[a-z]+ ){0,3}(?:bleiben|ubernachten|buchen)', 'konnen sie (?:[a-z]+ ){0,3}(?:bleiben|ubernachten|buchen)', 'wir haben (?:noch )?(?:platz|zimmer)', 'es ist (?:noch )?platz', 'es passt', 'passt fur', 'das klappt', 'es klappt', 'in ordnung fur diese',
    '(?:voce )?pode (?:[a-z]+ ){0,2}ficar', 'podem (?:[a-z]+ ){0,2}ficar', 'pode se hospedar', 'podem se hospedar', 'temos (?:lugar|vaga|espaco)', 'tem vaga', 'ha vaga', 'essas (?:datas|noites) (?:estao|servem|funcionam)', 'da certo', 'esta tudo certo para essas',
].join('|') + ')\\b')
const INDIRECTA_NEG = new RegExp('\\b(?:' + [
    'no (?:hay|tenemos|queda|quedan) (?:lugar|espacio|cupo|nada|ninguna|ningun)', 'sin (?:cupo|lugar|espacio)', 'esta(?:mos)? (?:todo )?lleno', 'estamos completos', 'no puedes quedarte', 'no pueden quedarse', 'no se puede',
    'no room', 'no space', 'we(?: are|\'re) (?:full|booked)', 'nothing (?:is )?(?:available|free|left)', 'you can(?:\'t| not) stay', 'cannot host', 'can(?:\'t| not) accommodate', 'does(?:n\'t| not) work', 'those (?:dates|nights) (?:don\'t|do not) work',
    'keinen platz', 'kein platz', 'wir sind voll', 'nichts (?:mehr )?frei', 'es passt nicht', 'das klappt nicht', 'konnen sie nicht bleiben', 'konnen nicht bleiben',
    'nao (?:ha|temos|tem) (?:vaga|lugar|espaco)', 'sem vaga', 'lotad[oa]s?', 'nao pode ficar', 'nao podem ficar', 'nao da certo', 'nao serve para essas',
].join('|') + ')\\b')
// Referencias a un resultado «anterior» («como te dije», «as I mentioned», «wie gesagt», «como disse»): reafirman sin verificar en este turno.
const REF_PREVIA = new RegExp('\\b(?:' + [
    'como te (?:dije|comente|mencione|indique|confirme)', 'como (?:ya )?(?:te )?(?:dijimos|mencionamos|vimos)', 'segun (?:lo que )?(?:te )?(?:dije|comente|vimos)', 'tal como (?:te )?(?:dije|comente)', 'lo (?:que )?(?:te )?(?:dije|comente) antes', 'como (?:antes|arriba|anteriormente)',
    'as (?:i|we) (?:said|mentioned|told you|confirmed)', 'as (?:stated|mentioned|confirmed) (?:before|earlier|above)', 'like i (?:said|mentioned)', 'as before', 'still (?:the case|true)',
    'wie (?:gesagt|erwahnt|besprochen|bestatigt)', 'wie bereits (?:gesagt|erwahnt|bestatigt)', 'wie vorhin',
    'como (?:eu )?(?:disse|mencionei|falei|confirmei)', 'conforme (?:disse|mencionei|combinado)', 'como antes',
].join('|') + ')\\b')
// Deícticos que remiten a «esas fechas/noches» sin nombrarlas: una afirmación sobre ellas se refiere a una estadía concreta.
const DEICTICO_ESTADIA = new RegExp('\\b(?:' + [
    'esas (?:noches|fechas)', 'ese (?:periodo|rango|fin de semana)', 'estas (?:noches|fechas)', 'esos dias', 'las fechas (?:que|indicad)', 'tus fechas', 'sus fechas',
    'those (?:nights|dates)', 'these (?:nights|dates)', 'that (?:period|weekend)', 'your dates', 'those days',
    'diese (?:nachte|daten|tage)', 'dieser zeitraum', 'ihre daten', 'ihren reisedaten', 'in dieser zeit',
    'essas (?:noites|datas)', 'esse periodo', 'essas diarias', 'suas datas', 'as suas datas',
].join('|') + ')\\b')
// «Sí, …» con tilde («Si me dices…» es condicional y no cuenta); se evalúa sobre el texto original en minúsculas, antes de quitar tildes.
const APERTURA_AFIRMA = /^\s*(?:sí|claro|por supuesto|desde luego|yes|sure|of course|absolutely|ja|klar|natürlich|sim|com certeza)(?![a-záéíóúñ])/

// Predicado de ESTADO sobre una disponibilidad («está disponible», «is free», «ist verfügbar», «hay disponibilidad», «tenemos disponibilidad»): afirma
// (o niega, si lleva «no») un hecho concreto aunque no nombre unidad ni fechas. «Te confirmo disponibilidad» (promesa de verificar) NO lo es.
const ESTADO_DISP = new RegExp('\\b(?:' + [
    '(?:esta|estan|estara|estaran|sigue|siguen|queda|quedan|continua|continuan) (?:[a-z]+ )?(?:libres?|disponibles?)',
    '(?:is|are|remains?|still|now) (?:[a-z]+ )?(?:available|free)',
    '(?:ist|sind|bleibt|bleiben) (?:[a-z]+ )?(?:frei|verfugbar|buchbar)',
    '(?:esta|estao|continua|continuam) (?:[a-z]+ )?(?:livres?|disponiveis|disponivel)',
    '(?:hay|tenemos|tiene|hemos|queda|quedan) (?:[a-z]+ )?(?:disponibilidad|cupo|cupos)',
    '(?:we have|there is|there are|there(?:\'s)?) (?:[a-z]+ )?(?:availability|vacancy|vacancies)',
    '(?:gibt es|haben wir|wir haben) (?:[a-z]+ )?(?:verfugbarkeit|freie[ns]? zimmer)',
    '(?:temos|tem|ha) (?:[a-z]+ )?(?:disponibilidade|vagas?)',
].join('|') + ')\\b')

type Polaridad = 'positiva' | 'negativa' | null

/** Polaridad de una oración que habla de disponibilidad (null si no habla de ella o es una pregunta). */
function polaridad(oracion: string): Polaridad {
    const s = norm(oracion)
    if (/\?\s*$/.test(s.trim()) || /^\s*¿/.test(s)) return null
    const indirectaNeg = INDIRECTA_NEG.test(s)
    const indirectaPos = INDIRECTA_POS.test(s)
    const habla = AVAIL.test(s) || OCUPADA.test(s) || indirectaNeg || indirectaPos
    if (!habla) return null
    if (indirectaNeg || NEG_AVAIL.test(s) || NEG_AVAIL_PT.test(s) || OCUPADA.test(s) || (LAMENTA.test(s) && (AVAIL.test(s) || indirectaPos))) return 'negativa'
    return 'positiva'
}

/** ¿La oración se refiere a una estadía concreta sin nombrar unidad ni fechas (deíctico, «como te dije…», «Sí, …»)? */
function remiteAEstadiaConcreta(oracion: string): boolean {
    const s = norm(oracion)
    return DEICTICO_ESTADIA.test(s) || REF_PREVIA.test(s) || APERTURA_AFIRMA.test(oracion.toLowerCase())
}

// Períodos citados sin día concreto («en enero», «todo el mes», «that weekend»): una afirmación de disponibilidad sobre ellos NO puede salir de una
// lectura del contexto. Sólo nombres de mes completos (≥ 4 letras: «may», «mar»… quedan fuera por ambiguos con palabras comunes).
const MES_COMPLETO = new RegExp('\\b(' + Object.keys(MESES).filter(k => k.length >= 4).join('|') + ')\\b')
const PERIODO_AMPLIO = new RegExp('\\b(?:' + [
    'todo el mes', 'el mes (?:completo|entero)', 'todo (?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)', 'toda la (?:semana|temporada)', 'esa semana', 'fines? de semana',
    'whole month', 'entire month', 'all month', 'all (?:of )?(?:january|february|march|april|may|june|july|august|september|october|november|december)', 'that week', 'this week', 'weekends?', 'whole season',
    'ganzen monat', 'ganze woche', 'diese woche', 'wochenende', 'ganze saison',
    'todo o mes', 'mes inteiro', 'toda a semana', 'essa semana', 'fins? de semana', 'toda a temporada',
].join('|') + ')\\b')

/** Meses (1–12) nombrados en el texto, aunque no traigan día. */
function mesesNombrados(texto: string): Set<number> {
    const out = new Set<number>()
    for (const x of norm(texto).matchAll(new RegExp(MES_COMPLETO.source, 'g'))) out.add(MESES[x[1]])
    return out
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

const NUM_CHICO: Record<string, number> = {
    un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12,
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
    ein: 1, eine: 1, zwei: 2, drei: 3, vier: 4, funf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9, zehn: 10, elf: 11, zwolf: 12,
    um: 1, uma: 1, dois: 2, duas: 2, quatro: 4, sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12,
}
const NOMBRE_NOCHES = '(?:noches?|nights?|nachte?|noites?)'
const NOMBRE_PERSONAS = '(?:personas?|huespedes|adultos?|ninos?|people|persons?|guests?|adults?|children|kids|personen|gaste|erwachsene[n]?|kinder|pessoas?|hospedes|criancas?)'

/** Cantidades «N noches» / «N personas» (cifras o palabras 1–12) escritas en un texto, en los cuatro idiomas. */
export function cantidadesEnTexto(texto: string): { noches: number[]; personas: number[] } {
    const t = norm(texto)
    const num = (w: string) => /^\d+$/.test(w) ? Number(w) : NUM_CHICO[w]
    const out = { noches: [] as number[], personas: [] as number[] }
    const pal = Object.keys(NUM_CHICO).join('|')
    for (const x of t.matchAll(new RegExp(`\\b(\\d{1,2}|${pal})\\s+(?:${NOMBRE_NOCHES}|(${NOMBRE_PERSONAS}))\\b`, 'g'))) {
        const n = num(x[1])
        if (n === undefined) continue
        if (x[2]) out.personas.push(n); else out.noches.push(n)
    }
    // «hasta 6 personas», «up to 6 guests», «für 4 Personen», «para 4 pessoas»: la forma con preposición ya cae en el patrón anterior.
    return out
}

export type ContextoAuditoria = {
    unidades: UnidadCatalogo[]
    consultas: ConsultaVerificada[]
    /** importes calculados por el servidor para esta consulta (totales y promedio por noche) */
    importesVerificados: Iterable<number>
    /** tarifas base del catálogo: sólo valen como referencia «desde», nunca junto a fechas concretas */
    importesCatalogo?: Iterable<number>
    /**
     * Cantidades verificadas del turno. Si se informa, el texto no puede decir «N noches» distinto de las noches consultadas ni «N personas»
     * distinto del grupo declarado o de la capacidad de la unidad nombrada.
     */
    cantidades?: { noches: number[]; personas: number[]; capacidadPorUnidad?: Record<string, number> }
}

export type ResultadoAuditoria = { ok: boolean; motivos: string[] }

/**
 * Audita el texto redactado por el modelo contra los hechos verificados del turno. Motivos (códigos controlados):
 *  - importe_no_verificado: una cifra con moneda, «50 mil», «50k» o un importe escrito con palabras que el servidor no calculó (ni tarifa base «desde» sin fechas);
 *  - unidad_no_verificada: dice que una unidad está disponible sin que el servidor la haya verificado libre;
 *  - niega_unidad_libre: dice que una unidad verificada como libre está ocupada/no disponible;
 *  - fecha_no_verificada: una afirmación de disponibilidad cita fechas distintas de las consultadas;
 *  - cantidad_no_verificada: «N noches» o «N personas» que no coinciden con lo verificado;
 *  - afirmacion_sin_verificar: afirma o niega disponibilidad (directa o indirectamente, o remitiéndose a un resultado anterior) sin ninguna consulta del turno;
 *  - razonamiento_expuesto: muestra la lectura interna de bloques/calendario.
 */
export function auditarTextoComercial(texto: string, ctx: ContextoAuditoria): ResultadoAuditoria {
    const motivos = new Set<string>()
    const verificados = new Set(ctx.importesVerificados)
    const catalogo = new Set(ctx.importesCatalogo ?? ctx.unidades.map(u => Number(u.base_price)).filter(n => Number.isFinite(n) && n > 0))
    const libres = new Set<string>(), noLibres = new Set<string>()
    const fechasOk = new Set<string>()
    const mesesOk = new Set<number>()
    for (const c of ctx.consultas) {
        c.libres.forEach(x => libres.add(x)); c.noLibres.forEach(x => noLibres.add(x))
        fechasOk.add(c.checkIn.slice(5)); fechasOk.add(c.checkOut.slice(5))
        mesesOk.add(+c.checkIn.slice(5, 7)); mesesOk.add(+c.checkOut.slice(5, 7))
    }
    const hayConsulta = ctx.consultas.length > 0

    if (exponeRazonamiento(texto)) motivos.add('razonamiento_expuesto')

    for (const o of oraciones(texto)) {
        const fechas = fechasMencionadas(o)
        const enPalabras = importeEnPalabras(o)
        if (enPalabras) motivos.add('importe_no_verificado')
        for (const imp of importesEnTexto(o)) {
            if (verificados.has(imp)) continue
            if (fechas.size === 0 && catalogo.has(imp)) continue // tarifa base «desde» de referencia general, sin fechas
            motivos.add('importe_no_verificado')
        }
        const nombradas = unidadesMencionadas(o, ctx.unidades)

        if (ctx.cantidades) {
            const q = cantidadesEnTexto(o)
            if (q.noches.some(n => !ctx.cantidades!.noches.includes(n))) motivos.add('cantidad_no_verificada')
            const permitidas = new Set(ctx.cantidades.personas)
            for (const code of nombradas) { const c = ctx.cantidades.capacidadPorUnidad?.[code]; if (c !== undefined) permitidas.add(c) }
            if (q.personas.some(n => !permitidas.has(n))) motivos.add('cantidad_no_verificada')
        }

        const pol = polaridad(o)
        if (!pol) continue
        if (!hayConsulta) {
            // Sin consulta del turno, cualquier afirmación sobre una estadía concreta es no verificada: la nombra por unidad o fechas, la
            // refiere con un deíctico («esas noches»), reafirma un resultado anterior («como te dije») o responde «Sí, …».
            if (nombradas.size > 0 || fechas.size > 0 || ESTADO_DISP.test(norm(o)) || remiteAEstadiaConcreta(o) || mesesNombrados(o).size > 0 || PERIODO_AMPLIO.test(norm(o))) motivos.add('afirmacion_sin_verificar')
            continue
        }
        for (const code of nombradas) {
            if (pol === 'positiva' && !libres.has(code)) motivos.add('unidad_no_verificada')
            if (pol === 'negativa' && libres.has(code)) motivos.add('niega_unidad_libre')
        }
        // Afirmación genérica (sin nombrar unidad): debe coincidir con el resultado verificado del turno.
        if (nombradas.size === 0) {
            if (pol === 'positiva' && libres.size === 0) motivos.add('unidad_no_verificada')
            if (pol === 'negativa' && libres.size > 0 && noLibres.size === 0) motivos.add('niega_unidad_libre')
        }
        if (pol === 'positiva') {
            for (const f of fechas) if (!fechasOk.has(f)) motivos.add('fecha_no_verificada')
            // «también hay disponibilidad en febrero» / «todo el mes»: un período que la consulta del turno no cubrió
            for (const m of mesesNombrados(o)) if (!mesesOk.has(m)) motivos.add('fecha_no_verificada')
            if (PERIODO_AMPLIO.test(norm(o))) motivos.add('fecha_no_verificada')
        }
    }
    return { ok: motivos.size === 0, motivos: [...motivos] }
}

/** Nota para el único reintento correctivo del modelo (camino excepcional: el camino normal no agrega llamadas). */
export const NOTA_VERIFICACION_OBLIGATORIA =
    'IMPORTANTE: tu respuesta anterior afirmaba o negaba disponibilidad, ocupación, capacidad o un precio para fechas concretas SIN haber ejecutado la verificación del servidor, ' +
    'o dejaba ver tu razonamiento interno. Corrígelo ahora, en el idioma del huésped y sin mencionar este aviso: ' +
    '(a) si ya conoces la unidad y las fechas exactas, responde ÚNICAMENTE con el marcador que corresponda (##VERIFICAR_DISPONIBILIDAD##, ##COTIZAR## o ##LISTAR_PRECIOS##, con "personas" o "adultos" y "ninos" si ya los sabes); ' +
    '(b) si falta algún dato (fechas con año, o cuántas personas son), pregunta SOLO por lo que falta y no afirmes nada sobre disponibilidad, ocupación ni precios; ' +
    '(c) si el huésped todavía no sabe sus fechas exactas (consulta un mes entero o dice que es flexible), NO exijas fechas exactas ni afirmes disponibilidad del mes: ofrécele ayuda para definirlas (cuántas noches aproximadas serían, cuántas personas son, si prefiere inicio, mitad o fin de mes) y dile que apenas tengas un rango tentativo lo revisas; ' +
    '(d) nunca expliques cómo leíste el calendario ni menciones bloques o bloqueos.'
