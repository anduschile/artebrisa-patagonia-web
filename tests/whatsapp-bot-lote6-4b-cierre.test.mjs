// Lote 6.4B — cierre de confiabilidad comercial: afirmaciones indirectas, capacidad con cantidades dudosas, fechas flexibles y
// un único reintento acotado de lecturas transitorias. Corre el index.ts REAL en Node con todo simulado (nada sale a la red).
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'
import * as VC from '../supabase/functions/whatsapp-bot/verificacion-comercial.ts'
// (import por espacio de nombres: contra el código del commit 50b523e, que no tiene estas funciones, cada prueba falla por separado en vez de romper el archivo)
const { auditarTextoComercial, importesEnTexto, totalPersonas, T } = VC
const faltante = nombre => () => { throw new Error(`${nombre} no existe en esta versión`) }
const importeEnPalabras = VC.importeEnPalabras ?? faltante('importeEnPalabras')
const cantidadesEnTexto = VC.cantidadesEnTexto ?? faltante('cantidadesEnTexto')

const IN = ymdFromToday(30), OUT = ymdFromToday(32) // 2 noches
const marker = (name, obj) => `##${name}##${JSON.stringify(obj)}`
const cotizar = o => marker('COTIZAR', { check_in: IN, check_out: OUT, personas: 2, ...o })
const verificar = o => marker('VERIFICAR_DISPONIBILIDAD', { check_in: IN, check_out: OUT, personas: 2, ...o })
const listar = o => marker('LISTAR_PRECIOS', { check_in: IN, check_out: OUT, personas: 2, ...o })
// lectura de VERIFICACIÓN (disponibilidad de la estadía consultada): distinta de la lectura de contexto del prompt
const esLecturaVerificacion = q => q.table === 'core_reservations' && q.action === 'select' && q.filters.some(f => f[0] === 'lt' && f[1] === 'check_in' && f[2] === OUT)
const reserva = (bot, unitId) => bot.db.reservations.push({ unit_id: unitId, check_in: IN, check_out: OUT, status: 'confirmed', created_at: new Date().toISOString(), notes: null })
const UNIDADES = [
    { code: 'CAB1', name: 'Cabaña 1', unit_type: 'cabana', base_price: 50000, capacity_total: 6 },
    { code: 'CAB2', name: 'Cabaña 2', unit_type: 'cabana', base_price: 50000, capacity_total: 4 },
    { code: 'TINY1', name: 'Tiny House 1', unit_type: 'cabana', base_price: 50000, capacity_total: 2 },
]
const sinConsulta = texto => auditarTextoComercial(texto, { unidades: UNIDADES, consultas: [], importesVerificados: [] })
const consultaLibre = (libres, noLibres = []) => ({ checkIn: '2027-01-06', checkOut: '2027-01-08', libres: new Set(libres), noLibres: new Set(noLibres) })
const conConsulta = (texto, c, extra = {}) => auditarTextoComercial(texto, { unidades: UNIDADES, consultas: [c], importesVerificados: [100000, 50000], ...extra })
const transitorio = { data: null, error: { message: 'fetch failed' } }                 // sin código: red/timeout
const transitorio08 = { data: null, error: { message: 'connection failure', code: '08006' } }
const pagos = bot => (bot.sent.other || []).filter(o => /mercadopago|checkout|preference/i.test(JSON.stringify(o))).length
const permanente = { data: null, error: { message: 'permission denied', code: '42501' } }

// ── A. Afirmaciones comerciales indirectas, importes y referencias previas (4 idiomas) ───────────────────────

const INDIRECTAS = {
    es: ['Puedes quedarte esas noches sin problema.', 'Hay espacio para tus fechas.', 'Te la dejo reservada para esas noches.', 'Sí, esas fechas están perfectas.', 'Como te dije, queda libre esas noches.'],
    en: ['You can stay those nights, no problem.', 'We have room for your dates.', 'Yes, those dates work.', 'As I said, it is available.', "That works for those nights."],
    de: ['Sie können diese Nächte bleiben.', 'Wir haben noch Platz für Ihre Daten.', 'Wie gesagt, es ist verfügbar.', 'Das klappt für diese Nächte.'],
    pt: ['Você pode ficar essas noites sem problema.', 'Temos vaga para as suas datas.', 'Como disse, está disponível.', 'Essas datas servem.'],
}
const NEGATIVAS_INDIRECTAS = {
    es: ['No hay espacio esas noches.', 'Estamos completos para tus fechas.', 'No puedes quedarte esas noches.'],
    en: ["We have no room for those nights.", "We're fully booked for your dates.", 'Nothing is available for those nights.'],
    de: ['Wir haben keinen Platz in dieser Zeit.', 'Das klappt nicht für diese Nächte.', 'Nichts mehr frei für Ihre Daten.'],
    pt: ['Não há vaga nessas datas.', 'Está lotado para as suas datas.', 'Não dá certo para essas noites.'],
}

