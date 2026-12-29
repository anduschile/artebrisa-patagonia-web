// Arnés para probar supabase/functions/whatsapp-bot/index.ts en Node (Deno no está instalado).
// Carga el index.ts REAL (Node 25 quita los tipos), con Deno.env/Deno.serve, fetch y el cliente
// de Supabase simulados. Nada sale a la red: Anthropic, Twilio y Resend son respuestas guionadas.
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

register('./bot-loader.mjs', import.meta.url)

const BOT_PATH = path.resolve(import.meta.dirname, '../../supabase/functions/whatsapp-bot/index.ts')

// ── Fecha ────────────────────────────────────────────────────────────────
export function ymdFromToday(offsetDays) {
    const d = new Date(Date.now() + offsetDays * 86400000)
    return d.toLocaleDateString('en-CA', { timeZone: 'America/Santiago' })
}

// ── Respuestas de Anthropic ──────────────────────────────────────────────
export const claudeOk = (text, { thinking = false } = {}) => ({
    status: 200,
    body: { content: [...(thinking ? [{ type: 'thinking', thinking: 'razonando…' }] : []), { type: 'text', text }] },
})
export const claudeErr = (status, text) => ({ status, text })

// AB-COM-007 (B007-01): para reservar, el huésped responde a la pregunta de confirmación del servidor. Deja hecho ese primer turno.
export async function pedirConfirmacion(bot, respuestaModelo) {
    bot.claude.queue.push(claudeOk(respuestaModelo))
    await bot.send('Quiero reservar')
    bot.sent.twilio.length = 0
}

// ── Base de datos simulada ───────────────────────────────────────────────
export function makeUnits() {
    const mk = (id, code, name, type, cap) => ({ id, code, name, unit_type: type, capacity_total: cap, base_price: 50000, property_id: 'p1', is_active: true })
    return [
        mk('u1', 'CAB1', 'Cabaña 1', 'cabana', 6),
        mk('u2', 'CAB2', 'Cabaña 2', 'cabana', 4),
        mk('u3', 'TINY1', 'Tiny House 1', 'tiny_house', 2),
    ]
}

// Lote 6.4C: las filas reales siempre tienen `id` (clave de la paginación estable); los fixtures de prueba lo reciben al insertarlos.
let idFixture = 0
class FilasConId extends Array {
    static get [Symbol.species]() { return Array }
    push(...items) { for (const i of items) if (i && typeof i === 'object' && i.id === undefined) i.id = `fx-${String(++idFixture).padStart(7, '0')}`; return super.push(...items) }
}

