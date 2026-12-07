// Pruebas E2E del sitio público (Lote 1). Dos modos:
//  - Sin BASE_URL: compila el sitio con variables ficticias y lo sirve en local (vite preview).
//  - Con BASE_URL: apunta a un sitio ya desplegado (post-despliegue, nocturna, manual).
// En ambos modos tests/e2e/helpers/network.js intercepta TODA la red del navegador: Supabase se
// responde con datos de prueba, y escrituras, Edge Functions, pagos y GA4 se bloquean.
import { defineConfig, devices } from '@playwright/test'

const REMOTE = process.env.BASE_URL
// Expectativa explícita del despliegue; nunca inferirla de la UI (ocultaría regresiones).
const REMOTE_ALT = process.env.E2E_ALTERNATIVAS || 'false'
if (REMOTE && !['true', 'false'].includes(REMOTE_ALT)) throw new Error('E2E_ALTERNATIVAS debe ser true o false')
const REMOTE_OFF = !!REMOTE && REMOTE_ALT === 'false'
const PORT = Number(process.env.E2E_PORT || 4173)
const PORT_ENVIO = Number(process.env.E2E_PORT_ENVIO || 4174)
const PORT_GA = Number(process.env.E2E_PORT_GA || 4175)
const PORT_OFF = Number(process.env.E2E_PORT_OFF || 4176)
const baseURL = REMOTE || `http://127.0.0.1:${PORT}`
const ENVIO = /(envio-unico|telemetria-busquedas)\.spec\.js/
const INTERRUPTOR = /alternativas-interruptor\.spec\.js/ // build aparte con VITE_ALTERNATIVAS=false
const MEDICION = /alternativas-medicion\.spec\.js/ // build aparte con un ID de GA4 ficticio: se observa window.dataLayer (la red sigue aislada)

export default defineConfig({
    testDir: './tests/e2e',
    outputDir: 'test-results',
    timeout: 45_000,
    expect: { timeout: 10_000 },
    fullyParallel: true,
    forbidOnly: !!process.env.CI,
    retries: process.env.CI ? 1 : 0,
    workers: process.env.CI ? 2 : undefined,
    reporter: process.env.CI
        ? [['list'], ['html', { open: 'never' }], ['json', { outputFile: 'test-results/resultado.json' }]]
        : [['list']],
    use: {
        baseURL,
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
        locale: 'es-CL',
        timezoneId: 'America/Santiago',
        serviceWorkers: 'block',
    },
    projects: [
        { name: 'escritorio', testIgnore: [ENVIO, MEDICION, ...(REMOTE_OFF ? [] : [INTERRUPTOR])], ...(REMOTE_OFF ? { grepInvert: /@alternativas-on/ } : {}), use: { ...devices['Desktop Chrome'] } },
        { name: 'movil', testIgnore: [ENVIO, MEDICION, ...(REMOTE_OFF ? [] : [INTERRUPTOR])], ...(REMOTE_OFF ? { grepInvert: /@alternativas-on/ } : {}), use: { ...devices['Pixel 7'] } },
        // Solo local/CI (no contra un sitio desplegado): compilación sin la guardia de solo lectura para poder
        // probar el envío en curso; la red sigue aislada y las llamadas del envío se retienen.
        ...(REMOTE ? [] : [{ name: 'medicion-ga', testMatch: MEDICION, use: { ...devices['Desktop Chrome'], baseURL: `http://127.0.0.1:${PORT_GA}` } }]),
        ...(REMOTE ? [] : [{ name: 'interruptor-alternativas', testMatch: INTERRUPTOR, use: { ...devices['Desktop Chrome'], baseURL: `http://127.0.0.1:${PORT_OFF}` } }]),
        ...(REMOTE ? [] : [{ name: 'envio-aislado', testMatch: ENVIO, use: { ...devices['Desktop Chrome'], baseURL: `http://127.0.0.1:${PORT_ENVIO}` } }]),
    ],
    webServer: REMOTE ? undefined : [{
        // Variables ficticias: el build nunca conoce credenciales reales ni IDs de analítica.
        command: `npm run build && npx vite preview --host 127.0.0.1 --port ${PORT} --strictPort`,
        url: baseURL,
        reuseExistingServer: !process.env.CI && !process.env.E2E_NO_REUSE,
        timeout: 180_000,
        env: {
            VITE_SUPABASE_URL: 'https://e2e-sin-backend.supabase.co',
            VITE_SUPABASE_ANON_KEY: 'e2e-anon-key-ficticia',
            VITE_READ_ONLY: 'true',
            VITE_ALTERNATIVAS: 'true',
            VITE_GA4_ID: '',
            VITE_GADS_ID: '',
            VITE_MP_PUBLIC_KEY: '',
        },
    }, {
        command: `npx vite build --outDir dist-envio && npx vite preview --outDir dist-envio --host 127.0.0.1 --port ${PORT_ENVIO} --strictPort`,
        url: `http://127.0.0.1:${PORT_ENVIO}`,
        reuseExistingServer: !process.env.CI && !process.env.E2E_NO_REUSE,
        timeout: 180_000,
        env: {
            VITE_SUPABASE_URL: 'https://e2e-sin-backend.supabase.co',
            VITE_SUPABASE_ANON_KEY: 'e2e-anon-key-ficticia',
            VITE_SEARCH_LOG: 'true', // telemetría de búsquedas ACTIVA solo aquí; la red la intercepta (nunca llega a log-search real)
            VITE_GA4_ID: '',
            VITE_GADS_ID: '',
            VITE_MP_PUBLIC_KEY: '',
        },
    }, {
        // Medición de alternativas (Lote 5): GA4 con un ID ficticio para poder leer window.dataLayer; el script de Google está bloqueado por la red aislada.
        command: `npx vite build --outDir dist-ga && npx vite preview --outDir dist-ga --host 127.0.0.1 --port ${PORT_GA} --strictPort`,
        url: `http://127.0.0.1:${PORT_GA}`,
        reuseExistingServer: !process.env.CI && !process.env.E2E_NO_REUSE,
        timeout: 180_000,
        env: {
            VITE_SUPABASE_URL: 'https://e2e-sin-backend.supabase.co',
            VITE_SUPABASE_ANON_KEY: 'e2e-anon-key-ficticia',
            VITE_READ_ONLY: 'true',
            VITE_ALTERNATIVAS: 'true',
            VITE_GA4_ID: 'G-E2EFICTICIO',
            VITE_GADS_ID: '',
            VITE_MP_PUBLIC_KEY: '',
        },
    }, {
        // Interruptor de emergencia del Lote 5: compilación con VITE_ALTERNATIVAS=false (el sitio debe comportarse como antes del lote).
        command: `npx vite build --outDir dist-off && npx vite preview --outDir dist-off --host 127.0.0.1 --port ${PORT_OFF} --strictPort`,
        url: `http://127.0.0.1:${PORT_OFF}`,
        reuseExistingServer: !process.env.CI && !process.env.E2E_NO_REUSE,
        timeout: 180_000,
        env: {
            VITE_SUPABASE_URL: 'https://e2e-sin-backend.supabase.co',
            VITE_SUPABASE_ANON_KEY: 'e2e-anon-key-ficticia',
            VITE_READ_ONLY: 'true',
            VITE_ALTERNATIVAS: 'false',
            VITE_GA4_ID: '',
            VITE_GADS_ID: '',
            VITE_MP_PUBLIC_KEY: '',
        },
    }],
})
