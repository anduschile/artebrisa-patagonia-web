// AB-COM-007 R5 (B007-01): una propuesta sirve para una sola solicitud y un solo enlace, aunque la base recorte lecturas, haya ejecuciones
// simultáneas, falle una ejecución a medias o no se pueda leer. index.ts REAL con proveedores simulados.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'

const ci = ymdFromToday(41), co = ymdFromToday(47)
const marcador = '##RESERVA_LISTA##' + JSON.stringify({ nombre: 'Persona Ficticia', check_in: ci, check_out: co, personas: 5, unidad_codigo: 'CAB1' })

async function conPropuesta() {
    const b = await loadBot()
    b.turno = async (texto, modelo = marcador) => {
        b.claude.queue.length = 0
        b.claude.queue.push(claudeOk(modelo))
        await b.send(texto)
    }
    b.db.messages.push({ id: 'p1', conversation_id: 'conv1', role: 'user', content: `Hello, my name is Persona Ficticia. Cabaña 1, ${ci} to ${co}, 2 adults and 3 children aged 11, 9 and 7.`, created_at: new Date(Date.now() - 60000).toISOString() })
    await b.turno('What is the price?')
    b.propuesta = b.db.messages.filter(m => m.role === 'assistant').at(-1).content
    assert.match(b.propuesta, /\nRef\. CAB1\./)
    b.pagos = () => b.sent.other.filter(u => u.includes('create-payment')).length
    b.conFirma = () => b.db.reservations.filter(r => r.notes?.includes('Propuesta: ' + b.propuesta.split('.').at(-1).trim())).length
    b.enlaces = () => b.guestMessages().filter(t => t.includes('pago.test')).length
    // El equipo devuelve la conversación al bot y la misma propuesta vuelve a ser la última respuesta.
    let n = 0
    b.reintentar = async () => {
        b.conv().status = 'bot'
        b.db.messages.push({ id: 'rep' + ++n, conversation_id: 'conv1', role: 'assistant', content: b.propuesta, created_at: new Date(Date.now() + n * 60000).toISOString() })
        await b.turno('Yes, I confirm')
    }
    return b
}
const antiguas = (b, n) => { for (let i = 0; i < n; i++) b.db.reservations.push({ unit_id: 'u1', check_in: ci, check_out: co, status: 'cancelled', notes: 'antigua', created_at: '2026-01-01T00:00:00Z' }) }
const gemela = (b, q) => b.db.reservations.push({ ...q, status: 'inquiry', created_at: new Date().toISOString() })

for (const filas of [1000, 3500]) {
    test(`Codex R4: con ${filas} reservas previas y respuestas recortadas a 1.000, una propuesta usada no crea otra`, async () => {
        const b = await conPropuesta()
        antiguas(b, filas)
        b.db.maxRows = 1000; b.db.maxRowsTables = ['core_reservations']
        await b.turno('Yes, I confirm')
        assert.equal(b.conFirma(), 1); assert.equal(b.pagos(), 1); assert.equal(b.enlaces(), 1)
        b.db.reservations.at(-1).status = 'cancelled'
        await b.reintentar()
        assert.equal(b.conFirma(), 1); assert.equal(b.pagos(), 1); assert.equal(b.enlaces(), 1); assert.equal(b.db.reservations.length, filas + 1)
        b.restore()
    })
}

test('la marca de consumo no depende de las notas: aunque se editen, la propuesta no se reutiliza', async () => {
    const b = await conPropuesta()
    await b.turno('Yes, I confirm')
    Object.assign(b.db.reservations[0], { status: 'cancelled', notes: 'editada por el equipo' })
    await b.reintentar()
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 1)
    b.restore()
})

test('otra ejecución inserta la misma propuesta justo antes: la base rechaza la segunda y no se pide enlace', async () => {
    const b = await conPropuesta()
    b.db.hooks.onQuery = q => { if (q.action === 'insert' && q.table === 'core_reservations') gemela(b, q.payload) }
    await b.turno('Yes, I confirm')
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 0); assert.equal(b.enlaces(), 0); assert.equal(b.conv().status, 'human') // se deriva a una persona, sin enlace
    b.restore()
})

