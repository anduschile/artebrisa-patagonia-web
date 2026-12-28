// AB-COM-006: correcciones de edades entre sesiones, sin servicios reales.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extraerFicha, bloqueContinuidad, pendientesDeFicha } from '../supabase/functions/whatsapp-bot/continuidad.ts'
import { loadBot, claudeOk } from './helpers/bot-harness.mjs'

const m = (role, content) => ({ role, content })
const previos = [m('user', 'Hello, we are 2 adults and 3 children'), m('assistant', 'How old are the children?'), m('user', '12, 9 and 7 years old')]
const extraer = mensajes => extraerFicha(mensajes, '2026-12-28', [], previos)

for (const texto of [
    'Hello, actually the children are 5, 4 and 2 years old',
    'Actually, their ages are 5, 4 and 2',
    'Now 2 adults and 3 children, ages 5, 4 and 2',
    'Las edades ahora son 5, 4 y 2 años',
]) test(`sesión nueva: prioriza edades corregidas (${texto})`, () => {
    const f = extraer([m('user', texto)])
    assert.deepEqual([f.adultos, f.ninos, f.total, f.edades], [2, 3, 5, [5, 4, 2]])
    assert.equal(pendientesDeFicha(f).includes('edades de los niños'), false)
    assert.match(bloqueContinuidad(f), /edades de los niños: 5, 4, 2/)
    assert.doesNotMatch(bloqueContinuidad(f), /12, 9, 7/)
})

for (const texto of [
    'Their ages are 5 and 4 years old',
    'Their ages are 5 or 4 and 2 years old',
    'Their ages are 5, 4 and 22 years old',
    'Their ages are uncertain',
    'Their ages are 5, 4 years and 18 months',
]) test(`edades incompletas o ambiguas: pide aclaración y no hereda (${texto})`, () => {
    const f = extraer([m('user', texto)])
    assert.deepEqual([f.adultos, f.ninos, f.total], [2, 3, 5])
    assert.equal(f.edades, undefined)
    assert.equal(f.edadesNinos, false)
    assert.ok(pendientesDeFicha(f).includes('edades de los niños'))
    assert.doesNotMatch(bloqueContinuidad(f), /12, 9, 7/)
})

test('una aclaración posterior reemplaza la corrección incompleta, también si precede al desglose', () => {
    const f = extraer([m('user', 'Their ages are 5 and 4 years old'), m('assistant', 'How old are all three children?'), m('user', '5, 4 and 2'), m('user', '2 adults and 3 children')])
    assert.deepEqual(f.edades, [5, 4, 2])
    const g = extraer([m('user', 'Their ages are 5, 4 and 2'), m('user', 'Their ages are uncertain')])
    assert.equal(g.edades, undefined)
    assert.ok(pendientesDeFicha(g).includes('edades de los niños'))
})

test('sin corrección se mantienen las edades históricas; si cambia el número de niños, no', () => {
    assert.deepEqual(extraer([m('user', 'Hello again')]).edades, [12, 9, 7])
    assert.equal(extraer([m('user', 'Now 2 adults and 2 children')]).edades, undefined)
})

test('chatbot: pide aclarar las edades ambiguas y transmite la respuesta nueva a Karina', async () => {
    const b = await loadBot()
    try {
        previos.forEach((x, i) => b.db.messages.push({ ...x, id: `prev-${i}`, conversation_id: 'conv1', created_at: new Date(Date.now() - 28 * 3600000 + i * 60000).toISOString() }))
        b.claude.queue.push(claudeOk('How old are all three children?'))
        await b.send('Hello, their ages are 5 or 4 and 2 years old')
        assert.match(b.claude.calls[0].body.system, /pregunta ÚNICAMENTE esto[^\n]*edades de los niños/)
        assert.match(b.guestMessages().at(-1), /How old are all three children/)
        assert.doesNotMatch(b.claude.calls[0].body.system, /12, 9, 7/)
        b.claude.queue.push(claudeOk('I will ask the team to help. ##DERIVAR##{"resumen":"Please assist","tipo":"solicitud_modelo"}'))
        await b.send('5, 4 and 2')
        assert.match(b.claude.calls[1].body.system, /edades de los niños: 5, 4, 2/)
        const panel = b.db.messages.find(x => x.role === 'system').content
        assert.match(panel, /Niños: 3 \(edades: 5, 4, 2\)/)
        assert.doesNotMatch(panel, /12, 9, 7/)
        assert.equal(b.karinaNotices().length, 1)
    } finally { b.restore() }
})

for (const [texto, edades] of [
    ['Hello, actually the children are 5, 4 and 2 years old', [5, 4, 2]],
    ['Hello, now 2 adults and 3 children, ages 5, 4 and 2', [5, 4, 2]],
    ['Hello, their ages are 5 or 4 and 2 years old', null],
    ['Hello, their ages are 5 and 4 years old', null],
]) test(`integración: modelo, panel y correo a Karina usan la corrección (${texto})`, async () => {
    const b = await loadBot()
    try {
        previos.forEach((x, i) => b.db.messages.push({ ...x, id: `prev-${i}`, conversation_id: 'conv1', created_at: new Date(Date.now() - 28 * 3600000 + i * 60000).toISOString() }))
        b.claude.queue.push(claudeOk('I will ask the team to help. ##DERIVAR##{"resumen":"Please assist","tipo":"solicitud_modelo"}'))
        await b.send(texto)
        const system = b.claude.calls[0].body.system
        const panel = b.db.messages.find(x => x.role === 'system').content
        const correo = b.sent.resend.find(x => x.subject === 'Chat requiere atención humana')
        assert.ok(correo)
        for (const t of [system, panel, correo.text, correo.html]) {
            assert.doesNotMatch(t, /12, 9, 7/)
            if (edades) assert.match(t, /5, 4, 2/)
        }
        if (!edades) {
            assert.match(system, /pregunta ÚNICAMENTE esto[^\n]*edades de los niños/)
            assert.match(panel, /Niños: 3 \(edades no informadas\)/)
            assert.match(correo.text, /edades de los niños/)
        }
        assert.equal(b.conv().status, 'human')
        assert.equal(b.karinaNotices().length, 1)
        assert.equal(b.db.reservations.length, 0)
        assert.equal(b.sent.other.some(x => x.includes('create-payment')), false)
    } finally { b.restore() }
})
