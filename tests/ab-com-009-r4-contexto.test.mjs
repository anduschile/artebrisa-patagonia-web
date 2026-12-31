// AB-COM-009 R4 (B009-04, B009-05, C009-01): index.ts REAL, reloj controlado y proveedores simulados; datos ficticios.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk } from './helpers/bot-harness.mjs'
import { llegadaSinAcreditar, salidaDicha } from '../supabase/functions/whatsapp-bot/noche-en-curso.ts'

const reloj = s => { mock.timers.reset(); mock.timers.enable({ apis: ['Date'], now: new Date(`${s}-03:00`).getTime() }) }
test.afterEach(() => mock.timers.reset())

const marca = (tipo, ci = '2026-12-30', co = '2026-12-31') => `##${tipo}##${JSON.stringify({ check_in: ci, check_out: co, unit_code: 'CAB2', unidad_codigo: 'CAB2', unit_codes: [], nombre: 'Prueba Interna', personas: 2 })}`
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

// ── B009-04 ──
for (const [texto, posible, hora] of [
    ['Llegamos de madrugada, somos dos personas', /empezó el 29 de diciembre de 2026/, '2026-12-30T00:35:00'],
    ['Llegamos esta noche, nos quedaríamos a dormir, de madrugada, somos dos', /empezó el 29 de diciembre de 2026/, '2026-12-30T02:00:00'],
    ['Llegamos de madrugada, somos 2', /empezó el 31 de diciembre de 2026/, '2027-01-01T00:30:00'],
]) {
    escenario(`B009-04: sin día de salida no hay estadía afirmada: ${texto} (${hora.slice(0, 10)})`, async b => {
        const [ayer, hoy] = hora.startsWith('2027') ? ['2026-12-31', '2027-01-01'] : ['2026-12-29', '2026-12-30']
        const r = await turno(b, texto, marca('COTIZAR', ayer, hoy))
        assert.match(r, posible)
        assert.match(r, /sólo una posibilidad/)
        assert.doesNotMatch(r, /tu estadía es/)
        assert.doesNotMatch(r, COMERCIAL)
        const s = resumen(b)
        assert.match(s, /Noche posible, NO acreditada/)
        assert.match(s, /- día de salida/)
        assert.doesNotMatch(s, /Noche comercial:|Salida: /)
        sinEfectos(b)
    }, hora)
}
escenario('B009-04: con el día de salida dicho, la noche en curso se informa como antes', async b => {
    const r = await turno(b, 'Llegamos a la 1:00 y salimos el 31 de diciembre, somos 2', marca('LISTAR_PRECIOS', '2026-12-29', '2026-12-31'))
    assert.match(r, /del 29 de diciembre de 2026 al 31 de diciembre de 2026/)
    assert.match(resumen(b), /Noche comercial: 29 dic 2026 → 31 dic 2026/)
    sinEfectos(b)
})
escenario('control R2: llegada de madrugada y salida antes del check-out sigue acreditando ese mismo día', async b => {
    const r = await turno(b, 'Llegamos a la 1:00 y salimos a las 11, somos dos', marca('COTIZAR', '2026-12-29', '2026-12-30'))
    assert.match(r, /del 29 de diciembre de 2026 al 30 de diciembre de 2026/)
    sinEfectos(b)
})
test('B009-04: una hora de salida sin día no acredita el día', () => {
    assert.equal(salidaDicha(['Salimos a las 11'], '2026-12-30', '2026-12-30'), false)
    assert.equal(salidaDicha(['Salimos hoy a las 11'], '2026-12-30', '2026-12-30'), true)
    assert.equal(salidaDicha(['No salimos hoy'], '2026-12-30', '2026-12-30'), false)
})

