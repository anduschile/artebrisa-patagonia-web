// AB-COM-006: correcciones de edades entre sesiones, sin servicios reales.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extraerFicha, bloqueContinuidad, pendientesDeFicha, leerEdades } from '../supabase/functions/whatsapp-bot/continuidad.ts'
import { loadBot, claudeOk } from './helpers/bot-harness.mjs'

const m = (role, content) => ({ role, content })
const previos = [m('user', 'Hello, we are 2 adults and 3 children'), m('assistant', 'How old are the children?'), m('user', '12, 9 and 7 years old')]
const extraer = mensajes => extraerFicha(mensajes, '2026-12-28', [], previos)

for (const texto of [
    'Hello, actually the children are 5, 4 and 2 years old',
    'Actually, their ages are 5, 4 and 2',
    'Now 2 adults and 3 children, ages 5, 4 and 2',
    'Las edades ahora son 5, 4 y 2 años',
]) test(`sesión nueva: prioriza edades corregidas (${texto})`, () => {
    const f = extraer([m('user', texto)])
    assert.deepEqual([f.adultos, f.ninos, f.total, f.edades], [2, 3, 5, [5, 4, 2]])
    assert.equal(pendientesDeFicha(f).includes('edades de los niños'), false)
    assert.match(bloqueContinuidad(f), /edades de los niños: 5, 4, 2/)
    assert.doesNotMatch(bloqueContinuidad(f), /12, 9, 7/)
})

for (const texto of [
    'Their ages are 5 and 4 years old',
    'Their ages are 5 or 4 and 2 years old',
    'Their ages are 5, 4 and 22 years old',
    'Their ages are uncertain',
    'Their ages are 5, 4 years and 18 months',
]) test(`edades incompletas o ambiguas: pide aclaración y no hereda (${texto})`, () => {
    const f = extraer([m('user', texto)])
    assert.deepEqual([f.adultos, f.ninos, f.total], [2, 3, 5])
    assert.equal(f.edades, undefined)
    assert.equal(f.edadesNinos, false)
    assert.ok(pendientesDeFicha(f).includes('edades de los niños'))
    assert.doesNotMatch(bloqueContinuidad(f), /12, 9, 7/)
})

test('una aclaración posterior reemplaza la corrección incompleta, también si precede al desglose', () => {
    const f = extraer([m('user', 'Their ages are 5 and 4 years old'), m('assistant', 'How old are all three children?'), m('user', '5, 4 and 2'), m('user', '2 adults and 3 children')])
    assert.deepEqual(f.edades, [5, 4, 2])
    const g = extraer([m('user', 'Their ages are 5, 4 and 2'), m('user', 'Their ages are uncertain')])
    assert.equal(g.edades, undefined)
    assert.ok(pendientesDeFicha(g).includes('edades de los niños'))
})

test('sin corrección se mantienen las edades históricas; si cambia el número de niños, no', () => {
    assert.deepEqual(extraer([m('user', 'Hello again')]).edades, [12, 9, 7])
    assert.equal(extraer([m('user', 'Now 2 adults and 2 children')]).edades, undefined)
})

test('chatbot: pide aclarar las edades ambiguas y transmite la respuesta nueva a Karina', async () => {
    const b = await loadBot()
    try {
        previos.forEach((x, i) => b.db.messages.push({ ...x, id: `prev-${i}`, conversation_id: 'conv1', created_at: new Date(Date.now() - 28 * 3600000 + i * 60000).toISOString() }))
        b.claude.queue.push(claudeOk('How old are all three children?'))
        await b.send('Hello, their ages are 5 or 4 and 2 years old')
        assert.match(b.claude.calls[0].body.system, /pregunta ÚNICAMENTE esto[^\n]*edades de los niños/)
        assert.match(b.guestMessages().at(-1), /How old are all three children/)
        assert.doesNotMatch(b.claude.calls[0].body.system, /12, 9, 7/)
        b.claude.queue.push(claudeOk('I will ask the team to help. ##DERIVAR##{"resumen":"Please assist","tipo":"solicitud_modelo"}'))
        await b.send('5, 4 and 2')
        assert.match(b.claude.calls[1].body.system, /edades de los niños: 5, 4, 2/)
        const panel = b.db.messages.find(x => x.role === 'system').content
        assert.match(panel, /Niños: 3 \(edades: 5, 4, 2\)/)
        assert.doesNotMatch(panel, /12, 9, 7/)
        assert.equal(b.karinaNotices().length, 1)
    } finally { b.restore() }
})

