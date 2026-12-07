// Lote 7B — cierre de integridad de pagos: derecho atómico de cobro, pago aprobado sin confirmación efectiva y conciliación
// de pagos distintos. Edge Functions REALES sobre un PostgreSQL temporal con la migración; Mercado Pago/Resend/Twilio simulados.
// Contraprueba: LOTE7B_SIN_BLOQUEO=1 neutraliza el derecho de cobro; LOTE7B_FUNCIONES=<dir> carga funciones de otra versión.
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
    await pg.root.query(readFileSync(rutaMigracion('20261207_lote7_integridad_reservas_pagos.sql'), 'utf8'))
    if (process.env.LOTE7B_SIN_BLOQUEO) await pg.root.query(`create or replace function core_pago_adquirir(p_res uuid, p_tipo text, p_ttl_segundos integer default 120) returns jsonb language sql as $$ select jsonb_build_object('ok', true) $$`)
    G = (await pg.root.query("insert into core_guests (full_name, email) values ('Huésped Prueba','h@prueba.test') returning id")).rows[0].id
}, { timeout: 120000 })
after(async () => { await pg?.detener() })
beforeEach(async () => {
    await pg.root.query('truncate core_reservations, core_unit_daily_rates, core_payment_attempts, core_payment_incidents, core_units cascade')
    U = (await pg.root.query("insert into core_units (code,name,base_price) values ('CAB-1','Cabaña 1',100000) returning id")).rows[0].id
})

async function reserva({ a = 0, b = 2, quoted = 200000, status = 'inquiry', horas = 0, extra = {} } = {}) {
    const cols = { unit_id: U, guest_id: G, status, check_in: dia(a), check_out: dia(b), quoted_total: quoted, quoted_nights: b - a, ...extra }
    const k = Object.keys(cols)
    return (await pg.root.query(`insert into core_reservations (${k.join(',')}, created_at) values (${k.map((_, i) => '$' + (i + 1)).join(',')}, now() - interval '${horas} hours') returning id`, k.map(x => cols[x]))).rows[0].id
}
const fila = async id => (await pg.root.query('select * from core_reservations where id=$1', [id])).rows[0]
const lock = async id => (await pg.root.query('select * from core_payment_locks where reservation_id=$1', [id])).rows[0]
const incidencias = async () => (await pg.root.query('select * from core_payment_incidents order by created_at')).rows
const cuerpo = (id, token = 'tok-1') => ({ reservation_id: id, token, payment_method_id: 'visa', payer_email: 'pagador@prueba.test', installments: 1 })
const espera = ms => new Promise(r => setTimeout(r, ms))
let seq = 5000
const porClave = new Map()
/** Mercado Pago simulado con idempotencia por clave, demora opcional y estado configurable. */
const mpPago = (st = 'approved', { demora = 0, extra = {} } = {}) => async (body, h) => {
    if (demora) await espera(demora)
    const k = h?.['X-Idempotency-Key']; if (!porClave.has(k)) porClave.set(k, ++seq)
    return new Response(JSON.stringify({ id: porClave.get(k), status: st, status_detail: 'x', transaction_amount: body.transaction_amount, currency_id: 'CLP', external_reference: body.external_reference, payment_type_id: 'credit_card', ...extra }), { status: 201 })
}
const llamadasMp = f => f.salidas.mp.filter(x => x.tipo === 'crear_pago').length
const hook = id => ({ type: 'payment', data: { id } })
const pagoMp = (ref, o = {}) => async id => new Response(JSON.stringify({ id: Number(id), status: 'approved', external_reference: ref, transaction_amount: 200000, currency_id: 'CLP', ...o }), { status: 200 })
const correosAlerta = f => f.salidas.resend.filter(e => /\[Reservas\/Pagos\]|resolución|segundo pago|Pago aprobado/i.test(e?.subject ?? ''))

