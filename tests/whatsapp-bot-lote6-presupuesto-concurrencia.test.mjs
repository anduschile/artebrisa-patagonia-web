// Lote 6.2 y 6.3: presupuesto de tiempo compartido, propiedad del lock / turno obsoleto, concurrencia e higiene de logs.
// Corre el index.ts REAL en Node con Anthropic/Twilio/Resend simulados (nada sale a la red).
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, claudeErr, ymdFromToday } from './helpers/bot-harness.mjs'
import { textoRespaldo } from '../supabase/functions/whatsapp-bot/response-validator.ts'

const IN = ymdFromToday(30), OUT = ymdFromToday(33)
const marker = (name, obj) => `##${name}##${JSON.stringify(obj)}`
const GRIEGO = 'ΒΏ'
const emailsKarina = bot => bot.sent.resend.filter(r => r.subject === 'Chat requiere atención humana')
const assistantMessages = bot => bot.db.messages.filter(m => m.role === 'assistant')
const abort = () => ({ throw: Object.assign(new Error('aborted'), { name: 'AbortError' }) })

/** Reloj simulado: cada llamada a Claude puede «consumir» tiempo sumando al offset. */
function relojSimulado() {
    const realNow = Date.now
    const reloj = { offset: 0, restore: () => { Date.now = realNow } }
    Date.now = () => realNow() + reloj.offset
    return reloj
}

// ───────────────────────── Presupuesto de tiempo ─────────────────────────

test('toda llamada a Claude del turno lleva un plazo (la primera ya no es ilimitada)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('¡Hola! ¿En qué te ayudo?'))
    await bot.send('Hola')
    assert.ok(bot.claude.calls[0].signal, 'la primera llamada lleva AbortSignal')
    assert.deepEqual(bot.guestMessages(), ['¡Hola! ¿En qué te ayudo?'])
    bot.restore()
})

test('primera llamada lenta (timeout): aviso honesto, derivación única, lock liberado, sin reintento', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(abort())
    await bot.send('Hola')
    assert.equal(bot.claude.calls.length, 1)
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(emailsKarina(bot).length, 1)
    assert.equal(bot.conv().processing_lock_until, null)
    assert.ok(bot.logs.some(l => /Claude API error \(primera llamada\) — timeout/.test(l)))
    bot.restore()
})

test('presupuesto agotado tras una primera llamada lenta e inválida: no hay reintento, respaldo + derivación única', async () => {
    const bot = await loadBot()
    const reloj = relojSimulado()
    try {
        bot.claude.queue.push(async () => { reloj.offset += 26000; return claudeOk(GRIEGO) })
        await bot.send('Hola')
    } finally { reloj.restore() }
    assert.equal(bot.claude.calls.length, 1, 'restan 7 s (< 8 s): no se llama de nuevo')
    assert.deepEqual(bot.guestMessages(), [textoRespaldo('es')])
    assert.equal(bot.karinaNotices().length, 1)
    assert.match(bot.karinaNotices()[0].params.get('ContentVariables'), /PRESUPUESTO_AGOTADO/)
    bot.restore()
})

test('con tiempo suficiente (restan 9 s) el reintento sí ocurre, una sola vez', async () => {
    const bot = await loadBot()
    const reloj = relojSimulado()
    try {
        bot.claude.queue.push(async () => { reloj.offset += 24000; return claudeOk(GRIEGO) }, claudeOk('¡Hola! ¿En qué te ayudo?'))
        await bot.send('Hola')
    } finally { reloj.restore() }
    assert.equal(bot.claude.calls.length, 2)
    assert.deepEqual(bot.guestMessages(), ['¡Hola! ¿En qué te ayudo?'])
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
})

test('reintento HTTP (529) seguido de respuesta inválida: NO se acumula un segundo reintento', async () => {
    const bot = await loadBot()
    bot.claude.queue.push({ status: 529, text: 'overloaded' }, claudeOk(GRIEGO))
    await bot.send('Hola')
    assert.equal(bot.claude.calls.length, 2, 'primera + un solo reintento (el HTTP); la respuesta inválida no gasta otro')
    assert.deepEqual(bot.guestMessages(), [textoRespaldo('es')])
    assert.equal(bot.karinaNotices().length, 1)
    assert.match(bot.karinaNotices()[0].params.get('ContentVariables'), /REINTENTO_YA_CONSUMIDO/)
    bot.restore()
})

