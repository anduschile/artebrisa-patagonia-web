// AB-COM-009 R5 (B009-06): contradicción nueva tras una aclaración. index.ts REAL, reloj controlado y proveedores simulados; datos ficticios.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk } from './helpers/bot-harness.mjs'
import { salidaIncompatible } from '../supabase/functions/whatsapp-bot/noche-en-curso.ts'

const reloj = s => { mock.timers.reset(); mock.timers.enable({ apis: ['Date'], now: new Date(`${s}-03:00`).getTime() }) }
test.afterEach(() => mock.timers.reset())

const marca = (tipo, ci = '2026-12-30', co = '2026-12-31') => `##${tipo}##${JSON.stringify({ check_in: ci, check_out: co, unit_code: 'CAB2', unidad_codigo: 'CAB2', unit_codes: ['CAB2'], nombre: 'Prueba Interna', personas: 2 })}`
const PREGUNTA = /necesito aclarar la noche/
const DUDA = /no tengo claro qué noche necesitan ni qué día salen/
const COMERCIAL = /Ref\.|está disponible|\$\d/
const turno = async (b, texto, modelo) => {
    b.claude.queue.length = 0
    b.claude.queue.push(claudeOk(modelo))
    await b.send(texto)
    return b.guestMessages().at(-1)
}
const sinEfectos = b => {
    assert.equal(b.db.reservations.length, 0)
    assert.equal(b.db.guests.length, 0)
    assert.equal(b.sent.other.filter(u => u.includes('create-payment')).length, 0)
}
const resumen = b => b.db.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
const escenario = (nombre, fn, hora = '2026-12-30T00:35:00') => test(nombre, async () => {
    reloj(hora)
    const b = await loadBot()
    try { await fn(b) } finally { b.restore() }
})
const PEDIR = 'Hola, quiero reservar del 30 al 31 de diciembre, somos dos personas, a nombre de Prueba Interna'
const aclarada = async b => {
    await turno(b, 'Necesitamos alojamiento para dormir ahora, somos dos personas', marca('COTIZAR'))
    assert.match(await turno(b, PEDIR, marca('RESERVA_LISTA')), /Ref\./)
}

for (const nueva of ['Llegamos ahora y salimos hoy', 'Salimos hoy', 'We leave today', 'Nos vamos esta noche', 'Salimos el 2 de enero']) {
    escenario(`propuesta → «${nueva}» → «sí»: se citan ambas cosas, se deriva y no se crea nada`, async b => {
        await aclarada(b)
        const r = await turno(b, nueva, 'Perfecto, anotado.') // sin marcador: igual se pregunta
        assert.match(r, /necesito aclarar la noche|I need to clarify the night/)
        assert.match(r, /30 de diciembre|30 December/)
        assert.ok(r.includes(`«${nueva}»`))
        const r2 = await turno(b, 'Sí, confirmo', 'Perfecto')
        assert.doesNotMatch(r2, COMERCIAL)
        assert.equal(b.conv().status, 'human')
        assert.match(resumen(b), /Dicho por el huésped: «/)
        assert.match(resumen(b), /Fechas que escribió antes[^/]*2026-12-30 a 2026-12-31/)
        sinEfectos(b)
    })
}
escenario('al volver a escribir las fechas se revalida y la operación legítima continúa', async b => {
    await aclarada(b)
    await turno(b, 'Llegamos ahora y salimos hoy', marca('RESERVA_LISTA'))
    assert.match(await turno(b, PEDIR, marca('RESERVA_LISTA')), /Ref\./)
    sinEfectos(b)
    await turno(b, 'Sí, confirmo', 'Perfecto')
    assert.deepEqual(b.db.reservations.map(x => [x.check_in, x.check_out]), [['2026-12-30', '2026-12-31']])
})
escenario('si precisa la noche ya iniciada, se deriva sin vender', async b => {
    await aclarada(b)
    await turno(b, 'Llegamos ahora y salimos hoy', marca('RESERVA_LISTA'))
    const r = await turno(b, 'Del 29 al 30 de diciembre, somos 2', marca('RESERVA_LISTA', '2026-12-29', '2026-12-30'))
    assert.match(r, /del 29 de diciembre de 2026 al 30 de diciembre de 2026/)
    sinEfectos(b)
})
for (const aviso of ['Llegamos ahora', 'Llegamos en un rato', 'Llegamos pronto y salimos el 31 de diciembre', 'Salimos mañana', 'Salimos hoy de Santiago', '¿Podemos salir hoy más tarde?']) {
    escenario(`aviso compatible conserva fechas y nombre: ${aviso}`, async b => {
        await aclarada(b)
        const r = await turno(b, aviso, 'Los esperamos.')
        assert.doesNotMatch(r, PREGUNTA)
        const p = await turno(b, 'Quiero reservar esas fechas', marca('RESERVA_LISTA'))
        assert.match(p, /Ref\./)
        assert.match(p, /Prueba Interna/)
        await turno(b, 'Sí, confirmo', 'Perfecto')
        assert.deepEqual(b.db.reservations.map(x => [x.check_in, x.check_out]), [['2026-12-30', '2026-12-31']])
    })
}
escenario('estadía que empieza después de hoy: la contradicción también detiene la propuesta', async b => {
    await turno(b, 'Hola, quiero reservar del 10 al 12 de enero de 2027, dos personas, a nombre de Prueba Interna', marca('RESERVA_LISTA', '2027-01-10', '2027-01-12'))
    const r = await turno(b, 'Salimos hoy', marca('RESERVA_LISTA', '2027-01-10', '2027-01-12'))
    assert.match(r, PREGUNTA)
    const r2 = await turno(b, 'Sí', marca('RESERVA_LISTA', '2027-01-10', '2027-01-12'))
    assert.match(r2, DUDA)
    sinEfectos(b)
})
escenario('la contradicción tras una duda sigue evaluándose pasado el check-out', async b => {
    await aclarada(b)
    reloj('2026-12-30T11:05:00')
    const r = await turno(b, 'Salimos hoy', marca('RESERVA_LISTA'))
    assert.match(r, PREGUNTA)
    await turno(b, 'Sí, confirmo', 'Perfecto')
    sinEfectos(b)
}, '2026-12-30T10:50:00')

test('salida incompatible: sólo un día de salida distinto', () => {
    const f = t => salidaIncompatible(t, '2026-12-31', '2026-12-30')
    for (const t of ['salimos hoy', 'Wir reisen heute ab', 'saímos hoje', 'check-out hoy', 'nos vamos el 2 de enero']) assert.equal(f(t), true, t)
    for (const t of ['salimos mañana', 'salimos el 31 de diciembre', 'salimos a las 11', 'no salimos hoy', '¿salimos hoy?', 'salimos hoy para Natales', 'llegamos hoy']) assert.equal(f(t), false, t)
})