test('A1 afirmaciones INDIRECTAS (positivas, negativas y «como te dije») sin ninguna verificación del turno se detectan en los 4 idiomas', () => {
    for (const [idioma, frases] of Object.entries(INDIRECTAS)) for (const f of frases) {
        const r = sinConsulta(f)
        assert.equal(r.ok, false, `${idioma}: «${f}» debería marcarse`)
        assert.deepEqual(r.motivos, ['afirmacion_sin_verificar'], f)
    }
    for (const [idioma, frases] of Object.entries(NEGATIVAS_INDIRECTAS)) for (const f of frases) {
        assert.equal(sinConsulta(f).ok, false, `${idioma}: «${f}» debería marcarse`)
    }
})

test('A2 períodos sin día («en enero», «todo el mes», «that weekend») no pueden afirmarse ni negarse sin consulta', () => {
    for (const f of ['En enero tenemos disponibilidad todo el mes.', 'Hay disponibilidad en febrero.', 'We have availability in March.', 'Im Januar sind wir ausgebucht.', 'Em dezembro temos disponibilidade.', 'Esa semana está libre.']) {
        assert.equal(sinConsulta(f).ok, false, f)
    }
})

test('A3 conversación normal e informativa NO se marca (naturalidad conservada) en los 4 idiomas', () => {
    for (const f of [
        'Tenemos cabañas para 4 a 6 personas y Tiny Houses para 2, desde $50.000 por noche. Si me dices las fechas exactas y cuántas personas son, te confirmo disponibilidad 😊',
        'Si me dices en qué fechas viajan, lo reviso al tiro. ¿Cuántas personas son?',
        'La Cabaña 1 tiene dos dormitorios y una terraza con vista a los cerros.',
        'We have cabins for 4 to 6 guests and Tiny Houses for 2, from $50.000 per night. Send me your exact dates and I will check availability.',
        'Wir haben Hütten für 4 bis 6 Personen. Nennen Sie mir Ihre genauen Reisedaten, dann prüfe ich die Verfügbarkeit.',
        'Temos cabanas para 4 a 6 pessoas. Se me disser as datas exatas, verifico a disponibilidade.',
        'El check-in es desde las 15:00 y el check-out hasta las 11:00.',
        '¡Hola! ¿En qué te puedo ayudar?',
    ]) assert.deepEqual(sinConsulta(f), { ok: true, motivos: [] }, f)
})

test('A4 importes: «50 mil», «50k», «50 lucas», «1,5 millones», con palabras y en 4 idiomas nunca se aceptan salvo que sean el verificado', () => {
    assert.deepEqual(importesEnTexto('son 50 mil por noche'), [50000])
    assert.deepEqual(importesEnTexto('unos 50k la noche'), [50000])
    assert.deepEqual(importesEnTexto('50 lucas'), [50000])
    assert.deepEqual(importesEnTexto('1,5 millones'), [1500000])
    assert.deepEqual(importesEnTexto('50 thousand pesos'), [50000])
    assert.deepEqual(importesEnTexto('50 tausend'), [50000])
    for (const f of ['cincuenta mil pesos', 'ciento veinte mil', 'fifty thousand pesos', 'fünfzigtausend Pesos', 'fünfzig tausend', 'cinquenta mil pesos', 'quarenta e cinco mil'])
        assert.equal(importeEnPalabras(f), true, f)
    assert.equal(importeEnPalabras('Tenemos dos cabañas disponibles, gracias'), false)
    for (const f of ['El total sería 80 mil.', 'It would be 80k in total.', 'Wären Sie bereit, achtzig tausend zu zahlen?', 'Seria cinquenta mil no total.', 'Son cincuenta mil pesos en total.']) {
        const r = conConsulta(f, consultaLibre(['CAB1']))
        assert.equal(r.ok, false, f)
        assert.ok(r.motivos.includes('importe_no_verificado'), f)
    }
    // el importe verificado expresado como «100 mil» coincide con el total calculado por el servidor: es aceptable
    assert.equal(conConsulta('El total es 100 mil.', consultaLibre(['CAB1'])).ok, true)
    // con fechas concretas, ni siquiera la tarifa base vale (cualquier otra cifra se rechaza)
    assert.equal(conConsulta('Son 90 mil del 6 al 8 de enero.', consultaLibre(['CAB1'])).ok, false)
})