class FakeDb {
    constructor() {
        this.conversations = [{ id: 'conv1', phone: '+56911111111', status: 'bot', processing_lock_until: null }]
        this.messages = []
        this.units = makeUnits()
        this.reservations = new FilasConId()
        this.guests = new FilasConId()   // Lote 12B: tabla core_guests (evidencia de reservas por teléfono)
        this.rates = new FilasConId()
        this.seq = 0
        this.hooks = {}
        this.statusReads = 0
        this.fail = {}          // tabla → true: las lecturas de esa tabla devuelven error (simula caída de la base)
        this.unitPhotos = []    // Lote 6.2: tabla unit_photos (fotos de unidades)
        this.lockSeq = 0
        this.searchRpc = []     // llamadas a core_search_log_register (Lote 4): { name, args }
    }
    ts() { return new Date(Date.now() + (this.seq++)).toISOString() }
    table(t) {
        return { core_chat_conversations: this.conversations, core_chat_messages: this.messages, core_units: this.units, core_reservations: this.reservations, core_guests: this.guests, core_unit_daily_rates: this.rates, unit_photos: this.unitPhotos }[t] ?? []
    }
    exec(q) {
        const rows = this.table(q.table)
        const match = r => q.filters.every(([op, c, v]) => {
            const x = r[c]
            return op === 'eq' ? x === v : op === 'neq' ? x !== v : op === 'in' ? v.includes(x) : op === 'gt' ? x > v : op === 'lt' ? x < v : op === 'gte' ? x >= v : op === 'lte' ? x <= v : true
        })
        // Lote 6.2b: hooks de inyección de fallas (devuelven { error } para simular un error del proveedor / de la base)
        const inj = this.hooks.onQuery?.(q)
        if (inj) return inj
        if (q.action === 'insert') {
            // AB-COM-007 R5: como core_reservations_pkey en la base real, un id repetido no se inserta.
            if (q.table === 'core_reservations' && q.payload.id !== undefined && rows.some(r => r.id === q.payload.id)) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "core_reservations_pkey"' } }
            const row = { id: `${q.table}-${++this.seq}`, created_at: this.ts(), ...q.payload }
            rows.push(row)
            return { data: row, error: null }
        }
        if (q.action === 'select' && this.fail[q.table]) return { data: null, error: { message: 'error simulado de base de datos' } }
        const hit = rows.filter(match)
        if (q.action === 'update') {
            hit.forEach(r => Object.assign(r, q.payload))
            return { data: q.returning ? hit.map(r => ({ ...r })) : null, error: null }
        }
        if (q.action === 'delete') {
            for (const r of hit) rows.splice(rows.indexOf(r), 1)
            return { data: null, error: null }
        }
        if (q.table === 'core_chat_conversations' && q.cols && q.cols.includes('status')) {
            this.statusReads++
            this.hooks.onStatusRead?.(this.statusReads)
        }
        let out = hit.map(r => ({ ...r }))
        if (q.order) out.sort((a, b) => (a[q.order[0]] < b[q.order[0]] ? -1 : 1) * (q.order[1] ? 1 : -1))
        if (q.limit) out = out.slice(0, q.limit)
        if (q.range) out = out.slice(q.range[0], q.range[1] + 1)
        if (q.single) return { data: out[0] ?? null, error: null }
        // Lote 5: conteo exacto (Prefer: count=exact) y límite de filas del servidor simulable (db.maxRows) para probar lecturas recortadas.
        // Lote 6.4C: el total exacto es el de TODAS las filas que cumplen el filtro; la respuesta se recorta como PostgREST (max_rows).
        const total = q.range ? hit.length : out.length
        // (Lote 6.4C) db.maxRowsTables: tablas cuyas lecturas se recortan SIEMPRE (como PostgREST), aunque la consulta no pida conteo exacto.
        if (this.maxRows != null && (q.countExact || this.maxRowsTables?.includes(q.table)) && out.length > this.maxRows) out = out.slice(0, this.maxRows)
        return q.countExact ? { data: out, error: null, count: total } : { data: out, error: null }
    }
    client() {
        const db = this
        return {
            from(table) {
                const q = { table, action: 'select', filters: [], payload: null }
                // Lote 6.4C: abortSignal: si la señal se aborta antes de que responda la consulta, devuelve un error de aborto (como supabase-js).
                const run = () => {
                    const r = Promise.resolve().then(() => db.exec(q))
                    if (!q.signal) return r
                    db.aborts = db.aborts ?? []
                    return new Promise(resolve => {
                        const abort = () => { q.abortada = true; resolve({ data: null, error: { message: 'AbortError: The operation was aborted', name: 'AbortError' } }) }
                        if (q.signal.aborted) return abort()
                        q.signal.addEventListener('abort', abort, { once: true })
                        r.then(resolve, resolve)
                    })
                }
                const b = {
                    select(cols, opts) { q.cols = cols; q.countExact = opts?.count === 'exact'; if (q.action === 'update') q.returning = true; return b },
                    delete() { q.action = 'delete'; return b },
                    insert(p) { q.action = 'insert'; q.payload = p; return b },
                    update(p) { q.action = 'update'; q.payload = p; return b },
                    order(c, o) { q.order = [c, o?.ascending !== false]; return b },
                    limit(n) { q.limit = n; return b },
                    range(from, to) { q.range = [from, to]; return b },
                    abortSignal(sig) { q.signal = sig; return b },
                    maybeSingle() { q.single = true; return run() },
                    single() { q.single = true; return run() },
                    then(res, rej) { return run().then(res, rej) },
                }
                for (const op of ['eq', 'neq', 'in', 'gt', 'lt', 'gte', 'lte']) b[op] = (c, v) => { q.filters.push([op, c, v]); return b }
                return b
            },
            async rpc(name, args) {
                if (name === 'core_search_log_register') {
                    db.searchRpc.push({ name, args })
                    if (db.hooks.searchRpc) return db.hooks.searchRpc(args)
                    return { data: 'inserted', error: null }
                }
                if (name === 'acquire_chat_conversation_lock') {
                    if (db.hooks.rpcError) return { data: null, error: db.hooks.rpcError }
                    // Lote 6.2: hooks.lockResult() === false simula el lock ocupado por otra invocación; cada adquisición deja un valor único
                    if (db.hooks.lockResult && db.hooks.lockResult() === false) return { data: false, error: null }
                    db.conversations[0].processing_lock_until = `lock-${++db.lockSeq}`
                    db.hooks.onLock?.()
                    return { data: true, error: null }
                }
                if (name === 'find_or_create_guest') return { data: 'guest-1', error: null }
                return { data: null, error: null }
            },
        }
    }
}

