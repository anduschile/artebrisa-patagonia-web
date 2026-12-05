// Aislamiento de red para las pruebas E2E. Garantías:
//  - Supabase (lectura REST) se responde SIEMPRE con datos de prueba; nunca llega a la base real.
//  - Cualquier escritura REST (POST/PATCH/PUT/DELETE), Edge Function (/functions/v1: pagos, bot,
//    reservas), Mercado Pago y GA4/Google Ads se ABORTA y se registra.
//  - Cualquier otro dominio externo se aborta (las pruebas no dependen de terceros).
// Así las pruebas pueden correr incluso contra producción sin crear huéspedes, reservas, mensajes,
// pagos ni eventos de analítica.
import { UNITS } from './fixtures.js'

const ANALYTICS = /(googletagmanager|google-analytics|analytics\.google|doubleclick|googleadservices|google\.com\/(ccm|pagead)|g\.doubleclick)/i
const PAYMENTS = /(mercadopago|mercadolibre|mlstatic)/i
const CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET,OPTIONS',
}

function json(route, body, status = 200) {
    return route.fulfill({ status, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) })
}

/**
 * Emula lo esencial de PostgREST sobre filas de prueba: filtros eq/neq/in/lt/lte/gt/gte, order, limit/offset,
 * conteo exacto (Prefer: count=exact → Content-Range) y un LÍMITE DE FILAS del servidor (max_rows) que recorta
 * la respuesta sin avisar, como Supabase. Sin esto, cargar un array completo no reproduciría el truncamiento.
 */
function consultar(rows, params, { maxRows = 1000 } = {}) {
    const RESERVADOS = new Set(['select', 'order', 'limit', 'offset'])
    const valor = raw => raw.replace(/^"(.*)"$/, '$1')
    let out = rows.filter(row => {
        for (const [col, raw] of params.entries()) {
            if (RESERVADOS.has(col) || !(col in row)) continue
            const punto = raw.indexOf('.')
            const op = raw.slice(0, punto), arg = raw.slice(punto + 1)
            const x = row[col]
            if (op === 'eq' && String(x) !== arg) return false
            if (op === 'neq' && String(x) === arg) return false
            if (op === 'lt' && !(x < arg)) return false
            if (op === 'lte' && !(x <= arg)) return false
            if (op === 'gt' && !(x > arg)) return false
            if (op === 'gte' && !(x >= arg)) return false
            if (op === 'in' && !arg.replace(/^\(|\)$/g, '').split(',').map(valor).includes(String(x))) return false
        }
        return true
    })
    const total = out.length
    const orden = params.get('order')
    if (orden) {
        const [col, dir] = orden.split('.')
        out = [...out].sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (dir === 'desc' ? -1 : 1))
    }
    const offset = Number(params.get('offset') || 0)
    const limite = Math.min(params.has('limit') ? Number(params.get('limit')) : Infinity, maxRows)
    const filas = out.slice(offset, offset + limite)
    return { filas, total, offset }
}

/** Rutas de API/backend del propio origen: bloqueadas incluso con GET. */
const RUTA_API = /^\/(api|functions|auth|storage|rest|graphql|trpc|_next|admin)(\/|$)/i
/** Extensiones de recursos estáticos del frontend que las pruebas necesitan. */
const ESTATICO = /\.(js|mjs|css|map|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf|webmanifest|txt|xml)$/i

/** Ruta pública del frontend: página (SPA, sin extensión), index.html o recurso estático permitido; nunca API. */
export function rutaPublica(pathname) {
    if (RUTA_API.test(pathname)) return false
    const ultimo = pathname.split('/').pop()
    if (!ultimo.includes('.')) return true          // rutas de la SPA: /, /cabanas, /unidad/x, /en/trek
    return ESTATICO.test(ultimo) || ultimo === 'index.html'
}

