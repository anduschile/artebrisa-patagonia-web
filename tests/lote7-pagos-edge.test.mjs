// Lote 7 — create-payment, process-payment y confirm-payment REALES contra un PostgreSQL temporal con la migración aplicada.
// Mercado Pago, Resend y Twilio son simulados; no hay pagos ni reservas reales.
import test, { before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { iniciarPostgres, rutaMigracion } from './helpers/pg-embebido.mjs'
import { ESQUEMA_RESERVAS } from './helpers/esquema-reservas.mjs'
import { cargarFuncion } from './helpers/edge-pg.mjs'

let pg, U, G
const dia = n => new Date(Date.UTC(2031, 5, 1) + n * 86400000).toISOString().slice(0, 10)
before(async () => {
    pg = await iniciarPostgres({ migraciones: [] })
    await pg.root.query(ESQUEMA_RESERVAS)
    if (!process.env.LOTE7_SIN_MIGRACION) await pg.root.query(readFileSync(rutaMigracion('20261207_lote7_integridad_reservas_pagos.sql'), 'utf8'))
    else await pg.root.query(readFileSync(rutaMigracion('20261207_lote7_integridad_reservas_pagos.sql'), 'utf8').match(/create or replace function public\.core_calcular_total_estadia[\s\S]*?\$\$;/)[0]) // contraprueba: sin trigger ni índice
    G = (await pg.root.query("insert into core_guests (full_name, email) values ('Huésped Prueba','h@prueba.test') returning id")).rows[0].id
}, { timeout: 120000 })
after(async () => { await pg?.detener() })
beforeEach(async () => {
    await pg.root.query('truncate core_reservations, core_unit_daily_rates, core_payment_attempts, core_units cascade')
    U = (await pg.root.query("insert into core_units (code,name,base_price) values ('CAB-1','Cabaña 1',100000) returning id")).rows[0].id
})

async function reserva({ a = 0, b = 2, quoted = 200000, status = 'inquiry', horas = 0, extra = {}, unit = U } = {}) {
    const cols = { unit_id: unit, guest_id: G, status, check_in: dia(a), check_out: dia(b), quoted_total: quoted, quoted_nights: b - a, ...extra }
    const k = Object.keys(cols)
    const sql = `insert into core_reservations (${k.join(',')}, created_at) values (${k.map((_, i) => '$' + (i + 1)).join(',')}, now() - interval '${horas} hours') returning id`
    return (await pg.root.query(sql, k.map(x => cols[x]))).rows[0].id
}
const fila = async id => (await pg.root.query('select * from core_reservations where id=$1', [id])).rows[0]
const intentos = async () => (await pg.root.query('select * from core_payment_attempts order by created_at')).rows
const cuerpoPago = (id, token = 'tok-1') => ({ reservation_id: id, token, payment_method_id: 'visa', payer_email: 'pagador@prueba.test', installments: 1 })
// Mercado Pago simulado con idempotencia: la misma X-Idempotency-Key devuelve el mismo pago; claves distintas, pagos distintos.
let seqMp = 9000
const porClave = new Map()
const mpAprobado = (st = 'approved') => (body, headers) => { const k = headers?.['X-Idempotency-Key']; if (!porClave.has(k)) porClave.set(k, ++seqMp); return new Response(JSON.stringify({ id: porClave.get(k), status: st, status_detail: 'x', transaction_amount: body.transaction_amount, currency_id: 'CLP', external_reference: body.external_reference, payment_type_id: 'credit_card' }), { status: 201 }) }
const webhook = (id) => ({ type: 'payment', data: { id } })
const pagoMp = (ref, o = {}) => async () => new Response(JSON.stringify({ id: 777, status: 'approved', external_reference: ref, transaction_amount: 200000, currency_id: 'CLP', ...o }), { status: 200 })
const alertasJose = f => f.salidas.resend.filter(r => r?.to?.includes?.('jose@test.invalid') || /Pago aprobado|resoluci/i.test(r?.subject ?? ''))

// ───────────────────────── create-payment ─────────────────────────
test('4. create-payment: el importe enviado por el cliente NO se cobra; si difiere del total verificado se rechaza sin llamar a Mercado Pago', async () => {
    const id = await reserva()
    const f = await cargarFuncion('create-payment', pg)
    const r = await f.llamar({ reservation_id: id, amount: 1 })
    assert.equal(r.status, 409); assert.equal(r.json.code, 'price_changed'); assert.equal(r.json.current_total, 200000)
    assert.equal(f.salidas.mp.length, 0)
    f.restaurar()
})

test('4/12. create-payment cobra el total del servidor aunque no se envíe importe, y un reintento reutiliza el mismo enlace', async () => {
    const id = await reserva()
    const f = await cargarFuncion('create-payment', pg)
    const r1 = await f.llamar({ reservation_id: id })
    assert.equal(r1.status, 200)
    assert.equal(f.salidas.mp[0].body.items[0].unit_price, 200000)
    const r2 = await f.llamar({ reservation_id: id, amount: 200000 })
    assert.equal(r2.status, 200); assert.equal(r2.json.url, r1.json.url); assert.equal(r2.json.reused, true)
    assert.equal(f.salidas.mp.filter(x => x.tipo === 'preferencia').length, 1, 'un reintento no crea otra preferencia')
    f.restaurar()
})

test('5. create-payment respeta tarifas especiales y detecta una cotización desactualizada', async () => {
    await pg.root.query('insert into core_unit_daily_rates (unit_id,date,price) values ($1,$2,150000)', [U, dia(0)])
    const desactualizada = await reserva({ quoted: 200000 }) // 150000 + 100000 = 250000 vigente
    const f = await cargarFuncion('create-payment', pg)
    const r = await f.llamar({ reservation_id: desactualizada })
    assert.equal(r.status, 409); assert.equal(r.json.current_total, 250000)
    const ok = await reserva({ a: 10, b: 12, quoted: 200000 })
    assert.equal((await f.llamar({ reservation_id: ok })).status, 200)
    f.restaurar()
})

test('6. create-payment: tarifa no verificable → no se genera enlace', async () => {
    await pg.root.query("update core_units set base_price = 0")
    const id = await reserva()
    const f = await cargarFuncion('create-payment', pg)
    const r = await f.llamar({ reservation_id: id })
    assert.equal(r.status, 422); assert.equal(f.salidas.mp.length, 0)
    f.restaurar()
})

test('10. create-payment: reserva vencida, cancelada o ya pagada no genera enlace', async () => {
    const f = await cargarFuncion('create-payment', pg)
    assert.equal((await f.llamar({ reservation_id: await reserva({ horas: 5 }) })).status, 410)
    assert.equal((await f.llamar({ reservation_id: await reserva({ a: 10, b: 12, status: 'cancelled' }) })).status, 409)
    assert.equal((await f.llamar({ reservation_id: await reserva({ a: 20, b: 22, extra: { payment_status: 'paid' } }) })).status, 409)
    assert.equal(f.salidas.mp.length, 0)
    f.restaurar()
})

test('12. rechazo definitivo (4xx) al generar el enlace: la solicitud queda vigente y sin enlace, el reintento funciona y no duplica reservas', async () => {
    const id = await reserva()
    let falla = true
    const f = await cargarFuncion('create-payment', pg, { mp: { crearPreferencia: () => (falla ? new Response('{"message":"boom"}', { status: 400 }) : new Response(JSON.stringify({ id: 'pref-ok', init_point: 'https://mp.test/ok' }), { status: 201 })) } })
    const r1 = await f.llamar({ reservation_id: id })
    assert.equal(r1.status, 502)
    let r = await fila(id)
    assert.equal(r.status, 'inquiry'); assert.equal(r.payment_url, null)
    falla = false
    const r2 = await f.llamar({ reservation_id: id })
    assert.equal(r2.status, 200); assert.equal(r2.json.url, 'https://mp.test/ok')
    assert.equal(Number((await pg.root.query('select count(*) n from core_reservations')).rows[0].n), 1)
    f.restaurar()
})

// ───────────────────────── process-payment ─────────────────────────
test('9/15. process-payment aprobado: confirma con el total del servidor, avisa una vez, envía el correo y conserva la medición del intento', async () => {
    const id = await reserva()
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpAprobado() } })
    const r = await f.llamar(cuerpoPago(id))
    assert.equal(r.json.status, 'approved')
    const x = await fila(id)
    assert.equal(x.status, 'confirmed'); assert.equal(x.payment_status, 'paid'); assert.equal(x.paid_amount, 200000); assert.equal(x.payment_id, String(porClave.get(f.salidas.mp[0].headers['X-Idempotency-Key'])))
    assert.equal(f.salidas.mp[0].body.transaction_amount, 200000)
    assert.equal(f.salidas.notify.length, 1)
    for (let i = 0; i < 50 && !f.salidas.resend.some(e => e.to?.includes('pagador@prueba.test')); i++) await new Promise(r => setTimeout(r, 40)) // el correo se envía sin esperar la respuesta
    assert.equal(f.salidas.resend.filter(e => e.to?.includes('pagador@prueba.test')).length, 1)
    const at = await intentos()
    assert.equal(at.length, 1); assert.equal(at[0].mp_status, 'approved'); assert.equal(at[0].reservation_id, id)
    f.restaurar()
})

