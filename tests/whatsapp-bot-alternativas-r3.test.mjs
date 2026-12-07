// Lote 5 — ajuste comercial de cierre: grupos que superan toda unidad individual (derivación a Karina, sin alternativas de fechas),
// filtro determinístico por capacidad en LISTAR_PRECIOS y coherencia de la introducción.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'
import { introFallback, textoGrupoGrande, mensajeAlternativas, IDIOMAS } from '../supabase/functions/whatsapp-bot/alternativas.ts'

const IN = ymdFromToday(30), OUT = ymdFromToday(32)
const listar = obj => `##LISTAR_PRECIOS##${JSON.stringify(obj)}`
const cotizar = obj => `##COTIZAR##${JSON.stringify(obj)}`
const verificar = obj => `##VERIFICAR_DISPONIBILIDAD##${JSON.stringify(obj)}`
const avisosKarinaEmail = bot => bot.sent.resend.filter(r => r.subject === 'Chat requiere atención humana')
const ocupar = (bot, unitId) => bot.db.reservations.push({ unit_id: unitId, check_in: IN, check_out: OUT, status: 'confirmed', created_at: new Date().toISOString(), notes: null })
const mk = (id, code, name, type, cap, price = 50000) => ({ id, code, name, unit_type: type, capacity_total: cap, base_price: price, property_id: 'p1', is_active: true })

function derivadoUnaVez(bot, antes) {
    assert.equal(bot.conv().status, 'human', 'la conversación pasa a atención humana')
    assert.equal(bot.karinaNotices().length, 1, 'un solo aviso por WhatsApp a Karina')
    assert.equal(avisosKarinaEmail(bot).length, 1, 'un solo correo a Karina')
    assert.equal(bot.joseAlerts().length, 0, 'consulta comercial legítima: sin alerta técnica a José')
    assert.equal(bot.db.reservations.length, antes, 'no se crea reserva, bloqueo ni solicitud')
    assert.equal(bot.sent.other.length, 0, 'ninguna llamada a pagos u otros servicios')
    assert.equal(bot.claude.calls.length, 1, 'sin llamada adicional al modelo')
}

test('caso México: 11 personas (LISTAR, en las mismas fechas libres) → derivación a Karina, sin alternativas de fechas ni cotizaciones', async () => {
    const bot = await loadBot()
    const antes = bot.db.reservations.length
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 11, idioma: 'es' })))
    await bot.send('Somos 11 personas desde México')
    const msgs = bot.guestMessages()
    assert.equal(msgs.length, 1)
    assert.match(msgs[0], /11 personas/)
    assert.match(msgs[0], /hasta 6/)
    assert.match(msgs[0], /equipo de Arte Brisa/)
    assert.doesNotMatch(msgs[0], /^- |fechas cercanas|días (antes|después)|\$\d/m, 'no ofrece otras fechas ni precios')
    derivadoUnaVez(bot, antes)
    const notice = bot.karinaNotices()[0].params.get('ContentVariables')
    assert.match(notice, /combinaci/)
    bot.restore()
})

test('grupo grande con todo ocupado también deriva (no «sin disponibilidad» ni alternativas)', async () => {
    const bot = await loadBot()
    ocupar(bot, 'u1'); ocupar(bot, 'u2'); ocupar(bot, 'u3')
    const antes = bot.db.reservations.length
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: ['CAB1'], personas: 11, idioma: 'es' })))
    await bot.send('11 personas')
    assert.doesNotMatch(bot.guestMessages()[0], /^- |No encontré alternativas/m)
    derivadoUnaVez(bot, antes)
    bot.restore()
})

test('COTIZAR y VERIFICAR_DISPONIBILIDAD de una unidad con un grupo de 11: derivación, sin cotizar ni verificar', async () => {
    for (const marcador of [cotizar, verificar]) {
        const bot = await loadBot()
        const antes = bot.db.reservations.length
        bot.claude.queue.push(claudeOk(marcador({ unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 11, idioma: 'es' })))
        await bot.send('cabaña 1 para 11')
        derivadoUnaVez(bot, antes)
        bot.restore()
    }
})

test('los cuatro idiomas: mensaje localizado, sin mezclar idiomas, una sola derivación', async () => {
    const claves = { es: /equipo de Arte Brisa/, en: /Arte Brisa team/, de: /Arte-Brisa-Team/, pt: /equipe da Arte Brisa/ }
    for (const idioma of IDIOMAS) {
        const bot = await loadBot()
        const antes = bot.db.reservations.length
        bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 11, idioma })))
        await bot.send('11')
        const msg = bot.guestMessages()[0]
        assert.match(msg, claves[idioma], idioma)
        assert.equal(msg, textoGrupoGrande(idioma, 11, 6))
        for (const otro of IDIOMAS.filter(x => x !== idioma)) assert.doesNotMatch(msg, claves[otro], `${idioma} no mezcla ${otro}`)
        derivadoUnaVez(bot, antes)
        bot.restore()
    }
})

