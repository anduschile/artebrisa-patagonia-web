# Pruebas E2E del sitio público (Playwright)

```
npm run test:e2e                                  # compila el sitio y lo prueba en local (escritorio + móvil)
BASE_URL=https://artebrisapatagonia.com npm run test:e2e   # prueba un sitio ya desplegado
node scripts/e2e-regresion-recursion.mjs [--control]   # comprueba que la suite detecta el incidente de recursión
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
- **El método se evalúa antes que el destino**: ni siquiera el propio origen del sitio recibe una escritura. Del mismo origen solo se
  permiten GET/HEAD de archivos públicos del frontend (las rutas `/functions|auth|storage|rest/v1/` se bloquean siempre). `localhost`/`127.0.0.1`
  de otro puerto ya no está exento: cuenta como externo.
- Demostración sin escrituras reales: `tests/e2e-network.test.mjs` (clasificador, sin red) y `tests/e2e/aislamiento-red.spec.js`
  (navegador real contra servidores locales simulados que solo cuentan peticiones: POST/PUT/PATCH/DELETE, sendBeacon y envío de formulario
  no llegan; el servidor solo ve la carga inicial).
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

## Prueba de regresión (`scripts/e2e-regresion-recursion.mjs`)
Reinstala el `Layout.jsx` previo al PR #7, ejecuta la suite en un servidor local propio (puerto 4180 reservado, sin `BASE_URL` heredado,
sin reutilizar servidores) y restaura el archivo siempre. Analiza el informe JSON y sale con:
`0` DETECTADA (fallan pruebas con la firma «Maximum call stack…» y alguna del chat) · `1` NO DETECTADA (todo pasa) ·
`2` INFRAESTRUCTURA (sin informe, puerto ocupado, error de arranque) · `3` INCOMPLETA (interrumpida, omitidas, pocas pruebas) ·
`4` FALLO DISTINTO (hay fallos, pero sin la firma de la recursión). Con `--control` también exige 100 % de aciertos con la versión corregida.
Clasificador probado en `tests/e2e-regresion.test.mjs`.

## Pendientes conocidos
- **Aviso de cookies sobre el chatbot (móvil)**: en producción el aviso tapa la burbuja del chat hasta que se responde. Las pruebas lo rechazan
  antes de abrir el chat. Sin corregir; es de la misma familia que el solapamiento de la burbuja con las fichas.

## Cierre verificado del Lote 1 (5 dic 2026)
- PR #8 fusionado en `main` (`de0f597`); despliegue de Vercel exitoso.
- Primera ejecución automática contra producción: 40/40 (run `47528678486`).
- Prueba manual de alerta (`simulate_failure=true`): 40/40 y fallo intencional detectado (run `47529007419`); Resend respondió HTTP 200 y se recibieron
  ambos correos (alerta personalizada y notificación de GitHub). **El mecanismo de alertas queda verificado de extremo a extremo.**
- Las pruebas del Lote 2 (`tests/e2e/lote2.spec.js`) validan el código nuevo: contra producción solo pasarán una vez desplegado el Lote 2
  (la ejecución posterior al despliegue las correrá entonces).

- Las pruebas del Lote 3 (`tests/e2e/lote3.spec.js`) también validan código nuevo: contra producción solo pasarán tras desplegarlo. La red simulada sirve tarifas diarias (`net.rates`, `net.failRates`) y un tipo de cambio ficticio (`net.fx`); nada llega al servidor real.
