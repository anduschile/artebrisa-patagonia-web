// Lote 4 — chatbot: registro de consultas comerciales deterministas en core_search_log.
// Se ejecuta el handler REAL del bot con base de datos, Claude y Twilio simulados: nada sale a la red.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday } from './helpers/bot-harness.mjs'
import { validarEvento } from '../supabase/functions/_shared/search-log.ts'
import { armarEventoBot, claveBusqueda, registrarBusquedasBot, busquedaBotHabilitada } from '../supabase/functions/whatsapp-bot/search-log.ts'

const IN = ymdFromToday(30), OUT = ymdFromToday(33)   // 3 noches
const HOY = new Date().toISOString().slice(0, 10)
const marcador = (n, o) => `##${n}##${JSON.stringify(o)}`
const ON = { SEARCH_LOG_ENABLED: 'true' }
const ocupar = (bot, unitId) => bot.db.reservations.push({ unit_id: unitId, check_in: IN, check_out: OUT, status: 'confirmed', created_at: new Date().toISOString(), notes: null })
const filas = bot => bot.db.searchRpc.map(r => r.args)
const CODIGOS = new Set(['CAB1', 'CAB2', 'TINY1']) // códigos reales del arnés (core_units)
const validar = a => validarEvento({ type: 'log', ...a.p }, { hoy: HOY, origen: 'bot', codigosUnidad: CODIGOS })

