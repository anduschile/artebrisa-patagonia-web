// Lote 6.2b — correcciones de la revisión independiente: propiedad y vigencia del lock fail-closed, compuertas antes de cada efecto
// comercial e higiene de logs completa. Corre el index.ts REAL en Node con Anthropic/Twilio/Resend/Supabase simulados.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, claudeErr, ymdFromToday, pedirConfirmacion } from './helpers/bot-harness.mjs'

const IN = ymdFromToday(30), OUT = ymdFromToday(33)
const marker = (name, obj) => `##${name}##${JSON.stringify(obj)}`
const RESERVA = marker('RESERVA_LISTA', { nombre: 'Ana Prueba', check_in: IN, check_out: OUT, personas: 2, unidad_codigo: 'CAB1' })
const FOTOS = ['https://fotos.test/1.jpg', 'https://fotos.test/2.jpg', 'https://fotos.test/3.jpg']
const otroTurno = bot => { bot.conv().processing_lock_until = 'lock-otro-turno' }
const assistantMessages = bot => bot.db.messages.filter(m => m.role === 'assistant')
const emailsKarina = bot => bot.sent.resend.filter(r => r.subject === 'Chat requiere atención humana')
const createPayments = bot => bot.sent.other.filter(u => /create-payment/.test(u))
const esLecturaLock = q => q.table === 'core_chat_conversations' && q.action === 'select' && q.cols?.includes('processing_lock_until')
const esUpdateHumano = q => q.table === 'core_chat_conversations' && q.action === 'update' && q.payload?.status === 'human'
const errorBase = (message, code = 'XX000') => ({ data: null, error: { message, code } })

function relojSimulado() {
    const realNow = Date.now
    const reloj = { offset: 0, restore: () => { Date.now = realNow } }
    Date.now = () => realNow() + reloj.offset
    return reloj
}

// ───────────────────────── A. Propiedad y vigencia del lock ─────────────────────────

test('A1 error al leer el token tras adquirir el lock: el turno no actúa y NO libera el lock', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => (esLecturaLock(q) ? errorBase('fallo de lectura') : undefined)
    bot.claude.queue.push(claudeOk('¡Hola! ¿En qué te ayudo?'))
    await bot.send('Hola')
    assert.equal(bot.claude.calls.length, 0, 'sin propiedad verificable no se llama al modelo')
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(assistantMessages(bot).length, 0)
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(bot.conv().processing_lock_until, 'lock-1', 'el lock NO se libera a ciegas: expira solo')
    assert.ok(bot.logs.some(l => /lock_no_verificable/.test(l)) && bot.logs.some(l => /lock_sin_liberar/.test(l)))
    assert.equal(bot.joseAlerts().length, 1, 'alerta técnica: un huésped quedó sin respuesta')
    assert.equal(bot.db.messages.filter(m => m.role === 'user').length, 1, 'el mensaje del huésped sí queda guardado')
    bot.restore()
})

test('A1b control: un error transitorio de lectura seguido de una lectura correcta (reintento) mantiene el funcionamiento', async () => {
    const bot = await loadBot()
    let n = 0
    bot.db.hooks.onQuery = q => (esLecturaLock(q) && ++n === 1 ? errorBase('transitorio') : undefined)
    bot.claude.queue.push(claudeOk('¡Hola! ¿En qué te ayudo?'))
    await bot.send('Hola')
    assert.deepEqual(bot.guestMessages(), ['¡Hola! ¿En qué te ayudo?'])
    assert.equal(bot.conv().processing_lock_until, null)
    bot.restore()
})

test('A2 error al verificar la propiedad más tarde (antes de enviar): se descarta, nada se guarda ni se envía', async () => {
    const bot = await loadBot()
    let n = 0
    bot.db.hooks.onQuery = q => (esLecturaLock(q) && ++n > 1 ? errorBase('caída de la base') : undefined)
    bot.claude.queue.push(claudeOk('¡Hola! ¿En qué te ayudo?'))
    await bot.send('Hola')
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(assistantMessages(bot).length, 0)
    assert.ok(bot.logs.some(l => /turno_obsoleto punto=antes_de_enviar motivo=lectura_fallida/.test(l)), 'fail-closed (antes era fail-open)')
    bot.restore()
})

