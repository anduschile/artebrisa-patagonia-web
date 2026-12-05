// Alerta por correo cuando fallan las pruebas E2E programadas (post-despliegue, nocturna, manual).
// Mismo canal que .github/workflows/export-ical-healthcheck.yml (Resend + ALERT_EMAIL_TO).
// Uso:  node scripts/e2e-alert.mjs            → envía (si hay RESEND_API_KEY y ALERT_EMAIL_TO)
//       node scripts/e2e-alert.mjs --dry-run  → solo imprime el mensaje, no envía nada
import { pathToFileURL } from 'node:url'

export function buildAlertPayload({ to, target, event, runUrl, sha, now = new Date() }) {
    const when = now.toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
    const text = [
        'Las pruebas automáticas del sitio público de Arte Brisa fallaron.',
        '',
        `Fecha/hora: ${when}`,
        `Sitio probado: ${target || '(no indicado)'}`,
        `Disparador: ${event || '(no indicado)'}`,
        sha ? `Commit: ${sha}` : null,
        `Detalle y capturas: ${runUrl || '(sin enlace)'}`,
        '',
        'Qué revisar: abre el enlace, descarga el informe "playwright-report" y mira qué prueba falló',
        '(buscador, ficha, chat o errores JavaScript). Las pruebas no crean reservas ni pagos reales.',
    ].filter(l => l !== null).join('\n')
    return {
        from: 'Arte Brisa Patagonia <reservas@artebrisapatagonia.com>',
        to: [to],
        subject: 'ALERTA: fallaron las pruebas automáticas del sitio',
        text,
    }
}

async function main() {
    const dry = process.argv.includes('--dry-run')
    const to = process.env.ALERT_EMAIL_TO
    const key = process.env.RESEND_API_KEY
    const payload = buildAlertPayload({
        to: to || '(destinatario sin configurar)',
        target: process.env.E2E_TARGET,
        event: process.env.GITHUB_EVENT_NAME,
        sha: process.env.GITHUB_SHA,
        runUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
            ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
            : undefined,
    })
    if (dry) { console.log(JSON.stringify(payload, null, 2)); return }
    if (!to || !key) {
        console.log('::warning::Alerta por correo NO enviada: faltan ALERT_EMAIL_TO (variable) o RESEND_API_KEY (secreto). El fallo igualmente queda registrado en la ejecución.')
        return
    }
    const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    })
    console.log(`Resend respondió ${res.status}`)
    if (!res.ok) { console.log('::warning::Resend rechazó el envío de la alerta.'); process.exitCode = 0 }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await main()