test('A5 referencias a respuestas anteriores y negaciones frente a un resultado verificado', () => {
    // verificado LIBRE: negarlo (aunque sea sin nombrar la unidad) contradice al servidor
    assert.deepEqual(conConsulta('Esas noches están ocupadas.', consultaLibre(['CAB1'])).motivos, ['niega_unidad_libre'])
    assert.deepEqual(conConsulta('Unfortunately those nights are not available.', consultaLibre(['CAB1'])).motivos, ['niega_unidad_libre'])
    assert.deepEqual(conConsulta('Es ist leider nichts mehr frei.', consultaLibre(['CAB1'])).motivos, ['niega_unidad_libre'])
    // verificado OCUPADO (ninguna libre): afirmar cualquier posibilidad contradice al servidor
    for (const f of ['Puedes quedarte esas noches.', 'You can stay those nights.', 'Sie können diese Nächte bleiben.', 'Pode ficar essas noites.', 'Como te dije, está disponible.'])
        assert.deepEqual(conConsulta(f, consultaLibre([], ['CAB1'])).motivos, ['unidad_no_verificada'], f)
    // verificado libre: confirmarlo es coherente
    assert.equal(conConsulta('Puedes quedarte esas noches.', consultaLibre(['CAB1'])).ok, true)
    // un mes no consultado se rechaza aunque la unidad sea la verificada
    assert.deepEqual(conConsulta('La Cabaña 1 está disponible, y también hay disponibilidad en febrero.', consultaLibre(['CAB1'])).motivos, ['fecha_no_verificada'])
})

test('A6 cantidades: «N noches» y «N personas» deben coincidir con lo verificado (cifras y palabras, 4 idiomas)', () => {
    const q = cantidadesEnTexto('Son tres noches para cuatro personas; 2 nights, 3 Personen, 5 pessoas, drei Nächte')
    assert.deepEqual(q.noches.sort(), [2, 3, 3])
    assert.deepEqual(q.personas.sort(), [3, 4, 5])
    const cant = { noches: [2], personas: [2], capacidadPorUnidad: { CAB1: 6, TINY1: 2 } }
    const c = consultaLibre(['CAB1'])
    assert.equal(conConsulta('La Cabaña 1 está disponible por 2 noches para 2 personas.', c, { cantidades: cant }).ok, true)
    assert.equal(conConsulta('La Cabaña 1 admite hasta 6 personas y está disponible.', c, { cantidades: cant }).ok, true)
    assert.deepEqual(conConsulta('La Cabaña 1 está disponible por 3 noches.', c, { cantidades: cant }).motivos, ['cantidad_no_verificada'])
    assert.deepEqual(conConsulta('La Cabaña 1 está disponible y cabe para 8 personas.', c, { cantidades: cant }).motivos, ['cantidad_no_verificada'])
    assert.deepEqual(conConsulta('Cabin 1 is available for five guests.', c, { cantidades: cant }).motivos, ['cantidad_no_verificada'])
})

