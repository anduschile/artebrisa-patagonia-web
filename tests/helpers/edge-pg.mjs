// Arnés para probar las Edge Functions de pago (create-payment, process-payment, confirm-payment) en Node contra un
// PostgreSQL REAL temporal: el cliente tipo supabase-js se traduce a SQL (rol service_role, como las funciones reales), de modo que
// los triggers, índices y la función de tarifas de la migración del Lote 7 participan de verdad. Mercado Pago, Resend, Twilio
// y notify-reservation son respuestas guionadas: nada sale a la red.
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import pg from 'pg'

// PostgREST entrega fechas como texto AAAA-MM-DD, numeric como número y timestamptz como texto ISO: se replica aquí.
pg.types.setTypeParser(1082, v => v)
pg.types.setTypeParser(1700, v => Number(v))
pg.types.setTypeParser(1184, v => new Date(v).toISOString())

register('./bot-loader.mjs', import.meta.url)
// LOTE7B_FUNCIONES: carpeta con OTRA versión de supabase/functions (contrapruebas: demuestra que las pruebas detectan los defectos).
const BASE_FN = process.env.LOTE7B_FUNCIONES || path.resolve(import.meta.dirname, '../../supabase/functions')
const FN = n => path.resolve(BASE_FN, `${n}/index.ts`)

const RELACIONES = { core_units: { fk: 'unit_id', tabla: 'core_units' }, core_guests: { fk: 'guest_id', tabla: 'core_guests' } }

/** Cliente mínimo con la forma de supabase-js sobre una conexión pg. */
export function clientePg(pgHarness, falla = null) {
    return {
        from(tabla) {
            const q = { tabla, accion: 'select', cols: '*', filtros: [], payload: null, orden: null, limite: null, uno: false, retorna: false }
            const run = async () => {
                // inyección de fallos de la base (p. ej. «Supabase cae al actualizar la reserva»): falla(tabla, accion, payload) → error | undefined
                const fallo = falla?.(q.tabla, q.accion, q.payload)
                if (fallo) return { data: null, error: fallo }
                const vals = []
                const p = v => { vals.push(v); return '$' + vals.length }
                const where = q.filtros.map(([op, c, v]) => {
                    if (op === 'in') return `${c} = any(${p(v)})`
                    const o = { eq: '=', neq: '<>', gt: '>', lt: '<', gte: '>=', lte: '<=' }[op]
                    return `${c} ${o} ${p(v)}`
                })
                const W = where.length ? ' where ' + where.join(' and ') : ''
                let sql
                if (q.accion === 'insert') {
                    const k = Object.keys(q.payload)
                    sql = `insert into ${tabla} (${k.join(',')}) values (${k.map(c => p(q.payload[c])).join(',')}) returning *`
                } else if (q.accion === 'update') {
                    const k = Object.keys(q.payload)
                    sql = `update ${tabla} set ${k.map(c => `${c} = ${p(q.payload[c])}`).join(', ')}${W} returning *`
                } else {
                    // columnas con relaciones embebidas: "a, b, core_units ( code )"
                    const rel = [...String(q.cols).matchAll(/(core_units|core_guests)\s*\(([^)]*)\)/g)]
                    const planas = String(q.cols).replace(/(core_units|core_guests)\s*\([^)]*\)/g, '').split(',').map(s => s.trim()).filter(Boolean)
                    const sel = [...(planas.length ? planas : ['*']), ...rel.map(m => `(select to_jsonb(r) from (select ${m[2]} from ${RELACIONES[m[1]].tabla} x where x.id = ${tabla}.${RELACIONES[m[1]].fk}) r) as ${m[1]}`)]
                    sql = `select ${sel.join(', ')} from ${tabla}${W}${q.orden ? ` order by ${q.orden}` : ''}${q.limite ? ` limit ${q.limite}` : ''}`
                }
                const c = await pgHarness.conectar('service_role')
                try {
                    const r = await c.query(sql, vals)
                    const filas = r.rows.map(x => ({ ...x }))
                    if (q.uno) return { data: filas[0] ?? null, error: null }
                    // update/insert sin .select() no devuelven filas a la función (como supabase-js)
                    if ((q.accion === 'update' || q.accion === 'insert') && !q.retorna) return { data: null, error: null }
                    return { data: filas, error: null }
                } catch (e) {
                    return { data: null, error: { code: e.code, message: e.message } }
                } finally { await c.end().catch(() => {}) }
            }
            const b = {
                select(cols) { q.cols = cols ?? '*'; if (q.accion !== 'select') q.retorna = true; return b },
                insert(p) { q.accion = 'insert'; q.payload = p; return b },
                update(p) { q.accion = 'update'; q.payload = p; return b },
                order(c, o) { q.orden = `${c} ${o?.ascending === false ? 'desc' : 'asc'}`; return b },
                limit(n) { q.limite = n; return b },
                maybeSingle() { q.uno = true; return run() },
                single() { q.uno = true; return run() },
                then(res, rej) { return run().then(res, rej) },
            }
            for (const op of ['eq', 'neq', 'in', 'gt', 'lt', 'gte', 'lte']) b[op] = (c, v) => { q.filtros.push([op, c, v]); return b }
            return b
        },
        async rpc(nombre, args) {
            const k = Object.keys(args ?? {})
            const c = await pgHarness.conectar('service_role')
            try {
                const r = await c.query(`select ${nombre}(${k.map((x, i) => `${x} => $${i + 1}`).join(',')}) as r`, k.map(x => args[x]))
                return { data: r.rows[0].r, error: null }
            } catch (e) { return { data: null, error: { code: e.code, message: e.message } } }
            finally { await c.end().catch(() => {}) }
        },
    }
}