test('A3 lock vencido sin otro propietario: no autoriza acciones nuevas (y 40 s, aún vigente, sí responde)', async () => {
    const vencido = await loadBot()
    let reloj = relojSimulado()
    try {
        vencido.claude.queue.push(async () => { reloj.offset += 44000; return claudeOk('Respuesta tardía') })
        await vencido.send('Hola')
    } finally { reloj.restore() }
    assert.deepEqual(vencido.guestMessages(), [], '44 s con lock de 45 s y margen de 2 s: vencido')
    assert.equal(assistantMessages(vencido).length, 0)
    vencido.restore()

    const vigente = await loadBot()
    reloj = relojSimulado()
    try {
        vigente.claude.queue.push(async () => { reloj.offset += 40000; return claudeOk('Respuesta a tiempo') })
        await vigente.send('Hola')
    } finally { reloj.restore() }
    assert.deepEqual(vigente.guestMessages(), ['Respuesta a tiempo'])
    vigente.restore()
})

test('A4 el lock se libera solo si el valor sigue siendo el nuestro (no pisa el del turno vigente)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(async () => { otroTurno(bot); return claudeOk('Respuesta antigua') })
    await bot.send('Hola')
    assert.equal(bot.conv().processing_lock_until, 'lock-otro-turno')
    bot.restore()
})

// ───────────────────────── B. Rutas con efectos comerciales ─────────────────────────

test('B1 error de Claude con el lock sustituido durante la llamada: sin aviso al huésped, sin humano, sin Karina', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(async () => { otroTurno(bot); return claudeErr(400, JSON.stringify({ error: { type: 'invalid_request_error', message: 'x' } })) })
    await bot.send('Hola')
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(assistantMessages(bot).length, 0)
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.karinaNotices().length, 0)
    assert.equal(emailsKarina(bot).length, 0)
    assert.equal(bot.conv().processing_lock_until, 'lock-otro-turno')
    assert.ok(bot.joseAlerts().length >= 1, 'la alerta técnica de salud de la API se mantiene (no es una acción sobre la conversación)')
    bot.restore()
})

for (const nuevo of ['human', 'closed']) {
    test(`B2 operador pone la conversación en '${nuevo}' durante una llamada a Claude que termina con error: el bot no actúa`, async () => {
        const bot = await loadBot()
        bot.claude.queue.push(async () => { bot.conv().status = nuevo; return claudeErr(400, JSON.stringify({ error: { type: 'invalid_request_error' } })) })
        await bot.send('Hola')
        assert.deepEqual(bot.guestMessages(), [])
        assert.equal(assistantMessages(bot).length, 0)
        assert.equal(bot.conv().status, nuevo, 'no se pisa la decisión del operador')
        assert.equal(bot.karinaNotices().length, 0)
        assert.equal(emailsKarina(bot).length, 0)
        bot.restore()
    })
}

test('B3 control: error de Claude con el turno vigente mantiene aviso, humano y aviso a Karina', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeErr(400, JSON.stringify({ error: { type: 'invalid_request_error' } })))
    await bot.send('Hola')
    assert.equal(bot.guestMessages().length, 1)
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(emailsKarina(bot).length, 1)
    assert.ok(bot.joseAlerts().length >= 1)
    bot.restore()
})

test('B4 pérdida del lock entre el caption y la primera fotografía: no se envía ninguna foto', async () => {
    const bot = await loadBot()
    bot.db.unitPhotos.push({ unit_code: 'CAB1', photo_urls: FOTOS })
    bot.ctl.onTwilio = n => { if (n === 1) otroTurno(bot) }
    bot.claude.queue.push(claudeOk(marker('ENVIAR_FOTOS', { unit_code: 'CAB1' })))
    await bot.send('Mándame fotos')
    assert.equal(bot.sent.twilio.length, 1, 'solo salió el caption')
    assert.equal(bot.sent.twilio.filter(t => t.params.get('MediaUrl')).length, 0)
    assert.equal(assistantMessages(bot).length, 0, 'el turno se descarta: nada se guarda')
    assert.ok(bot.logs.some(l => /turno_obsoleto punto=fotos_foto motivo=lock_ajeno/.test(l)))
    bot.restore()
})

