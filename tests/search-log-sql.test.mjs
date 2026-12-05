// Lote 4 — pruebas de la migración core_search_log contra un PostgreSQL REAL y temporal (embedded-postgres), con datos
// ficticios y conexiones simultáneas reales. Nunca toca Supabase.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { iniciarPostgres } from './helpers/pg-embebido.mjs'

let pg
before(async () => { pg = await iniciarPostgres({ migraciones: ['20261206_core_search_log.sql'] }) }, { timeout: 120000 })
after(async () => { await pg?.detener() })

const dia = n => { const d = new Date(Date.now() + n * 86400000); return d.toISOString().slice(0, 10) }
const evento = (o = {}) => ({
    id: randomUUID(), source: 'web_home', scope: 'general', lang: 'es', check_in: dia(30), check_out: dia(33), guests: 2, nights: 3,
    result: 'available', none_reason: null, result_count: 2, unit_codes: ['CAB1', 'TINY1'], totals: { CAB1: 270000, TINY1: 210000 },
    rates_status: 'ok', error_code: null, client_version: 'abc123', ...o,
})
const registrar = (p, { limite = 1000, bucket = 'public', rendered = false } = {}) =>
    pg.consulta('select core_search_log_register($1::jsonb,$2,$3,$4) as r', [JSON.stringify(p), limite, bucket, rendered], { role: 'service_role' })
const contar = async (where = 'true') => Number((await pg.consulta(`select count(*) n from core_search_log where ${where}`, [], { role: 'service_role' })).rows[0].n)
const limpiar = () => pg.root.query('truncate core_search_log, core_search_log_quota, core_search_daily_summary')

test('una búsqueda válida genera UNA fila y el mismo UUID no la duplica ni consume cuota', async () => {
    await limpiar()
    const e = evento()
    assert.equal((await registrar(e)).rows[0].r, 'inserted')
    assert.equal((await registrar(e)).rows[0].r, 'duplicate')
    assert.equal((await registrar(e)).rows[0].r, 'duplicate')
    assert.equal(await contar(), 1)
    assert.equal(Number((await pg.consulta('select n from core_search_log_quota', [], { role: 'service_role' })).rows[0].n), 1)
    const fila = (await pg.consulta('select * from core_search_log', [], { role: 'service_role' })).rows[0]
    assert.deepEqual(fila.unit_codes, ['CAB1', 'TINY1'])
    assert.deepEqual(fila.totals, { CAB1: 270000, TINY1: 210000 })
    assert.equal(fila.rendered_at, null)
    assert.ok(fila.created_at instanceof Date)
})

