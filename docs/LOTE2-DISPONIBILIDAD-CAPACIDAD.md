# Lote 2 — Fiabilidad de búsqueda, disponibilidad y capacidad

## Diagnóstico (verificado el 5 dic 2026 con lecturas agregadas, sin datos personales)
- Producción: 12 unidades activas; 1.765 reservas (80 confirmed, 434 blocked, 4 inquiry, 1.247 cancelled). Capacidades (`capacity_total`): Chilco 5, Ciruelillo 6,
  Flor de Notro 4, Lupino 5, Dep. 1 5, Dep. 2 3, Dep. 3 4, Dep. 4 5, cuatro Tiny Houses 2. Máximo individual = 6.
- **Defecto A (latente):** `getAvailableUnits` leía todas las reservas con estado vigente y `check_in < salida`, sin filtro por `check_out` ni paginación ni orden. Hoy son ~518
  filas (< 1.000), pero el historial crece y PostgREST recorta cada respuesta a `max_rows` **sin avisar**: pasado ese punto, reservas futuras podían quedar fuera y mostrarse
  como disponibles. `getConflicts` (ficha) tenía el mismo patrón. *Límite real:* `pgrst.db_max_rows` no está definido en la base; el tope lo fija la API de Supabase
  (valor por defecto 1.000) y no es legible con el acceso disponible → no se asume: el código lee con paginación y conteo exacto y falla si no puede confirmar la lectura completa.
- **Defecto B (confirmado):** la fecha de hoy se calculaba con `toISOString()` (UTC). A las 21:00–24:00 de Puerto Natales (UTC−3) el calendario saltaba al día siguiente.
- **Defecto C (confirmado):** la ficha usaba `unit.capacidad_total || unit.capacity || 20` (campos inexistentes: el real es `capacity_total`), así que el máximo era siempre 20;
  los niños no se validaban (aceptaba negativos) y adultos + niños no se sumaban contra la capacidad.
- **Defecto D (confirmado):** un grupo mayor que toda unidad recibía «Sin disponibilidad para esas fechas», igual que una unidad ocupada.

## Qué cambió
| Archivo | Cambio |
|---|---|
| `src/data/disponibilidad.js` (nuevo) | Lectura de reservas solapadas con `lt('check_in', salida)` + `gt('check_out', entrada)`, estados `inquiry/confirmed/blocked`, orden por `id`, paginación con conteo exacto; error si falla o queda incompleta. Solo columnas no personales. Regla de inquiry (4 h) intacta. |
| `src/data/busqueda.js` (nuevo) | Búsqueda general: distingue exceso de capacidad / sin disponibilidad / error técnico; máximo del catálogo desde `capacity_total`. |
| `src/data/capacidad.js` (nuevo) | `capacidadUnidad`, `capacidadMaximaCatalogo`, `validarHuespedes` (adultos + niños), `enteroDesde`. Capacidad desconocida = `null`, nunca inventada. |
| `src/lib/fechaLocal.js` (nuevo) | `hoyLocal/mananaLocal` con `America/Punta_Arenas`; `sumarDias` sobre fechas de calendario. |
| `src/data/reservations.js`, `src/data/units.js` | `getConflicts`, `getAvailableUnits` y `searchUnits` delegan en lo anterior (misma firma pública). |
| `src/components/SearchWidget.jsx` | Fecha local, huéspedes saneados, mensaje de grupo grande con máximo real y WhatsApp (`buildWaUrl`). |
| `src/components/ReservationWidget.jsx` | Fecha local; capacidad real de la unidad; adultos + niños validados antes de consultar y antes de enviar; niños no negativos; enlace a WhatsApp si se excede. |
| `src/i18n/locales/*.json` | Mensajes nuevos en es/en/de/pt. |

## Comportamiento anterior → nuevo
- Solapamiento: antes solo `check_in < salida` + filtro en memoria; ahora el servidor filtra ambos lados y se verifica integridad. Salida = entrada de otra reserva (y viceversa) sigue sin generar conflicto.
- Fallos/lecturas incompletas: antes podían quedar como «disponible»; ahora error visible («Error al consultar disponibilidad»).
- Hoy: antes UTC; ahora Puerto Natales (idéntico en cualquier zona del navegador).
- Capacidad: antes ficha máx. 20 y sin sumar niños; ahora `capacity_total` (Chilco: 5 ok; 6 ✗; 4+2 ✗; 3+2 ok).
- Grupo grande: antes «Sin disponibilidad»; ahora «admiten hasta X huéspedes» (X del catálogo) + WhatsApp, sin prometer alojamiento combinado.

## Pruebas
`npm test` (114), build, Playwright (37 por proyecto × escritorio/móvil), y `scripts/e2e-regresion-recursion.mjs --control`. El backend simulado de Playwright ahora emula
filtros PostgREST, orden, `limit/offset`, conteo exacto y un `max_rows` de 1.000 que recorta sin avisar. Las pruebas nuevas fallan con el código anterior (9 fallos E2E) y pasan con el nuevo.

## Fuera de alcance / pendientes
- Lote 3 (precios, «Desde», continuidad de fechas) no tocado. `calculatePrice` de la ficha aún deriva fechas con `toISOString()` sobre mediodía local: es lógica de precios (Lote 3).
- Panel de administración (`src/components/admin`) y `supabase/functions/whatsapp-bot` usan patrones similares (`lt('check_in', …)` sin `gt('check_out', …)`); el bot consulta por unidad (pocas filas) y no se modificó.
- Aviso de cookies sobre el chatbot móvil: sigue pendiente (ver `PRUEBAS-E2E.md`).

## Rollback
Revertir el PR de este lote en `main` (`git revert -m 1 <merge>`) y dejar que Vercel despliegue; no hay migraciones, ni cambios de Supabase, ni de variables de entorno.

## Revisión previa a la fusión
- Preview: el 5 dic 2026 se confirmó visualmente `VITE_READ_ONLY=true` para el entorno Preview en Vercel; no se cambió ninguna variable ni se revelaron otras.
- La ficha reutiliza `search.overCapacityCta` (ya traducido) en el aviso de exceso; se prueba el enlace dentro de ese aviso y su URL.
- Capacidad desconocida: la ficha no avanza. Si alguna unidad activa del catálogo carece de capacidad confiable, la búsqueda informa error técnico; no se anuncia un máximo parcial como si fuera el máximo de todo el catálogo.
- Paginación: se rechazan conteos no enteros, negativos o no finitos, cambios de total entre páginas, páginas con IDs repetidos y respuestas que exceden el total informado.
- Los conteos y páginas son consultas separadas: no garantizan una instantánea transaccional ante cambios simultáneos que mantengan el mismo total. Tampoco reemplazan la validación definitiva del backend al reservar.
- Se conserva el evento existente de consulta también para exceso de capacidad; no se añaden eventos.
- El buscador permite consultar grupos de más de 20 personas para mostrar el mismo mensaje comercial, calculado desde el catálogo.
- La validación adicional del PR ejecuta `npm test`, build y el control de regresión en GitHub Actions. La suite E2E del Lote 1 sigue ejecutándose sin cambios en su workflow.
- Windows bloqueó iniciar procesos locales durante esta revisión; los resultados nuevos deben atribuirse a las ejecuciones de GitHub Actions enlazadas en el PR.

- El catálogo activo también se lee paginado y con conteo exacto antes de calcular su capacidad máxima. Se prueba con límites de 7 unidades por página (unitaria) y 1 por respuesta (E2E): una unidad de mayor capacidad en la última página no se pierde.
