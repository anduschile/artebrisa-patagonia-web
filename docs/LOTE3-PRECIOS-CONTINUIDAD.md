# Lote 3 — Precios reales y continuidad de la reserva

Fecha: 5 de diciembre de 2026. Política comercial: `docs/DECISION-PRECIOS-LOTE3.md`.
Alcance: solo la **cotización mostrada** al visitante y la continuidad buscador → ficha. Sin migraciones, sin cambios en Supabase, Mercado Pago, Edge Functions, GA4, Google Ads, chatbot, tarifas almacenadas ni configuración de Vercel.

## Diagnóstico previo (código de `main` 1c6dce9)

| # | Hallazgo | Efecto |
|---|----------|--------|
| 1 | Los resultados del buscador mostraban solo `base_price` con «Desde», aun con fechas elegidas. | El visitante veía una tarifa por noche que no correspondía a sus fechas (el caso del 4 de diciembre: Florida, 29–31 de enero). |
| 2 | `getDailyRatesForRange` devolvía `{}` ante **cualquier error** y la ficha calculaba el total con la tarifa base. | Un fallo de red se mostraba como un total «válido» pero equivocado, y ese total se guardaba como `quoted_total` (monto que cobra `process-payment`). |
| 3 | La lectura de tarifas no verificaba que fuera completa (sin conteo, sin paginación). | Riesgo latente de recorte silencioso por el límite de filas (la tabla ya tiene 3.413 filas). |
| 4 | `calculatePrice` de la ficha no descartaba respuestas viejas. | Al cambiar fechas rápido podía quedar visible el total de otro rango. |
| 5 | La ficha ignoraba las fechas y personas del buscador. | El visitante debía volver a escribir todo. |
| 6 | Promedio por noche sin redondear (`$96.666,667 / noche`). | Se mostraba mal en la ficha. |
| 7 | La primera noche para el pago se pedía aparte y, ante un error, caía en silencio a la tarifa base. | Mismo problema que el #2. |
| 8 | `PricesBlock` de la ficha mostraba la tarifa base sin «Desde». | Incumplía la consigna sin fechas. |

Ya cumplían la consigna sin fechas (no se tocaron): `UnitCard` y los listados («Desde», tarifa base real, «(aprox.)», `/ noche`) y `stayQuote`/`usdDisplay` (USD solo en en/de/pt y solo con tipo de cambio válido y vigente).

Verificado en lectura sobre producción (5-dic-2026, sin modificar nada): para el 29–31 de enero de 2027 las tarifas vigentes siguen dando Chilco $110.000 × 2 = **$220.000**, Tiny House $77.000 × 2 = **$154.000** y Departamento 3 $80.000 × 2 = **$160.000**, iguales al caso histórico. Las únicas tarifas con precio 0 (29) pertenecen a la unidad inactiva `CAB-1` (febrero 2026).

## Cambios

- **`src/data/cotizacion.js` (nuevo)**: única lógica de precio.
  - `leerTarifas`: lectura filtrada en el servidor (`unit_id in (…)`, `date >= entrada`, `date < salida`), con paginación y conteo exacto (mismo lector verificado del Lote 2). Una lectura fallida o incompleta, un rango inválido, una fila ajena o una tarifa duplicada lanzan `TarifasError`.
  - Ausencia de tarifa especial ≠ error: esa noche usa `base_price`. Si una noche no tiene ningún precio válido la cotización es `null` («Consultar»), nunca $0.
  - `cotizar` / `cotizarUnidades`: total, noches, promedio entero y precio de cada noche; el buscador cotiza todas las unidades con **una sola** lectura.
  - Lecturas idénticas simultáneas comparten la consulta (la ficha monta dos widgets, móvil y escritorio). No hay caché que muestre precios viejos.
