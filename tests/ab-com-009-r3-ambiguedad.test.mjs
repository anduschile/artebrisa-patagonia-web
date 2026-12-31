// AB-COM-009 R3 (B009-03): llegada inminente sin noche acreditada. index.ts REAL, reloj controlado y proveedores simulados; datos ficticios.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk } from './helpers/bot-harness.mjs'
import { llegadaSinAcreditar } from '../supabase/functions/whatsapp-bot/noche-en-curso.ts'

const reloj = s => { mock.timers.reset(); mock.timers.enable({ apis: ['Date'], now: new Date(`${s}-03:00`).getTime() }) }
test.afterEach(() => mock.timers.reset())

const marca = (tipo, ci = '2026-12-30', co = '2026-12-31') => `##${tipo}##${JSON.stringify({ check_in: ci, check_out: co, unit_code: 'CAB2', unidad_codigo: 'CAB2', unit_codes: [], nombre: 'Prueba Interna', personas: 2 })}`
const FRASES = ['Llegamos ahora y salimos hoy', 'Llegamos en un rato, a las 2, y salimos temprano']
const PREGUNTA = /necesito aclarar la noche/
const DUDA = /no tengo claro qué noche necesitan ni qué día salen/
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

for (const frase of FRASES) {
    escenario(`marcadores 30→31 persistentes: una pregunta y después derivación: ${frase}`, async b => {
        const r1 = await turno(b, frase, marca('LISTAR_PRECIOS'))
        assert.match(r1, PREGUNTA)
        assert.doesNotMatch(r1, /Ref\.|\$\d/)
        assert.equal(b.conv().status, 'bot')
        const r2 = await turno(b, 'Sí', marca('RESERVA_LISTA'))
        assert.match(r2, DUDA)
        assert.equal(b.conv().status, 'human')
        assert.equal(b.guestMessages().filter(m => PREGUNTA.test(m)).length, 1, 'no se repite la pregunta')
        assert.equal(b.karinaNotices().length, 1)
        sinEfectos(b)
        const s = resumen(b)
        assert.match(s, /Dicho por el huésped: «Llegamos/)
        assert.match(s, /NO acreditada/)
        assert.match(s, /Pendiente: qué noche necesita y día de salida/)
        assert.doesNotMatch(s, /Noche comercial:|Salida: 3[01] dic/)
        assert.match(s, /MOTIVO DE DERIVACIÓN: URGENTE: llegada inminente/)
    })

    escenario(`respuesta sin marcador a la pregunta: deriva sin insistir: ${frase}`, async b => {
        await turno(b, frase, marca('COTIZAR'))
        const r = await turno(b, 'No sé todavía', 'Entiendo.')
        assert.match(r, DUDA)
        assert.equal(b.conv().status, 'human')
        sinEfectos(b)
    })

    escenario(`aclara una estadía futura con fechas escritas: AB-COM-007 con propuesta y «sí»: ${frase}`, async b => {
        await turno(b, frase, marca('COTIZAR'))
        const p = await turno(b, 'Queremos reservar del 30 al 31 de diciembre, somos dos personas, a nombre de Prueba Interna', marca('RESERVA_LISTA'))
        assert.match(p, /Ref\./)
        sinEfectos(b)
        await turno(b, 'Sí, confirmo', 'Perfecto')
        assert.deepEqual(b.db.reservations.map(x => [x.check_in, x.check_out]), [['2026-12-30', '2026-12-31']])
    })

    escenario(`aclara que es la noche ya iniciada: deriva sin vender: ${frase}`, async b => {
        await turno(b, frase, marca('COTIZAR'))
        const r = await turno(b, 'Del 29 al 30 de diciembre, somos 2', marca('RESERVA_LISTA', '2026-12-29', '2026-12-30'))
        assert.match(r, /del 29 de diciembre de 2026 al 30 de diciembre de 2026/)
        assert.equal(b.conv().status, 'human')
        sinEfectos(b)
    })

    escenario(`la duda sigue pasado el check-out: ${frase}`, async b => {
        await turno(b, frase, 'Cuéntame más.')
        reloj('2026-12-30T11:05:00')
        const r = await turno(b, 'Quiero reservar, dos personas, Prueba Interna', marca('RESERVA_LISTA'))
        assert.match(r, PREGUNTA)
        sinEfectos(b)
    }, '2026-12-30T10:50:00')
}

const msg = (content, hora = '00:35') => ({ role: 'user', content, created_at: new Date(`2026-12-30T${hora}:00-03:00`).toISOString() })
for (const texto of ['Estamos llegando ahora', 'Estamos por llegar', 'Llegamos al tiro', 'Acabamos de llegar, ¿tienen algo?', 'We arrive in a bit', 'Wir kommen gleich an', 'Chegamos daqui a pouco']) {
    test(`queda pendiente: ${texto}`, () => assert.equal(llegadaSinAcreditar([msg(texto)])?.incierta, true))
}
for (const texto of ['Hola, ¿qué precio tiene para esta semana?', 'Llegamos el 5 de enero y queremos reservar ahora', 'Llegamos mañana en la tarde',
    'Llegamos a las 3 de la tarde', 'No llegamos ahora, es para marzo']) {
    test(`no es una llegada inminente: ${texto}`, () => assert.equal(llegadaSinAcreditar([msg(texto)]), null))
}
test('fuera de la ventana no aplica', () => assert.equal(llegadaSinAcreditar([msg(FRASES[0], '15:00')]), null))