test('B4b pérdida del lock tras la primera foto: se corta el resto', async () => {
    const bot = await loadBot()
    bot.db.unitPhotos.push({ unit_code: 'CAB1', photo_urls: FOTOS })
    bot.ctl.onTwilio = n => { if (n === 2) otroTurno(bot) }
    bot.claude.queue.push(claudeOk(marker('ENVIAR_FOTOS', { unit_code: 'CAB1' })))
    await bot.send('Mándame fotos')
    assert.equal(bot.sent.twilio.filter(t => t.params.get('MediaUrl')).length, 1)
    bot.restore()
})

test('B4c control: con el turno vigente salen el caption y las tres fotos', async () => {
    const bot = await loadBot()
    bot.db.unitPhotos.push({ unit_code: 'CAB1', photo_urls: FOTOS })
    bot.claude.queue.push(claudeOk(marker('ENVIAR_FOTOS', { unit_code: 'CAB1' })))
    await bot.send('Mándame fotos')
    assert.equal(bot.sent.twilio.length, 4)
    bot.restore()
})

test('B5 control: ##RESERVA_LISTA## con el turno vigente crea reserva, enlace de pago y avisa a Karina', async () => {
    const bot = await loadBot()
    await pedirConfirmacion(bot, RESERVA)
    bot.claude.queue.push(claudeOk(`Perfecto. ${RESERVA}`))
    await bot.send('Confirmo')
    assert.equal(bot.db.reservations.length, 1)
    assert.equal(createPayments(bot).length, 1)
    assert.equal(bot.karinaNotices().length, 1)
    assert.match(bot.guestMessages()[0], /pago\.test\/abc/)
    bot.restore()
})

test('B5a pérdida del lock antes de crear la reserva: sin reserva, sin enlace, sin avisos', async () => {
    const bot = await loadBot()
    await pedirConfirmacion(bot, RESERVA)
    let lecturasTarifa = 0 // la 1.ª es la comprobación previa a la autorización; la 2.ª, la del precio que se inserta
    bot.db.hooks.onQuery = q => { if (q.table === 'core_unit_daily_rates' && ++lecturasTarifa === 2) otroTurno(bot) }
    bot.claude.queue.push(claudeOk(`Perfecto. ${RESERVA}`))
    await bot.send('Confirmo')
    assert.equal(bot.db.reservations.length, 0)
    assert.equal(createPayments(bot).length, 0)
    assert.equal(bot.karinaNotices().length, 0)
    assert.deepEqual(bot.guestMessages(), [])
    assert.ok(bot.logs.some(l => /turno_obsoleto punto=reserva_huesped/.test(l)))
    bot.restore()
})

test('B5b pérdida del lock tras insertar la reserva y antes del enlace de pago: no se crea el enlace', async () => {
    const bot = await loadBot()
    await pedirConfirmacion(bot, RESERVA)
    bot.db.hooks.onQuery = q => { if (q.table === 'core_reservations' && q.cols === 'quoted_total, quoted_nights') otroTurno(bot) }
    bot.claude.queue.push(claudeOk(`Perfecto. ${RESERVA}`))
    await bot.send('Confirmo')
    assert.equal(bot.db.reservations.length, 1, 'carrera residual conocida: la reserva ya se había insertado (queda como consulta que expira)')
    assert.equal(createPayments(bot).length, 0)
    assert.equal(bot.karinaNotices().length, 0)
    assert.deepEqual(bot.guestMessages(), [])
    assert.ok(bot.logs.some(l => /turno_obsoleto punto=reserva_enlace_pago/.test(l)))
    bot.restore()
})