let cargas = 0
/**
 * Carga una Edge Function real. `mp` define cómo responde Mercado Pago: mp.crearPago(body, headers) / mp.consultarPago(id) / mp.crearPreferencia(body).
 */
export async function cargarFuncion(nombre, pgHarness, { env = {}, mp = {}, falla = null } = {}) {
    const e = {
        SUPABASE_URL: 'http://db.local', SUPABASE_SERVICE_ROLE_KEY: 'service-test', MP_ACCESS_TOKEN: 'TEST-NO-REAL',
        MP_WEBHOOK_URL: 'http://hook.local', MP_RETURN_URL: 'http://web.local', RESEND_API_KEY: 're_test', JOSE_ALERT_EMAIL: 'jose@test.invalid', ...env,
    }
    let handler
    globalThis.Deno = { env: { get: k => e[k] }, serve: h => { handler = h } }
    globalThis.__createClient = () => clientePg(pgHarness, falla)
    const real = globalThis.fetch
    const salidas = { mp: [], resend: [], twilio: [], notify: [], otros: [] }
    globalThis.fetch = async (url, init = {}) => {
        const u = String(url)
        const body = init.body ? (() => { try { return JSON.parse(init.body) } catch { return init.body } })() : null
        const j = (o, status = 200) => new Response(JSON.stringify(o), { status })
        if (u === 'https://api.mercadopago.com/v1/payments' && init.method === 'POST') { salidas.mp.push({ tipo: 'crear_pago', body, headers: init.headers }); return mp.crearPago ? mp.crearPago(body, init.headers) : j({ id: 111, status: 'approved', transaction_amount: body.transaction_amount }) }
        if (u.startsWith('https://api.mercadopago.com/v1/payments/search')) { salidas.mp.push({ tipo: 'buscar_pagos', url: u }); return mp.buscarPagos ? mp.buscarPagos(u) : j({ results: [] }) }
        if (u.startsWith('https://api.mercadopago.com/v1/payments/')) { const id = u.split('/').pop(); salidas.mp.push({ tipo: 'consultar_pago', id }); return mp.consultarPago(id) }
        if (u === 'https://api.mercadopago.com/checkout/preferences') { salidas.mp.push({ tipo: 'preferencia', body }); return mp.crearPreferencia ? mp.crearPreferencia(body) : j({ id: `pref-${salidas.mp.length}`, init_point: `https://mp.test/pay/${salidas.mp.length}` }, 201) }
        if (u.includes('api.resend.com')) { salidas.resend.push(body); return j({ id: 'em1' }) }
        if (u.includes('api.twilio.com')) { salidas.twilio.push(body); return j({}) }
        if (u.includes('/functions/v1/notify-reservation')) { salidas.notify.push(body); return j({}) }
        salidas.otros.push(u); return j({})
    }
    await import(pathToFileURL(FN(nombre)).href + `?c=${++cargas}`)
    const llamar = async (cuerpo, { metodo = 'POST', url = 'http://local/fn', headers = {} } = {}) => {
        const o = console.log, er = console.error, w = console.warn
        console.log = console.error = console.warn = () => {}
        try {
            const res = await handler(new Request(url, { method: metodo, headers: { 'content-type': 'application/json', ...headers }, body: metodo === 'GET' ? undefined : JSON.stringify(cuerpo) }))
            const texto = await res.text()
            let json = null; try { json = JSON.parse(texto) } catch { /* no JSON */ }
            await new Promise(r => setTimeout(r, 30)) // tareas «fire-and-forget» de la función
            return { status: res.status, json, texto }
        } finally { console.log = o; console.error = er; console.warn = w }
    }
    return { llamar, salidas, restaurar: () => { globalThis.fetch = real } }
}
