// AB-COM-007 — Cierre natural de la conversación (módulo puro: sin Deno, sin red, sin base de datos).
//
// Caso real 28/dic/2026: el huésped se despidió («…will contact you later. Please do not create a reservation yet.»), el modelo mencionó
// disponibilidad sin consultarla y la guarda comercial terminó derivando a Karina. Una despedida no necesita al modelo: el servidor responde un
// texto fijo y neutro, sin derivar, sin reservar y sin afirmar disponibilidad ni precios. La guarda comercial no cambia.
//
// Validación positiva: el mensaje es un cierre sólo si TODO su texto está hecho de frases conocidas de cierre. Cualquier resto (una pregunta,
// una cifra, una palabra desconocida) lo devuelve al flujo normal, con todas sus guardas. Al agregar frases, no incluir ninguna que pueda pedir,
// aceptar o consultar algo.
import type { Idioma } from './alternativas.ts'

const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[’`´]/g, "'")

type Clase = 'gracias' | 'despedida' | 'sin_reserva' | 'neutra' | 'afirmacion'

const COSA_EN = '(?:information|info|help|reply|response|answers?|details|time|assistance|support|quote|quotation|attention|options)'
const COSA_ES = '(?:informacion|info|ayuda|respuestas?|datos|detalles|tiempo|atencion|cotizacion|opciones|todo)'
const COSA_DE = '(?:informationen|infos?|information|hilfe|antwort|auskunft|zeit|unterstutzung|angebot|nachricht)'
const COSA_PT = '(?:informacoes|informacao|info|ajuda|respostas?|dados|detalhes|tempo|atencao|cotacao|opcoes|tudo)'
const LUEGO_EN = '(?: (?:later(?: on)?|soon|again|then|when(?:ever)? we(?:\'re| are) ready|once we(?:\'re| are) ready|once we(?: have|\'ve)? decided?|when we(?: have|\'ve)? decided?|if we need anything(?: else)?))*'
const LUEGO_ES = '(?: (?:luego|despues|mas adelante|mas tarde|pronto|cuando (?:lo )?(?:decidamos|tengamos (?:todo )?(?:claro|definido|decidido))|cualquier cosa))*'

const FRASES: Record<Idioma, Partial<Record<Clase, string[]>>> = {
    en: {
        gracias: [`(?:no,? )?(?:many thanks|thanks|thank you)(?: (?:so|very) much| a lot| again)*(?: for (?:all )?(?:(?:the|your|this|that) )?(?:(?:quick|kind|great|helpful|detailed|useful) )?${COSA_EN}(?: and (?:your )?${COSA_EN})?)?`, 'i appreciate it', 'we appreciate it', 'much appreciated'],
        despedida: [
            '(?:good ?)?bye(?: bye)?', 'see you(?: soon| later| then)?', '(?:talk|speak)(?: to you)? (?:soon|later)', 'have a (?:nice|great|good|lovely|wonderful) (?:day|evening|night|afternoon|weekend|week|one)', 'take care',
            "that(?:'s| is| will be|'ll be) all(?: for now| for today)?", 'nothing else(?: for now)?', '(?:we|i) have no (?:more|other|further) questions(?: for now)?', 'no (?:more|other|further) questions(?: for now)?',
            `(?:(?:we|i)(?:'ll| will| (?:are|am) going to|'re going to|'m going to) |will )(?:contact you|write(?: to)? you|write back|message you|text you|get back to you|get back in touch|be in touch(?: with you)?|reach out(?: to you)?|let you know|come back to you)${LUEGO_EN}`,
            "(?:(?:we|i)(?: are| am|'re|'m) )?still (?:organi[sz]ing|planning|deciding|discussing|thinking about|working on|figuring out|finali[sz]ing)(?: (?:our|the|my)(?: (?:trip|travel|holiday|vacation|plans|itinerary|dates|travel dates|travel plans))?)?",
            '(?:we|i) (?:still )?need (?:some |a little |a bit )?(?:more )?time(?: to (?:decide|think(?: about it)?|discuss it))?', "(?:we|i)(?:'ll| will) (?:think about it|think it over|discuss it|talk it over)",
        ],
        sin_reserva: [
            "(?:please,? )?(?:do not|don't) (?:create|make|book|confirm|place) (?:(?:a|any|the|our) (?:reservation|booking)|anything)(?: yet| for now| now| at this time| for the moment)?(?:,? please)?",
            "(?:we|i) (?:do not|don't) (?:want|need) (?:to (?:book|reserve|make (?:a|any) (?:reservation|booking))|a (?:reservation|booking))(?: anything)?(?: yet| for now| now)?", 'no (?:reservation|booking)(?: yet| for now),? please', '(?:please,? )?no (?:reservation|booking) (?:yet|for now)',
        ],
        neutra: ['hello', 'hi', '(?:best|kind|warm) regards', 'regards', 'good (?:morning|afternoon|evening|night)', 'and', 'but', 'so', 'then', 'for now', 'please'],
        afirmacion: ['ok(?:ay)?', 'perfect', 'great', 'alright', 'all right', 'understood', 'got it', 'sounds good', 'noted', 'wonderful', 'excellent', 'cool', 'fine'],
    },
    es: {
        gracias: [`(?:no,? )?(?:muchas |muchisimas |mil )?gracias(?: de nuevo| otra vez)?(?: por (?:(?:la|tu|su|toda la|toda tu|el|los|las|sus|tus) )?${COSA_ES}(?: y (?:(?:la|tu|su|el) )?${COSA_ES})?)?`, '(?:muy |muchas )?agradecid[oa]s?', 'se agradece'],
        despedida: [
            'adios', 'chao', 'chau', 'hasta (?:luego|pronto|la proxima)', 'nos vemos(?: pronto| luego)?', 'que (?:tengas?|tengan|este[sn]?) (?:muy )?(?:un )?(?:buen|lindo|bonito|excelente) (?:dia|fin de semana|tarde)', 'que (?:tengas?|tengan) (?:una )?(?:buena|linda|bonita|excelente) (?:tarde|noche|semana)', 'cuidate', 'cuidense',
            'eso es todo(?: por ahora| por hoy)?', 'es todo(?: por ahora| por hoy)?', 'nada mas(?: por ahora)?', 'por ahora (?:nada mas|eso es todo|es todo)', 'no tengo mas (?:preguntas|consultas|dudas)', 'no tenemos mas (?:preguntas|consultas|dudas)',
            `(?:(?:te|les|le|los|las|lo) (?:aviso|avisamos|avisare|avisaremos|escribo|escribimos|escribire|escribiremos|contacto|contactamos|contactare|contactaremos|hablo|hablamos)|(?:vamos|voy) a (?:escribirte|escribirles|contactarte|contactarlos|avisarte|avisarles))${LUEGO_ES}`,
            '(?:te|les|le) (?:confirmo|confirmamos) (?:luego|despues|mas adelante|mas tarde|pronto)', // «te confirmo» a secas puede ser un sí
            '(?:todavia |aun )?(?:estamos|estoy|seguimos|sigo) (?:todavia |aun )?(?:organizando|planificando|planeando|decidiendo|evaluando|viendo|definiendo|pensando)(?: (?:el|nuestro|mi|los|nuestros|mis) (?:viaje|planes|itinerario|fechas))?',
            '(?:lo|la) (?:vamos a|voy a) (?:pensar|conversar|evaluar|hablar)', '(?:lo) (?:pensaremos|pensare|conversaremos|conversamos|pensamos|vemos)', '(?:necesitamos|necesito) (?:un poco )?(?:mas )?(?:de )?tiempo(?: para (?:decidir|pensarlo|decidirlo))?',
        ],
        sin_reserva: [
            '(?:por favor,? )?(?:todavia |aun |por ahora )?no (?:hagas?|hagan|crees?|creen|generes?|generen|confirmes?|confirmen|realices?|realicen|tomes?|tomen) (?:(?:una|ninguna|la|nuestra|mi) )?reserva(?: todavia| aun| por ahora| por el momento)?(?:,? por favor)?',
            '(?:por favor,? )?(?:todavia |aun |por ahora )?no (?:reserves?|reserven)(?: nada)?(?: todavia| aun| por ahora| por el momento)?(?:,? por favor)?', '(?:todavia |aun |por ahora )?no (?:queremos|quiero|vamos a|voy a) (?:reservar|hacer (?:la|una) reserva)(?: nada)?(?: todavia| aun| por ahora| por el momento)?',
        ],
        neutra: ['hola', 'saludos', 'un saludo', 'buen dia', 'buenos dias', 'buenas (?:tardes|noches)', 'y', 'pero', 'entonces', 'por ahora', 'por el momento', 'por favor'],
        afirmacion: ['ok', 'okey', 'perfecto', 'genial', 'listo', 'vale', 'entendido', 'excelente', 'super', 'bueno', 'muy bien', 'buenisimo', 'claro'],
    },
    de: {
        gracias: [`(?:nein,? )?(?:vielen(?: lieben)? |besten |herzlichen |tausend )?dank(?:e)?(?: schon| sehr| nochmals?| noch ?mal)*(?: fur (?:(?:die|ihre|deine|das|den|alle) )?(?:(?:schnelle|nette) )?${COSA_DE}(?: und (?:(?:die|ihre|das) )?${COSA_DE})?)?`],
        despedida: [
            'tschuss', 'tschuess', 'auf wiedersehen', 'bis (?:bald|spater|dann)', '(?:einen )?schonen (?:tag|abend)(?: noch)?', 'schones wochenende', 'das (?:ist|war|ware) alles(?: fur (?:jetzt|heute))?', '(?:wir haben|ich habe) keine (?:weiteren )?fragen(?: mehr)?',
            '(?:wir|ich) (?:melden|melde|werden|werde) (?:uns|mich)(?: (?:bei ihnen|spater|dann|wieder|bald|noch(?: ?mal)?))*(?: melden)?', '(?:wir|ich) (?:schreiben|schreibe|kontaktieren|kontaktiere) (?:ihnen|sie)(?: (?:spater|dann|wieder|bald))*',
            '(?:wir (?:sind|planen|organisieren|uberlegen)|ich (?:bin|plane|organisiere|uberlege)) (?:noch|immer noch)(?: (?:am planen|am uberlegen))?(?: (?:unsere|die|meine) reise)?', '(?:wir brauchen|ich brauche) (?:noch )?(?:etwas |ein wenig )?(?:mehr )?(?:zeit|bedenkzeit)',
        ],
        sin_reserva: ['(?:bitte )?(?:erstellen|machen|buchen|reservieren|tatigen) sie (?:bitte )?(?:noch )?(?:keine (?:reservierung|buchung)|nichts)', '(?:bitte )?(?:noch )?(?:keine (?:reservierung|buchung)|nichts (?:buchen|reservieren))(?: (?:erstellen|machen|vornehmen))?', '(?:wir mochten|ich mochte) noch (?:nicht (?:buchen|reservieren)|nichts (?:buchen|reservieren)|keine (?:reservierung|buchung))'],
        neutra: ['hallo', '(?:viele|liebe|beste|schone) grusse', 'mit freundlichen grussen', 'guten (?:tag|morgen|abend)', 'gute nacht', 'und', 'aber', 'dann', 'bitte', 'vorerst', 'im moment'],
        afirmacion: ['ok(?:ay)?', 'perfekt', 'super', 'alles klar', 'gut', 'sehr gut', 'verstanden', 'prima', 'toll'],
    },
    pt: {
        gracias: [`(?:nao,? )?(?:muito )?obrigad[oa]s?(?: mais uma vez| novamente)?(?: (?:pela|pelo|pelas|pelos|por)(?: (?:sua|seu|suas|seus|toda a))? ?${COSA_PT}(?: e (?:(?:pela|pelo|a|sua) )?${COSA_PT})?)?`, 'agradec(?:o|emos)(?: muito)?'],
        despedida: [
            'tchau', 'adeus', 'ate (?:logo|mais|breve|a proxima)', 'nos vemos(?: em breve)?', 'tenha(?:m)? (?:um )?(?:bom|otimo|excelente) (?:dia|fim de semana)', 'tenha(?:m)? (?:uma )?(?:boa|otima|excelente) (?:tarde|noite|semana)', '(?:e|era) (?:so isso|tudo)(?: por enquanto| por hoje)?', '(?:e )?so isso(?: por enquanto)?', 'nao (?:tenho|temos) mais (?:perguntas|duvidas)',
            '(?:(?:entraremos|entrarei|vamos entrar|vou entrar|entramos|entro) em contato|(?:te |lhe |lhes )?(?:avisamos|aviso|escrevemos|escrevo|avisaremos|avisarei|escreveremos|escreverei)(?: (?:voce|voces))?)(?: (?:depois|mais tarde|em breve|logo|novamente|mais para frente))*',
            '(?:ainda )?(?:estamos|estou) (?:ainda )?(?:organizando|planejando|decidindo|avaliando|vendo|definindo)(?: (?:a|nossa|minha|os|nossos) (?:viagem|planos|datas))?', '(?:vamos|vou) (?:pensar|conversar)', '(?:precisamos|preciso) de (?:um pouco )?(?:mais )?(?:de )?tempo(?: para (?:decidir|pensar))?',
        ],
        sin_reserva: ['(?:por favor,? )?(?:ainda |por enquanto )?nao (?:faca|facam|crie|criem|confirme|confirmem|gere|gerem) (?:(?:uma|nenhuma|a|nossa) )?reserva(?: ainda| por enquanto| por agora)?(?:,? por favor)?', '(?:por favor,? )?(?:ainda |por enquanto )?nao (?:reserve|reservem)(?: nada)?(?: ainda| por enquanto)?(?:,? por favor)?', '(?:ainda |por enquanto )?nao (?:queremos|quero|vamos|vou) (?:reservar|fazer (?:a|uma) reserva)(?: ainda| por enquanto)?'],
        neutra: ['ola', 'oi', 'abracos?', 'bom dia', 'boa (?:tarde|noite)', 'e', 'mas', 'entao', 'por enquanto', 'por agora', 'por favor'],
        afirmacion: ['ok', 'perfeito', 'otimo', 'certo', 'entendido', 'tudo bem', 'beleza', 'excelente', 'combinado'],
    },
}
const CLASES: Clase[] = ['sin_reserva', 'despedida', 'gracias', 'neutra', 'afirmacion']
const IDIOMAS_CIERRE: Idioma[] = ['es', 'en', 'de', 'pt']
/** Una frase ocupa una cláusula completa o está unida a otra por un espacio: se anclan los dos extremos a límites de palabra. */
const COMPILADAS = IDIOMAS_CIERRE.map(idioma => ({
    idioma,
    frases: CLASES.flatMap(clase => (FRASES[idioma][clase] ?? []).map(f => ({ clase, re: new RegExp(`^(?:${f})(?![a-z0-9'])`) }))),
}))