test('otra ejecución inserta la misma propuesta entre la comprobación y la deduplicación: no se reutiliza para un segundo enlace', async () => {
    const b = await conPropuesta()
    let id
    b.db.hooks.onQuery = q => {
        if (q.table !== 'core_reservations' || q.action !== 'select') return
        const porId = q.filters.find(f => f[1] === 'id')
        if (porId) id = porId[2]
        if (q.filters.some(f => f[1] === 'guest_id') && q.filters.some(f => f[1] === 'status') && id && !b.db.reservations.length)
            gemela(b, { id, unit_id: 'u1', guest_id: 'guest-1', check_in: ci, check_out: co, adults: 5, quoted_total: 300000, notes: 'gemela' })
    }
    await b.turno('Yes, I confirm')
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 0); assert.equal(b.enlaces(), 0)
    b.restore()
})

for (const [nombre, ocupado] of [['con lock vigente', true], ['con lock vencido (ambos lo obtienen)', false]]) {
    test(`dos «sí» simultáneos ${nombre}: como máximo una solicitud y un enlace`, async () => {
        const b = await conPropuesta()
        let adquisiciones = 0
        if (ocupado) b.db.hooks.lockResult = () => ++adquisiciones === 1
        b.claude.queue.length = 0
        b.claude.queue.push(claudeOk(marcador), claudeOk(marcador))
        await Promise.all([b.send('Yes, I confirm'), b.send('Yes, I confirm')])
        assert.ok(b.db.reservations.length <= 1); assert.ok(b.pagos() <= 1); assert.ok(b.enlaces() <= 1)
        if (ocupado) { assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 1) }
        b.restore()
    })
}

test('ejecución parcial: falla create-payment tras crear la solicitud; reintentar no crea otra ni pide otro enlace', async () => {
    const b = await conPropuesta()
    b.ctl.onOther = u => { if (u.includes('create-payment')) throw new Error('corte simulado') }
    await b.turno('Yes, I confirm')
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 1); assert.equal(b.enlaces(), 0)
    b.ctl.onOther = null
    await b.reintentar(); await b.reintentar()
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 1); assert.equal(b.enlaces(), 0)
    b.restore()
})

test('ejecución parcial: la solicitud se guarda pero la respuesta se pierde; no hay enlace ni segunda solicitud', async () => {
    const b = await conPropuesta()
    let perdida = false
    b.db.hooks.onQuery = q => {
        if (perdida || q.action !== 'insert' || q.table !== 'core_reservations') return
        perdida = true; gemela(b, q.payload)
        return { data: null, error: { message: 'tiempo de espera agotado' } }
    }
    await b.turno('Yes, I confirm')
    await b.reintentar()
    assert.equal(b.db.reservations.length, 1); assert.equal(b.pagos(), 0); assert.equal(b.enlaces(), 0)
    b.restore()
})

for (const [nombre, filtro, respuesta] of [
    ['falla la consulta de consumo', 'id', { data: null, error: { message: 'error simulado' } }],
    ['la consulta de consumo no devuelve un resultado', 'id', {}],
    ['falla la deduplicación', 'guest_id', { data: null, error: { message: 'error simulado' } }],
]) {
    test(`${nombre}: no se crea la solicitud ni el enlace`, async () => {
        const b = await conPropuesta()
        b.db.hooks.onQuery = q => { if (q.table === 'core_reservations' && q.action === 'select' && q.filters.some(f => f[1] === filtro) && (filtro === 'id' || q.filters.some(f => f[1] === 'status'))) return respuesta }
        await b.turno('Yes, I confirm')
        assert.equal(b.db.reservations.length, 0); assert.equal(b.pagos(), 0); assert.equal(b.enlaces(), 0)
        b.restore()
    })
}
