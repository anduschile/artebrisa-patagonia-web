// ─── Validador determinístico de respuestas del modelo (Lote 6.1/6.2) ───────────────────────
// Módulo PURO: sin red, sin Deno, sin reloj, sin base de datos. Decide si el texto que produjo el
// modelo (o que está a punto de enviarse al huésped) es utilizable. No juzga el contenido comercial,
// solo la integridad: vacío, corrupto, degenerado, truncado, con marcadores internos residuales o
// con repeticiones anormales. Nunca rechaza un idioma por su alfabeto ni una respuesta breve legítima.
//
// Los códigos son estables y sin datos personales: se pueden registrar tal cual en logs y alertas.

export type CodigoRespuesta =
    | 'VACIA'                // sin contenido visible (y sin marcador legítimo en la etapa 'raw')
    | 'CARACTERES_CORRUPTOS' // U+FFFD, controles, sustitutos sueltos, mojibake, homoglifos dentro de una palabra
    | 'SIN_CONTENIDO'        // solo signos de puntuación / símbolos (p. ej. «¿»), sin letras, dígitos ni emoji
    | 'ALFABETO_AJENO'       // todas las letras pertenecen a un alfabeto que no es latino ni el del huésped
    | 'TRUNCADA'             // el modelo cortó por max_tokens o el texto termina a mitad de una construcción
    | 'MARCADOR_RESIDUAL'    // marcador interno / placeholder / etiqueta de razonamiento donde no corresponde
    | 'REPETICION'           // caracteres, palabras, frases o líneas repetidas de forma anormal

export type Etapa = 'raw' | 'final'

export interface OpcionesValidacion {
    /**
     * 'raw'  : respuesta recién salida del modelo, ANTES de procesar marcadores (los marcadores conocidos son válidos).
     * 'final': texto que se enviará al huésped (ningún marcador interno puede quedar).
     */
    etapa: Etapa
    /** Últimos mensajes del huésped (para saber su alfabeto). Sin ellos se asume alfabeto latino. */
    textosHuesped?: string[]
    /** stop_reason de la API: 'max_tokens' significa que la respuesta quedó cortada. */
    stopReason?: string | null
}

export interface ResultadoValidacion {
    ok: boolean
    codigos: CodigoRespuesta[]
}

// Marcadores conocidos que el modelo puede emitir legítimamente (antes del procesamiento).
const MARCADOR_CONOCIDO = /##(COTIZAR|LISTAR_PRECIOS|ENVIAR_FOTOS|VERIFICAR_DISPONIBILIDAD|RESERVA_LISTA|DERIVAR)##(\{[\s\S]*?\})?/g
const FECHA_MENCIONADA = /<!--FECHA_MENCIONADA:\d{4}-\d{2}-\d{2}-->/g

// Cualquier resto de marcador o de plantilla interna: «##ALGO##», «##» suelto, comentarios HTML, placeholders del prompt.
const RESIDUO_INTERNO = /##|<!--|\{(context_tarifas|context_disponibilidad|fecha_actual)\}|\[ULTIMO_MOMENTO\]/i
// Fuga del razonamiento o de la estructura de herramientas del modelo.
const FUGA_ESTRUCTURA = /<\/?(thinking|antThinking|function_calls|invoke|system|assistant)\b[^>]*>/i

// ── Alfabetos ───────────────────────────────────────────────────────────────

type Alfabeto = 'latino' | 'griego' | 'cirilico' | 'arabe' | 'hebreo' | 'cjk' | 'devanagari' | 'tailandes' | 'otro'

function alfabetoDe(cp: number): Alfabeto | null {
    if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return 'latino'
    if (cp === 0xaa || cp === 0xba) return 'latino'
    if ((cp >= 0xc0 && cp <= 0x24f && cp !== 0xd7 && cp !== 0xf7) || (cp >= 0x1e00 && cp <= 0x1eff)) return 'latino'
    if ((cp >= 0x370 && cp <= 0x3ff && cp !== 0x37e && cp !== 0x387) || (cp >= 0x1f00 && cp <= 0x1fff)) return 'griego'
    if ((cp >= 0x400 && cp <= 0x52f) || (cp >= 0x2de0 && cp <= 0x2dff) || (cp >= 0xa640 && cp <= 0xa69f)) return 'cirilico'
    if ((cp >= 0x600 && cp <= 0x6ff) || (cp >= 0x750 && cp <= 0x77f) || (cp >= 0xfb50 && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfeff)) return 'arabe'
    if (cp >= 0x590 && cp <= 0x5ff) return 'hebreo'
    if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0x3400 && cp <= 0x4dbf)) return 'cjk'
    if (cp >= 0x900 && cp <= 0x97f) return 'devanagari'
    if (cp >= 0xe00 && cp <= 0xe7f) return 'tailandes'
    return null
}

const ES_LETRA = /\p{L}/u
const ES_DIGITO = /\p{N}/u
const ES_EMOJI = /\p{Extended_Pictographic}/u