export interface Cierre {
    /** idioma de las frases reconocidas; null si son demasiado breves para saberlo («Gracias!» en una conversación en inglés) */
    idioma: Idioma | null
    /** el huésped pidió expresamente no crear una reserva todavía */
    sinReserva: boolean
}

/** Consume el texto de izquierda a derecha con las frases de un idioma. null si sobra algo. */
function analizar(t: string, frases: Array<{ clase: Clase; re: RegExp }>): Set<Clase> | null {
    const clases = new Set<Clase>()
    let resto = t
    while ((resto = resto.replace(/^[\s,.;:!()\-–—]+/, ''))) {
        let mejor = '', clase: Clase | null = null
        for (const f of frases) { const x = f.re.exec(resto)?.[0]; if (x && x.length > mejor.length) { mejor = x; clase = f.clase } }
        if (!clase) return null
        clases.add(clase)
        resto = resto.slice(mejor.length)
    }
    return clases
}

/**
 * ¿El huésped se despide o agradece sin nada pendiente? `texto` = sus mensajes aún sin responder; `ultimoAsistente` = la última respuesta del bot.
 * Un simple agradecimiento o un «perfecto» tras una PREGUNTA del bot puede ser una respuesta a ella: no es un cierre inequívoco.
 */
export function detectarCierre(texto: string, ultimoAsistente = ''): Cierre | null {
    if (!texto || texto.length > 600) return null
    const t = norm(texto).replace(/\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}\ufe0f\u200d]/gu, ' ').replace(/\n+/g, ' . ').replace(/\s+/g, ' ').trim()
    if (/[?¿\d$€%/]/.test(t)) return null
    for (const { idioma, frases } of COMPILADAS) {
        const c = analizar(t, frases)
        if (!c) continue
        const explicito = c.has('despedida') || c.has('sin_reserva')
        if (!explicito && !(c.has('gracias') && !/\?/.test(ultimoAsistente))) return null
        return { idioma: t.split(' ').length >= 4 ? idioma : null, sinReserva: c.has('sin_reserva') }
    }
    return null
}

