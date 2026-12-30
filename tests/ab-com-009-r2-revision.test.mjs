// AB-COM-009 R2: aceptación de los hallazgos de la revisión independiente (B009-01 y B009-02). index.ts REAL, reloj controlado y
// proveedores simulados; datos ficticios.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk } from './helpers/bot-harness.mjs'
import { precisionFisica } from '../supabase/functions/whatsapp-bot/noche-en-curso.ts'

const reloj = s => { mock.timers.reset(); mock.timers.enable({ apis: ['Date'], now: new Date(`${s}-03:00`).getTime() }) }
test.afterEach(() => mock.timers.reset())

const marca = (tipo, ci = '2026-12-30', co = '2026-12-31') => `##${tipo}##${JSON.stringify({ check_in: ci, check_out: co, unit_code: 'CAB2', unidad_codigo: 'CAB2', unit_codes: [], nombre: 'Prueba Interna', personas: 2 })}`
const FISICA = 'Llegamos hoy 30 de diciembre a las 01:30 y salimos hoy 30 de diciembre a las 11:00, somos dos personas y necesitamos dos camas'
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
const escenario = (nombre, fn) => test(nombre, async () => {
    const b = await loadBot()
    try { await fn(b) } finally { b.restore() }
})
const resumen = b => b.db.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')

// ── B009-01 ──

for (const tipo of ['COTIZAR', 'LISTAR_PRECIOS', 'VERIFICAR_DISPONIBILIDAD', 'RESERVA_LISTA']) {
    escenario(`B009-01: tras la aclaración, un ##${tipo}## obsoleto 30→31 no cotiza ni propone`, async b => {
        reloj('2026-12-30T00:34:00')
        await turno(b, 'Necesitamos esta noche, somos dos personas y dos camas', marca('COTIZAR'))
        reloj('2026-12-30T00:35:00')
        const r = await turno(b, FISICA, marca(tipo))
        assert.equal(b.conv().status, 'human')
        assert.match(r, /del 29 de diciembre de 2026 al 30 de diciembre de 2026/)
        assert.doesNotMatch(r, /Ref\.|31 de diciembre|\$\d/)
        sinEfectos(b)
    })
}

for (const [cuando, hora] of [['en la ventana', '2026-12-30T00:36:00'], ['pasado el check-out', '2026-12-30T11:05:00']]) {
    escenario(`B009-01: propuesta 30→31, aclaración y «Sí» ${cuando}: sin solicitud ni enlace`, async b => {
        reloj('2026-12-30T00:34:00')
        const propuesta = await turno(b, 'Quiero reservar esta noche para dos personas a nombre de Prueba Interna', marca('RESERVA_LISTA'))
        assert.match(propuesta, /Ref\./)
        reloj('2026-12-30T00:35:00')
        const r = await turno(b, FISICA, 'Entendido.') // respuesta sin marcador: la propuesta anterior sigue en el historial
        assert.doesNotMatch(r, /Ref\./)
        reloj(hora)
        await turno(b, 'Sí', marca('RESERVA_LISTA'))
        sinEfectos(b)
    })
}

escenario('B009-01: aclaración repartida en dos mensajes', async b => {
    reloj('2026-12-30T00:34:00')
    await turno(b, 'Llegamos a la 1:30 de la madrugada, somos 2', 'Anotado. ¿Cuándo salen?')
    reloj('2026-12-30T00:35:00')
    const r = await turno(b, 'Nos vamos hoy mismo a las 11', marca('LISTAR_PRECIOS'))
    assert.equal(b.conv().status, 'human')
    assert.doesNotMatch(r, /31 de diciembre/)
    sinEfectos(b)
})

for (const [hora, pide] of [['2026-12-30T00:50:00', 'Ahora queremos además reservar del 30 al 31 de diciembre, dos personas, a nombre de Prueba Interna'],
    ['2026-12-30T12:00:00', 'No, ahora quiero reservar del 30 al 31 de diciembre, somos dos personas, a nombre de Prueba Interna']]) {
    escenario(`B009-01: una estadía nueva pedida expresamente sigue AB-COM-007 (${hora.slice(11, 16)})`, async b => {
        reloj('2026-12-30T00:35:00')
        await turno(b, FISICA, 'Entendido.')
        reloj(hora)
        const propuesta = await turno(b, pide, marca('RESERVA_LISTA'))
        assert.match(propuesta, /Ref\./)
        assert.equal(b.db.reservations.length, 0, 'proponer no crea nada')
        await turno(b, 'Sí, confirmo', 'Perfecto')
        assert.deepEqual(b.db.reservations.map(x => [x.check_in, x.check_out, x.status]), [['2026-12-30', '2026-12-31', 'inquiry']])
    })
}