test('A7 sin marcador: una afirmación INDIRECTA se corrige antes de enviarse; si el modelo reincide, mensaje honesto y derivación (nunca reserva ni pago)', async () => {
    // corregida → el huésped recibe la pregunta, no la afirmación
    let bot = await loadBot()
    bot.claude.queue.push(claudeOk('Puedes quedarte esas noches sin problema.'), claudeOk('¿Para qué fechas exactas y cuántas personas serían? Así lo reviso 😊'))
    await bot.send('¿Puedo ir el fin de semana largo?')
    assert.deepEqual(bot.guestMessages(), ['¿Para qué fechas exactas y cuántas personas serían? Así lo reviso 😊'])
    assert.equal(bot.claude.calls.length, 2)
    assert.equal(bot.db.reservations.length, 0)
    bot.restore()
    // reincide → honesto + derivación única, sin reservas ni enlaces de pago
    for (const [idioma, huesped, frase] of [['es', 'hola, quisiera ir en enero porfa', 'Como te dije, está disponible.'], ['en', 'Hello, could you tell me if you have something in January, please', 'You can stay those nights.'], ['de', 'Hallo, haben Sie im Januar etwas frei? danke', 'Sie können diese Nächte bleiben.'], ['pt', 'Olá, gostaria de saber se há vaga em janeiro, obrigado', 'Pode ficar essas noites.']]) {
        bot = await loadBot()
        bot.claude.queue.push(claudeOk(frase), claudeOk(frase))
        await bot.send(huesped)
        assert.deepEqual(bot.guestMessages(), [T.noVerificable(idioma)], idioma)
        assert.equal(bot.conv().status, 'human', idioma)
        assert.equal(bot.karinaNotices().length, 1, `${idioma}: una sola notificación`)
        assert.equal(bot.db.reservations.length, 0, idioma)
        assert.equal(pagos(bot), 0, `${idioma}: sin enlace de pago`)
        bot.restore()
    }
})

// Lote 6.4C: COTIZAR ya no tiene segunda redacción del modelo; el texto contradictorio que el modelo pudiera producir nunca llega al huésped.
test('A8 ningún texto del modelo («50 mil», un mes no consultado, «3 noches») llega al huésped: el servidor escribe la cotización verificada', async () => {
    for (const texto of ['La Cabaña 1 sale 80 mil la noche.', 'Cabaña 1 libre. También hay disponibilidad en febrero.', 'Cabaña 1: 3 noches por $100.000.', 'Son cien mil pesos en total, cabaña 1.']) {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB1' })), claudeOk(texto))
        await bot.send('cotiza la cabaña 1')
        const msg = bot.guestMessages()[0]
        assert.match(msg, /Cabaña 1 \(hasta 6 personas\) está disponible del .* \(2 noches\)\. El valor total es \$100\.000/, texto)
        assert.equal(bot.claude.calls.length, 1, texto)
        bot.restore()
    }
})

test('A9 una respuesta comercial inválida jamás provoca reserva ni enlace de pago: ##RESERVA_LISTA## con texto contradictorio no avanza con datos del modelo', async () => {
    const bot = await loadBot()
    reserva(bot, 'u1') // CAB1 ocupada: el servidor la rechaza aunque el modelo diga que está libre
    bot.claude.queue.push(claudeOk(`Perfecto, está libre. ##RESERVA_LISTA##${JSON.stringify({ nombre: 'Ana Prueba', check_in: IN, check_out: OUT, personas: 2, unidad_codigo: 'CAB1' })}`))
    await bot.send('reserva la cabaña 1 a nombre de Ana Prueba, somos 2')
    assert.equal(bot.db.reservations.filter(r => r.status !== 'confirmed').length, 0, 'ninguna reserva nueva')
    assert.equal(pagos(bot), 0, 'ningún enlace de pago')
    assert.doesNotMatch(bot.guestMessages().join('\n'), /Perfecto, está libre/)
    bot.restore()
})

// ── B. Capacidad y cantidad de huéspedes ─────────────────────────────────────────────────────────────────────────

test('B1 total de personas desconocido: se informa lo verificado (libre y valor) pero NO se afirma que sirva ni se pide el nombre para reservar', async () => {
    for (const idioma of ['es', 'en', 'de', 'pt']) {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', personas: undefined, idioma })), claudeOk('Perfecta para ustedes, ¿me das tu nombre completo para reservar?'))
        await bot.send('cotiza la cabaña 2')
        assert.equal(bot.claude.calls.length, 1, `${idioma}: una sola llamada (el modelo no redacta este resultado)`)
        const msg = bot.guestMessages()[0]
        assert.ok(msg.includes(T.pedirPersonas(idioma)), idioma)
        assert.match(msg, /\$100\.000/)
        assert.doesNotMatch(msg, /nombre completo|full name|vollständigen Namen|nome completo|perfecta/i, idioma)
        bot.restore()
    }
})