test('reintento HTTP que recupera: una respuesta válida sin más llamadas', async () => {
    const bot = await loadBot()
    bot.claude.queue.push({ status: 503, text: 'unavailable' }, claudeOk('¡Hola! ¿En qué te ayudo?'))
    await bot.send('Hola')
    assert.equal(bot.claude.calls.length, 2)
    assert.deepEqual(bot.guestMessages(), ['¡Hola! ¿En qué te ayudo?'])
    bot.restore()
})

// Lote 6.4C: COTIZAR ya no hace segunda llamada; con poco presupuesto restante las LECTURAS aún se hacen (con plazo acotado) y el servidor responde.
test('primera llamada lenta (quedan 3 s): el servidor lee con plazo acotado y responde con el precio verificado, sin llamar de nuevo al modelo', async () => {
    const bot = await loadBot()
    const reloj = relojSimulado()
    try {
        bot.claude.queue.push(async () => { reloj.offset += 30000; return claudeOk(marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })) })
        await bot.send('¿Cuánto cuesta la cabaña 1?')
    } finally { reloj.restore() }
    assert.equal(bot.claude.calls.length, 1, 'no hay segunda llamada al modelo')
    const msgs = bot.guestMessages()
    assert.equal(msgs.length, 1)
    assert.doesNotMatch(msgs[0], /##|ΒΏ/)
    assert.match(msgs[0], /\$/, 'respuesta determinística con el precio calculado por el servidor')
    assert.ok(bot.logs.some(l => /lectura punto=disponibilidad_unidad ms=\d+ plazo_ms=\d+ resultado=ok/.test(l)), 'la lectura se hizo dentro del plazo restante')
    bot.restore()
})

test('COTIZAR: una sola llamada al modelo (el servidor redacta el resultado) y nada duplicado', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })), abort())
    await bot.send('¿Cuánto cuesta la cabaña 1?')
    assert.equal(bot.claude.calls.length, 1)
    assert.equal(bot.guestMessages().length, 1)
    assert.equal(bot.karinaNotices().length, 0)
    assert.equal(bot.db.reservations.length, 0)
    bot.restore()
})

test('cadena de llamadas lentas: el total nunca excede el presupuesto y el turno termina con una respuesta válida', async () => {
    const bot = await loadBot()
    const reloj = relojSimulado()
    try {
        const lenta = (r) => async () => { reloj.offset += 12000; return r }
        bot.claude.queue.push(
            lenta(claudeOk(GRIEGO)),                                                                             // 12 s, inválida
            lenta(claudeOk(marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 }))),             // recuperación 12 s (24 s)
            lenta(claudeOk('Son $150.000 en total 😊')),                                                         // segunda llamada (36 s)
            lenta(claudeOk('no debería llamarse')),
        )
        await bot.send('¿Cuánto cuesta?')
    } finally { reloj.restore() }
    assert.ok(bot.claude.calls.length <= 3, `llamadas: ${bot.claude.calls.length}`)
    assert.equal(bot.guestMessages().length, 1)
    assert.doesNotMatch(bot.guestMessages()[0], /##|ΒΏ|no debería/)
    bot.restore()
})

test('registro técnico del turno: duración, número y resultado de cada llamada', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), claudeOk('¡Hola! ¿En qué te ayudo?'))
    await bot.send('Hola')
    const resumen = bot.logs.find(l => l.includes('turno_resumen'))
    assert.ok(resumen)
    assert.match(resumen, /elapsed_ms=\d+ llamadas_claude=2 detalle=primera:\d+ms:ok\|recuperacion:\d+ms:ok obsoleto=false conversation_id=conv1/)
    bot.restore()
})

// ───────────────────── Propiedad del lock / procesamiento obsoleto ─────────────────────

const otroTurno = bot => { bot.conv().processing_lock_until = 'lock-otro-turno' }

