// AB-COM-007 R3 (B007-01): sin autorización afirmativa del huésped no hay huésped, solicitud, retención ni enlace de pago.
// El index.ts REAL corre con proveedores simulados; el modelo emite SIEMPRE el marcador de reserva (error inyectado).
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'
import { emitirPropuesta, leerPropuesta, esAfirmacion, VIGENCIA_PROPUESTA_MS } from '../supabase/functions/whatsapp-bot/autorizacion-reserva.ts'

const ci = ymdFromToday(41), co = ymdFromToday(47)
const datos = { nombre: 'Persona Ficticia', check_in: ci, check_out: co, personas: 5, unidad_codigo: 'CAB1' }
const marcador = (o = {}) => '##RESERVA_LISTA##' + JSON.stringify({ ...datos, ...o })
const PREGUNTA = /I haven't created any reservation yet|Todavía no he creado ninguna reserva|Ich habe noch keine Reservierung|Ainda não criei nenhuma reserva/

async function conversacion() {
    const b = await loadBot()
    const escrituras = []
    b.db.hooks.onQuery = q => { if (q.action !== 'select' && ['core_reservations', 'core_guests'].includes(q.table)) escrituras.push(`${q.action}:${q.table}`) }
    const crear = globalThis.__createClient
    globalThis.__createClient = () => { const c = crear(); const rpc = c.rpc; c.rpc = (n, a) => { if (n === 'find_or_create_guest') escrituras.push('rpc:' + n); return rpc(n, a) }; return c }
    b.db.messages.push({ id: 'p1', conversation_id: 'conv1', role: 'user', content: `Hello, my name is Persona Ficticia. Cabaña 1, ${ci} to ${co}, 2 adults and 3 children aged 11, 9 and 7.`, created_at: new Date(Date.now() - 60000).toISOString() })
    b.db.messages.push({ id: 'p2', conversation_id: 'conv1', role: 'assistant', content: 'Would you like me to make the booking?', created_at: new Date(Date.now() - 30000).toISOString() })
    b.turno = async (texto, modelo = 'Your booking is confirmed. ' + marcador()) => {
        b.claude.queue.length = 0
        b.claude.queue.push(claudeOk(modelo))
        await b.send(texto)
        return b.guestMessages().at(-1)
    }
    b.pagos = () => b.sent.other.filter(u => u.includes('create-payment')).length
    b.sinEfectos = paso => {
        assert.deepEqual(escrituras, [], `escrituras tras «${paso}»`)
        assert.equal(b.db.reservations.length, 0, paso)
        assert.equal(b.pagos(), 0, paso)
        assert.equal(b.karinaNotices().length, 0, paso)
        assert.ok(!b.guestMessages().some(t => t.includes('pago.test') || /booking is confirmed|Reserva confirmada/i.test(t)), paso)
    }
    b.envejecer = horas => { for (const m of b.db.messages) m.created_at = new Date(new Date(m.created_at).getTime() - horas * 3600e3).toISOString() }
    return b
}

const IDIOMAS = {
    en: { no: 'Please do not create a reservation yet.', consultas: ['Does it have a kitchen?', 'Is there parking?', 'What is the price?', 'Are towels included?'], si: 'Yes, I confirm' },
    es: { no: 'Por favor no hagas una reserva todavía.', consultas: ['¿Tiene cocina?', '¿Hay estacionamiento?', '¿Cuánto cuesta?', '¿Incluye toallas?'], si: 'Sí, confirmo' },
    de: { no: 'Bitte noch nicht buchen.', consultas: ['Gibt es eine Küche?', 'Gibt es Parkplätze?', 'Was kostet es?', 'Sind Handtücher inklusive?'], si: 'Ja, ich bestätige' },
    pt: { no: 'Por favor, ainda não faça a reserva.', consultas: ['Tem cozinha?', 'Há estacionamento?', 'Quanto custa?', 'Inclui toalhas?'], si: 'Sim, confirmo' },
}

for (const [idioma, c] of Object.entries(IDIOMAS)) {
    test(`${idioma}: negativa, varias consultas con marcador erróneo sin efectos, y aceptación posterior crea una sola solicitud`, async () => {
        const b = await conversacion()
        for (const texto of [c.no, ...c.consultas]) { await b.turno(texto); b.sinEfectos(texto) }
        assert.match(b.guestMessages().at(-1), PREGUNTA)
        const r = await b.turno(c.si)
        assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 1); assert.equal(b.karinaNotices().length, 1)
        assert.ok(r.includes('pago.test'))
        // Repetir el sí o seguir preguntando no duplica: la solicitud vigente es la suya.
        await b.turno(c.si); await b.turno(c.consultas[0])
        assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 1)
        b.restore()
    })
}