test('B2 VERIFICAR con unidad libre y sin total de personas: sólo disponibilidad + pregunta; LISTAR sin total: lista verificada + pregunta (sin «¿cuál te acomoda?»)', async () => {
    let bot = await loadBot()
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB1', personas: undefined })), claudeOk('Sí, sirve perfecto para ustedes.'))
    await bot.send('¿está libre la cabaña 1?')
    assert.equal(bot.claude.calls.length, 1)
    assert.equal(bot.guestMessages()[0], `${T.libreSinGrupo('es', { name: 'Cabaña 1' }, IN, OUT)}`)
    assert.ok(bot.guestMessages()[0].includes(T.pedirPersonas('es')))
    bot.restore()

    bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ unit_codes: ['CAB1', 'CAB2'], personas: undefined })), claudeOk('Las dos les sirven.'))
    await bot.send('¿qué precios tienen?')
    assert.equal(bot.claude.calls.length, 1)
    assert.match(bot.guestMessages()[0], /Cabaña 1 \(hasta 6 personas\)/)
    assert.ok(bot.guestMessages()[0].includes(T.pedirPersonas('es')))
    assert.doesNotMatch(bot.guestMessages()[0], /Cuál te acomoda/)
    bot.restore()
})

test('B3 cantidades inválidas o contradictorias: se pide SÓLO aclarar el total; no se consulta disponibilidad ni se cotiza', async () => {
    const casos = [
        { personas: -2 }, { personas: 2.5 }, { personas: 0 }, { personas: 'cuatro' }, { personas: 100 },
        { adultos: 1, ninos: 2, personas: 2 },          // contradicción
        { adultos: 4, personas: 3 },                    // más adultos que el total
        { ninos: 3, personas: 3 },                      // todos niños: no queda ningún adulto
        { adultos: -1, ninos: 3 }, { adultos: 2, ninos: 1.5 }, { adultos: 0, ninos: 2 },
    ]
    for (const grupo of casos) for (const marcador of [verificar, cotizar, listar]) {
        const bot = await loadBot()
        const lecturas = []
        bot.db.hooks.onQuery = q => { if (esLecturaVerificacion(q) || q.table === 'core_unit_daily_rates') lecturas.push(q.table) }
        const extra = marcador === listar ? { unit_codes: ['CAB1', 'CAB2'] } : { unit_code: 'CAB1' }
        bot.claude.queue.push(claudeOk(marcador({ ...extra, personas: undefined, ...grupo })), claudeOk('Claro que sí.'))
        await bot.send('cabaña')
        const etiqueta = `${JSON.stringify(grupo)} ${marcador === listar ? 'LISTAR' : marcador === cotizar ? 'COTIZAR' : 'VERIFICAR'}`
        assert.deepEqual(bot.guestMessages(), [T.aclararPersonas('es')], etiqueta)
        assert.equal(bot.claude.calls.length, 1, etiqueta)
        assert.deepEqual(lecturas, [], `${etiqueta}: sin lecturas de disponibilidad ni tarifas`)
        assert.equal(bot.conv().status, 'bot', etiqueta)
        bot.restore()
    }
})

test('B4 un adulto y dos niños (3 personas), con o sin el desglose; cambio de cantidad durante la conversación', async () => {
    let bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' }) // texto determinista de «no cabe» (con alternativas activas el mensaje lista otras unidades)
    // 1 adulto + 2 niños = 3: la Tiny House (2) no sirve; la Cabaña 2 (4) sí
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'TINY1', personas: undefined, adultos: 1, ninos: 2 })))
    await bot.send('somos 1 adulto y 2 niños, la tiny')
    assert.match(bot.guestMessages()[0], /admite hasta 2 personas y ustedes son 3/)
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', personas: undefined, adultos: 1, ninos: 2 })))
    await bot.send('¿y la cabaña 2?')
    assert.match(bot.guestMessages()[1], /Cabaña 2 \(hasta 4 personas\) está disponible/)
    // cambio durante la conversación: ahora son 5 → la Cabaña 2 (4) deja de servir; se verifica con la cantidad nueva
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', personas: 5 })))
    await bot.send('en realidad vamos a ser 5')
    assert.match(bot.guestMessages()[2], /admite hasta 4 personas y ustedes son 5/)
    assert.doesNotMatch(bot.guestMessages()[2], /\$100\.000/)
    bot.restore()
    // sin desglose: «personas: 3» equivale
    bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'TINY1', personas: 3 })))
    await bot.send('somos 3 con la tiny')
    assert.match(bot.guestMessages()[0], /admite hasta 2 personas y ustedes son 3/)
    bot.restore()
})