test('turno obsoleto (otra invocación tomó el lock tras expirar el nuestro): no guarda ni envía, y no libera el lock ajeno', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(async () => { otroTurno(bot); return claudeOk('Respuesta antigua que llega tarde') })
    await bot.send('Hola')
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(assistantMessages(bot).length, 0)
    assert.equal(bot.conv().processing_lock_until, 'lock-otro-turno', 'el lock del turno vigente no se pisa')
    assert.ok(bot.logs.some(l => /turno_obsoleto punto=/.test(l)))
    assert.ok(bot.logs.some(l => /turno_resumen .*obsoleto=true/.test(l)))
    bot.restore()
})

test('turno obsoleto con ##ENVIAR_FOTOS##: no se envían fotos', async () => {
    const bot = await loadBot()
    bot.db.unitPhotos.push({ unit_code: 'CAB1', photo_urls: ['https://fotos.test/1.jpg', 'https://fotos.test/2.jpg', 'https://fotos.test/3.jpg'] })
    bot.claude.queue.push(async () => { otroTurno(bot); return claudeOk(marker('ENVIAR_FOTOS', { unit_code: 'CAB1' })) })
    await bot.send('Mándame fotos')
    assert.equal(bot.sent.twilio.length, 0, 'ningún envío por Twilio')
    assert.equal(assistantMessages(bot).length, 0)
    bot.restore()
})

test('control: el mismo flujo con turno vigente SÍ envía las fotos', async () => {
    const bot = await loadBot()
    bot.db.unitPhotos.push({ unit_code: 'CAB1', photo_urls: ['https://fotos.test/1.jpg', 'https://fotos.test/2.jpg', 'https://fotos.test/3.jpg'] })
    bot.claude.queue.push(claudeOk(marker('ENVIAR_FOTOS', { unit_code: 'CAB1' })))
    await bot.send('Mándame fotos')
    assert.ok(bot.sent.twilio.length >= 2)
    bot.restore()
})

test('turno obsoleto con ##RESERVA_LISTA##: no se crea reserva ni enlace de pago', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(async () => { otroTurno(bot); return claudeOk(marker('RESERVA_LISTA', { nombre: 'Ana Prueba', check_in: IN, check_out: OUT, personas: 2, unidad_codigo: 'CAB1' })) })
    await bot.send('Confirmo la reserva')
    assert.equal(bot.db.reservations.length, 0)
    assert.equal(bot.sent.other.filter(u => /create-payment/.test(u)).length, 0)
    assert.deepEqual(bot.guestMessages(), [])
    bot.restore()
})

test('turno obsoleto con ##DERIVAR##: no se marca humano ni se notifica (lo hará el turno vigente)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(async () => { otroTurno(bot); return claudeOk('Te paso con el equipo. ##DERIVAR##{"resumen":"queja"}') })
    await bot.send('Tengo un reclamo')
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.karinaNotices().length, 0)
    assert.equal(emailsKarina(bot).length, 0)
    assert.deepEqual(bot.guestMessages(), [])
    bot.restore()
})

test('turno que pierde el lock durante las lecturas de verificación (ya no hay 2.ª llamada): se descarta', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => { if (q.table === 'core_reservations' && q.countExact) otroTurno(bot) }
    bot.claude.queue.push(claudeOk(marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })))
    await bot.send('¿Cuánto cuesta?')
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(bot.conv().processing_lock_until, 'lock-otro-turno')
    bot.restore()
})

test('lock vencido por tiempo SIN que nadie lo tomara: ya NO autoriza acciones (no guarda ni envía), pero libera el suyo', async () => {
    // Lote 6.2b: antes (6.2) el turno «seguía siendo dueño» porque el valor del lock no había cambiado y respondía pasado el
    // vencimiento: el lock vencido ya no excluye a otra invocación, así que ninguna acción es segura.
    const bot = await loadBot()
    const reloj = relojSimulado()
    try {
        bot.claude.queue.push(async () => { reloj.offset += 50000; return claudeOk('¡Hola! ¿En qué te ayudo?') })
        await bot.send('Hola')
    } finally { reloj.restore() }
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(assistantMessages(bot).length, 0)
    assert.ok(bot.logs.some(l => /turno_obsoleto punto=\w+ motivo=lock_vencido/.test(l)))
    assert.equal(bot.conv().processing_lock_until, null, 'el valor sigue siendo el nuestro: la liberación condicionada sí procede')
    bot.restore()
})

