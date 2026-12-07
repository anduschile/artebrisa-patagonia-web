// Lote 7 — protecciones de la migración contra un PostgreSQL REAL y temporal (embedded-postgres), con datos ficticios
// y conexiones simultáneas reales. Nunca toca Supabase.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { iniciarPostgres } from './helpers/pg-embebido.mjs'
import { ESQUEMA_RESERVAS } from './helpers/esquema-reservas.mjs'

let pg, U1, U2, G
const dia = n => new Date(Date.UTC(2031, 0, 1) + n * 86400000).toISOString().slice(0, 10)
before(async () => {
    pg = await iniciarPostgres({ migraciones: [] })
    await pg.root.query(ESQUEMA_RESERVAS)
    const { readFileSync } = await import('node:fs')
    const { rutaMigracion } = await import('./helpers/pg-embebido.mjs')
    // LOTE7_SIN_MIGRACION=1: contraprueba (sin triggers ni índice) para demostrar que las pruebas detectan los defectos
    if (!process.env.LOTE7_SIN_MIGRACION) await pg.root.query(readFileSync(rutaMigracion('20261207_lote7_integridad_reservas_pagos.sql'), 'utf8'))
    else await pg.root.query('create function core_calcular_total_estadia(uuid,date,date) returns numeric language sql as $$ select null::numeric $$')
    U1 = (await pg.root.query("insert into core_units (code,name,base_price) values ('CAB1','Cabaña 1',100000) returning id")).rows[0].id
    U2 = (await pg.root.query("insert into core_units (code,name,base_price) values ('CAB2','Cabaña 2',80000) returning id")).rows[0].id
    G = (await pg.root.query("insert into core_guests (full_name) values ('Huésped Prueba') returning id")).rows[0].id
}, { timeout: 120000 })
after(async () => { await pg?.detener() })

const limpiar = () => pg.root.query('truncate core_reservations, core_unit_daily_rates cascade')
const ins = (unit, a, b, { status = 'inquiry', extra = {}, role = 'service_role' } = {}) => {
    const cols = { unit_id: unit, guest_id: G, status, check_in: dia(a), check_out: dia(b), ...extra }
    const k = Object.keys(cols)
    return pg.consulta(`insert into core_reservations (${k.join(',')}) values (${k.map((_, i) => '$' + (i + 1)).join(',')}) returning id, quoted_total`, k.map(x => cols[x]), { role })
}
const total = async (unit, a, b) => Number((await pg.consulta('select core_calcular_total_estadia($1,$2,$3) t', [unit, dia(a), dia(b)], { role: 'service_role' })).rows[0].t)

// 1. Dos reservas simultáneas para una misma unidad y fechas
test('1. dos solicitudes simultáneas (misma unidad y fechas): solo una entra, la otra recibe conflicto 23P01', async () => {
    await limpiar()
    for (let ronda = 0; ronda < 3; ronda++) {
        await limpiar()
        const r = await pg.enParalelo(8, async c => c.query('insert into core_reservations (unit_id,guest_id,status,check_in,check_out) values ($1,$2,$3,$4,$5)', [U1, G, 'inquiry', dia(10), dia(12)]).then(() => 'ok', e => e.code))
        assert.equal(r.filter(x => x === 'ok').length, 1, `ronda ${ronda}: ${r}`)
        assert.ok(r.filter(x => x !== 'ok').every(x => x === '23P01'), String(r))
    }
})

// 2. Unidades diferentes
test('2. solicitudes simultáneas para unidades diferentes: ambas entran', async () => {
    await limpiar()
    const r = await pg.enParalelo(2, (c, i) => c.query('insert into core_reservations (unit_id,guest_id,status,check_in,check_out) values ($1,$2,$3,$4,$5)', [i === 0 ? U1 : U2, G, 'inquiry', dia(10), dia(12)]).then(() => 'ok', e => e.code))
    assert.deepEqual(r, ['ok', 'ok'])
})

