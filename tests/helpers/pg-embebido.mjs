// PostgreSQL REAL, local y temporal (paquete embedded-postgres) para probar migraciones y funciones SQL con datos
// ficticios, incluida la concurrencia con varias conexiones simultáneas. Nunca se conecta a Supabase.
import EmbeddedPostgres from 'embedded-postgres'
import pg from 'pg'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const puertoLibre = () => new Promise((res, rej) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) })
    s.on('error', rej)
})

/** Roles y privilegios por defecto equivalentes a los de Supabase (anon / authenticated / service_role). */
const PREPARACION = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`

export const rutaMigracion = nombre => fileURLToPath(new URL(`../../supabase/migrations/${nombre}`, import.meta.url))

/**
 * Inicia el servidor, crea la base 'app', prepara los roles y aplica las migraciones indicadas.
 * @returns {{ conectar: (role?: string) => Promise<pg.Client>, consulta: Function, pool: Function, detener: () => Promise<void> }}
 */
export async function iniciarPostgres({ migraciones = [] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'pg-lote4-'))
    const port = await puertoLibre()
    const server = new EmbeddedPostgres({ databaseDir: join(dir, 'data'), user: 'postgres', password: 'pw', port, persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {} })
    await server.initialise()
    await server.start()
    const base = { host: '127.0.0.1', port, user: 'postgres', password: 'pw' }
    const admin = new pg.Client({ ...base, database: 'postgres' })
    await admin.connect()
    await admin.query("create database app encoding 'UTF8' template template0")
    await admin.end()

    const clientes = []
    async function conectar(role) {
        const c = new pg.Client({ ...base, database: 'app' })
        await c.connect()
        if (role) await c.query(`set role ${role}`)
        clientes.push(c)
        return c
    }
    let root
    try {
        root = await conectar()
        await root.query(PREPARACION)
        for (const m of migraciones) await root.query(readFileSync(rutaMigracion(m), 'utf8'))
    } catch (e) {
        // Si algo falla al preparar, el servidor NO debe quedar vivo (mantendría el proceso de pruebas colgado).
        for (const c of clientes) await c.end().catch(() => {})
        await server.stop().catch(() => {})
        throw e
    }

    /** Ejecuta con una conexión nueva (opcionalmente con rol) y la cierra. Devuelve { ok, rows } o { ok:false, error }. */
    async function consulta(texto, params = [], { role } = {}) {
        const c = new pg.Client({ ...base, database: 'app' })
        await c.connect()
        try {
            if (role) await c.query(`set role ${role}`)
            const r = await c.query(texto, params)
            return { ok: true, rows: r.rows, rowCount: r.rowCount }
        } catch (error) {
            return { ok: false, error: error.message, code: error.code }
        } finally { await c.end().catch(() => {}) }
    }
    /** Lanza `n` consultas en paralelo, cada una con SU PROPIA conexión (concurrencia real en el servidor). */
    async function enParalelo(n, fn) {
        const cs = await Promise.all(Array.from({ length: n }, () => conectar('service_role')))
        try { return await Promise.all(cs.map((c, i) => fn(c, i))) }
        finally {
            await Promise.all(cs.map(c => c.end().catch(() => {})))
            for (const c of cs) clientes.splice(clientes.indexOf(c), 1)
        }
    }
    async function detener() {
        for (const c of clientes) await c.end().catch(() => {})
        await server.stop().catch(() => {})
        try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows puede retener archivos un instante */ }
    }
    return { conectar, consulta, enParalelo, detener, root }
}