test('operador toma la conversación durante las lecturas de verificación (ya no hay 2.ª llamada): se descarta la respuesta', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => { if (q.table === 'core_reservations' && q.countExact) bot.conv().status = 'human' }
    bot.claude.queue.push(claudeOk(marker('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })))
    await bot.send('¿Cuánto cuesta?')
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(assistantMessages(bot).length, 0)
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
})

// ───────────────────────── Concurrencia y webhooks ─────────────────────────

test('dos mensajes simultáneos: el segundo no puede tomar el lock, se guarda y no llama a Claude', async () => {
    const bot = await loadBot()
    let primera = true
    bot.db.hooks.lockResult = () => { if (primera) { primera = false; return true } return false }
    bot.claude.queue.push(async () => {
        // mientras el primer turno espera a Claude llega el segundo mensaje del mismo huésped
        await bot.send('Segundo mensaje')
        return claudeOk('Respuesta al primero')
    })
    await bot.send('Primer mensaje')
    assert.equal(bot.claude.calls.length, 1, 'solo el turno con el lock llama a Claude')
    assert.deepEqual(bot.guestMessages(), ['Respuesta al primero'])
    assert.equal(bot.db.messages.filter(m => m.role === 'user').length, 2, 'ambos mensajes del huésped quedaron guardados')
    assert.equal(bot.conv().processing_lock_until, null)
    bot.restore()
})

test('reintento del webhook (mismo MessageSid): una sola respuesta, una sola llamada', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('¡Hola! ¿En qué te ayudo?'))
    await bot.send('Hola', { sid: 'SMdup1' })
    await bot.send('Hola', { sid: 'SMdup1' })
    assert.equal(bot.claude.calls.length, 1)
    assert.equal(bot.guestMessages().length, 1)
    bot.restore()
})

test('derivación duplicada en un mismo turno (##DERIVAR## + promesa de equipo): un solo aviso', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('El equipo te escribirá a la brevedad. ##DERIVAR##{"resumen":"consulta especial"}'))
    await bot.send('Necesito algo especial')
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(emailsKarina(bot).length, 1)
    bot.restore()
})

test('mensaje posterior tras una derivación fallida de recuperación: sin respuesta ni más avisos', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), claudeOk(GRIEGO))
    await bot.send('Hola')
    await bot.send('¿Hay alguien?')
    assert.equal(bot.claude.calls.length, 2)
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(bot.guestMessages().length, 1)
    bot.restore()
})

// ───────────────────────── Higiene de logs (Lote 6.3) ─────────────────────────

const TEL = /56911111111|\+56 ?9 ?1111 ?1111/
const SECRETOS = /twtoken|sk-ant-TEST|service-test|Bearer |re_test|Authorization/

test('turno normal con datos personales: los logs no contienen teléfono, nombre, textos, prompt ni secretos', async () => {
    const bot = await loadBot()
    const respuesta = 'Hola Huésped, la cabaña cuesta $150.000 por noche, ¿te acomoda?'
    bot.claude.queue.push(claudeOk(respuesta, { thinking: true }))
    await bot.send('Hola, soy María Pérez y mi correo es maria@test.invalid, quiero reservar', { headers: { 'x-twilio-signature': 'FIRMA-SECRETA-123' } })
    const todo = bot.logs.join('\n')
    assert.doesNotMatch(todo, TEL)
    assert.doesNotMatch(todo, /Huésped Prueba/)
    assert.doesNotMatch(todo, /María Pérez|maria@test/)
    assert.doesNotMatch(todo, /cabaña cuesta/)
    assert.doesNotMatch(todo, /FIRMA-SECRETA/)
    assert.doesNotMatch(todo, SECRETOS)
    assert.doesNotMatch(todo, /SYSTEM PROMPT|=== FIN/)
    assert.doesNotMatch(todo, /razonando/)
    bot.restore()
})

test('el system prompt completo no se imprime (solo estadísticas)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('¡Hola!'))
    await bot.send('Hola')
    const promptEnviado = bot.claude.calls[0].body.system
    const trozo = promptEnviado.slice(200, 260)
    assert.ok(trozo.length > 20)
    assert.ok(!bot.logs.some(l => l.includes(trozo)), 'ni un fragmento del prompt aparece en los logs')
    assert.ok(bot.logs.some(l => /prompt_stats: prompt_chars=\d+/.test(l)), 'las estadísticas se conservan')
    bot.restore()
})