// 3. Entrada el día de la salida
test('3. entrada el mismo día de la salida de otra reserva (y salida el día de otra entrada): permitido; un solo día de solape: rechazado', async () => {
    await limpiar()
    assert.ok((await ins(U1, 10, 12, { status: 'confirmed' })).ok)
    assert.ok((await ins(U1, 12, 14)).ok, 'entra el día de la salida')
    assert.ok((await ins(U1, 8, 10)).ok, 'sale el día de la entrada')
    assert.equal((await ins(U1, 11, 13)).code, '23P01', 'se solapa la noche del 11')
    assert.equal((await ins(U1, 9, 11, { status: 'confirmed' })).code, '23P01')
})

test('estados que ocupan: confirmed, blocked (manual) y inquiry vigente; no ocupan: cancelled ni inquiry vencida (4 h; 2 h último momento)', async () => {
    await limpiar()
    await ins(U1, 10, 12, { status: 'blocked', extra: { guest_id: null } })
    assert.equal((await ins(U1, 10, 12)).code, '23P01', 'bloqueo manual')
    await limpiar()
    await ins(U1, 10, 12, { status: 'cancelled' })
    assert.ok((await ins(U1, 10, 12)).ok, 'cancelada no ocupa')
    await limpiar()
    await pg.root.query("insert into core_reservations (unit_id,guest_id,status,check_in,check_out,created_at) values ($1,$2,'inquiry',$3,$4, now() - interval '5 hours')", [U1, G, dia(10), dia(12)])
    assert.ok((await ins(U1, 10, 12)).ok, 'inquiry de 5 h vencida')
    await limpiar()
    await pg.root.query("insert into core_reservations (unit_id,guest_id,status,check_in,check_out,created_at) values ($1,$2,'inquiry',$3,$4, now() - interval '3 hours')", [U1, G, dia(10), dia(12)])
    assert.equal((await ins(U1, 10, 12)).code, '23P01', 'inquiry de 3 h vigente')
    await limpiar()
    await pg.root.query("insert into core_reservations (unit_id,guest_id,status,check_in,check_out,created_at,notes) values ($1,$2,'inquiry',$3,$4, now() - interval '3 hours','[ULTIMO_MOMENTO] x')", [U1, G, dia(10), dia(12)])
    assert.ok((await ins(U1, 10, 12)).ok, 'último momento: 2 h')
})

// 4. Manipulación del importe enviado por el navegador (rol anónimo)
test('4. el rol anónimo no puede fijar importe, pago ni origen: el servidor los reemplaza', async () => {
    await limpiar()
    await pg.root.query('insert into core_unit_daily_rates (unit_id,date,price) values ($1,$2,150000)', [U1, dia(10)])
    const manip = await ins(U1, 10, 12, { role: 'anon', extra: { quoted_total: 1 } })
    assert.match(String(manip.error), /PRECIO_CAMBIADO:250000/, 'un total aceptado distinto del vigente no crea la consulta')
    const r = await ins(U1, 10, 12, { role: 'anon', extra: { quoted_total: 250000, quoted_nights: 99, payment_status: 'paid', paid_amount: 999999, payment_id: 'FAKE', payment_method: 'mercadopago', external_source: 'ical', external_uid: 'x' } })
    assert.ok(r.ok, r.error)
    const f = (await pg.consulta('select * from core_reservations where id = $1', [r.rows[0].id], { role: 'service_role' })).rows[0]
    assert.equal(Number(f.quoted_total), 150000 + 100000, 'tarifa especial + base')
    assert.equal(f.quoted_nights, 2)
    assert.equal(f.payment_status, 'none')
    assert.equal(f.paid_amount, null); assert.equal(f.payment_id, null); assert.equal(f.payment_method, null); assert.equal(f.external_source, null)
    // y no puede usar external_source='ical' para saltarse el antisolapamiento
    assert.equal((await ins(U1, 10, 12, { role: 'anon', extra: { external_source: 'ical' } })).code, '23P01')
})