test('no se duplica la derivación: un segundo mensaje con la conversación en atención humana no responde ni vuelve a avisar', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 11, idioma: 'es' })))
    await bot.send('Somos 11')
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 11, idioma: 'es' })))
    await bot.send('¿Alguien me responde?')
    assert.equal(bot.guestMessages().length, 1)
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(avisosKarinaEmail(bot).length, 1)
    bot.restore()
})

test('control: un grupo que SÍ cabe en alguna unidad (6) no se deriva y sigue el flujo normal; sin «personas» tampoco', async () => {
    let bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 6, idioma: 'es' })), claudeOk('Tengo la Cabaña 1 por $100.000.'))
    await bot.send('somos 6')
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
    bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], idioma: 'es' })), claudeOk('Tengo opciones.'))
    await bot.send('somos varios')
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
})

test('interruptor ALTERNATIVAS_ENABLED=false: no deriva ni busca alternativas, pero la capacidad SÍ se verifica (Lote 6.4)', async () => {
    const bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: [], personas: 11, idioma: 'es' })))
    await bot.send('11 personas')
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.karinaNotices().length, 0)
    // Lote 6.4: ningún alojamiento libre cabe → mensaje determinístico, sin segunda llamada ni cotización de unidades que no caben.
    assert.equal(bot.claude.calls.length, 1)
    assert.match(bot.guestMessages()[0], /11 personas no tenemos una unidad libre con capacidad suficiente/)
    bot.restore()
})

test('LISTAR con 6 personas: Cabaña 1 (6) libre y Cabaña 2 (4)/Tiny (2) libres → sólo se cotiza la que admite al grupo', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: ['CAB1', 'CAB2', 'TINY1'], personas: 6, idioma: 'es' })))
    await bot.send('somos 6')
    // Lote 6.4C: sin segunda llamada; el servidor lista sólo la unidad que admite al grupo y no menciona las que no caben
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /- Cabaña 1 \(hasta 6 personas\): \$100\.000 en total \(promedio \$50\.000 por noche\)/)
    assert.doesNotMatch(msg, /Cabaña 2|Tiny House/)
    bot.restore()
})

test('LISTAR sin «personas»: no se filtra por capacidad (se mantienen las reglas existentes)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: ['CAB1', 'CAB2'], idioma: 'es' })), claudeOk('ok'))
    await bot.send('hola')
    // Lote 6.4B: sin «personas» no hay filtro de capacidad ni segunda llamada: lista verificada por el servidor (con la capacidad de cada unidad) + pregunta
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /- Cabaña 1 \(hasta 6 personas\): \$100\.000 CLP en total/); assert.match(msg, /- Cabaña 2 \(hasta 4 personas\)/)
    assert.match(msg, /cuántas personas son en total/)
    assert.doesNotMatch(msg, /¿Cuál te acomoda/)
    bot.restore()
})

test('introducción coherente: con una unidad apta libre en las fechas originales no afirma que no hay ninguna libre (4 idiomas)', () => {
    for (const idioma of IDIOMAS) for (const tipo of ['ninguna', 'grupo']) {
        const intro = introFallback(idioma, { tipo }, 'otras_unidades', IN, OUT)
        assert.doesNotMatch(intro, /Lamentablemente|Unfortunately|Leider|Infelizmente/, `${idioma}/${tipo}: sin disculpa de «no hay»`)
        assert.match(intro, /:$/)
    }
    // con unidad consultada ocupada sí se explica lo ocurrido
    assert.match(introFallback('es', { tipo: 'unidad', unidad: 'Cabaña 1' }, 'otras_unidades', IN, OUT), /Cabaña 1 no está disponible/)
    // fechas cercanas: el contexto de «no hay» sigue siendo verdadero
    assert.match(introFallback('es', { tipo: 'grupo' }, 'fechas_cercanas', IN, OUT), /no tenemos una unidad libre con capacidad/)
})

test('integración: unidades libres que no caben + otra apta libre en las mismas fechas → introducción neutral y la lista', async () => {
    const bot = await loadBot()
    bot.db.units = [mk('u1', 'CAB1', 'Cabaña 1', 'cabana', 6), mk('u2', 'CAB2', 'Cabaña 2', 'cabana', 4)]
    ocupar(bot, 'u1')
    bot.claude.queue.push(claudeOk(listar({ check_in: IN, check_out: OUT, unit_codes: ['CAB1'], personas: 3, idioma: 'es' })))
    await bot.send('cabaña 1 para 3')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /^- Cabaña 2: /m)
    assert.ok(mensajeAlternativas({ estado: 'sin_alternativas' }, { tipo: 'grupo' }, 'es', IN, OUT).length > 0)
    bot.restore()
})