- **`src/data/estadiaUrl.js` (nuevo)**: `?checkIn=…&checkOut=…&guests=…&quoted=…`. Todo se valida (fechas reales, no pasadas según la fecha comercial de Natales, orden, máximo 60 noches, personas entero 1–99); si algo es inválido se descarta completo con un aviso.
- **`SearchWidget`**: cada resultado muestra «Total de la estadía», noches, promedio por noche y USD referencial; si las tarifas no se pueden leer, un mensaje de error en lugar de cualquier precio. Ignora respuestas de búsquedas ya reemplazadas. El enlace a la ficha conserva fechas, personas y el total cotizado.
- **`ReservationWidget`** (ficha): precarga fechas y personas, vuelve a verificar capacidad y disponibilidad (Lote 2), cotiza con la misma lógica, ignora respuestas viejas (clave de consulta vigente), avisa y exige aceptar si el total cambió respecto de la búsqueda, informa fallos de tarifas con «Reintentar» y **no deja avanzar** sin una cotización confiable. La primera noche para el pago sale de la misma cotización verificada (sin consulta aparte ni respaldo silencioso).
- **Personas**: el buscador solo conoce el total; todos entran como adultos (mínimo válido) y el visitante indica cuántos son niños; el total se mantiene (la suma no cambia) hasta que decida cambiarlo.
- **`PricesBlock` / `UnitCard`**: «Desde» en la ficha y aclaración «Tarifa referencial por noche; puede variar según fechas y temporada» en las tarjetas (es/en/de/pt).
- **`getDailyRatesForRange`** ahora lanza `TarifasError` en lugar de devolver `{}`.

## Comparación anterior / nuevo

| Situación | Antes | Ahora |
|-----------|-------|-------|
| Resultados con fechas | «Desde $90.000 / noche» | «Total de la estadía $290.000 · 3 noches · Promedio $96.667 / noche» |
| Fallo al leer tarifas | Total con tarifa base, sin aviso | Mensaje de error; sin total; el botón de continuar bloquea |
| Click en un resultado | Ficha vacía, fechas por defecto | Ficha con fechas y personas del buscador y el mismo total |
| Cambia el precio | Sin aviso | Aviso con ambos montos y aceptación explícita |
| URL con datos inválidos | (no se leía) | Se descartan con aviso; la ficha funciona normal |
| Cambios rápidos de fechas | Podía quedar el total de otro rango | Solo vale la consulta vigente |

## Pruebas

- `npm test`: 136/136 (116 anteriores + 20 nuevos) — incluye `tests/cotizacion.test.mjs` (regresión histórica Florida con datos **simulados**, temporada alta/baja, mezcla de tarifas, total idéntico en lista y ficha, una sola lectura, fallo ≠ ausencia, paginación con límite de filas, URL válida/inválida, USD coherente y ausente).
- Playwright (`tests/e2e/lote3.spec.js`, 23 casos × escritorio y móvil) con la red aislada del Lote 1: precios, errores de tarifas, continuidad, cambio de precio, URL inválidas, capacidad y disponibilidad al llegar, búsquedas sucesivas y cambios rápidos con una respuesta lenta forzada, USD coherente/ausente/vencido y «Desde». La red simulada ahora sirve `core_unit_daily_rates` (también con fallo) y un tipo de cambio ficticio opcional.
- Las pruebas nuevas **fallan con el código anterior** (22 de 23 en escritorio) y pasan con el nuevo.

## Rendimiento

- Búsqueda: +1 consulta (tarifas de todos los resultados, filtrada por noches buscadas; ≈36 filas en 3 noches, ≤720 en el peor caso de 60 noches × 12 unidades, ≤2 páginas).
- Ficha: la misma consulta de tarifas que antes (ahora una por cambio de fechas, sin duplicar entre widgets); +1 consulta de disponibilidad al llegar con datos del buscador (el widget se monta dos veces, por lo que son 2 lecturas livianas).
- Sin caché entre páginas: se prefiere siempre el precio vigente.

## Límites y fuera de alcance