// ── B009-05 ──
const CONTEXTOS = [
    'Estamos en Puerto Natales y necesitamos alojamiento para dormir ahora',
    'Busco cama para ahora, somos dos',
    'Estamos en el terminal y necesitamos dónde dormir',
    '¿Tienen una habitación para ya mismo?',
    'We need a room right now',
    'Wir brauchen jetzt ein Zimmer',
    'Precisamos de um quarto agora',
]
for (const contexto of CONTEXTOS) {
    escenario(`B009-05: el contexto inmediato basta y persiste: ${contexto}`, async b => {
        await turno(b, contexto, '¿A qué hora llegan?')
        const r = await turno(b, 'En 10 estamos allá', marca('RESERVA_LISTA'))
        assert.doesNotMatch(r, COMERCIAL)
        const r2 = await turno(b, 'Sí', marca('RESERVA_LISTA'))
        assert.doesNotMatch(r2, COMERCIAL)
        assert.equal(b.conv().status, 'human')
        assert.equal(b.karinaNotices().length, 1)
        assert.match(resumen(b), /NO acreditada/)
        sinEfectos(b)
    })
}
for (const texto of ['Ahora quiero saber si la cabaña tiene calefacción', '¿Tienen una cabaña para esta semana?', 'Quiero reservar esta noche, dos personas',
    'Necesitamos alojamiento ahora en enero', 'No necesitamos alojamiento ahora']) {
    test(`B009-05: no es necesidad inmediata: ${texto}`, () =>
        assert.equal(llegadaSinAcreditar([{ role: 'user', content: texto, created_at: '2026-12-30T03:35:00Z' }]), null))
}
escenario('B009-05: aclarada la noche con fechas, una estadía futura sigue AB-COM-007', async b => {
    await turno(b, CONTEXTOS[0], '¿A qué hora llegan?')
    await turno(b, 'En 10 estamos allá', marca('COTIZAR'))
    const p = await turno(b, 'Queremos reservar del 10 al 12 de enero de 2027, dos personas, a nombre de Prueba Interna', marca('RESERVA_LISTA', '2027-01-10', '2027-01-12'))
    assert.match(p, /Ref\./)
    sinEfectos(b)
    await turno(b, 'Sí, confirmo', 'Perfecto')
    assert.deepEqual(b.db.reservations.map(x => [x.check_in, x.check_out]), [['2027-01-10', '2027-01-12']])
})

// ── C009-01 ──
const ENERO = 'Queremos del 10 al 12 de enero de 2027, somos dos personas'
for (const aviso of ['Llegamos pronto, ¿qué precio tiene?', 'We arrive soon, how much is it?']) {
    escenario(`C009-01: «pronto» conserva las fechas futuras escritas: ${aviso}`, async b => {
        await turno(b, ENERO, marca('COTIZAR', '2027-01-10', '2027-01-12'))
        const r = await turno(b, aviso, marca('COTIZAR', '2027-01-10', '2027-01-12'))
        assert.doesNotMatch(r, PREGUNTA)
        assert.match(r, /2027/)
        assert.doesNotMatch(r, /Llegamos Pronto/)
        sinEfectos(b)
    })
}
escenario('C009-01: si el modelo mueve la entrada a hoy tras «pronto», se pide resolver y se citan las fechas escritas', async b => {
    await turno(b, ENERO, 'Anotado.')
    const r = await turno(b, 'Llegamos pronto, ¿qué precio tiene?', marca('RESERVA_LISTA'))
    assert.match(r, PREGUNTA)
    assert.match(r, /10 de enero/)
    assert.doesNotMatch(r, COMERCIAL)
    sinEfectos(b)
})
escenario('C009-01: una llegada inmediata contradice las fechas futuras: se pregunta y después se deriva', async b => {
    await turno(b, ENERO, 'Anotado.')
    const r = await turno(b, 'Llegamos ahora mismo, ¿qué precio tiene?', marca('COTIZAR', '2027-01-10', '2027-01-12'))
    assert.doesNotMatch(r, COMERCIAL)
    const r2 = await turno(b, '¿Y el precio?', marca('COTIZAR', '2027-01-10', '2027-01-12'))
    assert.match(r2, DUDA)
    assert.match(resumen(b), /Fechas que escribió antes[^/]*2027-01-10 a 2027-01-12/)
    sinEfectos(b)
})

// ── Cruces y coherencia ──
escenario('cruce real de medianoche: contexto a las 23:50 queda fuera; a las 00:05 exige aclarar', async b => {
    await turno(b, 'Somos dos personas', 'Hola')
    reloj('2027-01-01T00:05:00')
    const r = await turno(b, 'Necesitamos dónde dormir ahora', marca('COTIZAR', '2027-01-01', '2027-01-02'))
    assert.match(r, PREGUNTA)
    sinEfectos(b)
}, '2026-12-31T23:50:00')
escenario('cruce real del check-out: el contexto de las 10:50 sigue contenido a las 11:05', async b => {
    await turno(b, CONTEXTOS[0], '¿A qué hora llegan?')
    reloj('2026-12-30T11:05:00')
    const r = await turno(b, 'En 10 estamos allá', marca('RESERVA_LISTA'))
    assert.match(r, PREGUNTA)
    sinEfectos(b)
}, '2026-12-30T10:50:00')
