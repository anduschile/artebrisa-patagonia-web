// Lote 6.4 — confiabilidad comercial: ninguna afirmación de disponibilidad, ocupación, capacidad o precio sale sin verificación del servidor.
// Corre el index.ts REAL en Node con Anthropic/Twilio/Resend/Supabase simulados (nada sale a la red) y el módulo puro de auditoría.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, claudeErr, ymdFromToday } from './helpers/bot-harness.mjs'
import { auditarTextoComercial, totalPersonas, validarEstadia, fechasMencionadas, importesEnTexto, T } from '../supabase/functions/whatsapp-bot/verificacion-comercial.ts'
import { preguntaPorMotivo } from '../supabase/functions/whatsapp-bot/noche-en-curso.ts'

const IN = ymdFromToday(30), OUT = ymdFromToday(32) // 2 noches
const marker = (name, obj) => `##${name}##${JSON.stringify(obj)}`
// Por defecto el huésped declara 2 personas; con desglose (adultos/niños) o con `personas: undefined` el marcador no trae el total.
const conGrupo = o => ('adultos' in o || 'ninos' in o || 'personas' in o) ? o : { personas: 2, ...o }
const verificar = o => marker('VERIFICAR_DISPONIBILIDAD', { check_in: IN, check_out: OUT, ...conGrupo(o) })
const cotizar = o => marker('COTIZAR', { check_in: IN, check_out: OUT, ...conGrupo(o) })
const listar = o => marker('LISTAR_PRECIOS', { check_in: IN, check_out: OUT, ...conGrupo(o) })
const dia = ymd => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('es-CL', { day: 'numeric', month: 'long', timeZone: 'UTC' })
const reserva = (bot, unitId, ci, co, status = 'confirmed') => bot.db.reservations.push({ unit_id: unitId, check_in: ci, check_out: co, status, created_at: new Date().toISOString(), notes: null })
const errorBase = { data: null, error: { message: 'error simulado', code: 'XX000' } }
const otroTurno = bot => { bot.conv().processing_lock_until = 'lock-otro-turno' }
const dinero = n => '$' + String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
const sinDinero = msg => assert.doesNotMatch(msg, /\$\s?\d/)

// ── 1. Caso Margarita: salida el día de la nueva entrada NO es conflicto ─────────────────────────────────────

test('1 Margarita: bloqueo que termina el día de llegada no impide la estadía (salida = entrada)', async () => {
    const bot = await loadBot()
    bot.db.units[2].name = 'Tiny House Margarita'
    reserva(bot, 'u3', ymdFromToday(29), IN, 'blocked') // bloqueo del día anterior a la llegada
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'TINY1', personas: 2 })))
    await bot.send('Quiero la Tiny House Margarita, somos 2')
    const msg = bot.guestMessages()[0]
    // Lote 6.4C: el resultado lo redacta el servidor (una sola llamada al modelo, la del marcador)
    assert.match(msg, /Tiny House Margarita \(hasta 2 personas\) está disponible/)
    assert.doesNotMatch(msg, /ocupad|no está disponible/i)
    assert.equal(bot.claude.calls.length, 1)
    bot.restore()
})

test('1b Margarita: la cotización la redacta el servidor con el resultado verificado (libre) y el total real; el modelo no interviene', async () => {
    const bot = await loadBot()
    bot.db.units[2].name = 'Tiny House Margarita'
    reserva(bot, 'u3', ymdFromToday(29), IN, 'blocked')
    // Lote 6.4C: antes el modelo redactaba y la auditoría rechazaba «ocupada hasta el día de llegada»; ahora no hay segunda redacción que auditar
    // (la misma frase sin marcador sigue rechazada por la auditoría: ver la prueba 4/4b y las pruebas A del cierre 6.4B).
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'TINY1', personas: 2 })), claudeOk(`La Tiny House Margarita está ocupada hasta el día de llegada, el ${dia(IN)}.`))
    await bot.send('Cotiza Margarita para 2')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /está disponible del/)
    assert.match(msg, new RegExp(dinero(100000).replace(/\$/g, '\\$')))
    assert.doesNotMatch(msg, /ocupad/i)
    assert.equal(bot.claude.calls.length, 1)
    bot.restore()
})

// ── 2. Reserva realmente solapada ────────────────────────────────────────────────────────────────────────────

test('2 solapamiento real (bloqueo que cruza la llegada): no disponible; si el modelo la presenta como libre se reemplaza', async () => {
    for (const status of ['confirmed', 'blocked']) {
        const bot = await loadBot()
        bot.db.units[2].name = 'Tiny House Margarita'
        reserva(bot, 'u3', ymdFromToday(29), ymdFromToday(31), status) // cubre la primera noche
        // Lote 6.4B: un resultado NEGATIVO lo redacta el servidor (plantilla), el modelo no interviene: una sola llamada, sin segunda redacción.
        bot.claude.queue.push(claudeOk(verificar({ unit_code: 'TINY1' })), claudeOk(`La Tiny House Margarita está disponible del ${dia(IN)} al ${dia(OUT)}.`))
        await bot.send('Quiero Margarita')
        const msg = bot.guestMessages()[0]
        assert.match(msg, /no está disponible/, status)
        assert.doesNotMatch(msg, /Margarita está disponible/, status)
        assert.equal(bot.claude.calls.length, 1, status)
        bot.restore()
    }
})

