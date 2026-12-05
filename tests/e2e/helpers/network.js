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

/** Aplica los filtros `col=eq.valor` de PostgREST sobre filas de prueba. */
function filterRows(rows, params) {
    return rows.filter(row => {
        for (const [col, raw] of params.entries()) {
            if (!raw.startsWith('eq.')) continue
            const want = raw.slice(3)
            if (col in row && String(row[col]) !== want) return false
        }
        return true
    })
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
 * @returns {{ accion: 'continuar'|'api-simulada'|'analitica'|'escritura'|'externo'|'supabase-lectura'|'supabase-opciones' }}
 */
export function clasificar({ url: rawUrl, method, origin }) {
    const url = new URL(rawUrl)
    if (url.protocol === 'data:' || url.protocol === 'blob:') return { accion: 'continuar' }

    const lectura = method === 'GET' || method === 'HEAD'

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
                return json(route, { error: 'fx_unavailable' }, 503)
            case 'supabase-opciones':
                return route.fulfill({ status: 204, headers: CORS })
            case 'supabase-lectura': {
                const table = url.pathname.replace('/rest/v1/', '')
                let rows = []
                if (table === 'core_units') rows = filterRows(UNITS, url.searchParams)
                else if (table === 'core_reservations') rows = filterRows(state.reservations, url.searchParams)
                // core_unit_daily_rates y demás: sin filas → tarifa base
                const wantsObject = (req.headers()['accept'] || '').includes('vnd.pgrst.object')
                if (wantsObject) {
                    return rows.length
                        ? json(route, rows[0])
                        : json(route, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'The result contains 0 rows', hint: null }, 406)
                }
                return json(route, rows)
            }
        }
    })

    return state
}
