// Medición del pago: funciones puras de attempt-log (backend) y eventos GA4 inertes sin analítico.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import {
    sanearCampoCliente, recortarTexto, normalizarPais, armarFilaIntento, registrarIntento,
} from '../supabase/functions/process-payment/attempt-log.ts'

test('sanearCampoCliente: deja solo caracteres permitidos y recorta', () => {
    assert.equal(sanearCampoCliente('es-CL', 20), 'es-CL')
    assert.equal(sanearCampoCliente('America/Punta_Arenas', 60), 'America/Punta_Arenas')
    assert.equal(sanearCampoCliente('es<script>CL', 20), 'esscriptCL')
    assert.equal(sanearCampoCliente('a'.repeat(50), 20).length, 20)
    assert.equal(sanearCampoCliente('   ', 20), null)
    assert.equal(sanearCampoCliente(undefined, 20), null)
    assert.equal(sanearCampoCliente({ x: 1 }, 20), null)
})

test('recortarTexto: recorta y elimina saltos de línea', () => {
    assert.equal(recortarTexto('x'.repeat(300), 200).length, 200)
    assert.equal(recortarTexto('a\nb', 10), 'a b')
    assert.equal(recortarTexto('', 10), null)
    assert.equal(recortarTexto(5, 10), null)
})

test('normalizarPais: solo 2 letras mayúsculas', () => {
    for (const ok of ['CL', 'AR', 'US']) assert.equal(normalizarPais(ok), ok)
    for (const mal of ['cl', 'Cl', 'CHL', 'C', '', 'C1', 'XX ', null, undefined, 12]) {
        assert.equal(normalizarPais(mal), null, String(mal))
    }
})

test('armarFilaIntento: sin PII y solo campos permitidos', () => {
    const fila = armarFilaIntento({
        reservation_id: 'abc',
        mp_http_status: 201,
        mp_status: 'rejected',
        mp_status_detail: 'cc_rejected_other_reason',
        mp_payment_id: 123456,
        payment_method_id: 'visa',
        installments: '1',
        amount: 120000,
        identification_type: 'RUT',
        client_lang: 'es-CL',
        client_tz: 'America/Santiago',
        ip_country: 'CL',
        // Campos que jamás deben llegar a la fila:
        token: 'tok_secreto',
        payer_email: 'a@b.cl',
        identification_number: '12345678-9',
        card_number: '4509953566233704',
        ip: '1.2.3.4',
    })
    const texto = JSON.stringify(fila)
    for (const prohibido of ['tok_secreto', 'a@b.cl', '12345678-9', '4509953566233704', '1.2.3.4']) {
        assert.ok(!texto.includes(prohibido), `no debe contener ${prohibido}`)
    }
    assert.deepEqual(Object.keys(fila).sort(), [
        'amount', 'client_lang', 'client_tz', 'error_code', 'error_message', 'identification_type',
        'installments', 'ip_country', 'mp_http_status', 'mp_payment_id', 'mp_status', 'mp_status_detail',
        'payment_method_id', 'payment_type_id', 'reservation_id', 'source',
    ])
    assert.equal(fila.mp_payment_id, '123456')
    assert.equal(fila.installments, 1)
    assert.equal(fila.identification_type, 'RUT')
    assert.equal(fila.ip_country, 'CL')
})

test('armarFilaIntento: valores inválidos pasan a null', () => {
    const fila = armarFilaIntento({ ip_country: 'cl', amount: 'abc', mp_http_status: NaN, error_message: 'e'.repeat(500) })
    assert.equal(fila.ip_country, null)
    assert.equal(fila.amount, null)
    assert.equal(fila.mp_http_status, null)
    assert.equal(fila.error_message.length, 200)
})

test('registrarIntento: un fallo del insert no lanza error', async () => {
    const origErr = console.error; console.error = () => {}
    try {
        await registrarIntento({ from: () => ({ insert: async () => ({ error: { message: 'boom' } }) }) }, { reservation_id: 'x' })
        await registrarIntento({ from: () => { throw new Error('explota') } }, { reservation_id: 'x' })
        await registrarIntento(null, {})
    } finally { console.error = origErr }
})

test('registrarIntento: un insert que nunca resuelve termina por el tope y avisa', async () => {
    const mensajes = []
    const origErr = console.error; console.error = (...a) => mensajes.push(a.join(' '))
    try {
        const colgado = { from: () => ({ insert: () => new Promise(() => {}) }) }
        const t0 = Date.now()
        await registrarIntento(colgado, { reservation_id: 'x' }, 50)
        assert.ok(Date.now() - t0 < 1000, 'debe terminar rápido gracias al tope')
        assert.ok(mensajes.some(m => m.includes('[ATTEMPT-LOG] timeout al registrar el intento')))
    } finally { console.error = origErr }
})

test('analytics: las funciones de pago no lanzan con el analítico inactivo', async () => {
    const saved = process.env.VITE_GA4_ID
    delete process.env.VITE_GA4_ID
    const server = await createServer({ configFile: false, envDir: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true } })
    try {
        const a = await server.ssrLoadModule('/src/lib/analytics.js')
        assert.doesNotThrow(() => {
            a.trackPaymentFormReady({ ms: 1234.5 })
            a.trackPaymentFormReady()
            a.trackPaymentFormError({ code: 'x', message: 'm'.repeat(300) })
            a.trackPaymentFormError()
            a.trackPaymentFormTimeout()
            a.trackPaymentAttempt({ payment_method_id: 'visa', identification_type: 'RUT' })
            a.trackPaymentResult({ result: 'http_error', http_status: 502 })
            a.trackPaymentResult()
        })
    } finally {
        await server.close()
        if (saved !== undefined) process.env.VITE_GA4_ID = saved
    }
})