test('2b una inquiry vencida no bloquea y una reserva cancelada tampoco', async () => {
    const bot = await loadBot()
    bot.db.reservations.push({ unit_id: 'u3', check_in: IN, check_out: OUT, status: 'inquiry', created_at: new Date(Date.now() - 6 * 3600e3).toISOString(), notes: null })
    bot.db.reservations.push({ unit_id: 'u3', check_in: IN, check_out: OUT, status: 'cancelled', created_at: new Date().toISOString(), notes: null })
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'TINY1' })))
    await bot.send('Quiero la tiny')
    assert.match(bot.guestMessages()[0], /Tiny House 1 \(hasta 2 personas\) está disponible/) // Lote 6.4C: texto del servidor
    bot.restore()
})

// ── 3. Nueva reserva registrada entre dos consultas ──────────────────────────────────────────────────────────

test('3 reserva registrada entre dos consultas: la segunda consulta se verifica de nuevo y no repite «disponible»', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'TINY1' })))
    await bot.send('¿Tienen la tiny 1?')
    assert.match(bot.guestMessages()[0], /está disponible/)

    reserva(bot, 'u3', IN, OUT, 'confirmed') // entra otra reserva (p. ej. por sincronización de calendario)
    // El modelo intenta responder desde su memoria de la conversación («sigue disponible») SIN verificar: se corrige y se vuelve a verificar.
    bot.claude.queue.push(
        claudeOk(`Sí, la Tiny House 1 sigue disponible del ${dia(IN)} al ${dia(OUT)}.`),
        claudeOk(verificar({ unit_code: 'TINY1' })),
    )
    await bot.send('¿Sigue libre?')
    const msg = bot.guestMessages()[1]
    assert.match(msg, /no está disponible/) // plantilla del servidor con el resultado de la nueva lectura
    assert.doesNotMatch(msg, /sigue disponible/)
    assert.equal(bot.claude.calls.length, 3) // turno 1: marcador (el resultado lo redacta el servidor); turno 2: respuesta sin marcador + corrección
    assert.ok(bot.claude.calls[2].body.system.includes('SIN haber ejecutado la verificación del servidor'))
    bot.restore()
})

// ── 4. Disponibilidad afirmada sin marcador válido ───────────────────────────────────────────────────────────

test('4 el modelo afirma disponibilidad sin marcador: un reintento correctivo exige el marcador y se ejecuta la verificación real', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(
        claudeOk(`¡Claro! La Cabaña 2 está disponible del ${dia(IN)} al ${dia(OUT)} y cuesta $90.000.`),
        claudeOk(verificar({ unit_code: 'CAB2' })),
    )
    await bot.send('¿Tienen la cabaña 2 del 14 al 16?')
    // Lote 6.4C: tras la corrección, el resultado verificado lo redacta el servidor
    assert.equal(bot.guestMessages().length, 1)
    assert.match(bot.guestMessages()[0], /La Cabaña 2 \(hasta 4 personas\) está disponible del/)
    assert.ok(!bot.guestMessages().some(m => /90\.000/.test(m)))
    assert.equal(bot.joseAlerts().length, 0)
    bot.restore()
})

test('4b el reintento correctivo también falla: mensaje honesto localizado + derivación única, sin afirmar nada', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(
        claudeOk(`La Cabaña 2 está disponible del ${dia(IN)} al ${dia(OUT)}.`),
        claudeOk(`Insisto: la Cabaña 2 está disponible del ${dia(IN)} al ${dia(OUT)}.`),
    )
    await bot.send('¿Tienen la cabaña 2?')
    const msg = bot.guestMessages()[0]
    assert.equal(msg, T.noVerificable('es'))
    assert.equal(bot.conv().status, 'human')
    assert.equal(bot.karinaNotices().length, 1)
    assert.equal(bot.joseAlerts().length, 1)
    assert.doesNotMatch(msg, /está disponible/)
    bot.restore()
})

test('4c sin presupuesto o con el modelo caído en el reintento correctivo: mismo desenlace seguro (en el idioma del huésped)', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(`Cabin 2 is available from ${dia(IN)} to ${dia(OUT)}.`), claudeErr(500, 'boom'))
    await bot.send('Hello, do you have cabin 2 available? thanks')
    assert.equal(bot.guestMessages()[0], T.noVerificable('en'))
    assert.equal(bot.conv().status, 'human')
    bot.restore()
})

test('4d razonamiento interno expuesto («revisando mentalmente», bloqueos): se corrige antes de enviar', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(
        claudeOk('Revisando mentalmente las fechas, veo un bloqueo del 6 al 7, así que déjame interpretar eso.'),
        claudeOk('¿Me confirmas la fecha de llegada, la de salida (con año) y cuántas personas son? 🙂'),
    )
    await bot.send('¿Qué tienen?')
    assert.equal(bot.guestMessages()[0], '¿Me confirmas la fecha de llegada, la de salida (con año) y cuántas personas son? 🙂')
    assert.ok(bot.logs.some(l => /verificacion_comercial: respuesta sin marcador.*razonamiento_expuesto/.test(l)))
    bot.restore()
})

// ── 5. El modelo inventa una unidad ocupada como disponible ──────────────────────────────────────────────────

