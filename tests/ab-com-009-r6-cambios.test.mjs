// AB-COM-009 R6 (B009-07, B009-08): cambios pendientes de la estadía. index.ts REAL, reloj controlado y proveedores simulados; datos ficticios.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk } from './helpers/bot-harness.mjs'
import { cambioIncompatible, hablaDeCambio, llegadaSinAcreditar } from '../supabase/functions/whatsapp-bot/noche-en-curso.ts'

test.afterEach(() => mock.timers.reset())
const marca = (tipo, ci, co) => `##${tipo}##${JSON.stringify({ check_in: ci, check_out: co, unit_code: 'CAB2', unidad_codigo: 'CAB2', unit_codes: ['CAB2'], nombre: 'Prueba Interna', personas: 2 })}`
const turno = async (b, texto, modelo) => {
    b.claude.queue.length = 0
    b.claude.queue.push(claudeOk(modelo))
    await b.send(texto)
    return b.guestMessages().at(-1)
}
const sinEfectos = b => {
    assert.equal(b.db.reservations.length, 0)
    assert.equal(b.sent.other.filter(u => u.includes('create-payment')).length, 0)
}
const escenario = (nombre, fn) => test(nombre, async () => {
    mock.timers.reset()
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-30T00:35:00-03:00').getTime() })
    const b = await loadBot()
    try { await fn(b) } finally { b.restore() }
})
const CORTA = ['2026-12-30', '2026-12-31', 'del 30 al 31 de diciembre']
const LARGA = ['2026-12-30', '2027-01-02', 'del 30 de diciembre al 2 de enero, por 3 noches']
const propuesta = async (b, [ci, co, rango]) => {
    await turno(b, 'Necesitamos alojamiento para dormir ahora, somos dos personas', marca('COTIZAR', ci, co))
    assert.match(await turno(b, `Hola, quiero reservar ${rango}, somos dos personas, a nombre de Prueba Interna`, marca('RESERVA_LISTA', ci, co)), /Ref\./)
}

for (const [cambio, estadia] of [
    ['Del 30 al 31 de diciembre, salimos hoy', CORTA], ['Solo hasta mañana', LARGA], ['Nos quedamos hasta hoy', CORTA], ['Hasta hoy no más', CORTA],
    ['Una noche menos', LARGA], ['Dos noches menos', LARGA], ['Una noche más', CORTA], ['Mejor solo una noche', LARGA], ['¿Podría ser una noche menos?', LARGA],
    ['Only until today', CORTA], ['One night less, please', LARGA], ['Eine Nacht weniger', LARGA], ['Só até hoje', CORTA], ['Uma noite a menos', LARGA],
]) {
    escenario(`cambio pendiente: «${cambio}» no propone ni consume y después deriva`, async b => {
        await propuesta(b, estadia)
        const r = await turno(b, cambio, marca('RESERVA_LISTA', estadia[0], estadia[1]))
        assert.doesNotMatch(r, /Ref\.|\$\d/)
        assert.ok(r.includes(`«${cambio.replace(/\s+/g, ' ')}»`), r)
        await turno(b, 'Sí, confirmo', 'Perfecto')
        assert.equal(b.conv().status, 'human')
        sinEfectos(b)
    })
}
escenario('aclarado el cambio con las dos fechas, se revalida y la operación nueva continúa', async b => {
    await propuesta(b, LARGA)
    await turno(b, 'Una noche menos', marca('RESERVA_LISTA', LARGA[0], LARGA[1]))
    const p = await turno(b, 'Del 30 de diciembre al 1 de enero, a nombre de Prueba Interna', marca('RESERVA_LISTA', '2026-12-30', '2027-01-01'))
    assert.match(p, /Ref\./)
    sinEfectos(b)
    await turno(b, 'Sí, confirmo', 'Perfecto')
    assert.deepEqual(b.db.reservations.map(x => [x.check_in, x.check_out]), [['2026-12-30', '2027-01-01']])
})

test('lo compatible con la estadía escrita no abre nada', () => {
    const una = { checkIn: '2026-12-30', checkOut: '2026-12-31' }
    const tres = { checkIn: '2026-12-30', checkOut: '2027-01-02' }
    for (const [t, e] of [['Solo hasta mañana', una], ['Solo hasta el 31 de diciembre', una], ['Solo una noche', una], ['Solo 3 noches', tres], ['Ok, hasta mañana', tres],
        ['No queremos una noche menos', tres], ['Una noche más o menos barata', una], ['Nos vamos a quedar hoy', una], ['Del 30 al 31 de diciembre, salimos el 31', una]])
        assert.equal(cambioIncompatible(t, e, '2026-12-30', false), false, t)
    assert.equal(cambioIncompatible('Una noche menos: del 30 de diciembre al 1 de enero', tres, '2026-12-30', true), false)
    assert.equal(hablaDeCambio('Somos dos personas'), false)
})

// El «ahora» de una orden de reservar o pagar no es una llegada inmediata (antes bloqueaba AB-COM-007 de madrugada).
for (const texto of ['Yes, please book Cabaña 1 now.', 'Reserva la cabaña ahora', 'Quiero pagar la cabaña ahora', 'Ja, buchen Sie das Zimmer jetzt', 'Pode reservar o quarto agora']) {
    test(`orden de compra, no llegada: ${texto}`, () => assert.equal(llegadaSinAcreditar([{ role: 'user', content: texto, created_at: '2026-12-30T03:35:00Z' }]), null))
}
for (const texto of ['Quiero reservar una cama para ahora', 'Necesito reservar para dormir ahora una pieza', 'We want to book a room to sleep now']) {
    test(`sigue siendo inmediato: ${texto}`, () => assert.ok(llegadaSinAcreditar([{ role: 'user', content: texto, created_at: '2026-12-30T03:35:00Z' }])))
}
