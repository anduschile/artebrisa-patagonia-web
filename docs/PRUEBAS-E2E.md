# Pruebas E2E del sitio público (Playwright)

```
npm run test:e2e                                  # compila el sitio y lo prueba en local (escritorio + móvil)
BASE_URL=https://artebrisapatagonia.com npm run test:e2e   # prueba un sitio ya desplegado
node scripts/e2e-regresion-recursion.mjs          # comprueba que la suite detecta el incidente de recursión
```

## Qué cubren
Chat diferido · búsqueda con disponibilidad, sin disponibilidad y por exceso de capacidad · consulta desde la ficha ·
navegación resultados → ficha · apertura del chatbot sin enviar mensajes · errores JavaScript no controlados
en las rutas públicas · todo en escritorio (Chrome) y móvil (Pixel 7).

## Garantía de no efectos comerciales
`tests/e2e/helpers/network.js` intercepta **toda** la red del navegador, también contra producción:
- Lecturas de Supabase → se responden con datos ficticios (`helpers/fixtures.js`); nunca llegan a la base real.
- Escrituras REST, `/functions/v1/*` (pagos, bot, reservas), `/auth`, `/storage` y Mercado Pago → se **abortan** y la prueba **falla** si se intentó alguna.
- GA4 / Google Ads → se abortan (no se envían eventos).
- Cualquier otro dominio externo → se aborta.
Las pruebas tampoco completan el formulario de huésped ni pulsan «Continuar al pago».
Límite: como el backend va simulado, estas pruebas detectan fallas del **sitio** (código, render, navegación), no caídas de Supabase.

## Workflow `.github/workflows/e2e-sitio-publico.yml`
| Disparador | Qué prueba |
|---|---|
| `pull_request` | build de la rama, en el runner |
| `deployment_status` (Production, éxito) | https://artebrisapatagonia.com |
| cron diario 07:17 UTC | https://artebrisapatagonia.com |
| `workflow_dispatch` | URL indicada, o build de la rama si se deja vacía |

`deployment_status` y `schedule` solo corren desde la rama por defecto: empiezan a funcionar al fusionar a `main`.

## Alertas
Si falla un disparador distinto de `pull_request`, `scripts/e2e-alert.mjs` envía un correo con Resend
(mismo canal que `export-ical-healthcheck.yml`: variable `ALERT_EMAIL_TO`, secreto `RESEND_API_KEY`).
Si faltan, el paso avisa con un warning y la ejecución igual queda en rojo. Para comprobar la alerta de punta a punta:
Actions → «E2E sitio público» → Run workflow → `simulate_failure = true` (llega un correo de prueba a `ALERT_EMAIL_TO`).
El armado del mensaje se prueba con `tests/e2e-alert.test.mjs` y `node scripts/e2e-alert.mjs --dry-run`.
