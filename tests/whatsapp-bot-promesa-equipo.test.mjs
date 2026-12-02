// whatsapp-bot — PASO 5: guardián de "promesa de equipo sin ##DERIVAR##" (caso Alejandra, 1/dic).
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'

const IN = ymdFromToday(30), OUT = ymdFromToday(33)

// Frases que SÍ deben activar la derivación (el texto del bot se conserva tal cual).
const SI = [
    'Perfecto, tu consulta ya quedó registrada. Te escribirán a la brevedad.',
    'El equipo de Arte Brisa te responderá en horario de oficina.',
    'Voy a pasarlo al equipo para que revisen tu caso.',
    'Haré que pase tu consulta al equipo.',
    'Nuestro equipo te contactará con los detalles.',
    'Te contactaremos desde el equipo de reservas.',
    'Karina te escribirá hoy mismo.',
    'El equipo se pondrá en contacto contigo.',
    'Le avisaremos al equipo y te responderán pronto.',
]

// Frases que NO deben activarla.
const NO = [
    'Nuestro equipo tiene cabañas para hasta 6 personas.',
    'Si necesitas ayuda puedes escribirle a Karina al +56 9 5838 3166.',
    '¿Quieres que el equipo te contacte para coordinar?',
    'Te cuento que la Cabaña 2 cuesta $50.000 la noche.',
    'Puedes escribirnos cuando quieras, estamos para ayudarte.',
    'Gracias, que tengas un lindo día. El equipo de Arte Brisa te espera.',
    'Te va a responder directamente alguien del equipo de Arte Brisa en breve 😊',
    'Como tu llegada es muy pronto, esta reserva queda sujeta a la confirmación final de nuestro equipo.',
]

for (const frase of SI) {
    test(`SÍ activa: "${frase}"`, async () => {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(frase))
        await bot.send('Hola')
        assert.equal(bot.conv().status, 'human')
        assert.equal(bot.karinaNotices().length, 1, 'WhatsApp a Karina')
        assert.ok(bot.sent.resend.some(r => r.to?.[0] === 'reservasartebrisa@gmail.com'), 'correo a Karina')
        assert.deepEqual(bot.guestMessages(), [frase], 'se conserva el texto del bot')
        assert.ok(bot.logs.some(l => l.includes('Guardián de promesa de equipo sin ##DERIVAR## activado')))
        bot.restore()
    })
}

for (const frase of NO) {
    test(`NO activa: "${frase}"`, async () => {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(frase))
        await bot.send('Hola')
        assert.equal(bot.conv().status, 'bot')
        assert.equal(bot.karinaNotices().length, 0)
        assert.deepEqual(bot.guestMessages(), [frase])
        bot.restore()
    })
}

test('NO activa con ##DERIVAR## en el turno: una sola notificación a Karina (la del flujo normal)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('El equipo te responderá en breve. ##DERIVAR##{"resumen":"consulta especial"}'))
    await bot.send('Hola')
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(bot.sent.resend.filter(r => r.to?.[0] === 'reservasartebrisa@gmail.com').length, 1)
    assert.ok(!bot.logs.some(l => l.includes('Guardián de promesa de equipo')))
    bot.restore()
})

test('NO activa sobre un texto fijo de derivación (el turno ya dejó la conversación en human): una sola notificación', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(`El equipo te responderá. ##LISTAR_PRECIOS##${JSON.stringify({ check_in: IN, check_out: OUT, unit_codes: ['NOEXISTE'] })}`))
    await bot.send('Hola')
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    assert.ok(!bot.logs.some(l => l.includes('Guardián de promesa de equipo')))
    bot.restore()
})