/** Alfabetos de las letras de un texto (letras de cualquier otro alfabeto no listado cuentan como 'otro'). */
function alfabetosDe(texto: string): Set<Alfabeto> {
    const out = new Set<Alfabeto>()
    for (const ch of texto) {
        if (!ES_LETRA.test(ch)) continue
        out.add(alfabetoDe(ch.codePointAt(0)!) ?? 'otro')
    }
    return out
}

// ── Utilidades ──────────────────────────────────────────────────────────────

/** Texto sin marcadores conocidos (ni su JSON) ni la fecha mencionada: lo que el huésped llegaría a leer. */
export function textoVisible(texto: string): string {
    return texto.replace(MARCADOR_CONOCIDO, ' ').replace(FECHA_MENCIONADA, ' ').trim()
}

const MOJIBAKE = /Ã[\u0080-¿]|â€[\u0090-¿™œ]|Â[ -¿]|ï¿½/

function tieneCaracteresCorruptos(texto: string): boolean {
    if (texto.includes('�')) return true
    // Controles C0/C1 salvo \t \n \r; NUL incluido.
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(texto)) return true
    // Sustitutos UTF-16 sueltos.
    if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(texto)) return true
    if (MOJIBAKE.test(texto)) return true
    // Homoglifos: una MISMA palabra que mezcla letras latinas con griegas o cirílicas («Hοla» con omicron griega).
    for (const palabra of texto.split(/[^\p{L}\p{M}]+/u)) {
        if (palabra.length < 2) continue
        const a = alfabetosDe(palabra)
        if (a.has('latino') && (a.has('griego') || a.has('cirilico'))) return true
    }
    return false
}