test('7. doble envío: secuencial devuelve el resultado vigente sin cobrar ni avisar de nuevo; simultáneo confirma una sola vez', async () => {
    const id = await reserva()
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpAprobado() } })
    await f.llamar(cuerpoPago(id))
    const r2 = await f.llamar(cuerpoPago(id))
    assert.equal(r2.status, 200); assert.equal(r2.json.status, 'approved'); assert.equal(r2.json.duplicate, true)
    assert.equal(f.salidas.mp.length, 1, 'Mercado Pago se llama una sola vez')
    assert.equal(f.salidas.notify.length, 1)
    assert.equal(f.salidas.resend.filter(e => e.to?.includes('pagador@prueba.test')).length, 1, 'un solo correo al huésped')
    f.restaurar()
    const id2 = await reserva({ a: 10, b: 12 })
    const g = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpAprobado() } })
    const rs = await Promise.all([g.llamar(cuerpoPago(id2, 'tok-x')), g.llamar(cuerpoPago(id2, 'tok-x'))])
    assert.ok(rs.every(r => [200, 409].includes(r.status)))
    assert.equal(g.salidas.notify.length, 1, 'un solo aviso a Karina aunque lleguen dos envíos simultáneos')
    assert.equal(g.salidas.mp.filter(x => x.tipo === 'crear_pago').length, 1, 'el derecho de cobro deja pasar UN solo envío a Mercado Pago')
    assert.equal((await fila(id2)).status, 'confirmed')
    g.restaurar()
})

