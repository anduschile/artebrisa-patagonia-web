// Comprueba que la suite E2E DETECTA el incidente del 10 nov – 3 dic (corregido en el PR #7):
// Layout.jsx › DeferredChat se renderizaba a sí mismo en vez de ChatWidget.
// Sustituye Layout.jsx por la versión previa al arreglo (commit fdd5802^), ejecuta las pruebas en
// un puerto aparte y restaura el archivo SIEMPRE (try/finally). Éxito (exit 0) = la suite falló,
// es decir, detectó la regresión. Uso:  node scripts/e2e-regresion-recursion.mjs
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const FIX = 'fdd5802'
const LAYOUT = 'src/components/Layout.jsx'
const fixed = readFileSync(LAYOUT, 'utf8')
const buggy = execFileSync('git', ['show', `${FIX}^:${LAYOUT}`], { encoding: 'utf8' })

if (!/<DeferredChat \/><\/Suspense>/.test(buggy)) {
    console.error(`La versión de ${FIX}^ no contiene el defecto esperado; revisar el script.`)
    process.exit(2)
}
if (buggy === fixed) {
    console.error('Layout.jsx ya es la versión con el defecto; no se puede comparar.')
    process.exit(2)
}

let code = 1
try {
    writeFileSync(LAYOUT, buggy)
    console.log(`Layout.jsx reemplazado por la versión con el defecto (${FIX}^). Ejecutando la suite…`)
    const r = spawnSync('npx', ['playwright', 'test', '--project=escritorio', '--reporter=list'], {
        stdio: 'inherit', shell: true, env: { ...process.env, E2E_PORT: '4180' },
    })
    if (r.status === 0) {
        console.error('\n✖ La suite PASÓ con el defecto presente: NO detecta la regresión.')
        code = 1
    } else {
        console.log('\n✔ La suite FALLÓ con el defecto presente: detecta la regresión.')
        code = 0
    }
} finally {
    writeFileSync(LAYOUT, fixed)
    console.log('Layout.jsx restaurado.')
}
process.exit(code)