test('B5c pérdida del lock mientras se crea el enlace de pago: no se avisa a Karina ni se envía el enlace al huésped', async () => {
    const bot = await loadBot()
    await pedirConfirmacion(bot, RESERVA)
    bot.ctl.onOther = u => { if (/create-payment/.test(u)) otroTurno(bot) }
    bot.claude.queue.push(claudeOk(`Perfecto. ${RESERVA}`))
    await bot.send('Confirmo')
    assert.equal(createPayments(bot).length, 1, 'carrera residual conocida: el enlace ya se había pedido')
    assert.equal(bot.karinaNotices().length, 0)
    assert.deepEqual(bot.guestMessages(), [])
    assert.ok(bot.logs.some(l => /turno_obsoleto punto=reserva_aviso_karina/.test(l)))
    bot.restore()
})

test('B6 pérdida del lock después de guardar y antes del envío final: no se envía y se retira el mensaje guardado', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => { if (q.action === 'insert' && q.table === 'core_chat_messages' && q.payload?.role === 'assistant') otroTurno(bot) }
    bot.claude.queue.push(claudeOk('Respuesta que no debe salir'))
    await bot.send('Hola')
    assert.equal(bot.sent.twilio.length, 0, 'ni un fetch a Twilio')
    assert.equal(assistantMessages(bot).length, 0, 'el mensaje que no se envió no queda en el historial')
    assert.ok(bot.logs.some(l => /turno_obsoleto punto=antes_de_enviar_envio motivo=lock_ajeno/.test(l)))
    assert.equal(bot.conv().processing_lock_until, 'lock-otro-turno')
    bot.restore()
})

test('B7 error al marcar la conversación como humana: no se da por hecho, se avisa a Karina una sola vez y se alerta a José', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => (esUpdateHumano(q) ? errorBase('fallo de update para maria.secreta@test.invalid') : undefined)
    bot.claude.queue.push(claudeOk('Te paso con el equipo. ##DERIVAR##{"resumen":"queja"}'))
    await bot.send('Tengo un reclamo')
    assert.equal(bot.conv().status, 'bot', 'la base no cambió: no se afirma lo contrario')
    assert.equal(bot.karinaNotices().length, 1, 'un humano debe enterarse igualmente, una sola vez (sin duplicados por 12c-bis)')
    assert.equal(emailsKarina(bot).length, 1)
    assert.ok(bot.joseAlerts().some(a => /update_status_fallido/.test(a.text)), 'alerta técnica por el cambio no confirmado')
    assert.ok(bot.logs.some(l => /marcar_humano_fallo: tipo=Error code=XX000/.test(l)))
    assert.doesNotMatch(bot.logs.join('\n'), /maria\.secreta/)
    bot.restore()
})

test('B7b el UPDATE a humano está condicionado al lock: si el lock cambia entre la comprobación y el UPDATE, no cambia nada ni se avisa', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => { if (esUpdateHumano(q)) otroTurno(bot) }
    bot.claude.queue.push(claudeOk('Te paso con el equipo. ##DERIVAR##{"resumen":"queja"}'))
    await bot.send('Tengo un reclamo')
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.karinaNotices().length, 0)
    assert.equal(emailsKarina(bot).length, 0)
    assert.deepEqual(bot.guestMessages(), [])
    assert.ok(bot.logs.some(l => /motivo=update_sin_filas/.test(l)))
    bot.restore()
})

test('B7c el UPDATE a humano no pisa una conversación que un operador ya cerró', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(async () => { bot.conv().status = 'closed'; return claudeOk('Te paso con el equipo. ##DERIVAR##{"resumen":"queja"}') })
    await bot.send('Tengo un reclamo')
    assert.equal(bot.conv().status, 'closed')
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
})

