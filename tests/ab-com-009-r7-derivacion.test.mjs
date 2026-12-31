// AB-COM-009 R7: derivación pedida por el MODELO con una llegada inmediata en duda. index.ts REAL, reloj controlado y proveedores simulados; datos ficticios.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk } from './helpers/bot-harness.mjs'

test.afterEach(() => mock.timers.reset())

const CONTACTO = 'https://wa.me/56933333333'
const PASO1 = 'Hola, es una prueba interna. Somos 2 y no viajan niños. Acabamos de llegar a Puerto Natales y necesitamos dormir ahora.'
// Texto del modelo observado en producción v104 (31-dic-2026, 10:45).
const MODELO = '¡Hola, bienvenidos a Puerto Natales! Para dormir ahora tomaríamos la noche en curso, desde el 30 de diciembre de 2026 hasta el 31 de diciembre de 2026 (o más noches si quieren quedarse). Les paso de inmediato con mi equipo para que les atiendan con urgencia y les confirmen qué alojamiento hay libre ahora mismo.'
const JSONES = {
    'JSON válido': ' ##DERIVAR##{"resumen":"noche del 30 al 31, 2 noches, hay alojamiento","tipo":"solicitud_modelo"}',
    'JSON inválido (como en producción: sólo falla parseDerivar)': ' ##DERIVAR##{"resumen":"dicen "ahora""}',
    'JSON cortado (pasa por la recuperación de respuesta inválida)': ' ##DERIVAR##{"resumen":"noche del 30',
    'sin JSON': ' ##DERIVAR##',
}

const escenario = (nombre, fn, hora = '2026-12-31T10:45:00-03:00') => test(nombre, async () => {
    mock.timers.reset()
    mock.timers.enable({ apis: ['Date'], now: new Date(hora).getTime() })
    const b = await loadBot({ KARINA_CONTACTO_PASAJEROS: '+56933333333' })
    try { await fn(b) } finally { b.restore() }
})
const turno = async (b, texto, modelo) => {
    mock.timers.tick(30000)
    b.claude.queue.length = 0
    b.claude.queue.push(claudeOk(modelo))
    await b.send(texto)
    return b.guestMessages().at(-1)
}
const correos = b => b.sent.resend.filter(r => r.to?.[0] !== 'jose@test.invalid')
const corto = b => JSON.parse(b.karinaNotices().at(-1).params.get('ContentVariables'))['3']
const sinEfectos = b => {
    assert.equal(b.db.reservations.length, 0, 'sin solicitudes ni retenciones')
    assert.equal(b.db.guests.length, 0)
    assert.equal(b.sent.other.filter(u => u.includes('create-payment')).length, 0, 'sin enlaces')
}
const unAvisoUrgente = b => {
    assert.equal(b.conv().status, 'human')
    assert.equal(b.karinaNotices().length, 1, 'un solo WhatsApp a Karina')
    assert.equal(correos(b).length, 1, 'un solo correo a Karina')
    const [mail] = correos(b)
    assert.match(mail.subject, /^URGENTE: llegada inmediata/)
    assert.match(mail.text, /URGENTE: LLEGADA INMEDIATA/)
    assert.match(corto(b), /^URGENTE: llegada inmediata \| Dijo: «/)
    assert.ok(corto(b).length <= 700)
    for (const s of [mail.text, corto(b)]) assert.doesNotMatch(s, /hay alojamiento|2 noches|Nota del asistente|Noche comercial/, 'nada del modelo')
}
const textoServidor = r => {
    assert.match(r, /Todavía no tengo claro qué noche necesitan ni qué día salen/)
    assert.doesNotMatch(r, /30 de diciembre|31 de diciembre|noche en curso|\bnoches\b|alojamiento hay libre|de inmediato|Ref\.|\$\d/)
    assert.ok(r.includes(CONTACTO), 'contacto de Karina (AB-COM-008)')
    assert.equal(r.split(CONTACTO).length, 2, 'una sola vez')
}

for (const [nombre, json] of Object.entries(JSONES)) {
    escenario(`paso 1 de producción, ##DERIVAR## con ${nombre}: texto del servidor y aviso urgente en ambos canales`, async b => {
        const r = await turno(b, PASO1, MODELO + json)
        textoServidor(r)
        assert.match(r, /Anoté: 2 personas\./)
        assert.equal(b.guestMessages().length, 1)
        unAvisoUrgente(b)
        const mail = correos(b)[0].text
        const [dicho, interpretado] = [mail.indexOf('PROPORCIONADO POR EL CLIENTE'), mail.indexOf('INTERPRETADO POR EL BOT')]
        assert.ok(dicho > 0 && interpretado > dicho)
        const proporcionado = mail.slice(dicho, interpretado)
        assert.ok(proporcionado.includes(`Llegada expresada (textual): «${PASO1}»`), proporcionado)
        assert.match(proporcionado, /Total de huéspedes: 2/)
        assert.doesNotMatch(proporcionado, /30 dic|31 dic/, 'las noches posibles no figuran como dichas')
        assert.match(mail.slice(interpretado), /noche NO acreditada: podría ser la que empezó el 30 dic 2026 o desde el 31 dic 2026/)
        assert.match(mail, /PENDIENTE\n- noche que necesita\n- día de salida/)
        assert.match(corto(b), /2 pers\. \| Noche y día de salida: PENDIENTES/)
        sinEfectos(b)
    })
}