test('las restricciones de la tabla rechazan combinaciones incoherentes (última línea de defensa)', async () => {
    await limpiar()
    const malos = {
        'noches que no coinciden': evento({ nights: 2 }),
        'sin unidades pero disponible': evento({ unit_codes: [], result_count: 0, totals: {}, rates_status: 'not_requested' }),
        'importe de una unidad ajena': evento({ totals: { OTRA: 100000 } }),
        'ninguna sin motivo': evento({ result: 'none', none_reason: null, result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested' }),
        'error sin código': evento({ result: 'error', error_code: null, result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested' }),
        'tarifas con error y sin código': evento({ rates_status: 'error', totals: {}, error_code: null }),
        'importes con tarifas en error': evento({ rates_status: 'error', error_code: 'rates_error' }),
        'exceso de capacidad sin huéspedes': evento({ result: 'none', none_reason: 'capacity', guests: null, result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested' }),
        'fuente inexistente': evento({ source: 'otra' }),
        'huéspedes fuera de rango': evento({ guests: 500 }),
        'idioma inválido': evento({ lang: 'fr' }),
    }
    for (const [nombre, e] of Object.entries(malos)) {
        const r = await registrar(e)
        assert.equal(r.ok, false, `debía rechazar: ${nombre} → ${JSON.stringify(r)}`)
    }
    assert.equal(await contar(), 0)
    // La cuota se revierte con la transacción fallida: ninguna fila rechazada consume cupo.
    assert.equal((await pg.consulta('select count(*) n from core_search_log_quota', [], { role: 'service_role' })).rows[0].n, '0')
})

test('casos legítimos: sin disponibilidad por ocupación, exceso de capacidad, error y tarifas fallidas con disponibilidad válida', async () => {
    await limpiar()
    const none = { result: 'none', result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested' }
    const casos = [
        evento({ ...none, none_reason: 'occupied' }),
        evento({ ...none, none_reason: 'capacity', guests: 30 }),
        evento({ ...none, result: 'error', error_code: 'availability_error', none_reason: null }),
        evento({ rates_status: 'error', error_code: 'rates_error', totals: {} }),
        evento({ rates_status: 'partial', totals: { CAB1: 270000 } }),
    ]
    for (const c of casos) assert.equal((await registrar(c)).rows[0].r, 'inserted', JSON.stringify(c))
    assert.equal(await contar(), 5)
    assert.equal(await contar(`result='available' and rates_status='error' and totals='{}'::jsonb`), 1)
})

test('la clave pública (anon/authenticated/PUBLIC) no accede a las tablas ni a las funciones', async () => {
    await limpiar()
    await registrar(evento())
    for (const role of ['anon', 'authenticated']) {
        const COL = { core_search_log: 'source', core_search_log_quota: 'n', core_search_daily_summary: 'searches' }
        for (const t of Object.keys(COL)) {
            for (const sql of [`select * from ${t}`, `delete from ${t}`, `update ${t} set ${COL[t]} = ${COL[t]}`]) {
                const r = await pg.consulta(sql, [], { role })
                assert.equal(r.ok, false, `${role} no debe poder: ${sql}`)
                assert.equal(r.code, '42501', `${role}: ${sql} → ${r.error}`)
            }
        }
        const f = await pg.consulta(`select core_search_log_register('{}'::jsonb, 10, 'public', false)`, [], { role })
        assert.equal(f.ok, false); assert.equal(f.code, '42501')
        assert.equal((await pg.consulta(`select core_search_log_mark_rendered(gen_random_uuid())`, [], { role })).code, '42501')
        assert.equal((await pg.consulta(`select core_search_log_purge(180, 2, true)`, [], { role })).code, '42501')
        assert.equal((await pg.consulta(`select core_search_log_summarize(current_date, current_date)`, [], { role })).code, '42501')
        const ins = await pg.consulta(`insert into core_search_log (id, source, scope, check_in, check_out, nights, result) values (gen_random_uuid(),'web_home','general',current_date,current_date+1,1,'none')`, [], { role })
        assert.equal(ins.ok, false)
    }
    // Revisión directa del catálogo: ni PUBLIC ni anon/authenticated tienen privilegios; RLS activa en las tres tablas.
    const rls = await pg.consulta(`select relname, relrowsecurity from pg_class where relname in ('core_search_log','core_search_log_quota','core_search_daily_summary') order by 1`, [])
    assert.ok(rls.rows.length === 3 && rls.rows.every(r => r.relrowsecurity === true))
    const privs = await pg.consulta(`
        select count(*) n from information_schema.role_table_grants
        where table_name in ('core_search_log','core_search_log_quota','core_search_daily_summary') and grantee in ('anon','authenticated','PUBLIC')`, [])
    assert.equal(privs.rows[0].n, '0')
    const pol = await pg.consulta(`select count(*) n from pg_policies where tablename like 'core_search%'`, [])
    assert.equal(pol.rows[0].n, '0') // RLS sin políticas: nada es visible para roles sin bypass
    const fp = await pg.consulta(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname='public' and p.proname like 'core_search%'
          and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
               or has_function_privilege('public', p.oid, 'execute'))`, [])
    assert.deepEqual(fp.rows, [])
    // service_role sí puede.
    assert.equal((await registrar(evento())).rows[0].r, 'inserted')
})

test('el bucket público no puede registrar la fuente chatbot (ni a la inversa)', async () => {
    await limpiar()
    const bot = evento({ source: 'chatbot', scope: 'unit', result_count: 1, unit_codes: ['CAB1'], totals: { CAB1: 270000 } })
    const r1 = await registrar(bot, { bucket: 'public' })
    assert.equal(r1.ok, false)
    assert.match(r1.error, /fuente no permitida/)
    assert.equal((await registrar(evento(), { bucket: 'chatbot' })).ok, false)
    assert.equal((await registrar(bot, { bucket: 'chatbot', rendered: true })).rows[0].r, 'inserted')
    const f = (await pg.consulta(`select rendered_at from core_search_log where source='chatbot'`, [], { role: 'service_role' })).rows[0]
    assert.ok(f.rendered_at instanceof Date) // el chatbot informa el envío aceptado por el proveedor al registrar
})

test('el límite diario es exacto con 60 escrituras simultáneas reales (30 conexiones) y 40 intentos del MISMO UUID', async () => {
    await limpiar()
    const LIM = 25
    const res = await pg.enParalelo(60, (c, i) =>
        c.query('select core_search_log_register($1::jsonb,$2,$3,$4) r', [JSON.stringify(evento({ id: randomUUID() })), LIM, 'public', false]).then(x => x.rows[0].r))
    assert.equal(res.filter(r => r === 'inserted').length, LIM)
    assert.equal(res.filter(r => r === 'limit').length, 60 - LIM)
    assert.equal(await contar(), LIM)
    assert.equal(Number((await pg.consulta('select n from core_search_log_quota where bucket=$1', ['public'], { role: 'service_role' })).rows[0].n), LIM)

    await limpiar()
    const mismo = evento()
    const dup = await pg.enParalelo(40, c => c.query('select core_search_log_register($1::jsonb,$2,$3,$4) r', [JSON.stringify(mismo), 1000, 'public', false]).then(x => x.rows[0].r))
    assert.equal(dup.filter(r => r === 'inserted').length, 1)
    assert.equal(dup.filter(r => r === 'duplicate').length, 39)
    assert.equal(await contar(), 1)
    assert.equal(Number((await pg.consulta('select n from core_search_log_quota', [], { role: 'service_role' })).rows[0].n), 1) // los duplicados no consumen cuota

    // Mezcla concurrente: 30 UUID distintos repetidos 3 veces con límite 20 → exactamente 20 filas.
    await limpiar()
    const ids = Array.from({ length: 30 }, () => randomUUID())
    const mix = await pg.enParalelo(90, (c, i) => c.query('select core_search_log_register($1::jsonb,$2,$3,$4) r', [JSON.stringify(evento({ id: ids[i % 30] })), 20, 'public', false]).then(x => x.rows[0].r))
    assert.equal(await contar(), 20)
    assert.equal(Number((await pg.consulta('select n from core_search_log_quota', [], { role: 'service_role' })).rows[0].n), 20)
    assert.ok(mix.includes('limit'))
})

test('los buckets público y chatbot tienen cuotas independientes', async () => {
    await limpiar()
    for (let i = 0; i < 3; i++) await registrar(evento(), { limite: 3 })
    assert.equal((await registrar(evento(), { limite: 3 })).rows[0].r, 'limit')
    const bot = evento({ source: 'chatbot', scope: 'unit', result_count: 1, unit_codes: ['CAB1'], totals: { CAB1: 270000 } })
    assert.equal((await registrar({ ...bot, id: randomUUID() }, { limite: 3, bucket: 'chatbot' })).rows[0].r, 'inserted')
})

test('confirmación de presentación: una sola vez, solo filas web, dentro de la ventana', async () => {
    await limpiar()
    const e = evento(); await registrar(e)
    const marcar = id => pg.consulta('select core_search_log_mark_rendered($1::uuid) r', [id], { role: 'service_role' }).then(x => x.rows[0].r)
    assert.equal(await marcar(randomUUID()), 'not_found')
    assert.equal(await marcar(e.id), 'marked')
    assert.equal(await marcar(e.id), 'already')
    const bot = evento({ source: 'chatbot', scope: 'unit', result_count: 1, unit_codes: ['CAB1'], totals: { CAB1: 270000 } })
    await registrar(bot, { bucket: 'chatbot' })
    assert.equal(await marcar(bot.id), 'not_found') // el público no puede marcar filas del chatbot
    const viejo = evento()
    await registrar(viejo)
    await pg.root.query(`update core_search_log set created_at = now() - interval '2 hours' where id = $1`, [viejo.id])
    assert.equal(await marcar(viejo.id), 'expired')
    assert.equal((await pg.consulta('select rendered_at from core_search_log where id=$1', [viejo.id], { role: 'service_role' })).rows[0].rendered_at, null)
})

// ── Retención ────────────────────────────────────────────────────────────────
async function filaAntigua(diasAtras, o = {}) {
    const e = evento({ id: randomUUID(), check_in: dia(30), check_out: dia(33), ...o })
    await registrar(e)
    await pg.root.query(`update core_search_log set created_at = now() - make_interval(days => $2) where id = $1`, [e.id, diasAtras])
    return e
}

test('el resumen diario es idempotente, excluye smoke_test y cuenta cada categoría', async () => {
    await limpiar()
    const none = { result: 'none', result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested' }
    await filaAntigua(10)
    await filaAntigua(10, { ...none, none_reason: 'occupied' })
    await filaAntigua(10, { ...none, none_reason: 'capacity', guests: 20 })
    await filaAntigua(10, { ...none, result: 'error', error_code: 'availability_error' })
    await filaAntigua(10, { rates_status: 'error', error_code: 'rates_error', totals: {} })
    await filaAntigua(10, { source: 'smoke_test' })
    const desde = dia(-12), hasta = dia(-9)
    const sum = () => pg.consulta('select core_search_log_summarize($1::date,$2::date) n', [desde, hasta], { role: 'service_role' })
    await sum(); const a = (await pg.consulta('select * from core_search_daily_summary', [], { role: 'service_role' })).rows
    await sum(); await sum(); const b = (await pg.consulta('select * from core_search_daily_summary', [], { role: 'service_role' })).rows
    assert.equal(a.length, 1); assert.equal(b.length, 1)
    const s = b[0]
    assert.deepEqual([s.searches, s.available, s.none_occupied, s.none_capacity, s.errors, s.rates_errors, s.not_rendered], [5, 2, 1, 1, 1, 1, 5])
    assert.equal(b.filter(r => r.source === 'smoke_test').length, 0)
})

test('la retención resume ANTES de eliminar: borra solo lo antiguo, conserva el resumen y respeta el modo de prueba', async () => {
    await limpiar()
    for (let i = 0; i < 4; i++) await filaAntigua(200)
    await filaAntigua(200, { source: 'smoke_test' })
    for (let i = 0; i < 3; i++) await filaAntigua(20) // recientes: no se tocan
    const purge = dry => pg.consulta('select core_search_log_purge(180, 2, $1) r', [dry], { role: 'service_role' }).then(x => x.rows[0].r)

    const prueba = await purge(true)                         // por defecto NO elimina
    assert.equal(prueba.dry_run, true); assert.equal(prueba.deleted_rows, 0); assert.equal(prueba.eligible_rows, 5)
    assert.equal(await contar(), 8)
    assert.equal(Number((await pg.consulta('select count(*) n from core_search_daily_summary', [], { role: 'service_role' })).rows[0].n) > 0, true) // el resumen ya existe

    const real = await purge(false)
    assert.equal(real.deleted_rows, 5)
    assert.equal(await contar(), 3)                          // quedan solo las recientes
    const resumen = (await pg.consulta('select sum(searches)::int n from core_search_daily_summary where day < current_date - 100', [], { role: 'service_role' })).rows[0].n
    assert.equal(resumen, 4)                                 // las 4 búsquedas comerciales antiguas siguen contadas
    assert.equal((await purge(false)).deleted_rows, 0)        // idempotente
    assert.equal(await contar(), 3)
})

test('si el resumen falla NO se elimina ninguna fila (la función completa se revierte)', async () => {
    await limpiar()
    for (let i = 0; i < 3; i++) await filaAntigua(250)
    await pg.root.query(`create or replace function public.t_falla() returns trigger language plpgsql as $$ begin raise exception 'fallo simulado del resumen'; end $$;
                         create trigger t_falla before insert or update on public.core_search_daily_summary for each row execute function public.t_falla();`)
    const r = await pg.consulta('select core_search_log_purge(180, 2, false)', [], { role: 'service_role' })
    assert.equal(r.ok, false)
    assert.match(r.error, /fallo simulado/)
    assert.equal(await contar(), 3)
    await pg.root.query('drop trigger t_falla on public.core_search_daily_summary')
    assert.equal((await pg.consulta('select core_search_log_purge(180, 2, false) r', [], { role: 'service_role' })).rows[0].r.deleted_rows, 3)
})

test('un resumen desactualizado no habilita el borrado: se recalcula y solo entonces se elimina; los resúmenes de más de 2 años se podan', async () => {
    await limpiar()
    for (let i = 0; i < 3; i++) await filaAntigua(190)
    await pg.consulta('select core_search_log_summarize($1::date,$2::date)', [dia(-195), dia(-185)], { role: 'service_role' })
    await pg.root.query('update core_search_daily_summary set searches = 1') // resumen incorrecto (tres filas reales)
    await filaAntigua(190)                                                   // llega una fila más del mismo día
    const r = (await pg.consulta('select core_search_log_purge(180, 2, false) r', [], { role: 'service_role' })).rows[0].r
    assert.equal(r.deleted_rows, 4)
    assert.equal((await pg.consulta('select sum(searches)::int n from core_search_daily_summary', [], { role: 'service_role' })).rows[0].n, 4)
    await pg.root.query(`insert into core_search_daily_summary (day, source, scope, searches, available, none_occupied, none_capacity, errors, rates_errors, not_rendered)
                         values (current_date - 800, 'web_home', 'general', 1, 1, 0, 0, 0, 0, 0)`)
    const r2 = (await pg.consulta('select core_search_log_purge(180, 2, false) r', [], { role: 'service_role' })).rows[0].r
    assert.equal(r2.summary_rows_deleted, 1)
})

test('parámetros peligrosos de retención se rechazan', async () => {
    assert.equal((await pg.consulta('select core_search_log_purge(5, 2, false)', [], { role: 'service_role' })).ok, false)
    assert.equal((await pg.consulta('select core_search_log_purge(180, 0, false)', [], { role: 'service_role' })).ok, false)
})

test('las consultas de ejemplo para informes (supabase/ops/lote4_informes.sql) se ejecutan sobre datos reales de prueba', async () => {
    await limpiar()
    const none = { result: 'none', result_count: 0, unit_codes: [], totals: {}, rates_status: 'not_requested' }
    await registrar(evento({ source: 'web_unit', scope: 'unit', result_count: 1, unit_codes: ['CAB1'], totals: { CAB1: 270000 } }))
    await registrar(evento({ ...none, none_reason: 'occupied' }))
    await registrar(evento({ ...none, none_reason: 'capacity', guests: 40 }))
    await registrar(evento({ source: 'smoke_test' }))
    await filaAntigua(10)
    await pg.consulta('select core_search_log_summarize($1::date,$2::date)', [dia(-12), dia(0)], { role: 'service_role' })
    const texto = readFileSync(fileURLToPath(new URL('../supabase/ops/lote4_informes.sql', import.meta.url)), 'utf8')
    const consultas = texto.split(/;\s*\n/).map(x => x.replace(/^(--.*\n)+/gm, '').trim()).filter(Boolean)
    assert.equal(consultas.length, 8)
    for (const q of consultas) {
        const r = await pg.consulta(q, [], { role: 'service_role' })
        assert.equal(r.ok, true, `${q.slice(0, 60)} → ${r.error}`)
    }
    // El informe 1 excluye smoke_test y el 5 solo usa importes verificados.
    const r1 = await pg.consulta(consultas[0], [], { role: 'service_role' })
    assert.equal(r1.rows.reduce((n, f) => n + Number(f.busquedas), 0) >= 4, true)
    assert.equal(r1.rows.some(f => f.source === 'smoke_test'), false)
})