// ───────────── A. Derecho atómico de cobro ─────────────
test('1. dos (y ocho) cobros simultáneos con tokens DIFERENTES: solo uno llega a Mercado Pago', async () => {
    for (const n of [2, 8]) {
        const id = await reserva({ a: n * 3, b: n * 3 + 2 })
        const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago('approved', { demora: 120 }) } })
        const rs = await Promise.all(Array.from({ length: n }, (_, i) => f.llamar(cuerpo(id, `tok-${n}-${i}`))))
        assert.equal(llamadasMp(f), 1, `n=${n}: un solo cobro`)
        assert.equal(rs.filter(r => r.json?.status === 'approved').length, 1)
        assert.ok(rs.filter(r => r.json?.status !== 'approved').every(r => r.status === 409 && ['payment_in_progress', 'already_paid', 'reservation_status_conflict'].includes(r.json.code)), JSON.stringify(rs.map(r => r.json)))
        assert.equal(f.salidas.notify.length, 1)
        f.restaurar()
    }
})

test('2. creación simultánea de enlaces: una sola preferencia en Mercado Pago, todos reciben el mismo enlace', async () => {
    const id = await reserva()
    const f = await cargarFuncion('create-payment', pg, { mp: { crearPreferencia: async () => { await espera(150); return new Response(JSON.stringify({ id: 'pref-1', init_point: 'https://mp.test/uno' }), { status: 201 }) } } })
    const rs = await Promise.all(Array.from({ length: 6 }, () => f.llamar({ reservation_id: id })))
    assert.equal(f.salidas.mp.filter(x => x.tipo === 'preferencia').length, 1)
    assert.ok(rs.every(r => r.status === 200 && r.json.url === 'https://mp.test/uno'), JSON.stringify(rs.map(r => [r.status, r.json])))
    // la preferencia vence cuando vence la retención de la reserva (compatible con su plazo de bloqueo)
    const exp = f.salidas.mp.find(x => x.tipo === 'preferencia').body
    assert.equal(exp.expires, true)
    const fin = new Date(exp.expiration_date_to).getTime(), creada = new Date((await fila(id)).created_at).getTime()
    assert.ok(Math.abs(fin - (creada + 4 * 3600e3)) < 2000, 'vence a las 4 h de crear la consulta')
    f.restaurar()
})

test('2b. cobro con tarjeta y enlace de pago son incompatibles entre sí (en ambos sentidos)', async () => {
    const a = await reserva()
    const l = await cargarFuncion('create-payment', pg)
    assert.equal((await l.llamar({ reservation_id: a })).status, 200)
    const p = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago() } })
    const r = await p.llamar(cuerpo(a))
    assert.equal(r.status, 409); assert.equal(r.json.code, 'payment_link_active'); assert.equal(llamadasMp(p), 0)
    // al revés: tarjeta en vuelo bloquea el enlace
    const b = await reserva({ a: 10, b: 12 })
    const p2 = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago('approved', { demora: 250 }) } })
    const l2 = await cargarFuncion('create-payment', pg)
    const esperaLock = async () => { for (let i = 0; i < 100 && !(await lock(b)); i++) await espera(20) }
    const [, rl] = await Promise.all([p2.llamar(cuerpo(b)), esperaLock().then(() => l2.llamar({ reservation_id: b }))])
    assert.equal(rl.status, 409); assert.equal(l2.salidas.mp.filter(x => x.tipo === 'preferencia').length, 0, 'no se crea ninguna preferencia')
    ;[l, p, p2, l2].forEach(x => x.restaurar())
})

test('3. pago pendiente seguido de otro intento: bloqueado, sin segunda llamada a Mercado Pago', async () => {
    const id = await reserva()
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago('in_process') } })
    assert.equal((await f.llamar(cuerpo(id, 'a'))).json.status, 'pending')
    const r2 = await f.llamar(cuerpo(id, 'b'))
    assert.equal(r2.status, 409); assert.equal(llamadasMp(f), 1)
    assert.equal((await lock(id)).estado, 'pendiente')
    f.restaurar()
})

const sinPagos = () => new Response(JSON.stringify({ results: [] }), { status: 200 })
const timeoutMp = () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }) }