escenario('camas y hora dichas llegan a los dos canales', async b => {
    const r = await turno(b, 'Somos 4, llegamos ahora a las 2 de la mañana y necesitamos 3 camas', MODELO + JSONES['JSON inválido (como en producción: sólo falla parseDerivar)'])
    assert.match(r, /4 personas, 3 camas \(sin comprobar\)/)
    unAvisoUrgente(b)
    assert.match(corto(b), /Hora de llegada: 02:00 \| 4 pers\. \| pide 3 camas \(sin comprobar\)/)
    assert.match(correos(b)[0].text, /Hora de llegada: 02:00/)
    assert.match(correos(b)[0].text, /3 camas \(solicitado, sin comprobar\)/)
    sinEfectos(b)
}, '2026-12-31T02:05:00-03:00')

escenario('en estado human los mensajes siguientes quedan en silencio: sin respuesta, modelo ni avisos nuevos', async b => {
    await turno(b, PASO1, MODELO + JSONES['sin JSON'])
    const llamadas = b.claude.calls.length
    for (const m of ['Sí, confirmo', '¿Hay alguien?', 'Acabamos de llegar y necesitamos dormir ahora.']) await turno(b, m, MODELO + JSONES['sin JSON'])
    assert.equal(b.guestMessages().length, 1)
    assert.equal(b.claude.calls.length, llamadas)
    unAvisoUrgente(b)
    sinEfectos(b)
})

escenario('derivación del modelo después de la pregunta de aclaración: misma respuesta del servidor y urgencia', async b => {
    const primera = await turno(b, PASO1, '##RESERVA_LISTA##{"check_in":"2026-12-31","check_out":"2027-01-01","unit_code":"CAB2","nombre":"Prueba Interna","personas":2}')
    assert.match(primera, /necesito aclarar la noche/)
    assert.equal(b.karinaNotices().length, 0)
    textoServidor(await turno(b, 'no sé, lo que sea', MODELO + JSONES['JSON válido']))
    unAvisoUrgente(b)
    sinEfectos(b)
})

const NORMAL = 'Lamento el inconveniente, lo paso al equipo para que lo revise.'
for (const [nombre, mensaje, hora] of [
    ['una queja de día', 'Quiero reclamar por un cobro de mi estadía anterior', '2026-12-31T15:00:00-03:00'],
    ['una queja de madrugada sin llegada', 'Quiero reclamar por un cobro de mi estadía anterior', '2026-12-31T02:00:00-03:00'],
    ['una llegada en una fecha futura', 'Llegamos el 11 de mayo de 2027 y queremos factura de empresa', '2026-12-31T10:45:00-03:00'],
]) {
    escenario(`derivación normal (${nombre}): conserva texto, motivo y asunto`, async b => {
        const r = await turno(b, mensaje, `${NORMAL} ##DERIVAR##{"resumen":"pide revisión"}`)
        assert.ok(r.startsWith(NORMAL), r)
        assert.ok(r.includes(CONTACTO))
        assert.equal(b.karinaNotices().length, 1)
        assert.equal(correos(b).length, 1)
        assert.equal(correos(b)[0].subject, 'Chat requiere atención humana')
        assert.match(correos(b)[0].text, /Nota del asistente \(no verificada\): pide revisión/)
        assert.doesNotMatch(correos(b)[0].text + corto(b), /URGENTE/)
    }, hora)
}

escenario('un cambio sobre una estadía futura hecho de madrugada no se trata como llegada inmediata', async b => {
    const propuesta = await turno(b, 'Hola, quiero reservar la Cabaña 2 del 11 al 13 de mayo de 2027, somos 2 sin niños, a nombre de Prueba Interna.', '##RESERVA_LISTA##{"check_in":"2027-05-11","check_out":"2027-05-13","unit_code":"CAB2","unidad_codigo":"CAB2","unit_codes":["CAB2"],"nombre":"Prueba Interna","personas":2}')
    assert.match(propuesta, /Ref\./)
    const r = await turno(b, 'Perdón, mejor una noche menos.', `${NORMAL} ##DERIVAR##{"resumen":"cambia la duración"}`)
    assert.ok(r.startsWith(NORMAL), r)
    assert.equal(correos(b)[0].subject, 'Chat requiere atención humana')
    sinEfectos(b)
}, '2026-12-31T02:00:00-03:00')