test('B5 el filtro de capacidad es independiente de ALTERNATIVAS_ENABLED (apagado: no se ofrecen alternativas, pero el grupo se verifica)', async () => {
    for (const interruptor of ['false', 'true']) {
        const bot = await loadBot({ ALTERNATIVAS_ENABLED: interruptor })
        const conteos = []
        bot.db.hooks.onQuery = q => { if (q.countExact) conteos.push(q.table) }
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'TINY1', personas: 4 })))
        await bot.send('la tiny para 4')
        assert.equal(bot.claude.calls.length, 1, interruptor)
        assert.match(bot.guestMessages()[0], /admite hasta 2 personas|no podemos ofrecerla|libres/, interruptor)
        if (interruptor === 'false') {
            assert.match(bot.guestMessages()[0], /admite hasta 2 personas y ustedes son 4/)
            assert.deepEqual(conteos, [], 'sin búsqueda de alternativas')
            assert.doesNotMatch(bot.guestMessages()[0], /Son opciones sujetas a confirmación/)
        }
        bot.restore()
    }
})

// ── C. Fechas flexibles ─────────────────────────────────────────────────────────────────────────────────────────

test('C1 consulta por un mes completo / fechas flexibles: respuesta útil del modelo (sin afirmar disponibilidad) pasa intacta y sin llamadas extra', async () => {
    const util = '¡Claro! Para ayudarte a elegir las fechas: ¿cuántas noches aproximadamente serían y cuántas personas viajan? Si prefieres, dime si te acomoda más a principios, mediados o fines de enero y apenas tengamos un rango tentativo lo reviso 😊'
    for (const huesped of ['¿Tienen algo en enero?', 'No tengo fechas fijas, soy flexible']) {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(util))
        await bot.send(huesped)
        assert.deepEqual(bot.guestMessages(), [util])
        assert.equal(bot.claude.calls.length, 1)
        assert.equal(bot.conv().status, 'bot')
        bot.restore()
    }
})

test('C2 consulta por un mes completo: si el modelo afirma disponibilidad del mes se corrige sin exigir fechas exactas como única salida', async () => {
    const bot = await loadBot()
    const util = 'Con gusto te ayudo a definirlas: ¿cuántas noches te gustaría quedarte y cuántas personas son? Con eso te propongo un rango para revisar.'
    bot.claude.queue.push(claudeOk('En enero tenemos disponibilidad todo el mes 😊'), claudeOk(util))
    await bot.send('¿tienen lugar en enero?')
    assert.deepEqual(bot.guestMessages(), [util])
    assert.equal(bot.claude.calls.length, 2)
    const nota = bot.claude.calls[1].body.system
    assert.match(nota, /NO exijas fechas exactas ni afirmes disponibilidad del mes/)
    assert.match(nota, /cuántas noches aproximadas/)
    bot.restore()
})

test('C3 el prompt guía a ayudar a definir fechas (sin exigir fechas exactas ni afirmar disponibilidad mensual)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Hola 😊'))
    await bot.send('hola')
    const sys = bot.claude.calls[0].body.system
    assert.match(sys, /NO digas que hay\s+ni que no hay lugar/)
    assert.match(sys, /Tampoco le exijas fechas exactas como única forma de seguir/)
    assert.match(sys, /cuántas noches aproximadas/)
    assert.doesNotMatch(sys, /pídele la fecha de llegada, la de salida \(con año\) y cuántas personas son\. NO derives/)
    bot.restore()
})

// ── D. Reintento acotado de lecturas transitorias ────────────────────────────────────────────────────────────────

const contarLecturas = (bot, tabla) => { const n = { v: 0 }; const previo = bot.db.hooks.onQuery; bot.db.hooks.onQuery = q => { if (tabla === 'core_reservations' ? esLecturaVerificacion(q) : q.table === tabla) n.v++; return previo?.(q) }; return n }