// ── Carga del bot ────────────────────────────────────────────────────────
let loadCount = 0

export async function loadBot(envOverrides = {}) {
    const db = new FakeDb()
    const claude = { queue: [], calls: [] }
    const sent = { twilio: [], resend: [], other: [] }
    const ctl = { twilioStatus: 201, twilioBody: '{}' } // estado HTTP con que responde el Twilio simulado

    const env = {
        SKIP_TWILIO_SIGNATURE: 'true',
        SUPABASE_URL: 'http://db.local', SUPABASE_SERVICE_ROLE_KEY: 'service-test',
        ANTHROPIC_API_KEY: 'sk-ant-TEST-NO-REAL',
        TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'twtoken', TWILIO_WHATSAPP_FROM: 'whatsapp:+10000000000',
        RESEND_API_KEY: 're_test', JOSE_ALERT_EMAIL: 'jose@test.invalid', JOSE_ALERT_PHONE: '+56900000000',
        KARINA_WHATSAPP_PHONE: '+56922222222',
        ...envOverrides,
    }
    let handler
    globalThis.Deno = { env: { get: k => env[k] }, serve: h => { handler = h } }
    globalThis.__createClient = () => db.client()

    const realFetch = globalThis.fetch
    globalThis.fetch = async (url, init = {}) => {
        const u = String(url)
        if (u.startsWith('https://api.anthropic.com')) {
            const body = JSON.parse(init.body)
            claude.calls.push({ body, headers: init.headers, signal: init.signal })
            const next = claude.queue.shift()
            const r = typeof next === 'function' ? await next(body) : next
            if (!r) throw new Error('Sin respuesta guionada para la llamada a Claude #' + claude.calls.length)
            if (r.throw) throw r.throw
            return new Response(r.body ? JSON.stringify(r.body) : (r.text ?? ''), { status: r.status })
        }
        if (u.includes('api.twilio.com')) {
            if (ctl.twilioThrow) throw ctl.twilioThrow
            sent.twilio.push({ url: u, params: new URLSearchParams(init.body) })
            ctl.onTwilio?.(sent.twilio.length) // Lote 6.2b: permite simular pérdida de lock / cambio de estado en un punto exacto
            return new Response(ctl.twilioBody, { status: ctl.twilioStatus })
        }
        if (u.includes('api.resend.com')) { if (ctl.resendThrow) throw ctl.resendThrow; sent.resend.push(JSON.parse(init.body)); return new Response('{}', { status: 200 }) }
        sent.other.push(u)
        ctl.onOther?.(u)
        if (u.includes('/functions/v1/create-payment')) return new Response(JSON.stringify({ url: 'https://pago.test/abc', token: 'tok-1', buy_order: 'bo-1' }), { status: 200 })
        return new Response('{}', { status: 200 })
    }

    await import(pathToFileURL(BOT_PATH).href + `?load=${++loadCount}`)

    const logs = []
    const origLog = console.log, origErr = console.error, origWarn = console.warn
    const cap = (...a) => logs.push(a.map(String).join(' '))

    async function send(body, { from = 'whatsapp:+56911111111', sid = `SM${Math.random().toString(36).slice(2)}`, headers = {} } = {}) {
        console.log = cap; console.error = cap; console.warn = cap
        try {
            const form = new URLSearchParams({ Body: body, From: from, MessageSid: sid, ProfileName: 'Huésped Prueba' })
            const res = await handler(new Request('http://local/functions/v1/whatsapp-bot', { method: 'POST', body: form.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } }))
            return { res, xml: await res.text() }
        } finally { console.log = origLog; console.error = origErr; console.warn = origWarn }
    }

    // Mensajes de WhatsApp enviados al huésped (Body sin ContentSid, hacia el From del huésped)
    const guestMessages = () => sent.twilio.filter(t => t.params.get('To') === 'whatsapp:+56911111111' && t.params.get('Body')).map(t => t.params.get('Body'))
    const karinaNotices = () => sent.twilio.filter(t => t.params.get('To') === 'whatsapp:+56922222222')
    const joseAlerts = () => sent.resend.filter(r => r.to?.[0] === 'jose@test.invalid')
    const restore = () => { globalThis.fetch = realFetch }
    return { db, ctl, claude, sent, logs, send, guestMessages, karinaNotices, joseAlerts, restore, conv: () => db.conversations[0] }
}