test('9. rechazado y pendiente no son aprobados; tras un rechazo se puede reintentar con otra tarjeta (clave distinta); un pago pendiente bloquea otro intento', async () => {
    const id = await reserva()
    let estado = 'rejected'
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: (body, h) => mpAprobado(estado)(body, h) } })
    const r1 = await f.llamar(cuerpoPago(id, 'tok-a'))
    assert.equal(r1.json.status, 'rejected')
    let x = await fila(id)
    assert.equal(x.status, 'inquiry'); assert.equal(x.payment_status, 'failed'); assert.equal(f.salidas.notify.length, 0)
    estado = 'in_process'
    const r2 = await f.llamar(cuerpoPago(id, 'tok-b'))
    assert.equal(r2.json.status, 'pending')
    assert.notEqual(f.salidas.mp[0].headers['X-Idempotency-Key'], f.salidas.mp[1].headers['X-Idempotency-Key'])
    x = await fila(id)
    assert.equal(x.status, 'inquiry'); assert.equal(x.payment_status, 'pending')
    const r3 = await f.llamar(cuerpoPago(id, 'tok-c'))
    assert.equal(r3.status, 409); assert.equal(r3.json.code, 'payment_in_progress')
    assert.equal(f.salidas.mp.length, 2, 'no se cobra por tercera vez')
    assert.equal(f.salidas.notify.length, 0)
    assert.equal((await intentos()).length, 3, 'los tres intentos quedan medidos')
    f.restaurar()
})

test('4/5. process-payment cobra tarifas especiales y NO cobra si la cotización guardada fue manipulada o está desactualizada', async () => {
    await pg.root.query('insert into core_unit_daily_rates (unit_id,date,price) values ($1,$2,150000)', [U, dia(0)])
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpAprobado() } })
    const manipulada = await reserva({ quoted: 1 })
    const r = await f.llamar(cuerpoPago(manipulada))
    assert.equal(r.status, 409); assert.equal(r.json.code, 'price_changed'); assert.equal(r.json.current_total, 250000)
    assert.equal(f.salidas.mp.length, 0, 'ni un peso a Mercado Pago')
    assert.equal((await fila(manipulada)).status, 'inquiry')
    const buena = await reserva({ a: 10, b: 12, quoted: 200000 })
    assert.equal((await f.llamar(cuerpoPago(buena))).json.status, 'approved')
    assert.equal(f.salidas.mp[0].body.transaction_amount, 200000)
    const especial = await reserva({ a: 20, b: 22, quoted: 200000 })
    await pg.root.query('insert into core_unit_daily_rates (unit_id,date,price) values ($1,$2,300000)', [U, dia(20)])
    assert.equal((await f.llamar(cuerpoPago(especial))).json.code, 'price_changed', 'la tarifa cambió después de cotizar')
    f.restaurar()
})