test('D1 lectura de disponibilidad con falla transitoria: UN reintento, la segunda lectura tiene éxito y el resultado es el normal', async () => {
    for (const error of [transitorio, transitorio08]) {
        const bot = await loadBot()
        let intento = 0
        bot.db.hooks.onQuery = q => (esLecturaVerificacion(q) && ++intento === 1 ? error : undefined)
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
        await bot.send('cotiza la cabaña 2')
        assert.equal(intento >= 2, true)
        assert.match(bot.guestMessages()[0], /Cabaña 2 \(hasta 4 personas\) está disponible/)
        assert.equal(bot.conv().status, 'bot')
        assert.equal(bot.karinaNotices().length, 0)
        assert.ok(bot.logs.some(l => /lectura_reintento punto=disponibilidad_unidad intento=2/.test(l)))
        assert.ok(bot.logs.some(l => /lectura_reintento punto=disponibilidad_unidad resultado=ok/.test(l)))
        bot.restore()
    }
})

test('D2 si la segunda lectura también falla: respaldo localizado + una sola derivación y una sola notificación (sin tercer intento)', async () => {
    for (const marcador of [verificar, cotizar, listar]) {
        const bot = await loadBot()
        const n = contarLecturas(bot, 'core_reservations')
        const previo = bot.db.hooks.onQuery
        bot.db.hooks.onQuery = q => (esLecturaVerificacion(q) ? (previo(q), transitorio) : undefined)
        const extra = marcador === listar ? { unit_codes: ['CAB1', 'CAB2'] } : { unit_code: 'CAB2' }
        bot.claude.queue.push(claudeOk(marcador(extra)), claudeOk('Está libre.'))
        await bot.send('consulta')
        assert.equal(n.v, 2, 'exactamente 2 lecturas: la original y UN reintento')
        assert.deepEqual(bot.guestMessages(), [T.noVerificable('es')])
        assert.equal(bot.conv().status, 'human')
        assert.equal(bot.karinaNotices().length, 1, 'una sola notificación')
        assert.equal(bot.claude.calls.length, 1)
        bot.restore()
    }
})

test('D3 errores PERMANENTES o de datos no se reintentan (una sola lectura)', async () => {
    for (const error of [permanente, { data: null, error: { message: 'bad request', status: 400 } }, { data: null, error: { message: 'x', code: '22P02' } }, { data: null, error: { message: 'x', code: 'XX000' } }]) {
        const bot = await loadBot()
        const n = contarLecturas(bot, 'core_reservations')
        const previo = bot.db.hooks.onQuery
        bot.db.hooks.onQuery = q => (esLecturaVerificacion(q) ? (previo(q), error) : undefined)
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
        await bot.send('cotiza')
        assert.equal(n.v, 1, JSON.stringify(error))
        assert.deepEqual(bot.guestMessages(), [T.noVerificable('es')])
        assert.equal(bot.karinaNotices().length, 1)
        bot.restore()
    }
    // 5xx sí es transitorio
    const bot = await loadBot()
    const n = contarLecturas(bot, 'core_reservations')
    const previo = bot.db.hooks.onQuery
    bot.db.hooks.onQuery = q => (esLecturaVerificacion(q) ? (previo(q), { data: null, error: { message: 'bad gateway', status: 502 } }) : undefined)
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
    await bot.send('cotiza')
    assert.equal(n.v, 2)
    bot.restore()
})

test('D4 sin presupuesto restante del turno: no se reintenta y se usa el respaldo localizado con derivación', async () => {
    const bot = await loadBot()
    const realNow = Date.now
    let offset = 0
    Date.now = () => realNow() + offset
    try {
        const n = contarLecturas(bot, 'core_reservations')
        const previo = bot.db.hooks.onQuery
        bot.db.hooks.onQuery = q => { if (esLecturaVerificacion(q)) { previo(q); offset = 30000; return transitorio } }
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
        await bot.send('cotiza')
        assert.equal(n.v, 1, 'quedan menos de 4 s del turno: sin segunda lectura')
        assert.ok(bot.logs.some(l => /lectura_sin_reintento punto=disponibilidad_unidad motivo=sin_presupuesto/.test(l)))
        assert.deepEqual(bot.guestMessages(), [T.noVerificable('es')])
    } finally { Date.now = realNow }
    bot.restore()
})