test('4. timeout de Mercado Pago: queda INCIERTO y se mantiene bloqueado aunque la búsqueda no devuelva nada, incluso pasado mucho tiempo', async () => {
    const id = await reserva()
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: timeoutMp } })
    const r1 = await f.llamar(cuerpo(id, 'a'))
    assert.equal(r1.status, 502); assert.equal(r1.json.code, 'payment_uncertain')
    assert.equal((await lock(id)).estado, 'incierto')
    const g = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago(), buscarPagos: sinPagos } })
    // reintento inmediato, a los 5 minutos y a las 3 horas: nunca se autoriza otro cobro solo porque «no aparece nada»
    for (const edad of ['0 seconds', '5 minutes', '3 hours']) {
        await pg.root.query(`update core_payment_locks set updated_at = now() - interval '${edad}', iniciado_at = now() - interval '${edad}'`)
        const rs = await Promise.all([g.llamar(cuerpo(id, 'b' + edad)), g.llamar(cuerpo(id, 'c' + edad))])
        assert.ok(rs.every(r => r.status === 409 && r.json.code === 'payment_uncertain'), edad + JSON.stringify(rs.map(r => r.json)))
    }
    assert.equal(llamadasMp(g), 0)
    assert.equal((await lock(id)).estado, 'incierto')
    // pasado el margen: constancia persistente y UNA sola alerta (no se repite en cada reintento)
    const inc = (await incidencias()).filter(x => x.motivo === 'cobro_incierto_sin_resolver')
    assert.equal(inc.length, 1)
    assert.equal(g.salidas.resend.filter(e => /incierto/i.test(e?.subject ?? '')).length, 1)
    // resolución administrativa segura: solo tras comprobar en el panel; después se puede cobrar (un solo solicitante)
    assert.equal((await pg.root.query("select public.core_pago_liberar_admin($1,'verificado en el panel de MP: sin cobro') r", [id])).rows[0].r, 'ok')
    const h = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago('approved', { demora: 100 }), buscarPagos: sinPagos } })
    const rs = await Promise.all([h.llamar(cuerpo(id, 'x')), h.llamar(cuerpo(id, 'y')), h.llamar(cuerpo(id, 'z'))])
    assert.equal(llamadasMp(h), 1); assert.equal(rs.filter(r => r.json?.status === 'approved').length, 1)
    assert.equal((await fila(id)).status, 'confirmed')
    ;[f, g, h].forEach(x => x.restaurar())
})

test('4c. cobro incierto con un pago RECHAZADO visible de ese mismo intento: resultado definitivo, un solo solicitante reintenta', async () => {
    const id = await reserva()
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: timeoutMp } })
    await f.llamar(cuerpo(id, 'a'))
    const rechazado = () => new Response(JSON.stringify({ results: [{ id: 777, status: 'rejected', external_reference: id, transaction_amount: 200000, currency_id: 'CLP', date_created: new Date().toISOString() }] }), { status: 200 })
    const h = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago('approved', { demora: 100 }), buscarPagos: rechazado } })
    const rs = await Promise.all([h.llamar(cuerpo(id, 'c')), h.llamar(cuerpo(id, 'd')), h.llamar(cuerpo(id, 'e'))])
    assert.equal(llamadasMp(h), 1); assert.equal(rs.filter(r => r.json?.status === 'approved').length, 1)
    // un rechazo ANTERIOR al intento incierto no prueba nada sobre ese intento: sigue bloqueado
    const id2 = await reserva({ a: 10, b: 12 })
    const f2 = await cargarFuncion('process-payment', pg, { mp: { crearPago: timeoutMp } })
    await f2.llamar(cuerpo(id2, 'a'))
    const viejo = () => new Response(JSON.stringify({ results: [{ id: 778, status: 'rejected', external_reference: id2, transaction_amount: 200000, currency_id: 'CLP', date_created: new Date(Date.now() - 3600e3).toISOString() }] }), { status: 200 })
    const g = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago(), buscarPagos: viejo } })
    const r = await g.llamar(cuerpo(id2, 'b'))
    assert.equal(r.status, 409); assert.equal(llamadasMp(g), 0)
    ;[f, h, f2, g].forEach(x => x.restaurar())
})

test('4d. un aviso (webhook) de rechazo no libera un cobro incierto: podría ser de otro intento', async () => {
    const id = await reserva()
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: timeoutMp } })
    await f.llamar(cuerpo(id, 'a'))
    const w = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(id, { status: 'rejected' }) } })
    await w.llamar(hook('9001'))
    assert.equal((await lock(id)).estado, 'incierto')
    ;[f, w].forEach(x => x.restaurar())
})