test('6. process-payment: sin tarifa verificable o sin cotización no se cobra (ya no se usa la primera noche como respaldo)', async () => {
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpAprobado() } })
    await pg.root.query('update core_units set base_price = 0')
    const r = await f.llamar(cuerpoPago(await reserva()))
    assert.equal(r.status, 422)
    await pg.root.query('update core_units set base_price = 100000')
    const sinCotizar = await reserva({ a: 10, b: 13, quoted: null })
    assert.equal((await f.llamar(cuerpoPago(sinCotizar))).json.code, 'price_changed', 'sin quoted_total no coincide con el total verificado')
    assert.equal(f.salidas.mp.length, 0)
    f.restaurar()
})

test('10. process-payment: reserva cancelada o vencida no se cobra', async () => {
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpAprobado() } })
    assert.equal((await f.llamar(cuerpoPago(await reserva({ status: 'cancelled' })))).status, 409)
    const r = await f.llamar(cuerpoPago(await reserva({ a: 10, b: 12, horas: 5 })))
    assert.equal(r.status, 410); assert.equal(r.json.code, 'reservation_expired')
    assert.equal(f.salidas.mp.length, 0)
    f.restaurar()
})

test('11. process-payment: pago aprobado cuyas fechas se ocuparon durante el cobro queda en revisión (paid_conflict), sin confirmar ni duplicar ocupación', async () => {
    const id = await reserva()
    const f = await cargarFuncion('process-payment', pg, {
        mp: { crearPago: async (body, h) => {
            // mientras Mercado Pago procesa, un bloqueo externo (iCal, exento del trigger) ocupa las fechas
            await pg.root.query("insert into core_reservations (unit_id,guest_id,status,check_in,check_out,external_source,external_uid) values ($1,$2,'blocked',$3,$4,'ical','u-1')", [U, G, dia(0), dia(2)])
            return mpAprobado()(body, h)
        } },
    })
    const r = await f.llamar(cuerpoPago(id))
    assert.equal(r.json.status, 'pending', 'al cliente no se le promete una reserva confirmada')
    const x = await fila(id)
    assert.equal(x.status, 'inquiry'); assert.equal(x.payment_status, 'paid_conflict'); assert.ok(/^[0-9]+$/.test(x.payment_id))
    assert.equal(f.salidas.notify.length, 0, 'no se avisa una reserva confirmada')
    assert.equal(f.salidas.resend.filter(e => /resolución manual/.test(e.subject ?? '')).length, 1)
    assert.equal(Number((await pg.root.query("select count(*) n from core_reservations where status='confirmed'")).rows[0].n), 0)
    f.restaurar()
})

// ───────────────────────── confirm-payment (webhook) ─────────────────────────
test('8/9. webhook aprobado confirma una vez; la notificación duplicada no repite aviso ni cambios; el redirect del navegador no confirma', async () => {
    const id = await reserva()
    const f = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(id) } })
    const g = await f.llamar({ ...{ collection_status: 'approved', external_reference: id } }, { metodo: 'GET', url: `http://local/fn?collection_status=approved&external_reference=${id}` })
    assert.equal(g.status, 302)
    assert.equal((await fila(id)).status, 'inquiry', 'una respuesta del navegador no confirma')
    await f.llamar(webhook(777))
    const x1 = await fila(id)
    assert.equal(x1.status, 'confirmed'); assert.equal(x1.payment_id, '777'); assert.equal(x1.paid_amount, 200000)
    await f.llamar(webhook(777)); await f.llamar(webhook(777))
    assert.equal(f.salidas.notify.length, 1, 'un solo aviso a Karina')
    assert.deepEqual((({ status, payment_status, paid_amount }) => ({ status, payment_status, paid_amount }))(await fila(id)), { status: 'confirmed', payment_status: 'paid', paid_amount: 200000 })
    f.restaurar()
})

test('9. webhook rechazado/pendiente no confirma; pagos de otra reserva no se mezclan', async () => {
    const id = await reserva()
    for (const st of ['rejected', 'pending', 'in_process', 'cancelled']) {
        const f = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(id, { status: st }) } })
        await f.llamar(webhook(777))
        const x = await fila(id)
        assert.equal(x.status, 'inquiry', st); assert.notEqual(x.payment_status, 'paid', st)
        assert.equal(f.salidas.notify.length, 0)
        f.restaurar()
    }
})