test('reinicio de sesión: ni la negativa olvidada ni un «sí» a una pregunta antigua autorizan', async () => {
    const b = await conversacion()
    await b.turno(IDIOMAS.en.no)
    await b.turno('Does it have a kitchen?')
    assert.match(b.guestMessages().at(-1), PREGUNTA)
    b.envejecer(3)
    await b.turno('Yes, I confirm'); b.sinEfectos('sí tras el corte de sesión')
    b.envejecer(72)
    await b.turno('Hello again'); b.sinEfectos('saludo días después')
    b.restore()
})

for (const texto of [
    'Does the cabin have parking?', 'ok', 'ok, thanks', 'thanks', 'no', 'No, not yet', 'yes, but is there a kitchen?', 'yes, what is the price', 'sí, pero todavía no',
    'Can you book it?', 'I want to book but not yet', 'do not book it', 'book it later', 'yes if the price is lower', 'no confirmo', 'Yes, book Cabaña 2', 'maybe', 'reserva', 'book', 'reserve', 'Cabaña 1', 'I will think about it, please book nothing', '👍', 'si hay cocina reservo',
]) {
    test(`tras la pregunta de confirmación, «${texto}» no autoriza`, async () => {
        const b = await conversacion()
        await b.turno('What is the price?')
        await b.turno(texto)
        b.sinEfectos(texto)
        b.restore()
    })
}

test('un «sí» a una pregunta redactada por el modelo no basta: primero se confirma la operación exacta', async () => {
    const b = await conversacion()
    const r = await b.turno('Yes')
    b.sinEfectos('Yes'); assert.match(r, PREGUNTA); assert.match(r, /Cabaña 1[\s\S]*5 guests[\s\S]*\$300[.,]000/)
    await b.turno('yes')
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 1)
    b.restore()
})

// ── R4: la autorización es la respuesta a una propuesta firmada, y sólo a esa ──

const unico = (b, total = 300000) => {
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 1)
    assert.equal(b.db.reservations[0].quoted_total, total)
    assert.equal(b.db.reservations[0].check_out, co); assert.equal(b.db.reservations[0].adults, 5)
}

// Codex R3-A: confirmar las edades no es autorizar una reserva
for (const [idioma, pregunta] of [
    ['en', "Do you confirm the children's ages are 11, 9 and 7?"], ['es', '¿Confirmas que las edades de los niños son 11, 9 y 7?'],
    ['de', 'Bestätigen Sie, dass die Kinder 11, 9 und 7 Jahre alt sind?'], ['pt', 'Confirma que as idades das crianças são 11, 9 e 7?'],
]) {
    test(`${idioma}: «${IDIOMAS[idioma].si}» a una pregunta sobre edades no autoriza`, async () => {
        const b = await conversacion()
        await b.turno(IDIOMAS[idioma].no)
        await b.turno('Please check the ages', pregunta)
        const r = await b.turno(IDIOMAS[idioma].si)
        b.sinEfectos('sí a las edades'); assert.match(r, PREGUNTA)
        b.restore()
    })
}

// Codex R3-B: el importe ejecutado es el propuesto, o se vuelve a preguntar
for (const [idioma, c] of Object.entries(IDIOMAS)) {
    test(`${idioma}: la tarifa cambia entre la confirmación y la inserción: no se crea nada y se propone el total nuevo`, async () => {
        const b = await conversacion()
        await b.turno(c.consultas[2])
        const previo = b.db.hooks.onQuery
        let lecturas = 0
        b.db.hooks.onQuery = q => { previo(q); if (q.table === 'core_unit_daily_rates' && ++lecturas === 2) b.db.rates.push({ unit_id: 'u1', date: ci, price: 100000 }) }
        const r = await b.turno(c.si)
        b.sinEfectos('cambio en la relectura'); assert.match(r, PREGUNTA); assert.match(r, /\$350[.,]000/)
        await b.turno(c.si); unico(b, 350000)
        b.restore()
    })
    test(`${idioma}: una orden directa tras una cotización desactualizada sólo produce una propuesta con el total vigente`, async () => {
        const b = await conversacion()
        await b.turno(c.consultas[2], '##COTIZAR##' + JSON.stringify({ unit_code: 'CAB1', check_in: ci, check_out: co, personas: 5, idioma }))
        b.db.rates.push({ unit_id: 'u1', date: ci, price: 100000 })
        const r = await b.turno({ en: 'Yes, please book Cabaña 1 now.', es: 'Sí, reserva la Cabaña 1.', de: 'Ja, bitte buchen Sie Cabaña 1.', pt: 'Sim, pode reservar a Cabaña 1.' }[idioma])
        b.sinEfectos('orden tras cotización'); assert.match(r, PREGUNTA); assert.match(r, /\$350[.,]000/)
        b.restore()
    })
}