test('15. create-payment: red, respuesta ilegible o 5xx dejan el derecho INCIERTO (no se libera); un 4xx es definitivo y libera', async () => {
    const casos = [
        ['red', () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }) }, 'incierto'],
        ['ilegible', () => new Response('<html>bad</html>', { status: 200 }), 'incierto'],
        ['5xx', () => new Response('{"message":"boom"}', { status: 503 }), 'incierto'],
        ['sin campos', () => new Response('{}', { status: 201 }), 'incierto'],
        ['4xx', () => new Response('{"message":"bad request"}', { status: 400 }), 'liberado'],
    ]
    let n = 0
    for (const [nombre, crearPreferencia, esperado] of casos) {
        const id = await reserva({ a: n * 3, b: n * 3 + 2 }); n++
        const f = await cargarFuncion('create-payment', pg, { mp: { crearPreferencia } })
        const r1 = await f.llamar({ reservation_id: id })
        assert.equal(r1.status, 502, nombre)
        assert.equal((await lock(id)).estado, esperado, nombre)
        const ok = await cargarFuncion('create-payment', pg, { mp: { crearPreferencia: () => new Response(JSON.stringify({ id: 'p', init_point: 'https://mp.test/x' }), { status: 201 }) } })
        const r2 = await ok.llamar({ reservation_id: id })
        if (esperado === 'incierto') {
            assert.equal(r2.status, 409, nombre); assert.equal(r2.json.code, 'payment_uncertain'); assert.equal(ok.salidas.mp.filter(x => x.tipo === 'preferencia').length, 0)
            assert.equal((await incidencias()).filter(x => x.reservation_id === id && x.motivo === 'enlace_incierto').length, 1)
        } else assert.equal(r2.status, 200, nombre)
        f.restaurar(); ok.restaurar()
    }
})

test('14. intento propietario: una respuesta antigua no libera ni pisa a otro intento ni a un pago aprobado', async () => {
    const id = await reserva()
    const adq = async () => (await pg.root.query("select public.core_pago_adquirir($1,'tarjeta',120) r", [id])).rows[0].r
    const marcar = async (estado, intento, ref = null) => (await pg.root.query('select public.core_pago_marcar($1,$2,$3,null,$4,$5) r', [id, estado, ref, 'propio', intento])).rows[0].r
    const a = await adq(); assert.equal(a.ok, true)
    assert.equal(await marcar('liberado', a.intento), 'ok')
    const b = await adq(); assert.equal(b.ok, true); assert.notEqual(b.intento, a.intento)
    // la respuesta tardía del intento A intenta liberar / marcar incierto el intento B
    assert.equal(await marcar('liberado', a.intento), 'obsoleto')
    assert.equal(await marcar('incierto', a.intento), 'obsoleto')
    assert.equal(await marcar('liberado', null), 'obsoleto', 'sin identificación del intento no se modifica')
    assert.equal((await lock(id)).estado, 'en_curso')
    // el intento B resulta aprobado: una respuesta antigua no lo degrada
    assert.equal(await marcar('aprobado', b.intento, 'P-1'), 'ok')
    assert.equal(await marcar('liberado', b.intento), 'obsoleto')
    assert.equal(await marcar('incierto', a.intento), 'obsoleto')
    const l = await lock(id); assert.equal(l.estado, 'aprobado'); assert.equal(l.payment_ref, 'P-1')
    // un segundo aprobado distinto no pisa al primero
    assert.equal(await marcar('aprobado', a.intento, 'P-2'), 'otro_pago')
    assert.equal((await lock(id)).payment_ref, 'P-1')
})

test('4b. si el cobro «incierto» sí se realizó, el reintento lo reconoce y NO cobra otra vez', async () => {
    const id = await reserva()
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: () => new Response('<html>bad gateway</html>', { status: 502 }) } })
    assert.equal((await f.llamar(cuerpo(id, 'a'))).json.code, 'payment_uncertain')
    const g = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago(), buscarPagos: () => new Response(JSON.stringify({ results: [{ id: 4242, status: 'approved', external_reference: id, transaction_amount: 200000, currency_id: 'CLP' }] }), { status: 200 }) } })
    const r = await g.llamar(cuerpo(id, 'b'))
    assert.equal(r.json.status, 'approved'); assert.equal(llamadasMp(g), 0, 'no se vuelve a cobrar')
    const x = await fila(id)
    assert.equal(x.status, 'confirmed'); assert.equal(x.payment_id, '4242')
    f.restaurar(); g.restaurar()
})