test('10. webhook aprobado sobre una reserva cancelada no la modifica y alerta', async () => {
    const id = await reserva({ status: 'cancelled' })
    const f = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(id) } })
    await f.llamar(webhook(777))
    assert.equal((await fila(id)).status, 'cancelled')
    assert.ok(f.salidas.resend.length >= 1)
    assert.equal(f.salidas.notify.length, 0)
    f.restaurar()
})

test('11. pago tardío: consulta vencida con fechas libres se confirma; con fechas ya tomadas queda en revisión (sin segunda reserva) y sin alertas repetidas', async () => {
    const libre = await reserva({ horas: 6 })
    const f1 = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(libre) } })
    await f1.llamar(webhook(777))
    assert.equal((await fila(libre)).status, 'confirmed', 'fechas libres: se confirma de forma segura')
    f1.restaurar()

    await pg.root.query('truncate core_reservations cascade')
    const vencida = await reserva({ horas: 6 })
    const otra = await reserva({ extra: {} }) // otra consulta vigente toma las mismas fechas (la anterior ya venció)
    await pg.root.query("update core_reservations set status='confirmed' where id=$1", [otra])
    const f = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(vencida) } })
    await f.llamar(webhook(777))
    const x = await fila(vencida)
    assert.equal(x.status, 'inquiry'); assert.equal(x.payment_status, 'paid_conflict'); assert.equal(x.payment_id, '777'); assert.equal(x.paid_amount, 200000)
    assert.equal((await fila(otra)).status, 'confirmed', 'la reserva vigente no se toca')
    assert.equal(Number((await pg.root.query("select count(*) n from core_reservations where status='confirmed'")).rows[0].n), 1)
    assert.equal(f.salidas.notify.length, 0)
    const alertas = f.salidas.resend.length
    assert.ok(alertas >= 1, 'se alerta a José/Karina')
    await f.llamar(webhook(777)); await f.llamar(webhook(777))
    assert.equal(f.salidas.resend.length, alertas, 'la notificación repetida no duplica alertas')
    // y un aviso posterior de otro intento no pisa la revisión
    const f2 = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(vencida, { id: 778, status: 'rejected' }) } })
    await f2.llamar(webhook(778))
    assert.equal((await fila(vencida)).payment_status, 'paid_conflict')
    f.restaurar()
})

test('8. una misma operación de pago no se aplica a dos reservas', async () => {
    const a = await reserva({ extra: { payment_id: '777', status: 'confirmed', payment_status: 'paid' }, status: 'confirmed' })
    const b = await reserva({ a: 10, b: 12 })
    const f = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(b) } })
    await f.llamar(webhook(777))
    assert.equal((await fila(b)).status, 'inquiry', 'la segunda reserva no se confirma con el mismo pago')
    assert.equal((await fila(a)).payment_id, '777')
    assert.ok(f.salidas.resend.length >= 1)
    f.restaurar()
})

test('monto distinto: se conserva la retención existente (no confirma y retiene las fechas)', async () => {
    const id = await reserva()
    const f = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(id, { transaction_amount: 5000 }) } })
    await f.llamar(webhook(777))
    const x = await fila(id)
    assert.equal(x.status, 'blocked'); assert.equal(x.payment_status, 'amount_mismatch')
    f.restaurar()
})

test('13/14. una reserva manual con pago externo aparece de inmediato en el calendario exportado; las canceladas no y lo importado por iCal no se reexporta', async () => {
    const manual = await reserva({ a: 3, b: 6, status: 'confirmed', quoted: null, extra: { payment_status: 'paid', payment_method: 'externo_sumup', paid_amount: 420000, notes: 'Cerrada por WhatsApp (SumUp)' } })
    await reserva({ a: 10, b: 12, status: 'cancelled', quoted: null })
    await pg.root.query("insert into core_reservations (unit_id,guest_id,status,check_in,check_out,external_source,external_uid,external_calendar_id) values ($1,$2,'blocked',$3,$4,'ical','ota-1',gen_random_uuid())", [U, G, dia(20), dia(22)]).catch(() => {})
    const f = await cargarFuncion('export-ical', pg)
    const r = await f.llamar(null, { metodo: 'GET', url: 'http://local/fn?unit=CAB-1' })
    assert.equal(r.status, 200)
    assert.match(r.texto, new RegExp(`UID:${manual}@`))
    assert.match(r.texto, new RegExp(`DTSTART;VALUE=DATE:${dia(3).replace(/-/g, '')}`))
    assert.match(r.texto, new RegExp(`DTEND;VALUE=DATE:${dia(6).replace(/-/g, '')}`))
    assert.equal((r.texto.match(/BEGIN:VEVENT/g) ?? []).length, 1, 'solo la reserva manual')
    f.restaurar()
})