test('B8 control: ##DERIVAR## con el turno vigente marca humano, avisa una vez y responde', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Te paso con el equipo. ##DERIVAR##{"resumen":"queja"}'))
    await bot.send('Tengo un reclamo')
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(emailsKarina(bot).length, 1)
    assert.equal(bot.guestMessages().length, 1)
    assert.equal(bot.conv().processing_lock_until, null)
    bot.restore()
})

test('B9 derivación determinística (marcador desconocido) desde un turno que perdió el lock: no marca ni avisa', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(async () => { otroTurno(bot); return claudeOk('Un momento ##INVENTADO##') })
    await bot.send('Hola')
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.karinaNotices().length, 0)
    assert.deepEqual(bot.guestMessages(), [])
    bot.restore()
})

// ───────────────────────── C. Higiene de logs ─────────────────────────

const PII = ['maria.secreta@test.invalid', '56987654321', '8765 4321', 'token=abcdefghijklmnopqrstuvwxyz0123456789ABCD', '12.345.678-5']
const TEL = /56911111111/
const sinPII = (bot, extra = []) => {
    const todo = bot.logs.join('\n')
    for (const p of [...PII, ...extra]) assert.ok(!todo.includes(p), `el log contiene «${p}»:\n${todo.split('\n').filter(l => l.includes(p)).join('\n')}`)
    assert.doesNotMatch(todo, TEL)
    assert.doesNotMatch(todo, /twtoken|sk-ant-TEST|service-test|Bearer |re_test/)
}

const MARCADORES_MALFORMADOS = {
    'COTIZAR truncado': 'Ok ##COTIZAR##{"unit_code":"CAB1","nota":"maria.secreta@test.invalid" mal',
    'COTIZAR con fechas ajenas': 'Ok ' + marker('COTIZAR', { unit_code: 'CAB1', check_in: 'maria.secreta@test.invalid', check_out: '+56 9 8765 4321' }),
    'COTIZAR con unidad ajena': 'Ok ' + marker('COTIZAR', { unit_code: '12.345.678-5', check_in: IN, check_out: OUT }),
    'LISTAR_PRECIOS con códigos ajenos': 'Ok ' + marker('LISTAR_PRECIOS', { unit_codes: ['+56987654321', 'maria.secreta@test.invalid'], check_in: IN, check_out: OUT }),
    'LISTAR_PRECIOS estructura inválida': 'Ok ##LISTAR_PRECIOS##{"unit_codes":"maria.secreta@test.invalid","check_in":5}',
    'ENVIAR_FOTOS con unidad ajena': 'Ok ' + marker('ENVIAR_FOTOS', { unit_code: 'maria.secreta@test.invalid' }),
    'ENVIAR_FOTOS estructura inválida': 'Ok ##ENVIAR_FOTOS##{"unit_code":7,"x":"+56 9 8765 4321"}',
    'VERIFICAR con fechas ajenas': 'Ok ' + marker('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: 'maria.secreta@test.invalid', check_out: IN }),
    'VERIFICAR con unidad ajena': 'Ok ' + marker('VERIFICAR_DISPONIBILIDAD', { unit_code: '+56987654321', check_in: IN, check_out: OUT }),
    'DERIVAR estructura inválida': 'Ok ##DERIVAR##{"resumen":123,"x":"maria.secreta@test.invalid"}',
    'RESERVA_LISTA truncado': 'Ok ##RESERVA_LISTA##{"nombre":"maria.secreta@test.invalid","check_in":"' + IN + '", mal',
    'marcador con nombre ajeno': 'Ok ##MARIA.SECRETA@TEST.INVALID## ##12.345.678-5##',
}
for (const [nombre, texto] of Object.entries(MARCADORES_MALFORMADOS)) {
    test(`C1 marcador malformado con datos personales simulados — ${nombre}: ningún log los contiene`, async () => {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(texto))
        await bot.send('Hola, soy María y mi correo es maria.secreta@test.invalid')
        sinPII(bot, ['MARIA.SECRETA'])
        bot.restore()
    })
}

