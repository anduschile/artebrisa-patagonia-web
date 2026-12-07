// Lote 6.1 — validador determinístico de respuestas del modelo (módulo puro).
import test from 'node:test'
import assert from 'node:assert/strict'
import { validarRespuesta, detectarIdiomaHuesped, textoRespaldo } from '../supabase/functions/whatsapp-bot/response-validator.ts'

const raw = (t, o = {}) => validarRespuesta(t, { etapa: 'raw', textosHuesped: ['Hola, quiero reservar'], ...o })
const fin = (t, o = {}) => validarRespuesta(t, { etapa: 'final', textosHuesped: ['Hola, quiero reservar'], ...o })

test('respuesta real degenerada «ΒΏ» (Beta + Omega con tónos) es inválida en ambas etapas', () => {
    for (const f of [raw, fin]) {
        const r = f('ΒΏ')
        assert.equal(r.ok, false)
        assert.ok(r.codigos.includes('ALFABETO_AJENO'), r.codigos.join())
    }
})

test('vacías, nulas, solo espacios y solo signos son inválidas', () => {
    for (const t of ['', '   \n\t ', null, undefined, 42]) assert.deepEqual(raw(t).codigos, ['VACIA'])
    for (const t of ['¿', '¿?', '...', '--', '¡!']) assert.ok(raw(t).codigos.includes('SIN_CONTENIDO'), t)
})

test('corruptas: U+FFFD, controles, mojibake, sustitutos sueltos y homoglifos dentro de una palabra', () => {
    for (const t of ['Hola \uFFFD mundo', 'Hola\u0000mundo', 'Reserva confirmada Ã¡ pero', 'Â¿Quieres reservar?', 'Hola \ud83d solo', 'Hοla, ¿para qué fechas?' /* omicron griega */, 'Привет hello'.replace('hello', 'Рlease') + ' Hоla'])
        assert.ok(raw(t, { textosHuesped: ['Привет'] }).codigos.includes('CARACTERES_CORRUPTOS'), JSON.stringify(t))
})

test('repeticiones anormales: caracteres, palabras, frases y líneas', () => {
    assert.ok(raw('Hola ' + 'a'.repeat(30)).codigos.includes('REPETICION'))
    assert.ok(raw('claro claro claro claro claro claro claro').codigos.includes('REPETICION'))
    assert.ok(raw('te confirmo ahora te confirmo ahora te confirmo ahora te confirmo ahora').codigos.includes('REPETICION'))
    assert.ok(raw('Un momento por favor\nUn momento por favor\nUn momento por favor').codigos.includes('REPETICION'))
    assert.ok(raw('Hola 😊😊😊😊😊😊😊😊😊😊').codigos.includes('REPETICION'))
})

test('truncadas: stop_reason max_tokens y construcciones abiertas; «Estas son las opciones:» es legítimo', () => {
    assert.ok(raw('Tenemos disponibilidad y el precio es', { stopReason: 'max_tokens' }).codigos.includes('TRUNCADA'))
    for (const t of ['Tenemos la cabaña 1, ', 'El total es (', '¿Para qué fechas quieres reservar? ¿', 'Mira ```código sin cerrar'])
        assert.ok(raw(t).codigos.includes('TRUNCADA'), t)
    assert.equal(raw('Estas son las opciones:').ok, true)
    assert.equal(raw('Tenemos libre del 3 al 5 de enero.', { stopReason: 'end_turn' }).ok, true)
    assert.equal(raw('Hola', { stopReason: 'stop_sequence' }).ok, true)
})

test('marcadores internos: válidos antes del procesamiento (raw) y prohibidos después (final)', () => {
    const m = '##COTIZAR##{"unit_code":"CAB1","check_in":"2027-01-10","check_out":"2027-01-12"}'
    assert.equal(raw(m).ok, true, 'marcador solo')
    assert.equal(raw(`Déjame revisar 😊 ${m}`).ok, true)
    assert.equal(raw('##DERIVAR##').ok, true)
    assert.equal(raw('Claro <!--FECHA_MENCIONADA:2027-01-10-->').ok, true)
    assert.equal(raw('¿' + m).ok, true, 'resto sin letras junto a un marcador conocido es inocuo')
    assert.ok(fin(m).codigos.includes('MARCADOR_RESIDUAL'))
    assert.ok(fin('Son $150.000 ##COTIZAR##').codigos.includes('MARCADOR_RESIDUAL'))
    assert.ok(fin('Hola <!--FECHA_MENCIONADA:2027-01-10-->').codigos.includes('MARCADOR_RESIDUAL'))
    assert.ok(raw('Hola {context_tarifas}').codigos.includes('MARCADOR_RESIDUAL'))
    assert.ok(raw('<thinking>pensando</thinking> Hola').codigos.includes('MARCADOR_RESIDUAL'))
    assert.ok(raw('Hola ##FOO##').codigos.includes('MARCADOR_RESIDUAL'), 'marcador desconocido en raw')
})