test('5 LISTAR_PRECIOS: la Cabaña 1 está ocupada; el modelo la ofrece igual → se descarta su texto y sale la lista verificada', async () => {
    const bot = await loadBot()
    reserva(bot, 'u1', IN, OUT)
    // Lote 6.4C: el servidor redacta la lista (el modelo ya no puede ofrecer la Cabaña 1); una sola llamada
    bot.claude.queue.push(claudeOk(listar({ unit_codes: ['CAB1', 'CAB2'] })), claudeOk('Tengo la Cabaña 1 disponible por $100.000 y la Cabaña 2 por $100.000.'))
    await bot.send('¿Cabaña 1 o 2?')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /Cabaña 2/)
    assert.doesNotMatch(msg, /Cabaña 1 \(/)
    assert.match(msg, /Cabaña 1 no está disponible/)
    assert.equal(bot.claude.calls.length, 1)
    bot.restore()
})

test('5b VERIFICAR con la unidad pedida ocupada: el modelo ofrece otra unidad también ocupada como libre → plantilla verificada', async () => {
    const bot = await loadBot()
    reserva(bot, 'u2', IN, OUT)
    reserva(bot, 'u1', IN, OUT)
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2' })), claudeOk('La Cabaña 2 está ocupada, pero la Cabaña 1 está disponible para esas fechas.'))
    await bot.send('Quiero la cabaña 2')
    const msg = bot.guestMessages()[0]
    assert.doesNotMatch(msg, /Cabaña 1 está disponible/)
    assert.match(msg, /Cabaña 2 no está disponible/)
    assert.match(msg, /Tiny House 1/) // la única libre verificada
    bot.restore()
})

// ── 6. El modelo modifica un precio verificado ───────────────────────────────────────────────────────────────

test('6 COTIZAR: el modelo cambia el importe → se reemplaza por la plantilla con el total real; un importe correcto o ausente pasa', async () => {
    // Lote 6.4C: el importe lo escribe SIEMPRE el servidor, con el total real y el promedio derivado de él; ya no hay segunda redacción del modelo
    // (antes: un importe correcto o ausente del modelo «pasaba»; hoy ninguno interviene).
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2', personas: 3 })), claudeOk(`La Cabaña 2 cuesta $80.000 del ${dia(IN)} al ${dia(OUT)}.`))
    await bot.send('Precio cabaña 2')
    assert.equal(bot.claude.calls.length, 1)
    assert.match(bot.guestMessages()[0], /valor total es \$100\.000 \(impuestos incluidos\), un promedio de \$50\.000 por noche/)
    assert.ok(!bot.guestMessages()[0].includes('80.000'))
    bot.restore()
})

test('6b LISTAR_PRECIOS: importe inventado para una unidad → lista determinística con los totales reales', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ unit_codes: ['CAB1', 'CAB2'] })), claudeOk('Cabaña 1 por $70.000 y Cabaña 2 por $60.000.'))
    await bot.send('precios')
    assert.equal(bot.claude.calls.length, 1) // Lote 6.4C: sin segunda redacción del modelo
    const msg = bot.guestMessages()[0]
    assert.ok(!/70\.000|60\.000/.test(msg))
    assert.equal((msg.match(/\$100\.000 en total/g) ?? []).length, 2)
    bot.restore()
})

// ── 7. Fallo de lectura de disponibilidad ────────────────────────────────────────────────────────────────────

const fallaReservasAlConsultar = bot => bot.db.hooks.onQuery = q => (q.table === 'core_reservations' ? errorBase : undefined)

for (const [nombre, marcador, codigo] of [
    ['COTIZAR', () => cotizar({ unit_code: 'CAB2' }), 'CAB2'],
    ['VERIFICAR_DISPONIBILIDAD', () => verificar({ unit_code: 'CAB2' }), 'CAB2'],
    ['LISTAR_PRECIOS', () => listar({ unit_codes: ['CAB1', 'CAB2'] }), 'CAB1'],
    ['LISTAR_PRECIOS (lista vacía)', () => listar({ unit_codes: [] }), 'CAB1'],
]) {
    test(`7 fallo de lectura de disponibilidad en ${nombre}: nunca se dice libre ni ocupada ni se cotiza; mensaje honesto + derivación`, async () => {
        const bot = await loadBot()
        bot.claude.queue.push(async () => { fallaReservasAlConsultar(bot); return claudeOk(marcador()) })
        await bot.send('Quiero reservar')
        assert.equal(bot.claude.calls.length, 1, 'ninguna segunda llamada que pudiera «confirmar» algo')
        const msg = bot.guestMessages()[0]
        assert.equal(msg, T.noVerificable('es'))
        sinDinero(msg)
        assert.doesNotMatch(msg, /Lamentablemente|está disponible|ocupad/)
        assert.equal(bot.conv().status, 'human')
        assert.equal(bot.karinaNotices().length, 1)
        bot.restore()
    })
}

// ── 8. Fallo o lectura incompleta de tarifas ─────────────────────────────────────────────────────────────────

test('8 fallo de lectura de tarifas en COTIZAR: se confirma la disponibilidad pero NO se da ningún importe (no se usa la base como cotización)', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => (q.table === 'core_unit_daily_rates' ? errorBase : undefined)
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
    await bot.send('Precio cabaña 2')
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /está disponible/)
    assert.match(msg, /no pude calcular el valor exacto/)
    sinDinero(msg)
    assert.equal(bot.conv().status, 'human')
    bot.restore()
})

