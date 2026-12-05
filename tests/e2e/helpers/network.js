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
        /** Dominios externos bloqueados (informativo). */
        external: [],
    }
    const origin = new URL(baseURL).origin

    await page.route('**/*', route => {
        const req = route.request()
        const url = new URL(req.url())
        const method = req.method()

        if (url.protocol === 'data:' || url.protocol === 'blob:') return route.continue()
        if (url.origin === origin || url.hostname === '127.0.0.1' || url.hostname === 'localhost') return route.continue()

        if (ANALYTICS.test(req.url())) {
            state.analytics.push(`${method} ${url.hostname}${url.pathname}`)
            return route.abort('blockedbyclient')
        }
        if (PAYMENTS.test(req.url())) {
            state.writes.push(`${method} ${url.hostname}${url.pathname}`)
            return route.abort('blockedbyclient')
        }

        if (url.pathname.startsWith('/functions/v1/') || url.pathname.startsWith('/auth/v1/') || url.pathname.startsWith('/storage/v1/')) {
            state.writes.push(`${method} ${url.pathname}`)
            return route.abort('blockedbyclient')
        }

        if (url.pathname.startsWith('/rest/v1/')) {
            if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS })
            if (method !== 'GET' && method !== 'HEAD') {
                state.writes.push(`${method} ${url.pathname}`)
                return route.abort('blockedbyclient')
            }
            const table = url.pathname.replace('/rest/v1/', '')
            let rows = []
            if (table === 'core_units') rows = filterRows(UNITS, url.searchParams)
            else if (table === 'core_reservations') {
                rows = filterRows(state.reservations, url.searchParams)
            } // core_unit_daily_rates y demás: sin filas → tarifa base
            const wantsObject = (req.headers()['accept'] || '').includes('vnd.pgrst.object')
            if (wantsObject) {
                return rows.length
                    ? json(route, rows[0])
                    : json(route, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'The result contains 0 rows', hint: null }, 406)
            }
            return json(route, rows)
        }

        state.external.push(`${method} ${url.hostname}`)
        return route.abort('blockedbyclient')
    })

    return state
}
