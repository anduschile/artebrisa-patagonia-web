import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildAlertPayload } from '../scripts/e2e-alert.mjs'

test('la alerta E2E incluye destinatario, sitio, disparador y enlace a la ejecución', () => {
    const p = buildAlertPayload({
        to: 'alertas@example.com', target: 'https://artebrisapatagonia.com', event: 'schedule',
        runUrl: 'https://github.com/o/r/actions/runs/1', sha: 'abc1234', now: new Date('2026-12-06T07:17:00Z'),
    })
    assert.deepEqual(p.to, ['alertas@example.com'])
    assert.match(p.subject, /^ALERTA:/)
    assert.match(p.text, /2026-12-06 07:17:00 UTC/)
    assert.match(p.text, /https:\/\/artebrisapatagonia\.com/)
    assert.match(p.text, /schedule/)
    assert.match(p.text, /actions\/runs\/1/)
    assert.match(p.text, /no crean reservas ni pagos reales/)
})

test('la alerta E2E no revienta si faltan datos opcionales', () => {
    const p = buildAlertPayload({ to: 'x@example.com' })
    assert.match(p.text, /no indicado/)
    assert.doesNotMatch(p.text, /Commit:/)
})
