// Comprueba que la suite E2E DETECTA el incidente del 10 nov – 3 dic (corregido en el PR #7):
// Layout.jsx › DeferredChat se renderizaba a sí mismo en vez de ChatWidget.
// Sustituye Layout.jsx por la versión previa al arreglo (commit fdd5802^), ejecuta la suite SOLO
// contra un servidor local aislado (build propio en un puerto reservado, sin BASE_URL heredado) y
// restaura el archivo SIEMPRE (try/finally). Analiza el informe JSON de Playwright y distingue:
//   0  DETECTADA        fallan pruebas con la firma de la recursión (Maximum call stack…) y la del chat
//   1  NO DETECTADA     la suite pasó con el defecto presente
//   2  INFRAESTRUCTURA  no hubo informe, error de arranque/compilación/puerto, o errores globales
//   3  INCOMPLETA       Playwright no ejecutó todas las pruebas (interrumpida, omitidas, faltantes)
//   4  FALLO DISTINTO   hubo fallos, pero ninguno con la firma de la recursión
// Uso:  node scripts/e2e-regresion-recursion.mjs [--control]
//   --control  además ejecuta la suite con la versión corregida y exige que pase al 100 %.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'

const FIX = 'fdd5802'
const LAYOUT = 'src/components/Layout.jsx'
const PORT = 4180
const SALIDA = 'test-results/regresion'
const INFORME = `${SALIDA}/resultado.json`
const MIN_PRUEBAS = 18 // pruebas por proyecto (escritorio); menos que esto = ejecución incompleta
const FIRMA_RECURSION = /Maximum call stack size exceeded|Too many re-renders|Maximum update depth/i

const puertoLibre = () => new Promise(resolve => {
    const s = net.createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true)))
    s.listen(PORT, '127.0.0.1')
})

function recorrer(suites, fn, ruta = []) {
    for (const s of suites ?? []) {
        for (const spec of s.specs ?? []) for (const t of spec.tests ?? []) fn(spec, t, [...ruta, s.title])
        recorrer(s.suites, fn, [...ruta, s.title])
    }
}

/** Clasifica un informe JSON de Playwright. Exportado para pruebas. */
export function analizar(informe, { exigirRecursion }) {
    if (!informe || typeof informe !== 'object') return { codigo: 2, motivo: 'informe ausente o ilegible' }
    if (informe.errors?.length) return { codigo: 2, motivo: `errores globales: ${informe.errors.map(e => e.message).join(' | ').slice(0, 300)}` }

    const pruebas = []
    recorrer(informe.suites, (spec, t) => {
        const res = t.results ?? []
        const ultimo = res[res.length - 1]
        pruebas.push({ titulo: spec.title, estado: t.status, resultado: ultimo?.status, errores: res.flatMap(r => (r.errors ?? []).map(e => e.message || '')) })
    })
    if (pruebas.length === 0) return { codigo: 2, motivo: 'el informe no contiene pruebas (¿falló el arranque?)' }
    if (informe.stats?.interrupted || pruebas.some(p => p.resultado === 'interrupted')) return { codigo: 3, motivo: 'ejecución interrumpida' }
    const sinEjecutar = pruebas.filter(p => p.estado === 'skipped' || !p.resultado)
    if (pruebas.length < MIN_PRUEBAS || sinEjecutar.length) return { codigo: 3, motivo: `incompleta: ${pruebas.length} pruebas, ${sinEjecutar.length} sin ejecutar` }

    const fallidas = pruebas.filter(p => p.estado === 'unexpected' || p.estado === 'flaky' || ['failed', 'timedOut'].includes(p.resultado))
    if (!fallidas.length) return exigirRecursion
        ? { codigo: 1, motivo: 'todas las pruebas pasaron con el defecto presente', total: pruebas.length }
        : { codigo: 0, motivo: 'todas las pruebas pasaron', total: pruebas.length }

    if (!exigirRecursion) return { codigo: 4, motivo: `${fallidas.length} fallos con la versión corregida`, total: pruebas.length, fallidas: fallidas.map(f => f.titulo) }
    const conFirma = fallidas.filter(p => p.errores.some(m => FIRMA_RECURSION.test(m)))
    const chatAusente = fallidas.filter(p => /chat|burbuja/i.test(p.titulo))
    if (!conFirma.length) return { codigo: 4, motivo: 'hay fallos pero ninguno con la firma de la recursión', total: pruebas.length, fallidas: fallidas.map(f => f.titulo) }
    if (!chatAusente.length) return { codigo: 4, motivo: 'la firma aparece pero ninguna prueba del chat falló', total: pruebas.length, fallidas: fallidas.map(f => f.titulo) }
    return { codigo: 0, motivo: `${fallidas.length}/${pruebas.length} pruebas fallan; ${conFirma.length} con la firma de la recursión; ${chatAusente.length} del chat`, total: pruebas.length }
}