/** Texto que termina a mitad de una construcción (no de una frase: «Estas son las opciones:» es legítimo). */
function terminaTruncado(texto: string): boolean {
    const t = texto.trimEnd()
    if (!t) return false
    if (/[,([{¿¡/\\]$/.test(t)) return true
    if (/(^|\s)#{1,2}[A-Z_]*$/.test(t)) return true // arranque de un marcador cortado
    if (/\{[^{}]*$/.test(t) && /"\s*:/.test(t)) return true // JSON abierto sin cerrar
    if ((t.match(/```/g)?.length ?? 0) % 2 === 1) return true // bloque de código sin cerrar
    return false
}

function hayRepeticionAnormal(texto: string): boolean {
    // Un mismo carácter (no espacio) repetido muchas veces: «aaaaaaaaaaaa», «!!!!!!!!!!!!». Los separadores de
    // lista («----», «====», «....») hasta 20; los emoji hasta 8 seguidos.
    if (/([^\s.\-=_*~])\1{11,}/u.test(texto)) return true
    if (/([.\-=_*~])\1{29,}/.test(texto)) return true
    if (/(\p{Extended_Pictographic}[️‍]*)\1{8,}/u.test(texto)) return true

    const palabras = texto.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    // La misma palabra ≥ 6 veces seguidas.
    let racha = 1
    for (let i = 1; i < palabras.length; i++) {
        racha = palabras[i] === palabras[i - 1] ? racha + 1 : 1
        if (racha >= 6) return true
    }
    // El mismo grupo de 2 a 4 palabras ≥ 4 veces seguidas («te confirmo te confirmo te confirmo …»).
    for (let n = 2; n <= 4; n++) {
        for (let i = 0; i + n * 4 <= palabras.length; i++) {
            const base = palabras.slice(i, i + n).join(' ')
            let veces = 1
            for (let j = i + n; j + n <= palabras.length && palabras.slice(j, j + n).join(' ') === base; j += n) veces++
            if (veces >= 4) return true
        }
    }
    // La misma línea (≥ 12 caracteres) ≥ 3 veces.
    const cuenta = new Map<string, number>()
    for (const linea of texto.split(/\n+/)) {
        const l = linea.trim().toLowerCase()
        if (l.length < 12) continue
        const c = (cuenta.get(l) ?? 0) + 1
        if (c >= 3) return true
        cuenta.set(l, c)
    }
    return false
}

// ── Validación ──────────────────────────────────────────────────────────────

export function validarRespuesta(texto: unknown, opciones: OpcionesValidacion): ResultadoValidacion {
    const codigos = new Set<CodigoRespuesta>()
    const { etapa, textosHuesped = [], stopReason = null } = opciones

    if (typeof texto !== 'string' || !texto.trim()) {
        return { ok: false, codigos: ['VACIA'] }
    }

    const hayMarcadorConocido = etapa === 'raw' && new RegExp(MARCADOR_CONOCIDO.source).test(texto)
    const visible = etapa === 'raw' ? textoVisible(texto) : texto.trim()

    // Marcador interno (o placeholder / etiqueta de razonamiento) donde no corresponde.
    const sinPermitidos = etapa === 'raw' ? visible : texto
    if (FUGA_ESTRUCTURA.test(texto) || RESIDUO_INTERNO.test(sinPermitidos)) codigos.add('MARCADOR_RESIDUAL')

    if (stopReason === 'max_tokens') codigos.add('TRUNCADA')

    if (!visible) {
        // Solo marcadores: es una respuesta legítima ANTES del procesamiento; vacía en la etapa final.
        if (!hayMarcadorConocido) codigos.add('VACIA')
    } else {
        const alfabetos = alfabetosDe(visible)
        const hayEmoji = ES_EMOJI.test(visible)
        const hayDigito = ES_DIGITO.test(visible)
        const sinContenido = alfabetos.size === 0 && !hayEmoji && !hayDigito

        // Con un marcador conocido, un resto sin letras (p. ej. «¿» antes de ##COTIZAR##) es inocuo: el marcador lo reemplaza.
        if (sinContenido && hayMarcadorConocido) return { ok: codigos.size === 0, codigos: [...codigos] }

        if (tieneCaracteresCorruptos(visible)) codigos.add('CARACTERES_CORRUPTOS')
        if (hayRepeticionAnormal(visible)) codigos.add('REPETICION')
        if (terminaTruncado(visible)) codigos.add('TRUNCADA')

        if (sinContenido) {
            codigos.add('SIN_CONTENIDO')
        } else if (alfabetos.size > 0) {
            const permitidos = new Set<Alfabeto>(['latino'])
            for (const t of textosHuesped) alfabetosDe(t).forEach(a => permitidos.add(a))
            if (![...alfabetos].some(a => permitidos.has(a))) codigos.add('ALFABETO_AJENO')
        }
    }

    return { ok: codigos.size === 0, codigos: [...codigos] }
}

// ── Idioma del mensaje de respaldo ──────────────────────────────────────────

export type IdiomaRespaldo = 'es' | 'en' | 'de' | 'pt'

const PISTAS: Record<Exclude<IdiomaRespaldo, 'es'>, RegExp> = {
    en: /\b(hello|hi|hey|thanks|thank you|please|available|availability|night|nights|room|do you|can i|could|would|we are|how much|price|book|booking|looking for)\b/i,
    de: /\b(hallo|guten|danke|bitte|zimmer|nacht|nächte|verfügbar|wir sind|haben sie|ich möchte|preis|buchen|übernachtung|freundlich)\b/i,
    pt: /\b(olá|ola|obrigad[oa]|por favor|quarto|disponível|disponivel|noite|noites|vocês|voces|quanto custa|gostaria|reservar|preço|preco|tudo bem)\b|ção\b|ões\b/i,
}
const PISTAS_ES = /\b(hola|gracias|por favor|cabaña|cabana|disponibilidad|disponible|noches|quiero|quisiera|cuánto|cuanto|buenas|buenos|tienen|necesito)\b|[ñ¿¡]/gi

/** Idioma del último mensaje del huésped (heurística por palabras clave; ante la duda o empate, español). */
export function detectarIdiomaHuesped(texto: string | null | undefined): IdiomaRespaldo {
    return detectarIdiomaConSenal(texto) ?? 'es'
}

/** Igual que detectarIdiomaHuesped, pero null si el texto no trae ninguna señal («What about 9th to 14th March?»): quien llama decide (AB-COM-006). */
export function detectarIdiomaConSenal(texto: string | null | undefined): IdiomaRespaldo | null {
    // El nombre propio de una unidad no es señal de español («I chose Cabaña Lupino»).
    const t = (texto ?? '').replace(/(?:caba[ñn]a|tiny house|departamento)\s+(?:\d+|chilco|ciruelillo|flor de notro|lupino|calafate|margarita|ñirre|violeta)/gi, ' ').toLowerCase()
    if (!t.trim()) return null
    let mejor: IdiomaRespaldo = 'es'
    let max = (t.match(PISTAS_ES) ?? []).length
    for (const k of ['en', 'de', 'pt'] as const) {
        const n = (t.match(new RegExp(PISTAS[k].source, 'gi')) ?? []).length
        if (n > max) { max = n; mejor = k }
    }
    return max > 0 ? mejor : null
}

const TEXTO_RESPALDO: Record<IdiomaRespaldo, string> = {
    es: 'Gracias por escribirnos 😊 Tuvimos un inconveniente técnico con esta respuesta. El equipo de Arte Brisa revisará tu mensaje y te responderá directamente.',
    en: 'Thank you for writing to us 😊 We had a technical issue with this reply. The Arte Brisa team will review your message and answer you directly.',
    de: 'Danke für Ihre Nachricht 😊 Bei dieser Antwort ist ein technisches Problem aufgetreten. Das Arte-Brisa-Team prüft Ihre Nachricht und antwortet Ihnen persönlich.',
    pt: 'Obrigado por nos escrever 😊 Tivemos um problema técnico com esta resposta. A equipe da Arte Brisa vai revisar a sua mensagem e responder diretamente.',
}

export function textoRespaldo(idioma: IdiomaRespaldo): string {
    return TEXTO_RESPALDO[idioma] ?? TEXTO_RESPALDO.es
}

/** Nota que se añade al prompt del único reintento (no repite acciones: el reintento ocurre antes de procesar marcadores). */
export const NOTA_REINTENTO =
    'IMPORTANTE: tu respuesta anterior para este mismo mensaje del huésped salió vacía, ilegible o cortada. ' +
    'Responde ahora, una sola vez, con un mensaje completo, natural y legible, en el mismo idioma del huésped, ' +
    'siguiendo las instrucciones de siempre. No menciones este aviso.'