test('10. rechazo definitivo (4xx o pago rechazado) libera el derecho: se puede reintentar con un intento válido', async () => {
    const id = await reserva()
    let modo = '4xx'
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: (b, h) => modo === '4xx' ? new Response(JSON.stringify({ message: 'invalid token', cause: [{ code: 2006, description: 'Card Token not found' }] }), { status: 400 }) : mpPago(modo)(b, h) } })
    assert.equal((await f.llamar(cuerpo(id, 't1'))).status, 502)
    assert.equal((await lock(id)).estado, 'liberado')
    modo = 'rejected'
    assert.equal((await f.llamar(cuerpo(id, 't2'))).json.status, 'rejected')
    assert.equal((await lock(id)).estado, 'liberado')
    modo = 'approved'
    assert.equal((await f.llamar(cuerpo(id, 't3'))).json.status, 'approved')
    assert.equal(llamadasMp(f), 3); assert.equal((await fila(id)).status, 'confirmed')
    f.restaurar()
})

test('A. falla cerrado: si el bloqueo de cobro de la base no responde, no se cobra ni se emite enlace', async () => {
    const id = await reserva()
    await pg.root.query('alter function core_pago_adquirir(uuid,text,integer) rename to core_pago_adquirir_x')
    try {
        const p = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago() } })
        const l = await cargarFuncion('create-payment', pg)
        const r = await p.llamar(cuerpo(id)); const r2 = await l.llamar({ reservation_id: id })
        assert.equal(r.status, 503); assert.equal(r2.status, 503)
        assert.equal(llamadasMp(p), 0); assert.equal(l.salidas.mp.length, 0)
        p.restaurar(); l.restaurar()
    } finally { await pg.root.query('alter function core_pago_adquirir_x(uuid,text,integer) rename to core_pago_adquirir') }
})

test('A2. el rol anónimo no puede leer ni invocar el bloqueo de cobros ni las incidencias', async () => {
    const id = await reserva()
    for (const sql of ['select * from core_payment_locks', 'select * from core_payment_incidents', `select core_pago_adquirir('${id}','tarjeta')`, `select core_incidente_registrar('${id}','x','y')`]) {
        for (const role of ['anon']) {
            const r = await pg.consulta(sql, [], { role })
            assert.equal(r.ok, false, `${role}: ${sql}`); assert.equal(r.code, '42501')
        }
    }
})

test('A3. núcleo SQL: 12 conexiones simultáneas piden el derecho de cobro: exactamente una lo obtiene', async () => {
    const id = await reserva()
    const r = await pg.enParalelo(12, c => c.query('select core_pago_adquirir($1,$2,60) r', [id, 'tarjeta']).then(x => x.rows[0].r))
    assert.equal(r.filter(x => x.ok).length, 1)
    assert.ok(r.filter(x => !x.ok).every(x => x.motivo === 'en_curso'))
})

// ───────────── B. Pago aprobado sin confirmación efectiva ─────────────
test('5. pago aprobado pero la base falla al actualizar: NUNCA se comunica reserva confirmada; queda evidencia persistente y alerta', async () => {
    const id = await reserva()
    const f = await cargarFuncion('process-payment', pg, {
        mp: { crearPago: mpPago() },
        falla: (t, accion, p) => t === 'core_reservations' && accion === 'update' && p?.status === 'confirmed' ? { code: '08006', message: 'connection failure' } : undefined,
    })
    const r = await f.llamar(cuerpo(id))
    assert.equal(r.json.status, 'pending'); assert.equal(r.json.in_review, true)
    assert.equal(f.salidas.resend.filter(e => e.to?.includes('pagador@prueba.test')).length, 0, 'sin correo de confirmación al huésped')
    assert.equal(f.salidas.notify.length, 0)
    const inc = await incidencias()
    assert.equal(inc.length, 1); assert.equal(inc[0].motivo, 'error_bd'); assert.equal(inc[0].reservation_id, id); assert.equal(inc[0].monto, 200000)
    assert.equal(correosAlerta(f).length, 1)
    assert.equal((await lock(id)).estado, 'aprobado', 'no se autoriza otro cobro')
    assert.equal((await fila(id)).payment_status, 'paid_conflict', 'la reserva queda marcada como pago en revisión')
    // el cliente reintenta: no se cobra otra vez
    const r2 = await f.llamar(cuerpo(id, 'otra'))
    assert.equal(r2.status, 409); assert.equal(llamadasMp(f), 1)
    f.restaurar()
})