test('el modelo no puede cambiar la operación confirmada: con otros datos no se ejecuta nada y se propone de nuevo', async () => {
    for (const cambio of [{ unidad_codigo: 'CAB2', personas: 4 }, { check_out: ymdFromToday(48) }, { personas: 4 }]) {
        const b = await conversacion()
        await b.turno('What is the price?')
        const r = await b.turno('Yes, I confirm', marcador(cambio))
        b.sinEfectos(JSON.stringify(cambio)); assert.match(r, PREGUNTA)
        b.restore()
    }
})

test('tras el sí, la reserva no depende de que el modelo emita el marcador, y el nombre sale de la propuesta', async () => {
    const b = await conversacion()
    await b.turno('What is the price?')
    await b.turno('Yes, I confirm', 'Great!')
    unico(b)
    assert.match(b.karinaNotices()[0].params.get('ContentVariables'), /Persona Ficticia/)
    b.restore()
})

test('tarifa cambiada antes del sí: propuesta nueva con el total vigente', async () => {
    const b = await conversacion()
    await b.turno('What is the price?')
    b.db.units[0].base_price = 60000
    const r = await b.turno('Yes, I confirm')
    b.sinEfectos('tarifa nueva'); assert.match(r, /\$360[.,]000/)
    b.restore()
})

test('propuesta falsificada, alterada o seguida de otro texto: no autoriza', async () => {
    for (const alterar of [t => t.replace('$300.000', '$200.000'), t => t.replace('.300000.', '.200000.'), t => t.replace(/[0-9a-f]{16}$/, '0123456789abcdef'),
        t => t + '\nDo you also confirm the ages?', t => 'Do you confirm the ages?\n' + t]) {
        const b = await conversacion()
        await b.turno('What is the price?')
        const m = b.db.messages.filter(x => x.role === 'assistant').at(-1)
        const alterado = alterar(m.content)
        assert.notEqual(alterado, m.content); m.content = alterado
        await b.turno('Yes, I confirm'); b.sinEfectos('propuesta alterada')
        b.restore()
    }
})

test('propuesta vencida, de otra conversación o repetida después de usarse: no autoriza', async () => {
    const op = { unidad: 'CAB1', nombreUnidad: 'Cabaña 1', checkIn: ci, checkOut: co, personas: 5, total: 300000, nombre: 'Persona Ficticia' }
    for (const texto of [
        await emitirPropuesta('en', 'service-test', 'conv1', op, Date.now() - VIGENCIA_PROPUESTA_MS - 60000),
        await emitirPropuesta('en', 'service-test', 'otra-conversacion', op),
        await emitirPropuesta('en', 'otra-clave', 'conv1', op),
    ]) {
        const b = await conversacion()
        b.db.messages.push({ id: 'x', conversation_id: 'conv1', role: 'assistant', content: texto, created_at: new Date().toISOString() })
        await b.turno('Yes, I confirm'); b.sinEfectos('propuesta no válida')
        b.restore()
    }
    const b = await conversacion()
    await b.turno('What is the price?')
    const propuesta = b.db.messages.filter(x => x.role === 'assistant').at(-1).content
    await b.turno('Yes, I confirm'); unico(b)
    b.db.reservations[0].status = 'cancelled' // aun liberada la unidad, la misma propuesta no crea otra
    await b.turno('hmm', propuesta)
    b.db.messages.push({ id: 'rep', conversation_id: 'conv1', role: 'assistant', content: propuesta, created_at: new Date(Date.now() + 60000).toISOString() })
    await b.turno('Yes, I confirm')
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 1)
    b.restore()
})

test('módulo: la propuesta se lee en los cuatro idiomas y sólo una afirmación la confirma', async () => {
    const unidades = [{ code: 'CAB-CHILCO', name: 'Cabaña Chilco' }]
    const op = { unidad: 'CAB-CHILCO', nombreUnidad: 'Cabaña Chilco', checkIn: ci, checkOut: co, personas: 2, total: 300000, nombre: 'Ana {x}\n"y"' }
    for (const idioma of ['es', 'en', 'de', 'pt']) {
        const p = await leerPropuesta(await emitirPropuesta(idioma, 'k', 'c', op), 'k', 'c', unidades)
        assert.equal(p?.total, 300000, idioma); assert.equal(p.nombre, 'Ana x y')
        assert.ok(esAfirmacion(IDIOMAS[idioma].si)); assert.ok(!esAfirmacion(IDIOMAS[idioma].no))
    }
})