// 5. Tarifas especiales / 6. incompletas o no verificables
test('5-6. total por noche: tarifa especial > 0, si no la base; noche sin ningún precio válido = no verificable (NULL)', async () => {
    await limpiar()
    await pg.root.query('insert into core_unit_daily_rates (unit_id,date,price) values ($1,$2,200000),($1,$3,0)', [U1, dia(20), dia(21)])
    assert.equal(await total(U1, 20, 23), 200000 + 100000 + 100000, 'especial, especial=0→base, sin fila→base')
    const sinBase = (await pg.root.query("insert into core_units (code,name,base_price) values ('X','Sin base',0) returning id")).rows[0].id
    assert.equal((await pg.consulta('select core_calcular_total_estadia($1,$2,$3) t', [sinBase, dia(20), dia(22)], { role: 'service_role' })).rows[0].t, null)
    await pg.root.query('insert into core_unit_daily_rates (unit_id,date,price) values ($1,$2,90000)', [sinBase, dia(20)])
    assert.equal((await pg.consulta('select core_calcular_total_estadia($1,$2,$3) t', [sinBase, dia(20), dia(22)], { role: 'service_role' })).rows[0].t, null, 'una noche sin precio invalida toda la estadía')
    assert.equal(await total(U1, 20, 20), 0, 'rango inválido (se mapea a NULL → Number(null)=0)')
    assert.equal((await pg.consulta('select core_calcular_total_estadia($1,$2,$3) t', [U1, dia(0), dia(100)], { role: 'service_role' })).rows[0].t, null, 'más de 60 noches')
    const anon = await ins(sinBase, 20, 22, { role: 'anon' })
    assert.equal(anon.ok, false); assert.match(anon.error, /TARIFA_NO_VERIFICABLE/)
})

// 7. Reintento: el mismo guest/unidad/fechas no crea una segunda ocupación
test('7. un reintento idéntico no genera una segunda reserva (la primera sigue vigente)', async () => {
    await limpiar()
    assert.ok((await ins(U1, 30, 32)).ok)
    assert.equal((await ins(U1, 30, 32)).code, '23P01')
    assert.equal(Number((await pg.consulta('select count(*) n from core_reservations', [], { role: 'service_role' })).rows[0].n), 1)
})

// 8/11. Un mismo pago no se aplica a dos reservas
test('una misma operación de pago no puede quedar aplicada a dos reservas (índice único)', async () => {
    await limpiar()
    const a = (await ins(U1, 40, 41, { extra: { payment_id: '555' } }))
    assert.ok(a.ok)
    assert.equal((await ins(U2, 40, 41, { extra: { payment_id: '555' } })).code, '23505')
    assert.ok((await ins(U2, 40, 41, { extra: { payment_id: null } })).ok, 'sin pago asociado no choca')
})

// 11. Pago tardío: confirmar una consulta vencida cuyas fechas ya tomó otra reserva
test('11. confirmar una consulta vencida cuyas fechas ya fueron tomadas falla (23P01); si siguen libres, se puede confirmar', async () => {
    await limpiar()
    const vieja = (await pg.root.query("insert into core_reservations (unit_id,guest_id,status,check_in,check_out,created_at) values ($1,$2,'inquiry',$3,$4, now() - interval '6 hours') returning id", [U1, G, dia(50), dia(52)])).rows[0].id
    const libre = await pg.consulta("update core_reservations set status='confirmed', payment_status='paid' where id=$1", [vieja], { role: 'service_role' })
    assert.ok(libre.ok, 'fechas libres: se confirma')
    await limpiar()
    const vieja2 = (await pg.root.query("insert into core_reservations (unit_id,guest_id,status,check_in,check_out,created_at) values ($1,$2,'inquiry',$3,$4, now() - interval '6 hours') returning id", [U1, G, dia(50), dia(52)])).rows[0].id
    assert.ok((await ins(U1, 50, 52)).ok, 'otra consulta toma las fechas')
    const r = await pg.consulta("update core_reservations set status='confirmed' where id=$1", [vieja2], { role: 'service_role' })
    assert.equal(r.code, '23P01')
    // actualizar solo campos de pago de la vieja (sin cambiar estado) sigue permitido para dejarla identificada
    const m = await pg.consulta("update core_reservations set payment_status='paid_conflict', status='inquiry' where id=$1", [vieja2], { role: 'service_role' })
    assert.ok(m.ok, m.error)
})