test('5b. la confirmación solo se informa si se COMPRUEBA que el pago quedó asociado: la lectura de verificación falla → en revisión', async () => {
    const id = await reserva()
    let cobrado = false
    const f = await cargarFuncion('process-payment', pg, {
        mp: { crearPago: (b, h) => { cobrado = true; return mpPago()(b, h) } },
        falla: (t, a) => t === 'core_reservations' && a === 'select' && cobrado ? { code: 'XX000', message: 'read failed' } : undefined,
    })
    const r = await f.llamar(cuerpo(id))
    assert.equal(r.json.status, 'pending'); assert.equal(r.json.in_review, true)
    assert.equal(f.salidas.resend.filter(e => e.to?.includes('pagador@prueba.test')).length, 0)
    assert.equal(f.salidas.notify.length, 0)
    assert.equal((await incidencias())[0].motivo, 'no_verificado')
    f.restaurar()
})

test('5c. coherencia importe/moneda/referencia: un pago aprobado que no coincide no confirma y queda en revisión con evidencia', async () => {
    for (const [extra, motivo] of [[{ transaction_amount: 150000 }, 'datos_incoherentes'], [{ currency_id: 'USD' }, 'datos_incoherentes'], [{ external_reference: '00000000-0000-0000-0000-000000000000' }, 'datos_incoherentes']]) {
        await pg.root.query('truncate core_reservations, core_payment_incidents cascade')
        const id = await reserva()
        const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago('approved', { extra }) } })
        const r = await f.llamar(cuerpo(id, 'x' + Math.random()))
        assert.equal(r.json.status, 'pending'); assert.equal(r.json.in_review, true)
        const x = await fila(id)
        assert.equal(x.status, 'inquiry'); assert.equal(x.payment_status, 'paid_conflict')
        assert.equal((await incidencias())[0].motivo, motivo)
        assert.equal(f.salidas.notify.length, 0)
        f.restaurar()
    }
})

test('B2. aprobado y aplicado: el correo y el aviso salen solo cuando el pago correcto quedó asociado a la reserva confirmada', async () => {
    const id = await reserva()
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago() } })
    const r = await f.llamar(cuerpo(id))
    assert.equal(r.json.status, 'approved')
    const x = await fila(id)
    assert.equal(x.status, 'confirmed'); assert.equal(x.payment_id, String(r.json.payment_id))
    for (let i = 0; i < 50 && !f.salidas.resend.some(e => e.to?.includes('pagador@prueba.test')); i++) await espera(40)
    assert.equal(f.salidas.resend.filter(e => e.to?.includes('pagador@prueba.test')).length, 1)
    assert.equal((await lock(id)).estado, 'aprobado'); assert.equal((await incidencias()).length, 0)
    f.restaurar()
})

// ───────────── C. Conciliación de pagos distintos ─────────────
test('6. webhook duplicado del MISMO pago: sin efectos repetidos ni incidencias', async () => {
    const id = await reserva()
    const f = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(id) } })
    for (let i = 0; i < 4; i++) await f.llamar(hook(777))
    assert.equal(f.salidas.notify.length, 1); assert.equal((await incidencias()).length, 0); assert.equal(correosAlerta(f).length, 0)
    assert.equal((await fila(id)).payment_id, '777')
    f.restaurar()
})

test('7. dos pagos aprobados DISTINTOS para la misma reserva (aunque el importe sea idéntico): incidencia persistida, una sola alerta, reserva intacta', async () => {
    const id = await reserva()
    const f = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: id2 => pagoMp(id)(id2) } })
    await f.llamar(hook(777))
    await f.llamar(hook(778)); await f.llamar(hook(778))
    const inc = await incidencias()
    assert.equal(inc.length, 1); assert.equal(inc[0].payment_id, '778'); assert.equal(inc[0].motivo, 'segundo_pago_aprobado')
    const x = await fila(id)
    assert.equal(x.status, 'confirmed'); assert.equal(x.payment_id, '777'); assert.equal(x.paid_amount, 200000)
    assert.equal(correosAlerta(f).length, 1, 'una sola alerta (no se repite con el aviso duplicado)')
    assert.equal(f.salidas.notify.length, 1)
    f.restaurar()
})