test('apagado por defecto: sin SEARCH_LOG_ENABLED el bot no registra nada', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(marcador('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })))
    await bot.send('¿Hay cabaña?')
    assert.equal(bot.db.searchRpc.length, 0)
    assert.match(bot.guestMessages()[0], /Cabaña 1 \(hasta 6 personas\) está disponible/) // Lote 6.4C: texto del servidor
    bot.restore()
    assert.equal(busquedaBotHabilitada('true'), true); assert.equal(busquedaBotHabilitada('1'), false); assert.equal(busquedaBotHabilitada(undefined), false)
})

test('VERIFICAR_DISPONIBILIDAD disponible: una fila chatbot/unit, sin huéspedes ni idioma inventados, sin importes', async () => {
    const bot = await loadBot(ON)
    bot.claude.queue.push(claudeOk(marcador('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })), claudeOk('Está libre.'))
    await bot.send('¿Hay cabaña para somos 4?')
    const f = filas(bot)
    assert.equal(f.length, 1)
    assert.equal(f[0].p_bucket, 'chatbot'); assert.equal(f[0].p_rendered, true) // Twilio aceptó la respuesta (HTTP 201)
    const v = validar(f[0]); assert.equal(v.ok, true, JSON.stringify(v))
    assert.deepEqual([v.fila.source, v.fila.scope, v.fila.lang, v.fila.guests, v.fila.result, v.fila.unit_codes, v.fila.totals, v.fila.rates_status],
        ['chatbot', 'unit', null, null, 'available', ['CAB1'], {}, 'not_requested'])
    assert.equal(v.fila.nights, 3)
    bot.restore()
})

test('VERIFICAR_DISPONIBILIDAD con la unidad ocupada: result none / occupied', async () => {
    const bot = await loadBot(ON)
    ocupar(bot, 'u1')
    bot.claude.queue.push(claudeOk(marcador('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })), claudeOk('Ocupada.'))
    await bot.send('hola')
    const [a] = filas(bot)
    assert.deepEqual([a.p.result, a.p.none_reason, a.p.result_count], ['none', 'occupied', 0])
    assert.equal(validar(a).ok, true)
    bot.restore()
})

test('error de la base al verificar: se clasifica como availability_error (no como "sin disponibilidad")', async () => {
    const bot = await loadBot(ON)
    bot.db.fail.core_reservations = true
    bot.claude.queue.push(claudeOk(marcador('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })))
    await bot.send('hola')
    const f = filas(bot)
    assert.equal(f.length, 1)
    assert.deepEqual([f[0].p.result, f[0].p.error_code, f[0].p.none_reason], ['error', 'availability_error', null])
    assert.equal(validar(f[0]).ok, true)
    bot.restore()
})

test('COTIZAR: disponibilidad y total coinciden con lo calculado por el servidor', async () => {
    const bot = await loadBot(ON)
    bot.db.rates.push({ unit_id: 'u2', date: IN, price: 80000 })           // CAB2: 80.000 + 50.000 + 50.000
    bot.claude.queue.push(claudeOk(marcador('COTIZAR', { unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 2 })))
    await bot.send('cotiza')
    const f = filas(bot)
    assert.equal(f.length, 1)
    const v = validar(f[0]); assert.equal(v.ok, true, JSON.stringify(v))
    assert.deepEqual([v.fila.scope, v.fila.result, v.fila.unit_codes, v.fila.totals, v.fila.rates_status], ['unit', 'available', ['CAB2'], { CAB2: 180000 }, 'ok'])
    assert.match(bot.guestMessages()[0], /valor total es \$180\.000/) // el mismo importe que se comunicó al huésped (Lote 6.4C: lo escribe el servidor)
    bot.restore()
})

test('COTIZAR con error al leer tarifas: disponibilidad válida, tarifas en error y NINGÚN importe como válido', async () => {
    const bot = await loadBot(ON)
    bot.db.fail.core_unit_daily_rates = true
    bot.claude.queue.push(claudeOk(marcador('COTIZAR', { unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 2 })), claudeOk('Tengo disponibilidad.'))
    await bot.send('cotiza')
    const [a] = filas(bot)
    assert.deepEqual([a.p.result, a.p.rates_status, a.p.error_code, a.p.totals, a.p.unit_codes], ['available', 'error', 'rates_error', {}, ['CAB2']])
    assert.equal(validar(a).ok, true)
    bot.restore()
})

test('COTIZAR: si el precio ya fue comprobado y la 2.ª llamada al modelo FALLA, se conserva el resultado comprobado (no se degrada a error de tarifas)', async () => {
    const bot = await loadBot(ON)
    bot.db.rates.push({ unit_id: 'u2', date: IN, price: 80000 })           // CAB2: 80.000 + 50.000 + 50.000
    bot.claude.queue.push(claudeOk(marcador('COTIZAR', { unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 2 })), { throw: new Error('fallo simulado del proveedor del modelo') })
    await bot.send('cotiza')
    const f = filas(bot)
    assert.equal(f.length, 1)
    const v = validar(f[0]); assert.equal(v.ok, true, JSON.stringify(v))
    assert.deepEqual([v.fila.result, v.fila.unit_codes, v.fila.totals, v.fila.rates_status, v.fila.error_code], ['available', ['CAB2'], { CAB2: 180000 }, 'ok', null])
    assert.match(bot.guestMessages().join(' '), /180\.000/)               // el huésped recibe la respuesta determinística de siempre
    bot.restore()
})

test('COTIZAR con la unidad ocupada: none / occupied, sin importes', async () => {
    const bot = await loadBot(ON)
    ocupar(bot, 'u2')
    bot.claude.queue.push(claudeOk(marcador('COTIZAR', { unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 2 })))
    await bot.send('cotiza')
    const [a] = filas(bot)
    assert.deepEqual([a.p.result, a.p.none_reason, a.p.totals], ['none', 'occupied', {}])
    bot.restore()
})

test('LISTAR_PRECIOS: unidades libres con sus importes reales; las ocupadas no figuran', async () => {
    const bot = await loadBot(ON)
    ocupar(bot, 'u1')
    bot.claude.queue.push(claudeOk(marcador('LISTAR_PRECIOS', { check_in: IN, check_out: OUT, unit_codes: ['CAB1', 'CAB2', 'TINY1'], personas: 2 })), claudeOk('Opciones.'))
    await bot.send('opciones')
    const f = filas(bot)
    assert.equal(f.length, 1)
    const v = validar(f[0]); assert.equal(v.ok, true, JSON.stringify(v))
    assert.deepEqual(v.fila.unit_codes.sort(), ['CAB2', 'TINY1'])
    assert.deepEqual(v.fila.totals, { CAB2: 150000, TINY1: 150000 })
    assert.deepEqual([v.fila.scope, v.fila.rates_status, v.fila.result_count], ['general', 'ok', 2])
    bot.restore()
})

test('LISTAR_PRECIOS con todas ocupadas: none / occupied; con tarifas caídas: disponibles sin importes', async () => {
    const a = await loadBot(ON)
    ;['u1', 'u2', 'u3'].forEach(u => ocupar(a, u))
    a.claude.queue.push(claudeOk(marcador('LISTAR_PRECIOS', { check_in: IN, check_out: OUT, unit_codes: [], personas: 2 })))
    await a.send('somos 8')
    assert.deepEqual([filas(a)[0].p.result, filas(a)[0].p.none_reason], ['none', 'occupied'])
    a.restore()

    const b = await loadBot(ON)
    b.db.fail.core_unit_daily_rates = true
    b.claude.queue.push(claudeOk(marcador('LISTAR_PRECIOS', { check_in: IN, check_out: OUT, unit_codes: ['CAB1', 'CAB2'], personas: 2 })), claudeOk('Opciones.'))
    await b.send('opciones')
    const p = filas(b)[0].p
    assert.deepEqual([p.result, p.rates_status, p.error_code, p.totals], ['available', 'error', 'rates_error', {}])
    b.restore()
})

test('sin consulta comercial (charla, marcadores inválidos, fechas pasadas) no se registra nada', async () => {
    const bot = await loadBot(ON)
    bot.claude.queue.push(claudeOk('Hola, ¿para qué fechas?'))
    await bot.send('hola')
    bot.claude.queue.push(claudeOk(marcador('LISTAR_PRECIOS', { check_in: ymdFromToday(-10), check_out: ymdFromToday(-7), unit_codes: [], personas: 2 })))
    await bot.send('opciones')
    bot.claude.queue.push(claudeOk(marcador('COTIZAR', { unit_code: 'NOEXISTE', check_in: IN, check_out: OUT, personas: 2 })))
    await bot.send('cotiza')
    assert.equal(bot.db.searchRpc.length, 0)
    bot.restore()
})

test('PRIVACIDAD: ningún dato personal, de conversación ni texto llega al registro', async () => {
    const bot = await loadBot(ON)
    bot.claude.queue.push(claudeOk(marcador('COTIZAR', { unit_code: 'CAB2', check_in: IN, check_out: OUT, personas: 2 })), claudeOk('Son $150.000, Huésped Prueba.'))
    await bot.send('Soy Ana, mi correo es ana@example.invalid y mi teléfono 56911111111, cotiza la cabaña', { sid: 'SMsecreto123' })
    const txt = JSON.stringify(bot.db.searchRpc)
    for (const prohibido of ['56911111111', '911111111', 'Huésped Prueba', 'Ana', 'ana@example', 'conv1', 'SMsecreto123', 'cotiza la cabaña', 'Son $150.000', 'whatsapp:']) {
        assert.equal(txt.includes(prohibido), false, `no debe aparecer: ${prohibido}`)
    }
    const p = filas(bot)[0].p
    const permitidas = ['check_in', 'check_in', 'check_out', 'client_version', 'error_code', 'guests', 'id', 'lang', 'nights', 'none_reason', 'rates_status', 'result', 'result_count', 'scope', 'source', 'totals', 'type', 'unit_codes']
    for (const k of Object.keys(p)) assert.ok(permitidas.includes(k), `campo inesperado: ${k}`)
    assert.deepEqual(Object.keys(filas(bot)[0]).sort(), ['p', 'p_bucket', 'p_limit', 'p_rendered'])
    bot.restore()
})

test('rendered_at del chatbot: solo si Twilio aceptó el mensaje; si el envío falla queda vacío', async () => {
    const ok = await loadBot(ON)
    ok.claude.queue.push(claudeOk(marcador('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })), claudeOk('Libre.'))
    await ok.send('hola'); assert.equal(filas(ok)[0].p_rendered, true); ok.restore()

    const mal = await loadBot(ON)
    mal.ctl.twilioStatus = 500
    mal.claude.queue.push(claudeOk(marcador('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })), claudeOk('Libre.'))
    await mal.send('hola')
    assert.equal(filas(mal).length, 1)            // la consulta sí ocurrió
    assert.equal(filas(mal)[0].p_rendered, false) // pero no hay evidencia de envío
    mal.restore()
})

test('si el registro falla (error de la base o excepción) el bot responde igual', async () => {
    for (const hook of [async () => ({ data: null, error: { message: 'boom' } }), async () => { throw new Error('caída') }]) {
        const bot = await loadBot(ON)
        bot.db.hooks.searchRpc = hook
        bot.claude.queue.push(claudeOk(marcador('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 2 })))
        const { res } = await bot.send('hola')
        assert.equal(res.status, 200)
        assert.match(bot.guestMessages()[0], /Cabaña 1 \(hasta 6 personas\) está disponible/)
        assert.equal(bot.conv().status, 'bot')
        assert.equal(bot.conv().processing_lock_until, null) // el lock se liberó
        bot.restore()
    }
})

test('un registro colgado se corta por tiempo y no retiene al bot', async () => {
    const colgado = { rpc: () => new Promise(() => {}) }
    const t0 = Date.now()
    const r = await registrarBusquedasBot(colgado, [{ scope: 'unit', checkIn: IN, checkOut: OUT, resultado: { tipo: 'ninguna', motivo: 'occupied' } }], true, { hoy: HOY, timeoutMs: 40 })
    assert.ok(Date.now() - t0 < 1500)
    assert.deepEqual(r, { enviadas: 0, omitidas: 1 })
})

test('deduplicación por turno y validación previa al registro', async () => {
    const a = { scope: 'unit', checkIn: IN, checkOut: OUT, resultado: { tipo: 'disponible', unidades: [{ code: 'CAB1', total: 150000 }] } }
    assert.equal(claveBusqueda(a), claveBusqueda({ ...a }))
    assert.notEqual(claveBusqueda(a), claveBusqueda({ ...a, resultado: { tipo: 'disponible', unidades: [{ code: 'CAB2', total: 150000 }] } }))
    assert.equal(armarEventoBot('x', { ...a, checkOut: IN }), null)
    const llamadas = []
    const cliente = { rpc: async (n, args) => { llamadas.push(args); return { data: 'inserted', error: null } } }
    // una consulta con importe inverosímil no pasa la validación y no se envía
    const mala = { ...a, resultado: { tipo: 'disponible', unidades: [{ code: 'CAB1', total: 5 }] } }
    const r = await registrarBusquedasBot(cliente, [a, mala], true, { hoy: HOY, codigosUnidad: CODIGOS, nuevoId: () => '3f2b8c1e-5d4a-4e7b-9a10-2c3d4e5f6a7b' })
    assert.deepEqual(r, { enviadas: 1, omitidas: 1 })
    assert.equal(llamadas.length, 1)
})