// 13. Reserva manual por pago externo (panel: rol authenticated)
test('13. reserva manual por pago externo: se guarda confirmada con método y monto externos y bloquea las fechas', async () => {
    await limpiar()
    await pg.root.query("grant all on core_reservations to authenticated; create policy rls_admin on core_reservations for all to authenticated using (true) with check (true)")
    const r = await ins(U1, 60, 63, { status: 'confirmed', role: 'authenticated', extra: { payment_status: 'paid', payment_method: 'externo_sumup', paid_amount: 420000, notes: 'Pago externo SumUp' } })
    assert.ok(r.ok, r.error)
    assert.equal((await ins(U1, 61, 62, { role: 'service_role' })).code, '23P01', 'las fechas quedan ocupadas de inmediato')
    assert.equal((await ins(U1, 61, 62, { role: 'anon' })).code, '23P01')
    const f = (await pg.consulta('select payment_method, payment_status, paid_amount, quoted_total from core_reservations', [], { role: 'service_role' })).rows[0]
    assert.equal(f.payment_method, 'externo_sumup'); assert.equal(f.paid_amount, 420000); assert.equal(f.quoted_total, null, 'el panel no recibe importe del servidor: es un registro')
})

// 14. iCal
test('14. iCal: las importaciones nunca fallan por el antisolapamiento (insert y update), y sí bloquean a las reservas internas', async () => {
    await limpiar()
    const cal = randomUUID()
    assert.ok((await ins(U1, 70, 73, { status: 'confirmed' })).ok)
    const ical = await ins(U1, 71, 74, { status: 'blocked', extra: { external_source: 'ical', external_uid: 'u1', external_calendar_id: cal } })
    assert.ok(ical.ok, 'solape de iCal con una reserva interna: se registra (la resuelve una persona)')
    const upd = await pg.consulta("update core_reservations set check_in=$2, check_out=$3, notes='sync' where id=$1", [ical.rows[0].id, dia(72), dia(75)], { role: 'service_role' })
    assert.ok(upd.ok, 'update del sync')
    const canc = await pg.consulta("update core_reservations set status='cancelled' where id=$1", [ical.rows[0].id], { role: 'service_role' })
    assert.ok(canc.ok, 'auto-cancelación del sync')
    assert.ok((await ins(U1, 80, 82, { status: 'blocked', extra: { external_source: 'ical', external_uid: 'u2', external_calendar_id: cal } })).ok)
    assert.equal((await ins(U1, 81, 83)).code, '23P01', 'un bloqueo iCal impide una reserva interna')
    // unicidad por UID: el reintento del sync sigue dando 23505 (el sync lo trata como "skipped")
    assert.equal((await ins(U1, 80, 82, { status: 'blocked', extra: { external_source: 'ical', external_uid: 'u2', external_calendar_id: cal } })).code, '23505')
})

test('operaciones administrativas: cancelar, cambiar notas y mover fechas libres siguen funcionando; mover sobre una ocupada se rechaza', async () => {
    await limpiar()
    const a = (await ins(U1, 90, 92, { status: 'confirmed' })).rows[0].id
    await ins(U1, 95, 97, { status: 'confirmed' })
    assert.ok((await pg.consulta("update core_reservations set notes='x' where id=$1", [a], { role: 'service_role' })).ok)
    assert.ok((await pg.consulta('update core_reservations set check_in=$2, check_out=$3 where id=$1', [a, dia(92), dia(94)], { role: 'service_role' })).ok)
    assert.equal((await pg.consulta('update core_reservations set check_in=$2, check_out=$3 where id=$1', [a, dia(94), dia(96)], { role: 'service_role' })).code, '23P01')
    assert.ok((await pg.consulta("update core_reservations set status='cancelled' where id=$1", [a], { role: 'service_role' })).ok)
    assert.ok((await ins(U1, 92, 94, { status: 'confirmed' })).ok, 'liberada tras cancelar')
})
