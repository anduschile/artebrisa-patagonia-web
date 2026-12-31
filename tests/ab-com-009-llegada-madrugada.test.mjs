// AB-COM-009: llegada de madrugada (noche comercial anterior). El index.ts REAL corre con reloj controlado y proveedores simulados:
// no hay reservas, pagos ni mensajes reales. Datos ficticios.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, claudeErr, pedirConfirmacion } from './helpers/bot-harness.mjs'
import { ventanaNocheAnterior, nocheEnCurso, horasDichas, camasPedidas, preguntaPorMotivo } from '../supabase/functions/whatsapp-bot/noche-en-curso.ts'
import { fechasDelMensaje, extraerFicha } from '../supabase/functions/whatsapp-bot/continuidad.ts'
import { T } from '../supabase/functions/whatsapp-bot/verificacion-comercial.ts'

// Chile en diciembre/enero es UTC-3
const chile = s => new Date(`${s}-03:00`).getTime()
function reloj(s) {
    mock.timers.reset()
    mock.timers.enable({ apis: ['Date'], now: chile(s) })
}
test.afterEach(() => mock.timers.reset())

const marcador = (tipo, extra) => `##${tipo}##${JSON.stringify(extra)}`
const listar = (ci, co, extra = {}) => marcador('LISTAR_PRECIOS', { check_in: ci, check_out: co, unit_codes: [], ...extra })
const verificar = (ci, co, extra = {}) => marcador('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB2', check_in: ci, check_out: co, ...extra })

async function bot(env) {
    const b = await loadBot(env)
    const escrituras = []
    b.db.hooks.onQuery = q => { if (q.action !== 'select' && ['core_reservations', 'core_guests'].includes(q.table)) escrituras.push(`${q.action}:${q.table}`) }
    b.turno = async (texto, ...modelo) => {
        b.claude.queue.length = 0
        b.claude.queue.push(...modelo.map(m => typeof m === 'string' ? claudeOk(m) : m))
        await b.send(texto)
        return b.guestMessages().at(-1)
    }
    b.sinEfectos = () => {
        assert.deepEqual(escrituras, [], 'sin escrituras de huéspedes ni reservas')
        assert.equal(b.sent.other.filter(u => u.includes('create-payment')).length, 0, 'sin enlaces de pago')
    }
    b.resumen = () => b.db.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
    return b
}

// ── Conversación documentada (30-dic 00:31–00:38), reproducida sin datos reales ──

async function hastaLaPrecision(b) {
    reloj('2026-12-30T00:31:00')
    await b.turno('Hola, quisiera información de alojamiento', '¡Hola! ¿Para qué fechas y cuántas personas?')
    reloj('2026-12-30T00:32:00')
    await b.turno('Llegamos a Natales y necesitamos dormir', '¿Cuántas personas son?')
    reloj('2026-12-30T00:33:00')
    await b.turno('Somos dos personas, necesitamos dos camas', '¿Me dices la hora de llegada y el día de salida?')
    reloj('2026-12-30T00:35:00')
    return await b.turno('Llegamos hoy 30 de diciembre a las 01:30 y salimos el 30 de diciembre a las 11:00',
        'Entonces sería la noche del 29 al 30 de diciembre de 2026. ¿Me lo confirmas?\n<!--FECHA_MENCIONADA:2026-12-29-->')
}