- El servidor (`process-payment`) cobra el `quoted_total` guardado en la reserva sin recalcularlo; la validación autoritativa del monto queda para un lote posterior (no se implementó, por instrucción).
- `whatsapp-bot` y el panel admin tienen cálculos propios (no tocados).
- Desbordamiento horizontal visto en la ficha de Chilco: pendiente visual, no abordado.
- Lotes 1 y 2: sin cambios, salvo `tests/e2e/busqueda.spec.js` y `ficha-y-navegacion.spec.js` (expectativas actualizadas) y los ayudantes de red/fake de pruebas.

## Rollback

`git revert -m 1 <merge>`; sin migraciones ni variables de entorno.

## Correcciones previas a la aprobación del PR #10

Hallazgos de la revisión y su solución (misma rama; sin tocar Edge Functions, Mercado Pago, GA4, Supabase ni migraciones):

1. **Reserva sin cotización válida.** Con tarifa base 0/ausente/inválida o noches sin precio, `cotizarUnidades` devolvía `null`, el estado quedaba `ok` con total 0 y los controladores solo comprobaban carga y error. Ahora `validarCotizacion` (`src/data/cotizacion.js`) exige: cotización de la unidad y fechas vigentes, noches = estadía, importes (total y cada noche) numéricos, finitos y > 0, y suma de noches = total. Sin eso: aviso en es/en/de/pt con enlace a WhatsApp, no se avanza al paso 2 y `handleSubmit` se detiene **antes** de `findOrCreateGuest` y `createInquiryReservation`. La comprobación de la primera noche ya no ocurre después de crear la solicitud.
2. **Aceptación ligada al precio.** `precioAceptado` pasó de booleano a `{ unitId, checkIn, checkOut, total }`. Solo vale para ese importe exacto (`aceptacionVigente`); si la cotización cambia de nuevo, el aviso reaparece y bloquea el avance (`cambioDePrecioPendiente`, también antes de escribir).
3. **Respuestas obsoletas de disponibilidad.** Clave vigente (`unidad|entrada|salida|adultos|niños`) en una referencia: la consulta automática de llegada y `handleCheckAvailability` descartan toda respuesta (conflicto, error, avance, `loading`) cuya clave ya no coincide; `handleSubmit` además aborta antes de crear la reserva si cambió la estadía. Un cambio de fechas o personas limpia avisos previos.

Pruebas: 8 unitarias (`tests/cotizacion.test.mjs`) y 11 casos E2E × 2 proyectos (`tests/e2e/lote3.spec.js`: base cero/ausente/negativa/parcial, cuatro idiomas, aceptación con cambio de fechas, regreso y segunda modificación, tres escenarios de respuesta retrasada y cambio de personas). Con el `ReservationWidget` anterior fallan 10 de 11 en escritorio (queda solo el control de camino feliz); con el nuevo pasan. Todas con la red aislada del Lote 1 (`net.writes` vacío).

### Segunda revisión (generación de consulta y envío único)

- **Generación incremental** (`generacionRef`): cada cambio de fechas/personas y cada consulta de disponibilidad incrementa un contador; una respuesta solo vale si su número sigue siendo el vigente. Así se descarta aunque el visitante vaya de A a B y vuelva a A (misma clave, otra generación). Prueba E2E «A → B → A».
- **Envío único**: `enviandoRef` (síncrono) impide un segundo `handleSubmit` mientras hay uno en curso (doble clic, Enter, `requestSubmit`) y el botón «Volver» del paso 2 queda deshabilitado durante el envío; se libera en `finally`.
- **Prueba del envío** (`tests/e2e/envio-unico.spec.js`): requiere una compilación sin `VITE_READ_ONLY` (si no, el envío falla al instante); por eso el proyecto Playwright `envio-aislado` usa su propia build en `dist-envio/` (ignorada por git) y puerto 4174. Sigue aislada: las llamadas del envío se retienen en el navegador y la red bloquea toda escritura; solo local/CI, no contra sitios desplegados.