test('8b LISTAR_PRECIOS con tarifas leídas sólo para una unidad: la otra no se cotiza con la base; se nombra sin importe y se deriva', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => (q.table === 'core_unit_daily_rates' && q.filters.some(f => f[1] === 'unit_id' && f[2] === 'u2') ? errorBase : undefined)
    bot.claude.queue.push(claudeOk(listar({ unit_codes: ['CAB1', 'CAB2'] })), claudeOk('La Cabaña 1 cuesta $100.000; la Cabaña 2 te la confirmo aparte.'))
    await bot.send('precios')
    // Lote 6.4C: texto del servidor (sin segunda llamada): la Cabaña 1 con su total y promedio; la Cabaña 2 libre pero SIN importe
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /- Cabaña 1 \(hasta 6 personas\): \$100\.000 en total \(promedio \$50\.000 por noche\)/)
    assert.doesNotMatch(msg, /- Cabaña 2/)
    assert.match(msg, /También tenemos libre Cabaña 2, pero no pude calcular su valor/)
    assert.equal((msg.match(/\$\d/g) ?? []).length, 2) // sólo los dos importes de la Cabaña 1
    assert.equal(bot.conv().status, 'human') // el texto promete que el equipo lo confirmará: hay derivación real
    assert.equal(bot.karinaNotices().length, 1)
    bot.restore()
})

test('8c LISTAR_PRECIOS con todas las lecturas de tarifas fallidas: mensaje honesto, sin importes, derivación', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => (q.table === 'core_unit_daily_rates' ? errorBase : undefined)
    bot.claude.queue.push(claudeOk(listar({ unit_codes: ['CAB1', 'CAB2'] })))
    await bot.send('precios')
    assert.equal(bot.claude.calls.length, 1)
    assert.equal(bot.guestMessages()[0], T.noVerificable('es'))
    assert.equal(bot.conv().status, 'human')
    bot.restore()
})

test('8d una tarifa especial inválida («abc», 0, negativa) deja el total sin verificar: no se cotiza', async () => {
    for (const price of ['abc', 0, -5000, null]) {
        const bot = await loadBot()
        bot.db.rates.push({ unit_id: 'u2', date: IN, price })
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
        await bot.send('Precio cabaña 2')
        assert.equal(bot.claude.calls.length, 1, JSON.stringify(price))
        sinDinero(bot.guestMessages()[0])
        bot.restore()
    }
})

// ── 9. Tarifa base válida sin tarifa especial / 10. Tarifa base inválida ─────────────────────────────────────

test('9 las noches sin tarifa especial usan la tarifa base válida (especial + base)', async () => {
    const bot = await loadBot()
    bot.db.rates.push({ unit_id: 'u2', date: IN, price: 70000 }) // 1.ª noche especial; la 2.ª usa la base de 50.000
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
    await bot.send('Precio cabaña 2')
    assert.equal(bot.claude.calls.length, 1)
    // Lote 6.4C: total y promedio por noche los escribe el servidor con la misma lectura (70.000 + 50.000)
    assert.match(bot.guestMessages()[0], /valor total es \$120\.000 \(impuestos incluidos\), un promedio de \$60\.000 por noche/)
    bot.restore()
})

test('10 tarifa base inválida (null, 0, negativa, texto): sin cotización definitiva; con tarifas especiales válidas en todas las noches sí hay total', async () => {
    for (const base of [null, 0, -1, 'gratis']) {
        const bot = await loadBot()
        bot.db.units[1].base_price = base
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
        await bot.send('Precio cabaña 2')
        assert.equal(bot.claude.calls.length, 1, String(base))
        sinDinero(bot.guestMessages()[0])
        assert.equal(bot.conv().status, 'human')
        bot.restore()
    }
    const bot = await loadBot()
    bot.db.units[1].base_price = null
    bot.db.rates.push({ unit_id: 'u2', date: IN, price: 40000 }, { unit_id: 'u2', date: ymdFromToday(31), price: 45000 })
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
    await bot.send('Precio cabaña 2')
    assert.match(bot.guestMessages()[0], /valor total es \$85\.000 \(impuestos incluidos\), un promedio de \$42\.500 por noche/) // Lote 6.4C: texto del servidor
    bot.restore()
})

test('10b la reserva (##RESERVA_LISTA##) con tarifas no verificadas no se crea ni genera enlace de pago', async () => {
    const bot = await loadBot()
    bot.db.hooks.onQuery = q => (q.table === 'core_unit_daily_rates' ? errorBase : undefined)
    bot.claude.queue.push(claudeOk(marker('RESERVA_LISTA', { nombre: 'Ana Prueba', check_in: IN, check_out: OUT, personas: 2, unidad_codigo: 'CAB2' })))
    await bot.send('Reserva a nombre de Ana Prueba')
    assert.equal(bot.db.reservations.length, 0)
    assert.equal(bot.sent.other.filter(u => /create-payment/.test(u)).length, 0)
    assert.equal(bot.conv().status, 'human')
    bot.restore()
})

// ── 11. Un adulto y dos niños / 12. Capacidad insuficiente ───────────────────────────────────────────────────

test('11 un adulto y dos niños = 3 personas: la Tiny House (2) no se ofrece; una unidad de 4 sí', async () => {
    let bot = await loadBot()
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'TINY1', adultos: 1, ninos: 2 })))
    await bot.send('Somos 1 adulto y 2 niños, queremos la tiny house')
    assert.equal(bot.claude.calls.length, 1)
    assert.match(bot.guestMessages()[0], /grupo|Tiny House 1/)
    assert.doesNotMatch(bot.guestMessages()[0], /está disponible del/)
    assert.ok(bot.logs.some(l => /capacidad insuficiente: personas=3 capacidad=2/.test(l)))
    bot.restore()

    bot = await loadBot()
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', adultos: 1, ninos: 2 })))
    await bot.send('Somos 1 adulto y 2 niños, cabaña 2')
    assert.match(bot.guestMessages()[0], /Cabaña 2 \(hasta 4 personas\) está disponible.* para 3 personas/s) // Lote 6.4C: texto del servidor
    bot.restore()
})