test('documentada: confirmar la noche 29→30 deriva a Karina en un turno, con todos los datos y sin repetir preguntas', async () => {
    const b = await bot({ KARINA_CONTACTO_PASAJEROS: '+56933333333' })
    const previa = await hastaLaPrecision(b)
    assert.match(previa, /noche del 29 al 30/, 'la fecha de ayer no se toma por un error de año')
    reloj('2026-12-30T00:35:56')
    const r = await b.turno('Sí, confirmado', listar('2026-12-29', '2026-12-30', { personas: 2 }))

    assert.match(r, /llegando el 30 de diciembre de 2026 a las 01:30/)
    assert.match(r, /del 29 de diciembre de 2026 al 30 de diciembre de 2026/)
    assert.match(r, /para 2 personas/)
    assert.match(r, /2 camas; todavía no está comprobado/)
    assert.match(r, /no creé ninguna solicitud ni enlace de pago nuevo/i)
    assert.doesNotMatch(r, /no hay nada reservado/i)
    assert.match(r, /wa\.me\/56933333333/, 'contacto de Karina (AB-COM-008)')
    assert.doesNotMatch(r, /confirmas las fechas|\$\d/)
    assert.equal(b.conv().status, 'human')
    assert.equal(b.karinaNotices().length, 1)

    const s = b.resumen()
    for (const parte of [/Llegada física: 30 dic 2026 a las 01:30/, /Salida: 30 dic 2026 a las 11:00/, /Noche comercial: 29 dic 2026 → 30 dic 2026/,
        /Total de huéspedes: 2/, /2 camas \(solicitado, sin comprobar\)/, /URGENTE/, /necesitamos dos camas/, /CAB2 libre \(leído ahora, no ofrecida\)/]) assert.match(s, parte)
    assert.doesNotMatch(s, /salida pendiente|fecha de entrada y de salida|fecha de salida \(o/)
    const whatsapp = b.karinaNotices()[0].params.get('ContentVariables')
    assert.match(whatsapp, /URGENTE madrugada: llega 30 dic 2026 01:30, noche 29 dic 2026→30 dic 2026, sale 11:00/)
    assert.match(whatsapp, /2 camas/)

    await b.turno('¿Hola?')
    assert.equal(b.guestMessages().at(-1), r, 'derivada: el bot no vuelve a preguntar')
    b.sinEfectos()
    b.restore()
})

test('documentada con la API de Claude caída (HTTP 400): el resumen conserva llegada, noche, personas y camas', async () => {
    const b = await bot()
    await hastaLaPrecision(b)
    reloj('2026-12-30T00:38:31')
    await b.turno('Sí', claudeErr(400, '{"type":"error","error":{"type":"invalid_request_error","message":"x"}}'))
    assert.equal(b.conv().status, 'human')
    const s = b.resumen()
    for (const parte of [/Llegada física: 30 dic 2026 a las 01:30/, /Noche comercial: 29 dic 2026 → 30 dic 2026/, /Total de huéspedes: 2/, /2 camas/]) assert.match(s, parte)
    b.sinEfectos()
    b.restore()
})

test('el prompt lleva la hora sólo antes del check-out', async () => {
    const b = await bot()
    reloj('2026-12-30T00:35:00')
    await b.turno('Hola', 'Hola')
    assert.match(b.claude.calls[0].body.system, /son las 00:35 del 2026-12-30[\s\S]*2026-12-29 al 2026-12-30/)
    reloj('2026-12-30T11:00:00')
    await b.turno('Hola', 'Hola')
    assert.doesNotMatch(b.claude.calls.at(-1).body.system, /HORA ACTUAL/)
    b.restore()
})

test('una hora de madrugada de una estadía futura no marca el resumen como llegada de hoy', async () => {
    const b = await bot()
    reloj('2026-12-30T09:00:00')
    await b.turno('Del 10 al 12 de febrero, nuestro vuelo llega a las 1:30, tengo un reclamo', 'Te va a escribir el equipo. ##DERIVAR##')
    assert.equal(b.conv().status, 'human')
    assert.doesNotMatch(b.resumen(), /URGENTE|Noche comercial/)
    b.restore()
})

// ── Regla (módulo puro) ──

test('ventana: medianoche, límite del check-out y cambio de año', () => {
    assert.equal(ventanaNocheAnterior(new Date(chile('2026-12-29T23:59:00'))), null)
    assert.equal(ventanaNocheAnterior(new Date(chile('2026-12-30T00:00:00'))).ayer, '2026-12-29')
    assert.equal(ventanaNocheAnterior(new Date(chile('2026-12-30T10:59:00'))).ayer, '2026-12-29')
    assert.equal(ventanaNocheAnterior(new Date(chile('2026-12-30T11:00:00'))), null)
    assert.equal(ventanaNocheAnterior(new Date(chile('2027-01-01T00:30:00'))).ayer, '2026-12-31')
})

test('regla: sólo la noche en curso y con respaldo de lo que dijo el huésped', () => {
    const instante = chile('2026-12-30T00:35:00')
    const n = (checkIn, checkOut, textos, extra = {}) => nocheEnCurso({ checkIn, checkOut, instante: new Date(instante), textos, ...extra })
    const esperada = { checkIn: '2026-12-29', checkOut: '2026-12-30', llegada: '2026-12-30' }
    assert.deepEqual(n('2026-12-29', '2026-12-30', ['llego a las 1:30']), esperada)
    assert.deepEqual(n('2026-12-29', '2027-01-02', ['necesito dormir esta noche']), { ...esperada, checkOut: '2027-01-02' })
    assert.deepEqual(n('2026-12-30', '2026-12-30', ['llego de madrugada y salgo hoy']), esperada)
    assert.deepEqual(n('2027-12-29', '2027-12-30', ['del 29 al 30'], { fichaCheckIn: '2026-12-29' }), esperada)
    assert.equal(n('2027-12-29', '2027-12-30', ['del 29 al 30 de diciembre de 2027'], { fichaCheckIn: '2026-12-29' }), null)
    assert.equal(n('2026-12-29', '2026-12-30', ['quiero reservar']), null, 'ayer sin respaldo')
    assert.equal(n('2026-12-28', '2026-12-30', ['llego a las 1:30']), null, 'anteayer sigue siendo pasado')
    assert.equal(n('2026-12-28', '2026-12-29', ['anoche']), null)
    assert.equal(n('2026-12-30', '2026-12-30', ['quiero reservar']), null, 'mismo día sin contexto')
    assert.equal(n('2026-12-30', '2026-12-31', ['llego a las 1:30']), null, 'hoy → mañana no se desplaza')
    assert.equal(nocheEnCurso({ checkIn: '2026-12-29', checkOut: '2026-12-30', instante: new Date(chile('2026-12-30T11:00:00')), textos: ['llego a las 1:30'] }), null)
})

test('fechas escritas de madrugada: ni año siguiente ni estadía de un año', () => {
    assert.deepEqual(fechasDelMensaje('del 29 al 30 de diciembre', '2026-12-30', '2026-12-29').checkIn, '2026-12-29')
    assert.equal(fechasDelMensaje('del 29 al 30 de diciembre', '2026-12-30').checkIn, '2027-12-29', 'fuera de la ventana no cambia')
    assert.equal(fechasDelMensaje('31 de diciembre al 1 de enero', '2027-01-01', '2026-12-31').checkIn, '2026-12-31')
    const mismoDia = fechasDelMensaje('llego 30/12 y salgo 30/12', '2026-12-30', '2026-12-29')
    assert.ok(!mismoDia?.checkOut, 'sin rango de un año')
    assert.equal(fechasDelMensaje('mañana 2 noches', '2026-12-30', '2026-12-29').checkIn, '2026-12-31', '«mañana» se cuenta desde hoy')
    const ficha = extraerFicha([{ role: 'user', content: 'del 29 al 30 de diciembre, 2 camas', created_at: '2026-12-30T03:35:00Z' }], '2026-12-30')
    assert.equal(ficha.checkIn, '2026-12-29')
    assert.deepEqual(ficha.preferencias, ['2 camas (solicitado, sin comprobar)'])
})

test('horas y camas en cuatro idiomas', () => {
    assert.deepEqual(horasDichas(['Llegamos a las 1:30 y salimos a las 11']), { llegada: '01:30', salida: '11:00' })
    assert.deepEqual(horasDichas(['We arrive at 1:30 am and leave at 11:00']), { llegada: '01:30', salida: '11:00' })
    assert.deepEqual(horasDichas(['Wir kommen um 1:30 Uhr an, Abreise 11 Uhr']), { llegada: '01:30', salida: '11:00' })
    assert.deepEqual(horasDichas(['Chegamos às 01h30 e saímos às 11h00']), { llegada: '01:30', salida: '11:00' })
    assert.deepEqual(horasDichas(['el 30 a las 2']), {}, 'sin verbo no se atribuye')
    for (const t of ['dos camas', 'two separate beds', 'zwei Betten', 'duas camas']) assert.equal(camasPedidas([t]), 2)
})

// ── Cuatro idiomas ──

const IDIOMAS = {
    es: ['Hola, llegamos hoy de madrugada a las 01:30 y salimos hoy a las 11:00, somos 2 personas', /llegando el 30 de diciembre de 2026 a las 01:30[\s\S]*no creé ninguna solicitud ni enlace de pago nuevo/],
    en: ['Hello, we arrive tonight at 1:30 am and leave today at 11:00, we are 2 people, please', /arriving on 30 December 2026 at 01:30[\s\S]*I have not created any new request or payment link/],
    de: ['Hallo, wir kommen heute Nacht um 1:30 Uhr an und reisen heute ab, wir sind 2 Personen, danke', /Ankunft am 30\. Dezember 2026 um 01:30[\s\S]*keine neue Anfrage und keinen Zahlungslink erstellt/],
    pt: ['Olá, chegamos esta noite às 01h30 e saímos hoje, somos 2 pessoas, obrigado', /chegando em 30 de dezembro de 2026 às 01:30[\s\S]*Não criei nenhuma solicitação nem link de pagamento novo/],
}
for (const [idioma, [dice, esperado]] of Object.entries(IDIOMAS)) {
    test(`derivación de madrugada en ${idioma}`, async () => {
        const b = await bot()
        reloj('2026-12-30T00:40:00')
        const r = await b.turno(dice, verificar('2026-12-29', '2026-12-30', { personas: 2 }))
        assert.match(r, esperado)
        assert.equal(b.conv().status, 'human')
        assert.equal(b.karinaNotices().length, 1)
        b.sinEfectos()
        b.restore()
    })
}

// B009-04 (R4): sin día de salida la noche anterior es sólo una posibilidad; ya no se enuncia como estadía 29→30.
test('madrugada sin día de salida: la noche anterior se plantea como posibilidad, no como estadía', async () => {
    const b = await bot()
    reloj('2026-12-30T00:40:00')
    const r = await b.turno('Llegamos de madrugada, somos 2', verificar('2026-12-30', '2026-12-30'))
    assert.match(r, /noche que empezó el 29 de diciembre de 2026, pero es sólo una posibilidad/)
    assert.match(r, /saber qué día salen/)
    assert.doesNotMatch(r, /tu estadía es|al 30 de diciembre/)
    b.sinEfectos()
    b.restore()
})

test('cambio de año: 1 de enero 00:30, noche 31-dic → 1-ene', async () => {
    const b = await bot()
    reloj('2027-01-01T00:30:00')
    const r = await b.turno('Llegamos hoy a las 1:00, 2 personas', listar('2026-12-31', '2027-01-01'))
    assert.match(r, /31/)
    assert.match(b.resumen(), /Noche posible, NO acreditada: la que empezó el 31 dic 2026/)
    assert.match(b.resumen(), /- día de salida/)
    assert.doesNotMatch(b.resumen(), /Noche comercial:/)
    b.sinEfectos()
    b.restore()
})

test('grupo grande de madrugada: deriva urgente sin ofrecer ni reservar', async () => {
    const b = await bot()
    reloj('2026-12-30T00:40:00')
    await b.turno('Llegamos a las 1:00, somos 9', listar('2026-12-29', '2026-12-30', { personas: 9 }))
    assert.equal(b.conv().status, 'human')
    assert.match(b.resumen(), /Total de huéspedes: 9[\s\S]*sin unidad libre con capacidad suficiente/)
    b.sinEfectos()
    b.restore()
})

test('sin disponibilidad o sin tarifa: no se inventa cupo ni precio', async () => {
    let b = await bot()
    reloj('2026-12-30T00:40:00')
    for (const u of ['u1', 'u2', 'u3']) b.db.reservations.push({ unit_id: u, check_in: '2026-12-29', check_out: '2026-12-30', status: 'confirmed', created_at: new Date().toISOString(), notes: null })
    const r = await b.turno('Llegamos a las 1:00, somos 2', listar('2026-12-29', '2026-12-30'))
    assert.match(b.resumen(), /sin unidad libre/)
    assert.doesNotMatch(r, /disponible|libre|\$/)
    b.restore()

    b = await bot()
    b.db.fail.core_unit_daily_rates = true
    await b.turno('Llegamos a las 1:00, somos 2', listar('2026-12-29', '2026-12-30'))
    assert.match(b.resumen(), /libre \(leído ahora, no ofrecida\); tarifa NO verificada/)
    assert.doesNotMatch(b.resumen(), /tarifa \$/)
    b.restore()

    b = await bot()
    b.db.fail.core_reservations = true
    await b.turno('Llegamos a las 1:00, somos 2', listar('2026-12-29', '2026-12-30'))
    assert.match(b.resumen(), /NO se pudo verificar/)
    assert.doesNotMatch(b.resumen(), / libre /)
    b.restore()
})

// ── Fechas que siguen rechazándose, pregunta por motivo y sin ciclos ──

const RECHAZOS = [
    ['ayer a las 11:00 o después', '2026-12-30T11:00:00', 'llegamos a las 1:30', '2026-12-29', '2026-12-30', 'pasado'],
    ['anteayer, de madrugada', '2026-12-30T00:35:00', 'llegamos a las 1:30', '2026-12-28', '2026-12-30', 'pasado'],
    ['ayer sin respaldo del huésped', '2026-12-30T00:35:00', 'quiero reservar', '2026-12-29', '2026-12-30', 'pasado'],
    ['mismo día sin contexto', '2026-12-30T00:35:00', 'quiero reservar', '2027-01-05', '2027-01-05', 'orden'],
    ['orden invertido', '2026-12-30T00:35:00', 'quiero reservar', '2027-01-07', '2027-01-05', 'orden'],
    ['formato', '2026-12-30T00:35:00', 'quiero reservar', 'mañana', 'pasado', 'formato'],
]
for (const [nombre, hora, dice, ci, co, motivo] of RECHAZOS) {
    test(`rechazo (${nombre}): pregunta por el motivo «${motivo}» una vez y luego deriva`, async () => {
        const b = await bot()
        reloj(hora)
        const primera = await b.turno(dice, verificar(ci, co))
        assert.equal(primera, preguntaPorMotivo('es', motivo, ci, co))
        assert.equal(b.conv().status, 'bot')
        const segunda = await b.turno('sí, confirmado', verificar(ci, co))
        assert.equal(segunda, T.derivacion('es'))
        assert.equal(b.conv().status, 'human')
        assert.equal(b.karinaNotices().length, 1)
        assert.match(b.resumen(), /No se pudieron resolver las fechas[\s\S]*MENSAJES DEL CLIENTE[\s\S]*sí, confirmado/)
        b.sinEfectos()
        b.restore()
    })
}

test('hoy y mañana de madrugada siguen el flujo normal', async () => {
    const b = await bot()
    reloj('2026-12-30T00:35:00')
    for (const [ci, co] of [['2026-12-30', '2026-12-31'], ['2026-12-31', '2027-01-02']]) {
        const r = await b.turno(`Somos 2, del ${ci} al ${co}`, verificar(ci, co, { personas: 2 }))
        assert.match(r, /está disponible/)
    }
    assert.equal(b.conv().status, 'bot')
    b.sinEfectos()
    b.restore()
})

// ── Autorización (AB-COM-007) ──

test('##RESERVA_LISTA## de la noche en curso: sin solicitud, retención ni enlace', async () => {
    const b = await bot()
    reloj('2026-12-30T00:40:00')
    const r = await b.turno('Llegamos a las 1:00, somos 2, a nombre de Prueba Interna, reserven',
        marcador('RESERVA_LISTA', { nombre: 'Prueba Interna', check_in: '2026-12-29', check_out: '2026-12-30', personas: 2, unidad_codigo: 'CAB2' }))
    assert.match(r, /no creé ninguna solicitud ni enlace de pago nuevo/i)
    assert.doesNotMatch(r, /Ref\. |Reserva confirmada/)
    assert.equal(b.db.reservations.length, 0)
    b.sinEfectos()
    b.restore()
})

test('propuesta firmada antes de medianoche y «sí» después: no crea nada y deriva', async () => {
    const b = await bot()
    reloj('2026-12-29T23:50:00')
    await pedirConfirmacion(b, marcador('RESERVA_LISTA', { nombre: 'Prueba Interna', check_in: '2026-12-29', check_out: '2026-12-30', personas: 2, unidad_codigo: 'CAB2' }))
    assert.match(b.db.messages.at(-1).content, /Ref\. CAB2\./)
    b.db.messages.find(m => m.role === 'user').content = 'Quiero reservar del 29 al 30 de diciembre'
    reloj('2026-12-30T00:10:00')
    b.claude.queue.push(claudeOk('Perfecto'))
    await b.send('sí')
    assert.equal(b.db.reservations.length, 0)
    assert.equal(b.sent.other.filter(u => u.includes('create-payment')).length, 0)
    assert.equal(b.conv().status, 'human')
    assert.match(b.guestMessages().at(-1), /no creé ninguna solicitud ni enlace de pago nuevo/i)
    b.restore()
})
