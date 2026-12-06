# Lote 5 — Alternativas inteligentes de alojamiento (web y chatbot)

Rama `feat/lote5-alternativas-alojamiento`, creada desde `origin/main` `4aa4164` (incluye los Lotes 1–4: PR #8 a #11). **Nada está desplegado, fusionado ni aplicado en producción.** No hay migraciones nuevas ni cambios de variables obligatorios.

## 1. Diagnóstico previo

| Punto | Situación encontrada |
|---|---|
| `origin/main` | `4aa4164` = merge del PR #11 (Lote 4). Lotes 2 (`src/data/disponibilidad.js`, `busqueda.js`, `capacidad.js`), 3 (`cotizacion.js`, `stayQuote.js`, continuidad por URL) y 4 (`searchLog.js`, `log-search`) presentes y con sus pruebas. |
| Funciones desplegadas | **No se consultó producción** (instrucción: no tocar producción). La verificación se hizo sobre el código de `origin/main`; el estado real de las Edge Functions (`whatsapp-bot`, `log-search`, …) debe confirmarlo José/ChatGPT antes de desplegar. |
| Buscador general | Sin resultados solo mostraba «Sin disponibilidad… prueba otras fechas». Exceso de capacidad: mensaje + WhatsApp. |
| Ficha | Conflicto → aviso rojo «esas fechas no están disponibles», sin salida comercial. |
| Chatbot | `VERIFICAR_DISPONIBILIDAD`, `COTIZAR` y `LISTAR_PRECIOS` conocen disponibilidad pero **no el total de personas** (el marcador no lo traía), así que no podían respetar la capacidad al ofrecer alternativas. `calculateReservationPrice` cae en silencio a `base_price × noches` si falla la lectura de tarifas. |
| Caso histórico México (15-oct) | 4 departamentos, 17–18 dic, 11 personas. Ninguna unidad individual admite 11: el sistema **no combina unidades**, por lo que no se ofrece alternativa y se mantiene el flujo previo (exceso de capacidad / derivación a Karina). |
| Pruebas | `@playwright/test` y `embedded-postgres` no estaban instalados en `node_modules` de este equipo (el `search-log-sql` fallaba por eso, antes de este lote); se instalaron con `npm install` (lockfile sin cambios). |

## 2. Reglas comerciales implementadas

1. **Otras unidades, mismas fechas** (solo cuando se consultó una unidad concreta: ficha o chatbot). En la búsqueda general las unidades libres ya son el resultado principal.
2. **Si no hay**, fechas cercanas: desplazamientos ±1…±5 días, **misma cantidad de noches y de huéspedes**, nunca con entrada anterior a *hoy* (fecha comercial de Natales). Incluye la propia unidad consultada.
3. **Máximo 3**, ordenadas por: menor desplazamiento → menor precio total → capacidad más ajustada → fecha anterior → código (determinista).
4. Solo unidades con `capacity_total` entera y ≥ huéspedes: **nunca** se reparte un grupo entre unidades ni se garantizan dormitorios/camas.
5. Una alternativa sin **precio verificable** (noche sin tarifa del día ni `base_price` válido) se **descarta**; jamás se muestra «consultar» ni se inventa un total.
6. Estadías largas: la ventana se reduce para no pasar de 60 noches en la lectura de tarifas.
7. Ninguna alternativa crea reserva, solicitud ni pago: seleccionar **carga fechas** o **abre la ficha**, que vuelve a verificar disponibilidad y precio (con el aviso de cambio de precio del Lote 3).

## 3. Arquitectura

```
supabase/functions/_shared/alternativas.ts      núcleo PURO (sin red, sin imports): selección, filtros, orden. Común a web y bot.
src/data/alternativas.js                        lector web: lectores verificados de los Lotes 2 y 3 (units, reservas, tarifas)
src/data/units.js  searchAlternatives()         punto de entrada (cliente inyectable)
src/components/AlternativasAlojamiento.jsx      tarjetas + avisos (error / sin alternativas)
SearchWidget.jsx / ReservationWidget.jsx        integración (solo cuando no hay disponibilidad)
supabase/functions/whatsapp-bot/alternativas.ts lector estricto del servidor + bloque verificado + guardia de montos
whatsapp-bot/index.ts                           3 puntos de integración + instrucción 5i del prompt + campo "personas"
```

**Web.** `buscarAlternativasAlojamiento` hace como máximo: catálogo (ya disponible en la búsqueda general, se reutiliza), **una** lectura de reservas del rango ampliado (`leerReservasSolapadas` con paginación y conteo exacto + `bloqueaAhora`) y **una** lectura de tarifas solo de las unidades que aparecen libres (`leerTarifas`/`cotizar`). Una lectura fallida o incompleta lanza error: la UI muestra «no pudimos verificar alternativas» con WhatsApp y **ninguna** alternativa. Con capacidad insuficiente en todo el catálogo no consulta nada.

**Selección en pantalla.** Buscador: «Buscar estas fechas» carga las fechas y ejecuta una búsqueda nueva completa (disponibilidad + precios). Ficha: otras unidades → «Ver y verificar» (enlace a su ficha con fechas, huéspedes y total cotizado; la ficha vuelve a verificar al llegar); misma unidad en otras fechas → «Usar estas fechas» (cambia el formulario, avisa y exige pulsar «Verificar disponibilidad»; no avanza solo).

**USD.** `UsdEstimate` (Lote 2/3) junto a cada total en CLP, solo en en/de/pt y con tipo de cambio vigente; sin fechas seleccionadas se mantiene «Desde». **El chatbot sigue en CLP** (hoy no maneja USD; ver riesgos).

**Chatbot.** Los marcadores aceptan el campo opcional `"personas":N`. Solo cuando la unidad consultada está ocupada (`VERIFICAR`/`COTIZAR`) o no queda ninguna libre (`LISTAR`) y hay `personas` válidas, el **servidor** calcula las alternativas con lecturas estrictas (conteo exacto, **sin** respaldo a tarifa base) y hace una segunda llamada al modelo con el bloque «ALTERNATIVAS VERIFICADAS POR EL SISTEMA» (mismo idioma del huésped; prohíbe cambiar montos/fechas, inventar dormitorios, combinar unidades o prometer reservas). **Guardia**: si la respuesta del modelo incluye marcadores o un monto en pesos distinto del total/promedio verificados, se descarta y se envía el texto determinístico (español) con los mismos datos. Si falla la segunda llamada, mismo texto determinístico. Sin `personas`, con grupo mayor a toda unidad, o ante cualquier error de lectura → comportamiento previo intacto.

## 4. Medición (sin cambiar el esquema)

Se aprovecha la infraestructura de GA4 del Lote 4 (no `core_search_log`): dos eventos nuevos en `src/lib/analytics.js`.

| Evento | Parámetros (todos agregados) | Cuándo |
|---|---|---|
| `view_alternatives` | `search_source` (`web_home`/`web_trek`/`web_unit`), `alt_stage` (`other_units`/`nearby_dates`), `alt_count` | una vez por presentación; la instancia oculta de la ficha (hay dos widgets montados) no mide |
| `select_alternative` | `search_source`, `alt_stage`, `alt_position`, `alt_shift_days` (valor absoluto), `alt_same_unit` | un clic = un evento |

Sin fechas exactas, unidades, importes, ids de búsqueda ni datos personales (la prueba `alternativas-medicion.spec.js` lo verifica). **Dimensiones personalizadas por registrar en GA4** (ámbito Evento; no se tocó GA4): `alt_stage`, `alt_count`, `alt_position`, `alt_shift_days`, `alt_same_unit`.
Para el chatbot no hay medición nueva: queda registrado en logs de la función (`alternativas: estado=… etapa=… n=…`). Una medición persistente (alternativas ofrecidas/seleccionadas por fuente, conversión) **requiere modificar el esquema**: la propuesta está en `docs/LOTE5-PROPUESTA-ESQUEMA.md`, **separada y sin migración**.

## 5. Pruebas

| Archivo | Cubre |
|---|---|
| `tests/alternativas.test.mjs` (20) | núcleo: orden, máximo 3, ±5 días, fechas pasadas, mismas noches, capacidad exacta y desconocida, sin precio, México (11 personas), sin alternativas, entradas inválidas, determinismo |
| `tests/alternativas-web.test.mjs` (14) | lectores web con cliente PostgREST falso: una lectura de reservas y una de tarifas, rango ampliado, inquiry vencida/vigente, límite de filas (paginación), fallo de disponibilidad/tarifas (lanza), noche sin precio, México sin lecturas, estadía de 55 noches |
| `tests/whatsapp-bot-alternativas.test.mjs` (15) | handler real del bot: VERIFICAR/COTIZAR/LISTAR, fechas cercanas, México, sin `personas` (valores inválidos), monto inventado → texto determinístico, segunda llamada fallida, fallo de tarifas/recorte de lectura → camino previo, camino feliz sin lecturas, interruptor, prompt 5i, guardia de montos |
| `tests/e2e/lote5.spec.js` (19 × escritorio/móvil) | buscador, selección y nueva verificación, USD, 4 idiomas, México, sin alternativas, sin fechas pasadas, fallos, ficha (otras unidades, capacidad exacta, fechas cercanas + «Usar estas fechas» + verificar, exceso de capacidad, respuesta obsoleta) |
| `tests/e2e/alternativas-medicion.spec.js` (4) | un `view_alternatives` por presentación (también con dos widgets), `select_alternative`, sin PII ni fechas/unidades/importes. Build propio (`dist-ga`, puerto 4175, GA4 ficticio) |

Resultado final: `npm test` **257/257** (incluye `search-log-sql` con PostgreSQL embebido); `npx playwright test` **216 passed** (escritorio, móvil, envío aislado y medición); `vite build` correcto. Aislamiento de red, medición de pagos, USD y recursión del chatbot sin cambios (sus pruebas pasan).

## 6. Rendimiento

- **Camino feliz (hay disponibilidad): 0 consultas y 0 llamadas extra.** El código nuevo solo corre al no haber disponibilidad / unidad ocupada.
- Búsqueda general sin disponibilidad: +1 lectura de reservas (rango ampliado) y, si alguna unidad aparece libre, +1 de tarifas; el catálogo se reutiliza. Se presenta primero el resultado vacío y las alternativas cargan aparte (no bloquean).
- Ficha: +1 catálogo, +1 reservas, +≤1 tarifas por intento. En la carga con parámetros de URL ambos widgets (móvil y escritorio) verifican, así que las lecturas de catálogo/reservas se repiten una vez (las tarifas comparten la lectura en vuelo del Lote 3).
- Chatbot: +2 lecturas (reservas y tarifas) y **+1 llamada al modelo** solo en los casos con alternativas (antes, `COTIZAR` ocupado y `LISTAR` vacío respondían sin segunda llamada). Latencia añadida ≈ una llamada al modelo (tope 15 s, con respaldo determinístico).
- Bundle: sin dependencias nuevas (componente + núcleo + dos eventos); el aumento de tamaño no se midió contra `main`.

## 7. Riesgos y límites

1. **El chatbot depende de que el modelo emita `personas`**; si no lo hace no hay alternativas (falla segura). Hay que vigilar logs tras desplegar.
2. La guardia de montos valida solo importes (y marcadores); no interpreta fechas ni nombres de unidad escritos por el modelo. Para ello el bloque es explícito y el texto determinístico es el respaldo.
3. Textos determinísticos del bot en español (igual que el resto de sus respaldos); la respuesta normal sale en el idioma del huésped.
4. USD no aparece en el chatbot (no existía antes). Decisión pendiente si se quiere.
5. Una alternativa puede quedar desactualizada entre su presentación y su selección: por diseño siempre se **vuelve a verificar** al seleccionar.
6. Etapa 1 (otras unidades) excluye las fechas cercanas cuando existe al menos una unidad libre, tal como pide el criterio; una unidad idéntica en fechas cercanas no se muestra en ese caso.
7. Una consulta (`inquiry`) vigente bloquea 4 h (2 h última hora) igual que el resto del sistema.
8. No se probó contra Supabase real, Deno ni producción (no hay entorno autorizado): el bot se prueba con su handler real en Node y el cliente simulado; el TypeScript del bot no pudo pasar `deno check` (sin Deno).

## 8. Interruptores y rollback

- **Web**: `VITE_ALTERNATIVAS=false` (compilación) apaga la función; rollback completo = revertir el merge del PR (no hay esquema ni datos).
- **Chatbot**: `ALTERNATIVAS_ENABLED=false` en la función `whatsapp-bot` (vale desde la siguiente invocación, sin redeploy); rollback de código = redeploy de la versión previa (`supabase functions deploy whatsapp-bot` empaqueta `_shared/alternativas.ts`).
- GA4: los eventos nuevos no afectan a los existentes; dejar sin registrar las dimensiones equivale a no medir.
- Despliegue sugerido (solo con autorización): revisión independiente → merge → deploy web → deploy `whatsapp-bot` → observar logs `alternativas:` y GA4 `view_alternatives`.