test('11b LISTAR con 1 adulto + 2 niños: sólo las unidades con capacidad ≥ 3; desglose inconsistente → se vuelve a preguntar', async () => {
    let bot = await loadBot()
    bot.claude.queue.push(claudeOk(listar({ unit_codes: ['CAB1', 'CAB2', 'TINY1'], adultos: 1, ninos: 2 })))
    await bot.send('1 adulto y 2 niños')
    // Lote 6.4C: lista del servidor, sin segunda llamada: sólo las unidades con capacidad ≥ 3
    assert.equal(bot.claude.calls.length, 1)
    const msg = bot.guestMessages()[0]
    assert.match(msg, /- Cabaña 1 \(hasta 6 personas\)/); assert.match(msg, /- Cabaña 2 \(hasta 4 personas\)/); assert.doesNotMatch(msg, /Tiny House/)
    bot.restore()

    bot = await loadBot()
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', personas: 2, adultos: 1, ninos: 2 })))
    await bot.send('somos 1 adulto y 2 niños')
    assert.equal(bot.claude.calls.length, 1)
    assert.equal(bot.guestMessages()[0], T.aclararPersonas('es')) // cantidades contradictorias: sólo se pide aclarar el total
    assert.equal(bot.conv().status, 'bot')
    bot.restore()
})

test('12 capacidad insuficiente en COTIZAR y VERIFICAR: no se cotiza ni se confirma la unidad que no cabe (alternativas activas e inactivas)', async () => {
    for (const env of [{}, { ALTERNATIVAS_ENABLED: 'false' }]) {
        for (const marcador of [cotizar({ unit_code: 'TINY1', personas: 3 }), verificar({ unit_code: 'TINY1', personas: 3 })]) {
            const bot = await loadBot(env)
            bot.claude.queue.push(claudeOk(marcador))
            await bot.send('somos 3, la tiny house')
            assert.equal(bot.claude.calls.length, 1)
            const msg = bot.guestMessages()[0]
            assert.doesNotMatch(msg, /está disponible del|valor total/)
            sinDinero(msg.split('\n')[0])
            if (env.ALTERNATIVAS_ENABLED === 'false') assert.equal(msg, T.noCabe('es', { name: 'Tiny House 1' }, 3, 2))
            bot.restore()
        }
    }
})

test('12b LISTAR con ninguna unidad libre que quepa (interruptor apagado): mensaje determinístico, sin cotizar unidades que no caben', async () => {
    const bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
    bot.claude.queue.push(claudeOk(listar({ unit_codes: [], personas: 7 })))
    await bot.send('somos 7')
    assert.equal(bot.claude.calls.length, 1)
    assert.equal(bot.guestMessages()[0], T.grupoSinUnidad('es', 7, IN, OUT))
    bot.restore()
})

// ── 13. Fechas relativas y ambiguas ──────────────────────────────────────────────────────────────────────────

test('13 fechas inválidas, pasadas, ambiguas o fuera de rango: se pregunta según el motivo, sin consultar ni cotizar', async () => {
    const casos = {
        'check_in pasado': { check_in: ymdFromToday(-3), check_out: OUT },
        'salida antes de la llegada': { check_in: OUT, check_out: IN },
        'misma fecha': { check_in: IN, check_out: IN },
        'día inexistente': { check_in: '2027-02-31', check_out: '2027-03-02' },
        'sin año': { check_in: '12-07', check_out: '12-09' },
        'texto relativo sin resolver': { check_in: 'mañana', check_out: 'pasado mañana' },
        'más de 18 meses': { check_in: ymdFromToday(700), check_out: ymdFromToday(702) },
        'campos ausentes': { check_in: undefined, check_out: undefined },
    }
    // AB-COM-009: se pregunta según el motivo del rechazo
    const motivos = { 'check_in pasado': 'pasado', 'salida antes de la llegada': 'orden', 'misma fecha': 'orden', 'más de 18 meses': 'lejano' }
    for (const [nombre, f] of Object.entries(casos)) {
        for (const nom of ['COTIZAR', 'VERIFICAR_DISPONIBILIDAD']) {
            if (nom === 'VERIFICAR_DISPONIBILIDAD' && nombre === 'campos ausentes') continue // estructura inválida: lo trata el Guard 12b existente
            const bot = await loadBot()
            bot.claude.queue.push(claudeOk(`##${nom}##${JSON.stringify({ unit_code: 'CAB2', ...f })}`))
            await bot.send('quiero reservar')
            assert.equal(bot.claude.calls.length, 1, `${nombre} ${nom}`)
            assert.equal(bot.guestMessages()[0], preguntaPorMotivo('es', motivos[nombre] ?? 'formato', f.check_in, f.check_out), `${nombre} ${nom}`)
            assert.equal(bot.conv().status, 'bot')
            bot.restore()
        }
    }
})

