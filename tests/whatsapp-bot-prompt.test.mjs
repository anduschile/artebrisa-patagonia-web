// whatsapp-bot — PASO 6: reglas nuevas del prompt del sistema (solo se agregan; no se reescribe nada).
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk } from './helpers/bot-harness.mjs'

test('el system prompt incluye las reglas nuevas en su lugar y deja intactas 5e y el flujo de marcadores', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk('Hola'))
    await bot.send('hola')
    const sys = bot.claude.calls[0].body.system

    const i5 = sys.indexOf('\n5. VERIFICACIÓN DE DISPONIBILIDAD')
    const iNunca = sys.indexOf('NUNCA escribas en un mismo mensaje una afirmación de disponibilidad y luego una corrección')
    const i5b = sys.indexOf('\n5b. PRIORIDAD DE DATOS')
    assert.ok(i5 > 0 && iNunca > i5 && iNunca < i5b, 'la frase va dentro de la instrucción 5')
    assert.ok(sys.includes('Si al pensarlo descubres que te equivocaste, descarta ese borrador y responde\n   únicamente con la versión correcta.'))

    const i5g = sys.indexOf('\n5g. DESAMBIGUACIÓN')
    const i5h = sys.indexOf('\n5h. GRUPOS Y UNIDADES LIBRES:')
    const i6 = sys.indexOf('\n6. GENERACIÓN DE RESERVA')
    assert.ok(i5g > 0 && i5h > i5g && i5h < i6, '5h entre 5g y 6')
    // Lote 6.4: 5h ya no manda leer el bloque de disponibilidad; el servidor decide qué unidades están libres y cuáles caben.
    assert.match(sys, /nunca decidas tú qué unidades están libres ni cuáles caben/)
    assert.match(sys, /REGLA DE ORO: nunca afirmes ni niegues por tu cuenta que una unidad está libre u ocupada/)

    const i10c = sys.indexOf('\n10c. ESTADO DE PAGO')
    const i10d = sys.indexOf('\n10d. Si le dices al huésped que el equipo le responderá o le escribirá, SIEMPRE incluye')
    const i11 = sys.indexOf('\n11. No inventes información')
    assert.ok(i10c > 0 && i10d > i10c && i10d < i11, '10d entre 10c y 11')
    assert.match(sys, /##DERIVAR## con el resumen en ese mismo mensaje\./)

    // 5e intacta (primera y última línea de la instrucción)
    assert.ok(sys.includes('5e. CONFIRMACIÓN FINAL DE DISPONIBILIDAD (##VERIFICAR_DISPONIBILIDAD##):'))
    assert.ok(sys.includes('servidor antes de confirmar la reserva — no necesitas "verificar dos veces" a propósito'))
    bot.restore()
})