function ejecutarSuite() {
    mkdirSync(SALIDA, { recursive: true })
    rmSync(INFORME, { force: true })
    // Entorno aislado: sin BASE_URL heredado, puerto propio y sin reutilizar servidores ya levantados.
    const env = { ...process.env, E2E_PORT: String(PORT), E2E_NO_REUSE: '1', PLAYWRIGHT_JSON_OUTPUT_NAME: INFORME }
    delete env.BASE_URL
    delete env.CI
    const r = spawnSync('npx', ['playwright', 'test', '--project=escritorio', '--reporter=json'], {
        shell: true, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
    })
    // El reporter json escribe en INFORME (PLAYWRIGHT_JSON_OUTPUT_NAME); si falta o no parsea → infraestructura.
    let informe = null
    try { informe = JSON.parse(readFileSync(INFORME, 'utf8')) } catch { /* se clasifica como infraestructura */ }
    return { informe, estado: r.status, stderr: ((r.stderr || '') + (r.stdout || '')).slice(-800) }
}

const NOMBRES = { 0: 'DETECTADA', 1: 'NO DETECTADA', 2: 'INFRAESTRUCTURA', 3: 'INCOMPLETA', 4: 'FALLO DISTINTO' }

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replaceAll('\\', '/').split('/').pop())) {
    const control = process.argv.includes('--control')
    if (!(await puertoLibre())) { console.error(`✖ INFRAESTRUCTURA: el puerto ${PORT} está ocupado; no se reutilizan servidores existentes.`); process.exit(2) }

    const fixed = readFileSync(LAYOUT, 'utf8')
    const buggy = execFileSync('git', ['show', `${FIX}^:${LAYOUT}`], { encoding: 'utf8' })
    if (!/<DeferredChat \/><\/Suspense>/.test(buggy)) { console.error(`✖ INFRAESTRUCTURA: ${FIX}^ no contiene el defecto esperado.`); process.exit(2) }
    if (buggy === fixed) { console.error('✖ INFRAESTRUCTURA: Layout.jsx ya es la versión con el defecto.'); process.exit(2) }

    let code = 2
    try {
        writeFileSync(LAYOUT, buggy)
        console.log(`Layout.jsx con el defecto (${FIX}^). Suite aislada en http://127.0.0.1:${PORT} …`)
        const r = ejecutarSuite()
        const a = analizar(r.informe, { exigirRecursion: true })
        console.log(`\nResultado con defecto: ${NOMBRES[a.codigo]} — ${a.motivo}`)
        if (a.codigo === 2 && r.stderr) console.log(r.stderr)
        code = a.codigo
    } finally {
        writeFileSync(LAYOUT, fixed)
        console.log('Layout.jsx restaurado.')
    }

    if (control && code === 0) {
        if (!(await puertoLibre())) { console.error(`✖ INFRAESTRUCTURA: el puerto ${PORT} sigue ocupado para el control.`); process.exit(2) }
        console.log('\nControl: suite con la versión corregida …')
        const r = ejecutarSuite()
        const a = analizar(r.informe, { exigirRecursion: false })
        console.log(`Resultado con versión corregida: ${a.codigo === 0 ? `OK (${a.total}/${a.total} pasan)` : `${NOMBRES[a.codigo] ?? a.codigo} — ${a.motivo}`}`)
        if (a.codigo !== 0) code = a.codigo === 4 ? 1 : a.codigo
    }
    process.exit(code)
}