test('13b una fecha relativa bien resuelta por el modelo (mañana, año correcto) se verifica con normalidad; la zona horaria es la de Puerto Natales', async () => {
    const bot = await loadBot()
    const manana = ymdFromToday(1)
    bot.claude.queue.push(claudeOk(marker('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB2', check_in: manana, check_out: ymdFromToday(3), personas: 2 })))
    await bot.send('desde mañana por 2 noches')
    assert.match(bot.guestMessages()[0], /La Cabaña 2 \(hasta 4 personas\) está disponible del/) // Lote 6.4C: texto del servidor con las fechas verificadas
    assert.match(bot.claude.calls[0].body.system, new RegExp(`La fecha de hoy es ${ymdFromToday(0)}`))
    bot.restore()
})

// ── 14. Cuatro idiomas ───────────────────────────────────────────────────────────────────────────────────────

const IDIOMAS = {
    es: { huesped: 'Hola, quisiera la cabaña 2 por favor', ocupada: /Cabaña 2 no está disponible/, cotiz: /valor total es \$100\.000/ },
    en: { huesped: 'Hello, could you tell me if the cabin is available, please', ocupada: /Unfortunately Cabaña 2 is not available/, cotiz: /total price is \$100\.000 CLP/ },
    de: { huesped: 'Hallo, ich möchte bitte die Unterkunft buchen, haben Sie etwas frei? danke', ocupada: /Leider ist Cabaña 2 .* nicht verfügbar/, cotiz: /Gesamtpreis beträgt \$100\.000 CLP/ },
    pt: { huesped: 'Olá, gostaria de reservar a cabana por favor, obrigado', ocupada: /Infelizmente Cabaña 2 não está disponível/, cotiz: /valor total é \$100\.000 CLP/ },
}

for (const [idioma, c] of Object.entries(IDIOMAS)) {
    test(`14 respuestas comerciales determinísticas en ${idioma} (idioma del marcador y, sin él, el del huésped)`, async () => {
        // a) unidad ocupada + el modelo la declara libre → plantilla localizada
        let bot = await loadBot()
        reserva(bot, 'u2', IN, OUT)
        bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', idioma }))) // Lote 6.4C: el resultado negativo lo redacta el servidor
        await bot.send(c.huesped)
        assert.match(bot.guestMessages()[0], c.ocupada, idioma)
        bot.restore()

        // b) importe modificado → plantilla localizada con el total real (idioma tomado del huésped cuando el marcador no lo trae)
        bot = await loadBot()
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' }))) // Lote 6.4C: total real escrito por el servidor, sin segunda redacción
        await bot.send(c.huesped)
        assert.match(bot.guestMessages()[0], c.cotiz, idioma)
        bot.restore()

        // c) no verificable
        bot = await loadBot()
        bot.claude.queue.push(async () => { fallaReservasAlConsultar(bot); return claudeOk(cotizar({ unit_code: 'CAB2', idioma })) })
        await bot.send(c.huesped)
        assert.equal(bot.guestMessages()[0], T.noVerificable(idioma))
        bot.restore()

        // d) no cabe
        bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
        bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'TINY1', personas: 4, idioma })))
        await bot.send(c.huesped)
        assert.equal(bot.guestMessages()[0], T.noCabe(idioma, { name: 'Tiny House 1' }, 4, 2))
        bot.restore()
    })
}

test('14b auditoría del texto del modelo en los cuatro idiomas (polaridad, unidad, fechas, importes, razonamiento)', () => {
    const unidades = [
        { code: 'CAB1', name: 'Cabaña 1', base_price: 50000 },
        { code: 'TINY1', name: 'Tiny House Margarita', base_price: 50000 },
        { code: 'DEP3', name: 'Departamento 3', base_price: 80000 },
    ]
    const ctx = { unidades, consultas: [{ checkIn: '2026-12-07', checkOut: '2026-12-09', libres: new Set(['TINY1']), noLibres: new Set(['DEP3']) }], importesVerificados: [120000, 60000] }
    const motivos = t => auditarTextoComercial(t, ctx).motivos
    // unidad no verificada afirmada como libre
    assert.deepEqual(motivos('El Departamento 3 está disponible del 7 al 9 de diciembre.'), ['unidad_no_verificada'])
    assert.deepEqual(motivos('Apartment 3 is available for those dates.'), ['unidad_no_verificada'])
    assert.deepEqual(motivos('Die Wohnung 3 ist verfügbar.'), ['unidad_no_verificada'])
    assert.deepEqual(motivos('O Apartamento 3 está disponível.'), ['unidad_no_verificada'])
    // unidad verificada libre negada (caso Margarita)
    assert.deepEqual(motivos('La Tiny House Margarita está ocupada hasta el día de llegada.'), ['niega_unidad_libre'])
    assert.deepEqual(motivos('Margarita is not available on those dates.'), ['niega_unidad_libre'])
    assert.deepEqual(motivos('Die Tiny House Margarita ist belegt.'), ['niega_unidad_libre'])
    assert.deepEqual(motivos('A Tiny House Margarita não está disponível.'), ['niega_unidad_libre'])
    // textos correctos
    assert.deepEqual(motivos('La Tiny House Margarita está disponible del 7 al 9 de diciembre.'), [])
    assert.deepEqual(motivos('Tiny House Margarita is available from December 7 to 9.'), [])
    assert.deepEqual(motivos('Die Tiny House Margarita ist vom 7. bis 9. Dezember verfügbar.'), [])
    assert.deepEqual(motivos('A Tiny House Margarita está disponível de 7 a 9 de dezembro.'), [])
    assert.deepEqual(motivos('El Departamento 3 no está disponible, pero la Tiny House Margarita sí.'), [])
    // fechas distintas de las consultadas
    assert.deepEqual(motivos('Margarita está disponible del 8 al 10 de diciembre.'), ['fecha_no_verificada'])
    // importes
    assert.deepEqual(motivos('El total es $99.999.'), ['importe_no_verificado'])
    assert.deepEqual(motivos('El total es $120.000 ($60.000 por noche).'), [])
    assert.deepEqual(motivos('Tarifa desde $50.000 por noche.'), [])
    assert.deepEqual(motivos('Del 7 al 9 de diciembre son $50.000 por noche.'), ['importe_no_verificado'])
    assert.deepEqual(importesEnTexto('Total 1.234.567 CLP y US$ 99 y 12 personas'), [99, 1234567])
    // razonamiento expuesto y preguntas
    assert.deepEqual(motivos('Revisando mentalmente el bloqueo del 6 al 7 de diciembre…'), ['razonamiento_expuesto'])
    assert.deepEqual(motivos('¿Quieres que revise la disponibilidad de Margarita?'), [])
    // sin ninguna consulta verificada
    const sin = t => auditarTextoComercial(t, { unidades, consultas: [], importesVerificados: [] }).motivos
    assert.deepEqual(sin('La Tiny House Margarita está libre del 7 al 9 de diciembre.'), ['afirmacion_sin_verificar'])
    assert.deepEqual(sin('Margarita is booked on those dates.'), ['afirmacion_sin_verificar'])
    assert.deepEqual(sin('Tenemos cabañas disponibles para 4 a 6 personas, desde $50.000 por noche.'), [])
    assert.deepEqual(sin('El check-in es desde las 14:00 hrs.'), [])
})