test('marcadores con datos del huésped: los logs no llevan su JSON', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Perfecto ##RESERVA_LISTA##{"nombre": "Carolina Soto", "check_in": "' + IN + '", mal json'))
    await bot.send('Confirmo, soy Carolina Soto')
    const todo = bot.logs.join('\n')
    assert.doesNotMatch(todo, /Carolina Soto/)
    assert.doesNotMatch(todo, TEL)
    bot.restore()
})

test('firma de Twilio inválida: 403, sin exponer la firma ni el número del remitente', async () => {
    const bot = await loadBot({ SKIP_TWILIO_SIGNATURE: 'false' })
    const { res } = await bot.send('Hola', { headers: { 'x-twilio-signature': 'FIRMA-FALSA-XYZ' } })
    assert.equal(res.status, 403, 'la validación efectiva de la firma NO cambió')
    const todo = bot.logs.join('\n')
    assert.doesNotMatch(todo, /FIRMA-FALSA-XYZ/)
    assert.doesNotMatch(todo, TEL)
    assert.ok(bot.logs.some(l => /firma_twilio invalida/.test(l)), 'el rechazo sigue registrado')
    assert.equal(bot.claude.calls.length, 0)
    bot.restore()
})

test('error de Twilio al enviar: se registra estado HTTP y código, sin el cuerpo (que trae el número)', async () => {
    const bot = await loadBot()
    bot.ctl.twilioStatus = 400
    bot.ctl.twilioBody = JSON.stringify({ code: 21211, message: "The 'To' number +56911111111 is not a valid phone number" })
    bot.claude.queue.push(claudeOk('¡Hola! ¿En qué te ayudo?'))
    await bot.send('Hola')
    const linea = bot.logs.find(l => l.includes('Twilio send error'))
    assert.ok(linea)
    assert.match(linea, /HTTP 400 twilio_code=21211/)
    assert.doesNotMatch(bot.logs.join('\n'), TEL)
    bot.restore()
})

test('error de la API de Claude: el log lleva estado y tipo, no el mensaje; la alerta a José conserva el detalle', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeErr(400, JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'credit balance is too low; prompt: Hola soy María Pérez' } })))
    await bot.send('Hola, soy María Pérez')
    const linea = bot.logs.find(l => l.includes('Claude API error (primera llamada)'))
    assert.ok(linea)
    assert.match(linea, /HTTP 400: invalid_request_error/)
    assert.doesNotMatch(linea, /María|credit balance/)
    assert.doesNotMatch(bot.logs.join('\n'), TEL)
    assert.ok(bot.joseAlerts().length >= 1, 'la alerta técnica a José se mantiene')
    bot.restore()
})

test('mecanismos comerciales intactos: Karina sigue recibiendo teléfono y resumen al derivar', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Te paso con el equipo. ##DERIVAR##{"resumen":"Quiere una tarifa de grupo"}'))
    await bot.send('Quiero tarifa de grupo')
    assert.equal(bot.karinaNotices().length, 1)
    const vars = JSON.parse(bot.karinaNotices()[0].params.get('ContentVariables'))
    assert.equal(vars['2'], '+56911111111')
    assert.match(vars['3'], /tarifa de grupo/)
    assert.equal(emailsKarina(bot).length, 1)
    bot.restore()
})

test('registros técnicos conservados: etapa, códigos, estado, duración y correlación', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(GRIEGO), claudeOk(GRIEGO))
    await bot.send('Hola')
    const todo = bot.logs.join('\n')
    assert.match(todo, /respuesta_invalida etapa=inicial codigos=ALFABETO_AJENO conversation_id=conv1/)
    assert.match(todo, /respuesta_invalida: recuperación=REINTENTO_INVALIDO:ALFABETO_AJENO elapsed_turno_ms=\d+/)
    assert.match(todo, /claude_respuesta bloques=text:\d+ stop_reason=null chars_texto=\d+ conversation_id=conv1/)
    assert.match(todo, /firma_twilio valida=true/)
    assert.match(todo, /turno_resumen elapsed_ms=\d+ llamadas_claude=2/)
    bot.restore()
})