test('D5 propiedad del lock: si otro turno tomó la conversación antes del reintento, no se reintenta, no se responde y no se notifica', async () => {
    const bot = await loadBot()
    const n = contarLecturas(bot, 'core_reservations')
    const previo = bot.db.hooks.onQuery
    bot.db.hooks.onQuery = q => { if (esLecturaVerificacion(q)) { previo(q); bot.conv().processing_lock_until = 'lock-otro-turno'; return transitorio } }
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
    await bot.send('cotiza')
    assert.equal(n.v, 1)
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(bot.karinaNotices().length, 0)
    assert.notEqual(bot.conv().status, 'human')
    bot.restore()
})

test('D6 lectura de tarifas con falla transitoria: un reintento; si se recupera hay cotización, si no «disponible sin precio» + derivación', async () => {
    let bot = await loadBot()
    let intento = 0
    bot.db.hooks.onQuery = q => (q.table === 'core_unit_daily_rates' && ++intento === 1 ? transitorio : undefined)
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })), claudeOk('La Cabaña 2 está disponible, total $100.000.'))
    await bot.send('cotiza')
    assert.equal(intento, 2)
    assert.match(bot.guestMessages()[0], /\$100\.000/)
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()

    bot = await loadBot()
    const n = contarLecturas(bot, 'core_unit_daily_rates')
    const previo = bot.db.hooks.onQuery
    bot.db.hooks.onQuery = q => (q.table === 'core_unit_daily_rates' ? (previo(q), transitorio) : undefined)
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
    await bot.send('cotiza')
    assert.equal(n.v, 2)
    assert.match(bot.guestMessages()[0], /está disponible/)
    assert.doesNotMatch(bot.guestMessages()[0], /\$\s?\d/)
    assert.equal(bot.karinaNotices().length, 1)
    bot.restore()
})

test('D7 las ESCRITURAS nunca se reintentan: una falla al crear la reserva no se repite ni genera enlace de pago', async () => {
    const bot = await loadBot()
    const inserciones = []
    bot.db.hooks.onQuery = q => { if (q.table === 'core_reservations' && q.action === 'insert') { inserciones.push(1); return transitorio } }
    bot.claude.queue.push(claudeOk(marker('RESERVA_LISTA', { nombre: 'Ana Prueba', check_in: IN, check_out: OUT, personas: 2, unidad_codigo: 'CAB2' })))
    await bot.send('reserva la cabaña 2 a nombre de Ana Prueba, somos 2')
    assert.ok(inserciones.length <= 1, `a lo más un intento de inserción (hubo ${inserciones.length})`)
    assert.equal(pagos(bot), 0)
    bot.restore()
})

test('D8 sin fallas el camino normal no cambia: ninguna lectura adicional ni llamada extra', async () => {
    const bot = await loadBot()
    const nRes = contarLecturas(bot, 'core_reservations')
    const nTar = contarLecturas(bot, 'core_unit_daily_rates')
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
    await bot.send('cotiza')
    assert.equal(nRes.v, 1)
    assert.equal(nTar.v, 1)
    assert.equal(bot.claude.calls.length, 1) // Lote 6.4C: una sola llamada al modelo (antes 2)
    assert.ok(!bot.logs.some(l => /lectura_reintento/.test(l)))
    bot.restore()
})

test('D9 sin datos personales en los registros del reintento', async () => {
    const bot = await loadBot()
    let intento = 0
    bot.db.hooks.onQuery = q => (esLecturaVerificacion(q) && ++intento === 1 ? transitorio : undefined)
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })), claudeOk('Cabaña 2 disponible, total $100.000.'))
    await bot.send('Soy Ana Prueba, +56911111111')
    for (const l of bot.logs.filter(l => /lectura_reintento|lectura_sin_reintento/.test(l))) assert.doesNotMatch(l, /Ana|Prueba|\+56|56911111111|fetch failed/)
    bot.restore()
})

test('totalPersonas: casos puros adicionales', () => {
    assert.deepEqual(totalPersonas({ adultos: 1, ninos: 2 }), { total: 3, estado: 'ok' })
    assert.deepEqual(totalPersonas({ personas: 4 }), { total: 4, estado: 'ok' })
    assert.deepEqual(totalPersonas({ personas: null }), { total: null, estado: 'falta' })
    assert.deepEqual(totalPersonas({ personas: '2' }), { total: 2, estado: 'ok' })
})