test('7b. tarjeta aprobada por process-payment y luego OTRO pago aprobado por el enlace: incidencia', async () => {
    const id = await reserva()
    const p = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago() } })
    const r = await p.llamar(cuerpo(id))
    const c = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(id) } })
    await c.llamar(hook(r.json.payment_id)) // el aviso del mismo pago: silencioso
    assert.equal((await incidencias()).length, 0)
    await c.llamar(hook(31337))
    assert.deepEqual((await incidencias()).map(i => i.payment_id), ['31337'])
    p.restaurar(); c.restaurar()
})

test('8. aviso antiguo o de otro intento después de un pago en revisión o pendiente: no degrada el estado', async () => {
    const id = await reserva({ extra: { payment_status: 'paid_conflict', payment_id: '900', paid_amount: 200000 } })
    const f = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: async idp => new Response(JSON.stringify({ id: Number(idp), status: 'rejected', external_reference: id, transaction_amount: 200000, currency_id: 'CLP' })) } })
    await f.llamar(hook(5)); await f.llamar(hook(900))
    let x = await fila(id)
    assert.equal(x.payment_status, 'paid_conflict'); assert.equal(x.payment_id, '900')
    f.restaurar()
    // pendiente de un pago A: el rechazo antiguo de un pago B no lo libera; el rechazo de A sí
    const id2 = await reserva({ a: 10, b: 12 })
    const p = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago('in_process') } })
    const rp = await p.llamar(cuerpo(id2)); p.restaurar()
    const g = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: async idp => new Response(JSON.stringify({ id: Number(idp), status: 'rejected', external_reference: id2, transaction_amount: 200000, currency_id: 'CLP' })) } })
    await g.llamar(hook(123456))
    assert.equal((await lock(id2)).estado, 'pendiente', 'el aviso de otro pago no libera el cobro pendiente')
    assert.equal((await fila(id2)).payment_status, 'pending')
    await g.llamar(hook(rp.json.payment_id))
    assert.equal((await lock(id2)).estado, 'liberado')
    // y un aviso «pending» tardío después del rechazo no lo revierte
    const h = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: async idp => new Response(JSON.stringify({ id: Number(idp), status: 'pending', external_reference: id2, transaction_amount: 200000, currency_id: 'CLP' })) } })
    await h.llamar(hook(rp.json.payment_id))
    assert.equal((await lock(id2)).estado, 'liberado')
    g.restaurar(); h.restaurar()
})

test('9. pago tardío con fechas ya ocupadas: queda en revisión con incidencia persistida, retiene las fechas y no hay segunda reserva', async () => {
    const id = await reserva({ horas: 5 }) // consulta vencida
    await pg.root.query("insert into core_reservations (unit_id,guest_id,status,check_in,check_out) values ($1,$2,'confirmed',$3,$4)", [U, G, dia(0), dia(2)])
    const f = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(id) } })
    await f.llamar(hook(777)); await f.llamar(hook(777))
    const x = await fila(id)
    assert.equal(x.status, 'inquiry'); assert.equal(x.payment_status, 'paid_conflict'); assert.equal(x.payment_id, '777')
    const inc = await incidencias()
    assert.equal(inc.length, 1); assert.equal(inc[0].motivo, 'conflicto_de_fechas')
    assert.equal(correosAlerta(f).length, 1, 'una sola alerta aunque el aviso llegue dos veces')
    assert.equal(Number((await pg.root.query("select count(*) n from core_reservations where status='confirmed'")).rows[0].n), 1)
    f.restaurar()
})

test('9b. una reserva con pago aprobado en revisión (paid_conflict) retiene sus fechas aunque pase la vigencia de la consulta', async () => {
    const id = await reserva({ a: 20, b: 22, horas: 9, extra: { payment_status: 'paid_conflict' } })
    const r = await pg.consulta("insert into core_reservations (unit_id,guest_id,status,check_in,check_out) values ($1,$2,'inquiry',$3,$4)", [U, G, dia(20), dia(22)], { role: 'service_role' })
    assert.equal(r.code, '23P01'); assert.ok(id)
})