/**
 * Decide qué hacer con una petición del navegador. Función pura (probada en tests/e2e-network.test.mjs).
 * Regla de oro: el MÉTODO se evalúa antes que el destino, así que ni siquiera el propio origen del
 * sitio puede recibir una escritura. Solo se permite:
 *  - GET/HEAD al mismo origen solo de rutas públicas y recursos estáticos (nunca /api/ ni backend; solo /api/fx se simula, sin llegar al servidor);
 *  - lecturas REST de Supabase, que se responden con datos ficticios (nunca llegan a la red).
 * @returns {{ accion: 'continuar'|'api-simulada'|'analitica'|'escritura'|'externo'|'supabase-lectura'|'supabase-opciones'|'telemetria-simulada' }}
 */
export function clasificar({ url: rawUrl, method, origin }) {
    const url = new URL(rawUrl)
    if (url.protocol === 'data:' || url.protocol === 'blob:') return { accion: 'continuar' }

    const lectura = method === 'GET' || method === 'HEAD'

    // ÚNICA excepción a las Edge Functions (Lote 4): la telemetría de búsquedas `log-search`, que NUNCA sale del navegador:
    // se intercepta, se guarda su cuerpo para comprobarlo y se responde localmente. Solo POST/OPTIONS, solo esa ruta exacta y solo
    // en un host de Supabase; cualquier otra función sigue bloqueada.
    if (url.pathname === '/functions/v1/log-search' && /\.supabase\.co$/.test(url.hostname) && (method === 'POST' || method === 'OPTIONS')) {
        return { accion: 'telemetria-simulada' }
    }

    // Edge Functions, autenticación y almacenamiento: nunca, con cualquier método y en cualquier host.
    if (/^\/(functions|auth|storage)\/v1\//.test(url.pathname)) return { accion: 'escritura' }

    if (url.origin === origin) {
        // Mismo origen: solo GET/HEAD de rutas públicas y estáticos; cualquier otro método o ruta de API se bloquea.
        if (!lectura) return { accion: 'escritura' }
        // Única API del propio sitio que la app consulta al cargar (USD referencial): nunca llega al servidor.
        if (url.pathname === '/api/fx') return { accion: 'api-simulada' }
        return rutaPublica(url.pathname) ? { accion: 'continuar' } : { accion: 'escritura' }
    }

    // Dominios ajenos de analítica y pagos (el archivo propio loadMercadoPago-*.js es solo una lectura local).
    if (ANALYTICS.test(rawUrl)) return { accion: 'analitica' }
    if (PAYMENTS.test(rawUrl)) return { accion: 'escritura' }

    if (url.pathname.startsWith('/rest/v1/')) {
        if (method === 'OPTIONS') return { accion: 'supabase-opciones' }
        if (!lectura) return { accion: 'escritura' }
        return { accion: 'supabase-lectura' }
    }
    return { accion: 'externo' }
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} baseURL
 * @param {{ reservations?: any[], ratesFail?: boolean }} [opts]
 */
export async function installNetworkGuard(page, baseURL, opts = {}) {
    const state = {
        reservations: opts.reservations ?? [],
        /** Unidades que devuelve core_units (reasignable dentro de la prueba antes de navegar). */
        units: opts.units ?? UNITS,
        /** Límite de filas del servidor simulado (Supabase: 1.000 por defecto). */
        maxRows: opts.maxRows ?? 1000,
        /** Si es true, las lecturas de core_reservations responden 500 (error técnico). */
        failReservations: false,
        /** Tarifas diarias ficticias (core_unit_daily_rates). Vacío = sin tarifas especiales → tarifa base. */
        rates: opts.rates ?? [],
        /** Si es true, las lecturas de core_unit_daily_rates responden 500 (error técnico de tarifas). */
        failRates: false,
        /** Tipo de cambio ficticio que responde /api/fx (null = servicio no disponible, 503). Nunca llega al servidor real. */
        fx: null,
        /** Eventos de telemetría de búsquedas (log-search) interceptados: cuerpo JSON ya parseado. Nunca llegan a la función real. */
        telemetry: [],
        /** Si es true, log-search responde 500 (el sitio debe seguir funcionando). */
        failTelemetry: false,
        /** Milisegundos de retraso de la respuesta de log-search (para probar que no bloquea al buscador). */
        telemetryDelayMs: 0,
        /** Lecturas REST atendidas (tabla + parámetros), para comprobar filtros. */
        restReads: [],
        /** Peticiones peligrosas que se bloquearon: escrituras, funciones, pagos. */
        writes: [],
        /** Eventos de analítica bloqueados (informativo). */
        analytics: [],
        /** Rutas /api/ del propio sitio respondidas con datos ficticios (informativo). */
        simulatedApi: [],
        /** Dominios externos bloqueados (informativo). */
        external: [],
    }
    const origin = new URL(baseURL).origin

    await page.route('**/*', route => {
        const req = route.request()
        const url = new URL(req.url())
        const method = req.method()
        const decision = clasificar({ url: req.url(), method, origin })

        switch (decision.accion) {
            case 'continuar':
                return route.continue()
            case 'analitica':
                state.analytics.push(`${method} ${url.hostname}${url.pathname}`)
                return route.abort('blockedbyclient')
            case 'escritura':
                state.writes.push(`${method} ${url.hostname}${url.pathname}`)
                return route.abort('blockedbyclient')
            case 'externo':
                state.external.push(`${method} ${url.hostname}`)
                return route.abort('blockedbyclient')
            case 'api-simulada':
                // Respuesta ficticia 503 (como si no hubiera proveedor): el sitio muestra solo CLP. No toca el servidor.
                state.simulatedApi.push(`${method} ${url.pathname}`)
                if (state.fx && url.pathname === '/api/fx') return json(route, state.fx, 200)
                return json(route, { error: 'fx_unavailable' }, 503)
            case 'telemetria-simulada': {
                const cors = { ...CORS, 'access-control-allow-methods': 'POST,OPTIONS' }
                if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
                let cuerpo = null
                try { cuerpo = JSON.parse(req.postData() || 'null') } catch { cuerpo = { malformado: true } }
                state.telemetry.push({ cuerpo, cabeceras: { 'content-type': req.headers()['content-type'] } })
                const responder = () => state.failTelemetry
                    ? route.fulfill({ status: 500, contentType: 'application/json', headers: cors, body: '{"ok":false}' })
                    : route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: '{"ok":true,"status":"inserted"}' })
                return state.telemetryDelayMs ? new Promise(r => setTimeout(r, state.telemetryDelayMs)).then(responder) : responder()
            }
            case 'supabase-opciones':
                return route.fulfill({ status: 204, headers: CORS })
            case 'supabase-lectura': {
                const table = url.pathname.replace('/rest/v1/', '')
                state.restReads.push({ table, query: url.search })
                if (table === 'core_reservations' && state.failReservations) {
                    return json(route, { message: 'error simulado' }, 500)
                }
                if (table === 'core_unit_daily_rates' && state.failRates) {
                    return json(route, { message: 'error simulado' }, 500)
                }
                const fuente = table === 'core_units' ? state.units : table === 'core_reservations' ? state.reservations : table === 'core_unit_daily_rates' ? state.rates : [] // otras tablas: sin filas
                const { filas, total, offset } = consultar(fuente, url.searchParams, { maxRows: state.maxRows })
                const wantsObject = (req.headers()['accept'] || '').includes('vnd.pgrst.object')
                if (wantsObject) {
                    return filas.length
                        ? json(route, filas[0])
                        : json(route, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'The result contains 0 rows', hint: null }, 406)
                }
                const contar = (req.headers()['prefer'] || '').includes('count=exact')
                const extra = contar ? { 'content-range': filas.length ? `${offset}-${offset + filas.length - 1}/${total}` : `*/${total}` } : {}
                return route.fulfill({ status: 200, contentType: 'application/json', headers: { ...CORS, ...extra, 'access-control-expose-headers': 'content-range' }, body: JSON.stringify(filas) })
            }
        }
    })

    return state
}
