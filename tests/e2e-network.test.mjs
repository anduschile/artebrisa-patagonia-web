// Pruebas del clasificador de red de las pruebas E2E (sin navegador, sin red).
import test from 'node:test'
import assert from 'node:assert/strict'
import { clasificar, rutaPublica } from './e2e/helpers/network.js'

const origin = 'https://sitio.test'
const c = (url, method = 'GET') => clasificar({ url, method, origin }).accion

test('mismo origen: solo lecturas de archivos públicos', () => {
    assert.equal(c('https://sitio.test/assets/app.js'), 'continuar')
    assert.equal(c('https://sitio.test/', 'HEAD'), 'continuar')
})

test('mismo origen: cualquier escritura se bloquea', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE'])
        for (const p of ['/', '/api/reservas', '/rest/v1/core_reservations', '/functions/v1/process-payment'])
            assert.equal(c(`https://sitio.test${p}`, m), 'escritura', `${m} ${p}`)
})

test('mismo origen: rutas de backend se bloquean incluso en GET', () => {
    for (const p of ['/functions/v1/x', '/auth/v1/token', '/storage/v1/object/a', '/rest/v1/core_units'])
        assert.equal(c(`https://sitio.test${p}`), 'escritura', p)
})

test('localhost/127.0.0.1 de otro origen ya no se exime', () => {
    assert.equal(c('http://127.0.0.1:9999/x', 'POST'), 'externo')
    assert.equal(c('http://localhost:9999/x'), 'externo')
})

test('Supabase: lecturas ficticias, escrituras y funciones bloqueadas', () => {
    const sb = 'https://abc.supabase.co'
    assert.equal(c(`${sb}/rest/v1/core_units?select=*`), 'supabase-lectura')
    assert.equal(c(`${sb}/rest/v1/core_units`, 'OPTIONS'), 'supabase-opciones')
    for (const m of ['POST', 'PATCH', 'PUT', 'DELETE']) assert.equal(c(`${sb}/rest/v1/core_guests`, m), 'escritura')
    for (const p of ['/functions/v1/whatsapp-bot', '/auth/v1/signup', '/storage/v1/object/x'])
        for (const m of ['GET', 'POST']) assert.equal(c(`${sb}${p}`, m), 'escritura')
})

test('pagos y analítica se bloquean; otros dominios son externos', () => {
    assert.equal(c('https://api.mercadopago.com/v1/payments', 'POST'), 'escritura')
    assert.equal(c('https://www.googletagmanager.com/gtag/js?id=G-1'), 'analitica')
    assert.equal(c('https://region1.google-analytics.com/g/collect', 'POST'), 'analitica')
    assert.equal(c('https://fonts.googleapis.com/css'), 'externo')
})

test('archivo propio con nombre de pasarela se sirve (solo lectura); POST sigue bloqueado', () => {
    assert.equal(c('https://sitio.test/assets/loadMercadoPago-abc.js'), 'continuar')
    assert.equal(c('https://sitio.test/assets/loadMercadoPago-abc.js', 'POST'), 'escritura')
})

test('/api/fx por GET se simula (no llega al servidor); HEAD y POST se bloquean', () => {
    assert.equal(c('https://sitio.test/api/fx'), 'api-simulada')
        assert.equal(c('https://sitio.test/api/fx', 'POST'), 'escritura')
    assert.equal(c('https://sitio.test/api/fx/otro'), 'escritura')
})

test('mismo origen: GET/HEAD a /api/ y otras rutas de backend se bloquean', () => {
    for (const p of ['/api/', '/api/reservas', '/api/v1/huespedes?x=1', '/API/estado', '/graphql', '/admin/panel', '/datos.php', '/export.json', '/backup.sql'])
        for (const m of ['GET', 'HEAD']) assert.equal(c(`https://sitio.test${p}`, m), 'escritura', `${m} ${p}`)
})

test('mismo origen: páginas de la SPA y recursos estáticos siguen permitidos', () => {
    for (const p of ['/', '/cabanas', '/unidad/cab-lupino', '/en/trek', '/index.html', '/assets/app-abc.js', '/assets/app.css', '/assets/f.woff2', '/img/a.webp', '/favicon.ico', '/sitemap.xml'])
        assert.equal(c(`https://sitio.test${p}`), 'continuar', p)
    assert.equal(rutaPublica('/apiary'), true) // "apiary" no es /api/
})

test('Lote 4: solo log-search (POST/OPTIONS, host Supabase) se intercepta localmente; el resto de funciones sigue bloqueado', () => {
    const sb = 'https://abc.supabase.co'
    assert.equal(c(`${sb}/functions/v1/log-search`, 'POST'), 'telemetria-simulada')
    assert.equal(c(`${sb}/functions/v1/log-search`, 'OPTIONS'), 'telemetria-simulada')
    assert.equal(c(`${sb}/functions/v1/log-search`, 'GET'), 'escritura')
    assert.equal(c(`${sb}/functions/v1/log-search/otra`, 'POST'), 'escritura')
    assert.equal(c(`${sb}/functions/v1/log-searchx`, 'POST'), 'escritura')
    assert.equal(c(`${sb}/functions/v1/process-payment`, 'POST'), 'escritura')
    assert.equal(c(`${sb}/functions/v1/whatsapp-bot`, 'POST'), 'escritura')
    assert.equal(c('https://evil.example/functions/v1/log-search', 'POST'), 'escritura') // fuera de Supabase: bloqueado
    assert.equal(c('https://sitio.test/functions/v1/log-search', 'POST'), 'escritura') // mismo origen: nunca
})
