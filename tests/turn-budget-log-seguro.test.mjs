// Lote 6.2 / 6.3: módulos puros turn-budget.ts y log-seguro.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { crearPresupuestoTurno } from '../supabase/functions/whatsapp-bot/turn-budget.ts'
import { codigoErrorTwilio, tipoErrorClaude, resumenBloquesClaude, errorTecnico } from '../supabase/functions/whatsapp-bot/log-seguro.ts'

test('presupuesto: plazo = min(máximo, restante); null si no cabe el mínimo', () => {
    let t = 1000
    const p = crearPresupuestoTurno({ lockMs: 45000, reservaFinalMs: 12000, ahora: () => t })
    assert.equal(p.restanteClaudeMs(), 33000)
    assert.equal(p.plazoParaLlamada(25000, 8000), 25000)
    t += 20000
    assert.equal(p.plazoParaLlamada(15000, 6000), 13000)
    t += 8000 // 28 s: quedan 5 s
    assert.equal(p.plazoParaLlamada(15000, 6000), null)
    assert.equal(p.plazoParaLlamada(15000, 5000), 5000)
    t += 10000
    assert.equal(p.restanteClaudeMs(), 0, 'nunca negativo')
})

test('presupuesto: expiración del lock y registro de llamadas', () => {
    let t = 0
    const p = crearPresupuestoTurno({ lockMs: 45000, reservaFinalMs: 12000, ahora: () => t })
    assert.equal(p.lockPudoExpirar(), false)
    t = 45000
    assert.equal(p.lockPudoExpirar(), true)
    p.registrar('primera', 1200, 'ok')
    assert.deepEqual(p.llamadas(), [{ etiqueta: 'primera', ms: 1200, resultado: 'ok' }])
})

test('log seguro: código de Twilio sin cuerpo ni teléfonos', () => {
    assert.equal(codigoErrorTwilio('{"code":63016,"message":"To +56911111111"}'), 'twilio_code=63016')
    assert.equal(codigoErrorTwilio('no es json +56911111111'), 'twilio_code=desconocido')
    assert.equal(codigoErrorTwilio('{"code":"x; DROP"}'), 'twilio_code=desconocido')
})

test('log seguro: tipo de error de Claude, también con cuerpo truncado', () => {
    assert.equal(tipoErrorClaude('{"type":"error","error":{"type":"rate_limit_error","message":"hola"}}'), 'rate_limit_error')
    assert.equal(tipoErrorClaude('{"type":"error","error":{"type":"overloaded_error","message":"texto largo cortado'), 'overloaded_error')
    assert.equal(tipoErrorClaude('overloaded'), 'desconocido')
})

test('log seguro: resumen de bloques sin texto', () => {
    const r = resumenBloquesClaude([{ type: 'thinking', thinking: 'secreto interno' }, { type: 'text', text: 'Hola María' }], 'end_turn')
    assert.equal(r, 'bloques=thinking:15,text:10 stop_reason=end_turn')
    assert.doesNotMatch(r, /María|secreto/)
    assert.equal(resumenBloquesClaude(null, null), 'bloques=0')
})

test('log seguro: error técnico NO incluye texto libre de la excepción', () => {
    const r = errorTecnico(new Error('fallo con +56 9 1111 1111, maria@test.invalid y token ' + 'A'.repeat(40)))
    assert.equal(r, 'tipo=Error')
    assert.doesNotMatch(r, /1111|AAAA|maria|fallo/)
})