for (const [texto, edades] of [
    ['Hello, actually the children are 5, 4 and 2 years old', [5, 4, 2]],
    ['Hello, now 2 adults and 3 children, ages 5, 4 and 2', [5, 4, 2]],
    ['Hello, their ages are 5 or 4 and 2 years old', null],
    ['Hello, their ages are 5 and 4 years old', null],
    ['Hello, their ages are 5-6, 4 and 2 years old', null],
    ['Hello, their ages are 5–6, 4 and 2 years old', null],
    ['Hello, their ages are 5 or 6, 4 and 2 years old', null],
    ['Hello, their ages are about 5, 4 and 2 years old', null],
    ['Hello, their ages are 5, 4, 3 and 2 years old', null],
    ['Hello, their ages are at least 5, 4 and 2 years old', null],
    ['Hello, their ages are >=5, 4 and 2 years old', null],
    ['Hello, their ages are 5, 4 and more than 2 years old', null],
    ['Hello, the children are under 5, 4 and 2 years old', null],
    ['Hola, tienen al menos 5, 4 y 2 años', null],
    ['Hallo, die Kinder sind mindestens 5, 4 und 2 Jahre alt', null],
    ['Olá, as crianças têm pelo menos 5, 4 e 2 anos', null],
    ['Hello, their ages are 5, 4 and 2, not 12, 9 and 7', [5, 4, 2]],
]) test(`integración: modelo, panel y correo a Karina usan la corrección (${texto})`, async () => {
    const b = await loadBot()
    try {
        previos.forEach((x, i) => b.db.messages.push({ ...x, id: `prev-${i}`, conversation_id: 'conv1', created_at: new Date(Date.now() - 28 * 3600000 + i * 60000).toISOString() }))
        b.claude.queue.push(claudeOk('I will ask the team to help. ##DERIVAR##{"resumen":"Please assist","tipo":"solicitud_modelo"}'))
        await b.send(texto)
        const system = b.claude.calls[0].body.system
        const panel = b.db.messages.find(x => x.role === 'system').content
        const correo = b.sent.resend.find(x => x.subject === 'Chat requiere atención humana')
        assert.ok(correo)
        for (const t of [system, panel, correo.text, correo.html]) {
            assert.doesNotMatch(t, /12, 9, 7/)
            if (edades) assert.match(t, /5, 4, 2/)
            else assert.doesNotMatch(t, /edades de los niños: \d|\(edades: /, 'no transmite edades inferidas')
        }
        if (!edades) {
            assert.match(system, /pregunta ÚNICAMENTE esto[^\n]*edades de los niños/)
            assert.match(panel, /Niños: 3 \(edades no informadas\)/)
            assert.match(correo.text, /edades de los niños/)
        }
        assert.equal(b.conv().status, 'human')
        assert.equal(b.karinaNotices().length, 1)
        assert.equal(b.db.reservations.length, 0)
        assert.equal(b.sent.other.some(x => x.includes('create-payment')), false)
    } finally { b.restore() }
})

// ═══ Regla conservadora: sólo edades inequívocas ═══

const AMBIGUAS = {
    rangos: ['their ages are 5-6, 4 and 2 years old', 'ages 5–6, 4 and 2', 'ages 5 — 6, 4, 2', '5 to 6, 4 and 2 years old', 'de 5 a 6, 4 y 2 años', 'von 5 bis 6, 4 und 2 Jahre', 'the children are between 5 and 2 years old', 'ages 5, 4 and 2-3', 'they are 5-6, 4 and 2', '3 children, 5-6, 4 and 2', 'five to six, four and two years old', '5-6 year-olds and a 4 year old', '5-6, 4 and 2'],
    alternativas: ['5 or 6, 4 and 2 years old', '5 o 6, 4 y 2 años', '5 ó 6 años', '5 oder 6, 4 und 2 Jahre', '5 ou 6, 4 e 2 anos', '5/6, 4 and 2 years old', 'ages 5/6 and 4', 'ages 5, 4 and 2 or 3', '5, 4 o 3 añitos'],
    aproximadas: ['about 5, 4 and 2 years old', '5, 4 and around 2 years old', 'almost 6, 4 and 2 years old', 'casi 6, 4 y 2 años', 'unos 5, 4 y 2 años', 'etwa 5, 4 und 2 Jahre', 'cerca de 5, 4 e 2 anos', '5ish, 4 and 2 years old', '~5, 4 and 2 years old', '5+, 4 and 2 years old', '5½, 4 and 2 years old', '5.5, 4 and 2 years old', '5,5 años', '5 and a half, 4 and 2 years old', 'turning 6, 4 and 2 years old', 'under 5, 4 and 2 years old', 'I think they are 5, 4 and 2', '5, 4 and 2 years old, not sure'],
    'listas rotas': ['ages 5 4 2', 'one is 5, one is 4 and one is 2 years old', 'my wife is 40 and the kids are 5, 4 and 2', '5, 4 and 2 years old and a baby', '5, 4 and 18 months'],
}
for (const [tipo, textos] of Object.entries(AMBIGUAS)) test(`${tipo}: se pide aclarar, sin edad inferida ni histórica, con o sin pregunta previa`, () => {
    for (const texto of textos) for (const pregunta of [[], [m('assistant', 'How old are the children?')]]) {
        const f = extraer([...pregunta, m('user', texto)])
        assert.deepEqual([f.edades, f.edadesNinos], [undefined, false], texto)
        assert.ok(pendientesDeFicha(f).includes('edades de los niños'), texto)
        assert.doesNotMatch(bloqueContinuidad(f), /edades de los niños: \d/, texto)
    }
})

test('cantidad de edades distinta del número de niños: se pide aclarar', () => {
    for (const texto of ['ages 5 and 4', 'ages 5, 4, 3 and 2', 'now 2 adults and 2 children, ages 5, 4 and 2']) {
        const f = extraer([m('user', texto)])
        assert.equal(f.edades, undefined, texto); assert.ok(pendientesDeFicha(f).includes('edades de los niños'), texto)
    }
    // un solo niño: ningún extremo del rango ni de la alternativa vale como su edad
    for (const texto of ['1 child, 5-6 years old', '1 child, 5 or 6 years old', '1 child, about 5 years old', 'we visited 2 years ago with 1 child']) assert.equal(extraer([m('user', `2 adults, ${texto}`)]).edades, undefined, texto)
})

test('listas completas y válidas: se aceptan junto a fechas, noches, precios y alojamiento', () => {
    for (const texto of [
        'the children are 5, 4 and 2 years old', 'Tienen 5, 4 y 2 años.', 'Kinder sind 5, 4 und 2 Jahre alt', 'As idades são 5, 4 e 2 anos',
        '5 years, 4 years and 2 years', 'five, four and two years old', '3 kids: 5, 4 y 2', '10/01 al 15/01, niños de 5, 4 y 2 años',
        'Hi! 2 adults and 3 children (5, 4 and 2 years old), March 9 to March 14, Cabaña 2, 5 nights, $300.000',
        '9-14 March, 2 adults and 3 children, ages 5, 4 and 2', 'their ages are 5, 4 and 2, not 12, 9 and 7',
    ]) assert.deepEqual(extraer([m('user', texto)]).edades, [5, 4, 2], texto)
    for (const texto of ['5, 4 and 2', '5\n4\n2', '5, 4 y 2, gracias']) assert.deepEqual(extraer([m('assistant', 'How old are they?'), m('user', texto)]).edades, [5, 4, 2], texto)
})

test('corrección explícita: vale la última inequívoca; una ambigua posterior la invalida y una respuesta sin edades no la borra', () => {
    const P = m('assistant', 'How old are the children?'), A = m('user', 'ages 5-6, 4 and 2')
    assert.deepEqual(extraer([A, P, m('user', '6, 4 and 2')]).edades, [6, 4, 2])
    assert.equal(extraer([m('user', 'ages 5, 4 and 2'), A]).edades, undefined)
    assert.equal(extraer([A, P, m('user', 'thanks')]).edades, undefined, 'sigue pendiente')
    assert.deepEqual(extraer([m('user', 'ages 5, 4 and 2'), m('assistant', 'Noted, their ages are 5, 4 and 2.'), m('user', 'thanks')]).edades, [5, 4, 2])
})

test('«hace 2 años» junto al desglose no da por informadas las edades', () => {
    for (const texto of ['We visited 2 years ago; now 2 adults and 3 children', 'Vinimos hace 2 años, ahora 2 adultos y 3 niños']) {
        const f = extraerFicha([m('user', texto)], '2026-12-28')
        assert.equal(f.edades, undefined); assert.ok(pendientesDeFicha(f).includes('edades de los niños'), texto)
    }
})

test('mensajes que no hablan de edades no las alteran', () => {
    for (const texto of ['Hello again', 'What about 9th to 14th March?', '5 nights', 'Cabaña 2', '3 children, 9-14 March', 'del 9 al 14 de marzo, 2 adultos y 3 niños']) assert.equal(leerEdades(texto, true), null, texto)
})

// ═══ Validación positiva estricta: lo que no encaja en la forma aceptada queda pendiente ═══

const pideAclarar = texto => {
    for (const pregunta of [[], [m('assistant', 'How old are the children?')]]) {
        const f = extraer([...pregunta, m('user', texto)])
        assert.deepEqual([f.edades, f.edadesNinos], [undefined, false], texto)
        assert.ok(pendientesDeFicha(f).includes('edades de los niños'), texto)
        assert.doesNotMatch(bloqueContinuidad(f), /edades de los niños: \d|12, 9, 7/, texto)
    }
}

const LIMITES = {
    en: ['at least', 'at most', 'more than', 'less than', 'no more than', 'not less than', 'under', 'over', 'above', 'below', 'up to', 'older than', 'younger than', 'a minimum of', 'max', 'from', 'by', 'not', 'nearly', 'approximately', 'roughly', 'either', 'maybe', 'if', 'just turned', 'soon'],
    es: ['al menos', 'por lo menos', 'como mínimo', 'mínimo', 'como máximo', 'a lo más', 'más de', 'menos de', 'menores de', 'mayores de', 'mayor que', 'menor que', 'sobre', 'bajo', 'hasta', 'desde', 'no más de', 'aproximadamente', 'cerca de', 'casi', 'unos', 'tal vez', 'recién cumplidos'],
    de: ['mindestens', 'wenigstens', 'höchstens', 'maximal', 'mehr als', 'weniger als', 'über', 'unter', 'ab', 'bis zu', 'älter als', 'jünger als', 'nicht', 'ungefähr', 'etwa', 'fast', 'vielleicht'],
    pt: ['pelo menos', 'no mínimo', 'no máximo', 'mais de', 'menos de', 'maiores de', 'menores de', 'acima de', 'abaixo de', 'até', 'a partir de', 'não', 'aproximadamente', 'quase', 'talvez'],
}
const FRASE = { en: q => [`the children are ${q} 5, 4 and 2 years old`, `ages ${q} 5, 4 and 2`, `ages 5, 4 and ${q} 2`, `${q} 5, 4 and 2 years old`, `5, 4 and 2 years old, ${q}`, `5, 4 and 2 years old ${q}`],
    es: q => [`los niños tienen ${q} 5, 4 y 2 años`, `edades ${q} 5, 4 y 2`, `niños ${q} 5, 4 y 2 años`, `${q} 5, 4 y 2 años`, `5, 4 y 2 años ${q}`],
    de: q => [`die Kinder sind ${q} 5, 4 und 2 Jahre alt`, `Kinder ${q} 5, 4 und 2 Jahre`, `${q} 5, 4 und 2 Jahre`, `5, 4 und 2 Jahre, ${q}`],
    pt: q => [`as crianças têm ${q} 5, 4 e 2 anos`, `idades ${q} 5, 4 e 2`, `${q} 5, 4 e 2 anos`, `5, 4 e 2 anos ${q}`] }
for (const [idioma, terminos] of Object.entries(LIMITES)) test(`límites y comparaciones (${idioma}): se pide aclarar en cualquier posición`, () => {
    for (const q of terminos) for (const texto of FRASE[idioma](q)) pideAclarar(texto)
})

test('signos matemáticos y caracteres ajenos: se pide aclarar', () => {
    for (const s of ['>', '<', '>=', '<=', '≥', '≤', '=>', '~', '≈', '±', '+', '-', '−', '=', '*', '^', '%', '/', '"', '🤷']) for (const texto of [`the children are ${s}5, 4 and 2 years old`, `ages ${s} 5, 4 and 2`, `ages 5, 4 and 2${s}`, `5${s}, 4 and 2 years old`]) pideAclarar(texto)
    for (const texto of ['5yo, 4yo and 2yo', '2 adultos y 3 menores de 5, 4 y 2 años', 'the children are, like, 5, 4 and 2', '5, 4 and 2...', '5, 4 and 2 years old?!… or so', '5x, 4 and 2 years old', 'ages 5, 4 and 2 weeks', '5, 4 and 2 years old and another child', 'ages eleven, five and four', 'the children will be 5, 4 and 2 in March']) pideAclarar(texto)
})

test('propiedad: una palabra no reconocida, en cualquier posición, impide aceptar la lista', () => {
    for (const base of ['Hello, the children are 5, 4 and 2 years old', 'Hola, somos 2 adultos y 3 niños de 5, 4 y 2 años', '2 adults and 3 children, ages 5, 4 and 2, 9-14 March', '5, 4 and 2']) {
        const palabras = base.split(' ')
        for (const q of ['zzz', 'atleast', 'minimum', 'ungefähr', '>=', '±']) for (let i = 0; i <= palabras.length; i++) {
            const texto = [...palabras.slice(0, i), q, ...palabras.slice(i)].join(' ')
            for (const pregunto of [true, false]) assert.notDeepEqual(leerEdades(texto, pregunto), [5, 4, 2], texto)
        }
    }
})

test('mensajes habituales de reserva con edades claras: se aceptan sin preguntar de más', () => {
    for (const texto of [
        'Hola, somos 2 adultos y 3 niños de 5, 4 y 2 años', 'Hola! Quisiera reservar una cabaña para 2 adultos y 3 niños (5, 4 y 2 años) del 10 al 15 de enero, tienen disponibilidad?',
        'Buenas tardes, 2 adultos y 3 niños de 5, 4 y 2 años, del 10 de enero al 15 de enero. ¿Cuánto cuesta?', 'Me llamo Ana Prueba, 2 adultos y 3 niños de 5, 4 y 2 años', 'Mis hijos tienen 5, 4 y 2 años',
        '2 adultos\n3 niños\nEdades: 5, 4 y 2', 'Edades de los niños:\n5\n4\n2', 'No, tienen 5, 4 y 2 años', 'We are 2 adults and 3 kids aged 5, 4 and 2, arriving January 10 for 3 nights',
        "Hi, we'd like to book a cabin for 2 adults and 3 children (ages 5, 4 and 2) from January 10 to 15. Is it available?", 'We are a family of 5: 2 adults and 3 children, 5, 4 and 2 years old. Thank you!', 'They are 5, 4 and 2 🙂',
        'Guten Tag, wir sind 2 Erwachsene und 3 Kinder (5, 4 und 2 Jahre alt), vom 10. bis 15. Januar', 'Wir möchten eine Unterkunft für 2 Erwachsene und 3 Kinder, 5, 4 und 2 Jahre',
        'Olá, somos 2 adultos e 3 crianças de 5, 4 e 2 anos', 'Gostaria de reservar para 2 adultos e 3 crianças, 5, 4 e 2 anos, de 10 a 15 de janeiro',
    ]) assert.deepEqual(extraer([m('user', texto)]).edades, [5, 4, 2], texto)
    for (const [p, r] of [['How old are they?', '5, 4 and 2 years'], ['¿Cuántos años tienen los niños?', '5, 4 y 2'], ['Wie alt sind die Kinder?', '5, 4 und 2, danke'], ['Quantos anos têm?', '5, 4 e 2'], ['How old are they?', 'They are 5, 4 and 2 years old, thanks!']])
        assert.deepEqual(extraer([m('assistant', p), m('user', r)]).edades, [5, 4, 2], r)
    assert.deepEqual(extraer([m('user', '2 adultos y 1 niño de 5 años')]).edades, [5])
})

test('mensajes largos u hostiles: el análisis no se degrada', () => {
    for (const texto of ['5, '.repeat(1400), 'ages '.repeat(800) + '5', ' '.repeat(4000) + '5', 'de of son '.repeat(400) + '5', '# '.repeat(2000), '5 y '.repeat(1000), '\n5'.repeat(2000), 'ages, (are is '.repeat(280)]) {
        const t0 = performance.now(); leerEdades(texto, true)
        assert.ok(performance.now() - t0 < 500, texto.slice(0, 12))
    }
})