/** Respuesta fija y neutra: no deriva, no promete contacto, no menciona disponibilidad, fechas, precios ni reservas existentes. */
export function mensajeCierre(idioma: Idioma, sinReserva: boolean): string {
    const reserva = { es: 'Entendido, no crearé ninguna reserva por ahora. ', en: "Understood, I won't create any reservation for now. ", de: 'Verstanden, ich lege vorerst keine Reservierung an. ', pt: 'Entendido, não vou criar nenhuma reserva por enquanto. ' }
    const cierre = {
        es: '¡Gracias por escribirnos! Cuando quieras continuar, escríbenos por aquí 😊',
        en: "Thank you for getting in touch! Whenever you'd like to continue, just write to us here 😊",
        de: 'Vielen Dank für Ihre Nachricht! Wenn Sie weitermachen möchten, schreiben Sie uns einfach hier 😊',
        pt: 'Obrigado por nos escrever! Quando quiser continuar, é só escrever por aqui 😊',
    }
    return `${sinReserva ? reserva[idioma] : ''}${cierre[idioma]}`
}

// ── B007-01: negativa expresa a reservar ─────────────────────────────────────────
// Barrera de efectos, no de estilo: aunque el modelo emita el marcador de reserva, si el huésped pidió no reservar no se crea solicitud ni enlace.
// A diferencia del cierre, busca la negativa DENTRO del mensaje (puede venir junto a una consulta). Ante la duda se prefiere no reservar: el
// huésped sólo tiene que confirmar de nuevo.
const NEGATIVAS: RegExp[] = [
    /\b(?:do not|don'?t|not|never|without)\s+(?:(?:want|wish|need|plan|intend|going|ready)(?:ing)? to\s+|please\s+|yet\s+)*(?:book(?:ing)?\b|reserv(?:e|ing)\b|(?:creat|mak|plac)(?:e|ing)\s+(?:(?:a|any|the|our|my)\s+)?(?:reservation|booking)|confirm(?:ing)?\s+(?:it|anything|(?:(?:a|any|the|our|my)\s+)?(?:reservation|booking))|proceed(?:ing)? with (?:the )?(?:reservation|booking))/,
    /\bno (?:reservation|booking) (?:yet|for now|please)\b|\bhold off (?:on )?(?:(?:the|any) )?(?:reservation|booking)/,
    /\b(?:no|sin)\s+(?:(?:quiero|queremos|deseo|deseamos|vamos a|voy a|me|nos|lo|la|todavia|aun)\s+)*(?:reservar(?:me|nos|la|lo)?\b|reserves?\b|reserven\b|(?:(?:hagas?|hagan|hacer|crees?|creen|crear|generes?|generen|generar|confirmes?|confirmen|confirmar|realices?|realicen|realizar|tomes?|tomen|tomar|quiero|queremos)\s+)(?:(?:una|ninguna|la|nuestra|mi)\s+)?reserva\b)/,
    /\b(?:nicht|nichts)\s+(?:buchen|reservieren)\b|\b(?:buchen|reservieren) sie (?:bitte )?(?:noch )?(?:nicht|nichts)\b|\bkeine (?:reservierung|buchung)\b/,
    /\bnao\s+(?:(?:quero|queremos|vou|vamos|ainda)\s+)*(?:reservar\b|reserve[mn]?\b|(?:(?:faca|facam|fazer|crie|criem|criar|confirme|confirmem|confirmar|gere|gerem)\s+)(?:(?:uma|nenhuma|a|nossa)\s+)?reserva\b)/,
]
/** «Todavía no» como cláusula completa (respuesta a «¿hago la reserva?»). */
const TODAVIA_NO = /^(?:no )?(?:not yet|todavia no|aun no|noch nicht|ainda nao)$/

export function pideNoReservar(texto: string): boolean {
    return norm(texto).split(/[.,;:!?¿¡\n()]+/).some(c => {
        const clausula = c.replace(/\s+/g, ' ').trim()
        return TODAVIA_NO.test(clausula) || NEGATIVAS.some(re => re.test(clausula))
    })
}

export function preguntaPrecio(texto: string): boolean {
    return /\b(?:precio|precios|cuanto|valor|tarifa|cuesta|price|prices|how much|cost|rate|preis|kostet|preco|quanto|custa)\b/.test(norm(texto))
}

/** Acuse de la negativa. Sin `completo` sólo confirma que no habrá reserva (antecede a una cotización verificada). */
export function mensajeSinReserva(idioma: Idioma, completo: boolean): string {
    const acuse = { es: 'Entendido, no crearé ninguna reserva por ahora.', en: "Understood, I won't create any reservation for now.", de: 'Verstanden, ich lege vorerst keine Reservierung an.', pt: 'Entendido, não vou criar nenhuma reserva por enquanto.' }
    const resto = { es: ' Si tienes alguna consulta, dime; y cuando quieras reservar, me avisas 😊', en: " If you have any questions, just ask, and tell me when you'd like to book 😊", de: ' Wenn Sie Fragen haben, schreiben Sie mir, und sagen Sie Bescheid, wenn Sie buchen möchten 😊', pt: ' Se tiver alguma dúvida, é só perguntar; e quando quiser reservar, me avise 😊' }
    return completo ? acuse[idioma] + resto[idioma] : acuse[idioma]
}