test('14c validadores puros: personas (adultos + niños), estadía y fechas mencionadas', () => {
    assert.deepEqual(totalPersonas({ adultos: 1, ninos: 2 }), { total: 3, estado: 'ok' })
    assert.deepEqual(totalPersonas({ adultos: '2', ninos: 0, personas: 2 }), { total: 2, estado: 'ok' })
    assert.equal(totalPersonas({ adultos: 1, ninos: 2, personas: 2 }).estado, 'inconsistente')
    assert.equal(totalPersonas({ adultos: 0, ninos: 0 }).estado, 'inconsistente')
    // Cantidades inválidas (texto, negativas, fraccionarias, fuera de rango) o contradictorias: se pide SÓLO la aclaración, nunca se adivina.
    for (const personas of ['cuatro', -2, 2.5, 0, 100, NaN, '3.5']) assert.deepEqual(totalPersonas({ personas }), { total: null, estado: 'inconsistente' }, String(personas))
    assert.equal(totalPersonas({ adultos: -1, ninos: 3 }).estado, 'inconsistente')
    assert.equal(totalPersonas({ adultos: 2, ninos: 1.5 }).estado, 'inconsistente')
    assert.equal(totalPersonas({ adultos: 0, ninos: 2 }).estado, 'inconsistente') // niños sin adulto
    // Lote 6.4C: desglose PARCIAL sin total explícito: el campo omitido NO es cero; el total es desconocido y se pregunta
    // (antes: {adultos: 2} se contaba como 2 personas, ignorando a los niños omitidos)
    assert.deepEqual(totalPersonas({ adultos: 2 }), { total: null, estado: 'parcial' })
    assert.equal(totalPersonas({}).estado, 'falta')
    assert.equal(validarEstadia('2026-12-07', '2026-12-09', '2026-12-06', '2028-06-06'), null)
    assert.equal(validarEstadia('2026-12-06', '2026-12-07', '2026-12-06', '2028-06-06'), null) // entrar hoy es válido
    assert.equal(validarEstadia('2026-12-05', '2026-12-07', '2026-12-06', '2028-06-06'), 'pasado')
    assert.equal(validarEstadia('2026-02-30', '2026-03-02', '2026-01-01', '2028-01-01'), 'formato')
    assert.deepEqual([...fechasMencionadas('del 7 al 9 de diciembre de 2026')].sort(), ['12-07', '12-09'])
})

// ── 15. Consulta informativa normal ──────────────────────────────────────────────────────────────────────────

test('15 consulta informativa sin fechas ni unidades concretas: respuesta libre del modelo, una sola llamada, sin verificación', async () => {
    const bot = await loadBot()
    const texto = 'Tenemos cabañas para 4 a 6 personas y Tiny Houses para 2, desde $50.000 por noche. Si me dices las fechas exactas y cuántas personas son, te confirmo disponibilidad 😊'
    bot.claude.queue.push(claudeOk(texto))
    await bot.send('¿Qué tipos de alojamiento tienen y desde cuánto?')
    assert.deepEqual(bot.guestMessages(), [texto])
    assert.equal(bot.claude.calls.length, 1)
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.joseAlerts().length, 0)
    bot.restore()
})

test('15b el camino normal con marcador hace UNA sola llamada al modelo (VERIFICAR, COTIZAR y LISTAR): el resultado lo redacta el servidor', async () => {
    // Lote 6.4C: antes eran 2 llamadas por consulta (marcador + redacción). La reducción es de una llamada por resultado comercial.
    for (const [m, esperado] of [
        [verificar({ unit_code: 'CAB2' }), /La Cabaña 2 \(hasta 4 personas\) está disponible del .* para 2 personas/s],
        [cotizar({ unit_code: 'CAB2' }), /valor total es \$100\.000 \(impuestos incluidos\), un promedio de \$50\.000 por noche/],
        [listar({ unit_codes: ['CAB2'] }), /- Cabaña 2 \(hasta 4 personas\): \$100\.000 en total \(promedio \$50\.000 por noche\)/],
    ]) {
        const bot = await loadBot()
        bot.claude.queue.push(claudeOk(m), claudeOk('texto del modelo que NO debe usarse'))
        await bot.send('consulta')
        assert.equal(bot.claude.calls.length, 1)
        assert.equal(bot.guestMessages().length, 1)
        assert.match(bot.guestMessages()[0], esperado)
        assert.doesNotMatch(bot.guestMessages()[0], /texto del modelo/)
        bot.restore()
    }
})