const msg = (content, hora = '00:35') => ({ role: 'user', content, created_at: new Date(`2026-12-30T${hora}:00-03:00`).toISOString() })
for (const texto of [
    'Llegamos el 5 de enero a las 02:00 y salimos el 7 de enero', 'Llegamos mañana de madrugada y salimos mañana',
    'Llegamos hoy a las 01:30 y salimos mañana', 'Llegamos hoy a las 01:30, nos quedamos 2 noches y salimos a las 11',
    '¿Puedo llegar a las 01:30 y salir hoy a las 11?', 'No llegamos hoy de madrugada, salimos hoy',
    'Llegamos hoy a las 15:00 y salimos hoy a las 18:00',
]) {
    test(`B009-01: no es precisión física: ${texto}`, () => assert.equal(precisionFisica([msg(texto)]), null))
}
for (const texto of [
    'Llego 1.30 de la madrugada, check out hoy', 'Arribamos a las 2 de la mañana y nos vamos hoy', 'We land at 1:30 am and check out this morning',
    'We arrive at 2am and leave at 11am', 'Wir kommen um 1:30 Uhr an und reisen um 11 Uhr ab', 'Chegamos à 1h30 e saímos hoje',
]) {
    test(`B009-01: precisión física: ${texto}`, () => assert.equal(precisionFisica([msg(texto)])?.noche.checkIn, '2026-12-29'))
}
test('B009-01: la precisión fuera de la ventana no cuenta', () => assert.equal(precisionFisica([msg(FISICA, '15:00')]), null))

// ── B009-02 ──

const propia = (b, extra = {}) => {
    b.db.guests.push({ id: 'g-web', phone: '+56911111111', full_name: 'Prueba Interna' })
    b.db.reservations.push({ id: 'sol-propia', unit_id: 'u2', guest_id: 'g-web', status: 'inquiry', payment_status: 'none', check_in: '2026-12-29', check_out: '2026-12-30', adults: 2, children: 0, quoted_total: 50000, created_at: new Date(Date.now() - 60000).toISOString(), notes: null, ...extra })
    return JSON.stringify(b.db.reservations)
}
const NIEGA_RESERVA = /no hay nada reservado|nothing is booked|no tienes (ninguna )?(solicitud|reserva)/i

for (const [caso, extra, aviso, interno] of [
    ['compatible', {}, /solicitud tuya pendiente, todavía sin confirmar/, /Solicitud PENDIENTE del huésped: .*2026-12-29 a 2026-12-30, pago sin registrar/],
    ['incompatible', { check_in: '2026-12-30', check_out: '2026-12-31' }, /fechas distintas a las que me indicas\. No la cambié ni la cancelé/, /INCOMPATIBLE.*se conserva sin cambios.*2026-12-30 a 2026-12-31/],
]) {
    escenario(`B009-02: solicitud propia ${caso}: se conserva, se informa y va en el resumen`, async b => {
        reloj('2026-12-30T00:35:00')
        const antes = propia(b, extra)
        const r = await turno(b, FISICA, marca('RESERVA_LISTA', '2026-12-29', '2026-12-30'))
        assert.match(r, aviso)
        assert.doesNotMatch(r, NIEGA_RESERVA)
        assert.match(resumen(b), interno)
        assert.doesNotMatch(resumen(b), /no hay reserva ni pago|No se creó reserva ni pago/)
        assert.equal(JSON.stringify(b.db.reservations), antes, 'ni cancelada, ni borrada, ni sustituida (DEC-016)')
        assert.equal(b.sent.other.filter(u => u.includes('create-payment')).length, 0)
        assert.equal(b.conv().status, 'human')
    })
}

escenario('B009-02: la solicitud de un tercero no se expone', async b => {
    reloj('2026-12-30T00:35:00')
    const antes = propia(b)
    b.db.guests[0].phone = '+56922222222'
    const r = await turno(b, FISICA, marca('LISTAR_PRECIOS', '2026-12-29', '2026-12-30'))
    assert.doesNotMatch(r, /solicitud tuya|solicitud pendiente|no hay nada reservado/i)
    assert.doesNotMatch(resumen(b), /Solicitud PENDIENTE/)
    assert.equal(JSON.stringify(b.db.reservations), antes)
})

escenario('B009-02: si no se puede leer, no se afirma que no existe', async b => {
    reloj('2026-12-30T00:35:00')
    propia(b) // hay candidata: la titularidad se comprueba leyendo core_guests, y esa lectura falla
    b.db.hooks.onQuery = q => (q.table === 'core_guests' && q.action === 'select' ? { data: null, error: { message: 'lectura simulada caída' } } : undefined)
    const r = await turno(b, FISICA, marca('LISTAR_PRECIOS', '2026-12-29', '2026-12-30'))
    assert.match(r, /No pude comprobar si ya tienes una solicitud anterior/)
    assert.doesNotMatch(r, NIEGA_RESERVA)
    assert.match(resumen(b), /No se pudo comprobar si el huésped tiene una solicitud pendiente/)
})