test('C1b los códigos y fechas VÁLIDOS siguen apareciendo en los logs técnicos', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT })), claudeOk('Son $150.000 😊'))
    await bot.send('¿Cuánto cuesta?')
    const todo = bot.logs.join('\n')
    assert.match(todo, new RegExp(`##COTIZAR## disparado: unit_code=CAB1 check_in=${IN} check_out=${OUT}`))
    bot.restore()
})

test('C2 excepciones de Supabase y de proveedores con correos, teléfonos y URLs con token: ningún log las reproduce', async () => {
    const veneno = 'falla con maria.secreta@test.invalid +56 9 8765 4321 https://x.test/p?token=abcdefghijklmnopqrstuvwxyz0123456789ABCD RUT 12.345.678-5'
    const escenarios = {
        'rpc del lock': { prep: b => { b.db.hooks.rpcError = { message: veneno, code: 'PGRST301' } }, texto: null },
        'lectura del token': { prep: b => { b.db.hooks.onQuery = q => (esLecturaLock(q) ? errorBase(veneno) : undefined) }, texto: null },
        'liberación del lock': { prep: b => { b.db.hooks.onQuery = q => (q.action === 'update' && q.payload?.processing_lock_until === null ? errorBase(veneno) : undefined) }, texto: 'Hola' },
        'update a humano': { prep: b => { b.db.hooks.onQuery = q => (esUpdateHumano(q) ? errorBase(veneno) : undefined) }, texto: 'Ok ##DERIVAR##{"resumen":"x"}' },
        'unit_photos': { prep: b => { b.db.hooks.onQuery = q => (q.table === 'unit_photos' ? errorBase(veneno) : undefined) }, texto: marker('ENVIAR_FOTOS', { unit_code: 'CAB1' }) },
        'disponibilidad (core_reservations)': { prep: b => { b.db.hooks.onQuery = q => (q.table === 'core_reservations' && q.action === 'select' ? errorBase(veneno) : undefined) }, texto: marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT }) },
        'insert de reserva': { prep: b => { b.db.hooks.onQuery = q => (q.table === 'core_reservations' && q.action === 'insert' ? errorBase(veneno) : undefined) }, texto: `Ok ${RESERVA}` },
        'Twilio lanza excepción': { prep: b => { b.ctl.twilioThrow = new Error(veneno) }, texto: 'Hola' },
        'Resend lanza excepción': { prep: b => { b.ctl.resendThrow = new Error(veneno) }, texto: 'Ok ##DERIVAR##{"resumen":"x"}' },
        'Claude lanza excepción de red': { prep: b => { b.claude.queue.push({ throw: new Error(veneno) }) }, texto: null },
        'Claude HTTP 400 con mensaje': { prep: b => { b.claude.queue.push(claudeErr(400, JSON.stringify({ error: { type: 'invalid_request_error', message: veneno } }))) }, texto: null },
        'Twilio HTTP 400 con cuerpo': { prep: b => { b.ctl.twilioStatus = 400; b.ctl.twilioBody = JSON.stringify({ code: 21211, message: veneno }) }, texto: 'Hola' },
    }
    for (const [nombre, { prep, texto }] of Object.entries(escenarios)) {
        const bot = await loadBot()
        prep(bot)
        if (texto !== null) bot.claude.queue.push(claudeOk(texto))
        else if (bot.claude.queue.length === 0) bot.claude.queue.push(claudeOk('Hola'))
        await bot.send('Hola')
        try { sinPII(bot) } catch (e) { e.message = `[${nombre}] ${e.message}`; throw e }
        bot.restore()
    }
})

test('C3 los logs conservan códigos controlados (SQLSTATE, estado HTTP, tipo de error) aunque se retire el texto libre', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => (q.table === 'unit_photos' ? errorBase('mensaje libre', '42P01') : undefined)
    bot.claude.queue.push(claudeOk(marker('ENVIAR_FOTOS', { unit_code: 'CAB1' })))
    await bot.send('Fotos')
    assert.ok(bot.logs.some(l => /error consultando unit_photos para unit_code=CAB1: tipo=Error code=42P01/.test(l)))
    bot.restore()
})