test('respuestas breves legítimas NO se rechazan', () => {
    for (const t of ['Sí', 'Sí 😊', 'Ok', 'No', 'Claro', 'Hola', 'Listo ✅', 'Gracias!', 'Sim', 'Ja', 'Yes', '👍', '2', '$150.000', 'Perfecto, gracias 🙌'])
        assert.equal(fin(t).ok, true, t)
})

test('idiomas con alfabeto latino: español, inglés, alemán y portugués', () => {
    const textos = [
        '¡Hola! Tenemos la Cabaña 1 libre del 10 al 12 de enero. El total es $150.000 😊',
        'Hello! The cabin is available from January 10 to 12. The total is $150,000.',
        'Hallo! Die Hütte ist vom 10. bis 12. Januar frei. Der Gesamtpreis beträgt 150.000 CLP. Größe: 6 Personen.',
        'Olá! A cabana está disponível de 10 a 12 de janeiro. O valor total é $150.000. Será um prazer receber você 😊',
    ]
    for (const t of textos) { assert.equal(raw(t).ok, true, t); assert.equal(fin(t).ok, true, t) }
})

test('alfabetos no latinos válidos cuando el huésped escribe en ese alfabeto (o la respuesta mezcla latino)', () => {
    assert.equal(fin('Привет! Кабана свободна с 10 по 12 января. Итого $150.000.', { textosHuesped: ['Здравствуйте, хочу забронировать'] }).ok, true)
    assert.equal(fin('Γεια σας! Η καμπίνα είναι διαθέσιμη.', { textosHuesped: ['Γεια σας, θέλω κράτηση'] }).ok, true)
    assert.equal(fin('مرحبا! الكابينة متاحة من 10 إلى 12 يناير.', { textosHuesped: ['مرحبا أريد الحجز'] }).ok, true)
    assert.equal(fin('你好！小木屋 1月10日至12日有空房。总价 $150.000。', { textosHuesped: ['你好，我想预订'] }).ok, true)
    // Respuesta latina a un huésped que escribió en otro alfabeto: válida.
    assert.equal(fin('Hello! The cabin is free.', { textosHuesped: ['Здравствуйте'] }).ok, true)
    // Mensaje con una palabra griega citada dentro de texto latino: válido.
    assert.equal(fin('La palabra «Ελλάδα» significa Grecia en griego.').ok, true)
})

test('alfabeto ajeno: respuesta solo en un alfabeto que no es latino ni el del huésped', () => {
    assert.ok(fin('Γεια σας, καλώς ήρθατε στην Arte Brisa'.replace(/[A-Za-z ]+/g, ' ').trim()).codigos.includes('ALFABETO_AJENO'))
    assert.ok(fin('Здравствуйте, хотите забронировать?', { textosHuesped: ['Hola'] }).codigos.includes('ALFABETO_AJENO'))
})

test('detección del idioma del mensaje de respaldo', () => {
    assert.equal(detectarIdiomaHuesped('Hola, quiero reservar una cabaña'), 'es')
    assert.equal(detectarIdiomaHuesped('Hello, do you have availability for 2 nights?'), 'en')
    assert.equal(detectarIdiomaHuesped('Hallo, haben Sie ein Zimmer frei? Danke'), 'de')
    assert.equal(detectarIdiomaHuesped('Olá, gostaria de reservar um quarto, obrigado'), 'pt')
    assert.equal(detectarIdiomaHuesped('👍'), 'es')
    assert.equal(detectarIdiomaHuesped(''), 'es')
    for (const i of ['es', 'en', 'de', 'pt']) { const t = textoRespaldo(i); assert.equal(fin(t).ok, true, `el respaldo ${i} es válido`); assert.doesNotMatch(t, /##/) }
})