// ── 16. Regresión de las guardas de concurrencia (Lote 6) ────────────────────────────────────────────────────

test('16 pérdida del lock durante la lectura de disponibilidad: la respuesta verificada se descarta, no se envía y no se libera el lock ajeno', async () => {
    const bot = await loadBot()
    // Lote 6.4C: ya no hay segunda llamada; el lock se pierde mientras el servidor lee la disponibilidad
    bot.db.hooks.onQuery = q => { if (q.table === 'core_reservations' && q.countExact) otroTurno(bot) }
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2' })))
    await bot.send('cabaña 2')
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(bot.db.messages.filter(m => m.role === 'assistant').length, 0)
    assert.equal(bot.conv().processing_lock_until, 'lock-otro-turno')
    bot.restore()
})

test('16b falla de verificación + lock perdido: no se marca humano ni se avisa a Karina desde un turno obsoleto', async () => {
    const bot = await loadBot()
    bot.claude.queue.push(async () => { fallaReservasAlConsultar(bot); otroTurno(bot); return claudeOk(cotizar({ unit_code: 'CAB2' })) })
    await bot.send('cabaña 2')
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(bot.conv().status, 'bot')
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()
})

// ── 17. Conversación tomada por un operador humano durante la consulta ───────────────────────────────────────

test('17 un operador toma la conversación durante la consulta: no se responde, no se avisa, no se cotiza', async () => {
    let bot = await loadBot()
    // Lote 6.4C: el operador toma la conversación mientras el servidor lee disponibilidad (ya no hay segunda llamada)
    bot.db.hooks.onQuery = q => { if (q.table === 'core_reservations' && q.countExact) bot.conv().status = 'human' }
    bot.claude.queue.push(claudeOk(cotizar({ unit_code: 'CAB2' })))
    await bot.send('precio cabaña 2')
    assert.deepEqual(bot.guestMessages(), [])
    assert.equal(bot.karinaNotices().length, 0)
    bot.restore()

    // y durante el reintento correctivo de la compuerta de verificación
    bot = await loadBot()
    bot.claude.queue.push(claudeOk(`La Cabaña 2 está disponible del ${dia(IN)} al ${dia(OUT)}.`), async () => { bot.conv().status = 'closed'; return claudeOk(verificar({ unit_code: 'CAB2' })) })
    await bot.send('cabaña 2')
    assert.deepEqual(bot.guestMessages(), [])
    bot.restore()
})

// ── 18. Alternativas del Lote 5 desactivadas ─────────────────────────────────────────────────────────────────

test('18 con ALTERNATIVAS_ENABLED=false: no se buscan alternativas, no se pregunta por personas, y la verificación comercial sigue activa', async () => {
    const bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
    const consultas = []
    // Lote 6.4C: la lectura de verificación de la unidad pedida también usa conteo exacto (paginación verificada); cualquier lectura
    // ADICIONAL (alternativas) seguiría apareciendo aquí.
    bot.db.hooks.onQuery = q => { if (q.countExact) consultas.push(`${q.table}|${q.filters.filter(([op]) => op === 'lt' || op === 'gt').map(f => f.join(':')).join(',')}`) }
    reserva(bot, 'u2', IN, OUT)
    bot.claude.queue.push(claudeOk(verificar({ unit_code: 'CAB2', personas: 2 })))
    await bot.send('cabaña 2')
    // dos lecturas, ambas de las fechas PEDIDAS: la unidad consultada y el estado de todas las unidades; ninguna de fechas cercanas (alternativas)
    const pedidas = `core_reservations|lt:check_in:${OUT},gt:check_out:${IN}`
    // AB-COM-006: entre ambas, la lectura de solicitudes vigentes (sin fechas) para saber si la ocupación es del propio huésped
    assert.deepEqual(consultas, [pedidas, 'core_reservations|', pedidas], 'sólo lecturas de verificación; ninguna de alternativas')
    const msg = bot.guestMessages()[0]
    assert.match(msg, /Cabaña 2 no está disponible/)
    assert.doesNotMatch(msg, /cuántas personas son/)
    assert.equal(bot.claude.calls.length, 1) // el resultado negativo lo redacta el servidor
    bot.restore()
})

test('18b con las alternativas desactivadas la compuerta sin marcador y el fallo de verificación siguen funcionando', async () => {
    const bot = await loadBot({ ALTERNATIVAS_ENABLED: 'false' })
    bot.claude.queue.push(claudeOk(`La Cabaña 1 está libre del ${dia(IN)} al ${dia(OUT)}.`), claudeOk(`Sigue libre del ${dia(IN)} al ${dia(OUT)} la Cabaña 1.`))
    await bot.send('cabaña 1')
    assert.equal(bot.guestMessages()[0], T.noVerificable('es'))
    assert.equal(bot.conv().status, 'human')
    bot.restore()
})