test('C2. pago aprobado sobre reserva cancelada: no genera ocupación, conserva evidencia y alerta una sola vez', async () => {
    const id = await reserva({ status: 'cancelled' })
    const f = await cargarFuncion('confirm-payment', pg, { mp: { consultarPago: pagoMp(id) } })
    await f.llamar(hook(777)); await f.llamar(hook(777))
    assert.equal((await fila(id)).status, 'cancelled')
    const inc = await incidencias()
    assert.equal(inc.length, 1); assert.equal(inc[0].motivo, 'pago_sobre_reserva_cancelled')
    assert.equal(correosAlerta(f).length, 1)
    f.restaurar()
})

// ───────────── Precio aceptado, campos anónimos y compatibilidad ─────────────
test('11. cambio de tarifa entre la aceptación del huésped y la creación: la consulta NO se crea; luego tampoco se cobra una cotización vieja', async () => {
    await pg.root.query('insert into core_unit_daily_rates (unit_id,date,price) values ($1,$2,150000)', [U, dia(0)])
    const r = await pg.consulta("insert into core_reservations (unit_id,guest_id,status,check_in,check_out,quoted_total) values ($1,$2,'inquiry',$3,$4,200000)", [U, G, dia(0), dia(2)], { role: 'anon' })
    assert.equal(r.ok, false); assert.match(r.error, /PRECIO_CAMBIADO:250000/)
    const ok = await pg.consulta("insert into core_reservations (unit_id,guest_id,status,check_in,check_out,quoted_total) values ($1,$2,'inquiry',$3,$4,250000) returning quoted_total", [U, G, dia(0), dia(2)], { role: 'anon' })
    assert.equal(ok.ok, true); assert.equal(Number(ok.rows[0].quoted_total), 250000)
    // si la tarifa cambia después de aceptar y antes de pagar: no se cobra
    const id = (await pg.root.query("select id from core_reservations")).rows[0].id
    await pg.root.query('update core_unit_daily_rates set price = 300000')
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago() } })
    const c = await f.llamar(cuerpo(id))
    assert.equal(c.status, 409); assert.equal(c.json.code, 'price_changed'); assert.equal(c.json.current_total, 400000); assert.equal(llamadasMp(f), 0)
    f.restaurar()
})

test('12. el anónimo no puede manipular la vigencia: created_at y la marca de último momento los fija el servidor', async () => {
    const futura = await pg.consulta("insert into core_reservations (unit_id,guest_id,status,check_in,check_out,created_at,updated_at,notes) values ($1,$2,'inquiry',$3,$4, now() + interval '30 days', now() + interval '30 days', 'x [ULTIMO_MOMENTO]') returning created_at, notes", [U, G, dia(30), dia(32)], { role: 'anon' })
    assert.equal(futura.ok, true)
    assert.ok(Math.abs(new Date(futura.rows[0].created_at).getTime() - Date.now()) < 60e3, 'created_at = ahora')
    assert.ok(!/ULTIMO_MOMENTO/.test(futura.rows[0].notes))
})

test('13. compatibilidad: iCal sigue sincronizando (aun sobre fechas ocupadas), la medición de intentos se conserva y el flujo normal no cambia', async () => {
    const guest = G
    await pg.root.query("insert into core_reservations (unit_id,guest_id,status,check_in,check_out) values ($1,$2,'confirmed',$3,$4)", [U, guest, dia(0), dia(2)])
    const ical = await pg.consulta("insert into core_reservations (unit_id,guest_id,status,check_in,check_out,external_source,external_uid) values ($1,$2,'blocked',$3,$4,'ical','ev-1')", [U, guest, dia(1), dia(3)], { role: 'service_role' })
    assert.equal(ical.ok, true)
    const id = await reserva({ a: 10, b: 12 })
    const f = await cargarFuncion('process-payment', pg, { mp: { crearPago: mpPago() } })
    await f.llamar(cuerpo(id))
    const at = (await pg.root.query('select * from core_payment_attempts where reservation_id=$1', [id])).rows
    assert.equal(at.length, 1); assert.equal(at[0].mp_status, 'approved')
    f.restaurar()
})
