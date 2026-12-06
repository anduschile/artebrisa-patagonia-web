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

**Chatbot (revisado tras la primera revisión independiente).** Los marcadores aceptan los campos opcionales `"personas":N` e `"idioma":"es|en|de|pt"`. Solo cuando la unidad consultada está ocupada (`VERIFICAR`/`COTIZAR`) o no queda ninguna libre (`LISTAR`) y hay `personas` válidas, el **servidor** calcula las alternativas con lecturas estrictas (conteo exacto, **sin** respaldo a tarifa base).

- **Plantilla determinística, no texto libre del modelo.** La lista comercial (unidad, fechas, noches, desplazamiento, capacidad, total en CLP y orden) la arma siempre el servidor, en el idioma del huésped (es/en/de/pt). El modelo **no recibe** la lista: solo escribe una introducción de 1–2 frases. `introValida` la rechaza si tiene cifras, signos de peso, fechas, nombres o códigos de unidad, marcadores, enlaces, viñetas, más de 400 caracteres, o palabras de dormitorios, combinación o promesa de reserva/bloqueo. Si no es válida, o la segunda llamada falla, se usa la introducción localizada del servidor. Así el modelo no puede cambiar ni confundir unidades, fechas, noches, capacidad ni precios.
- **Falta el total de personas.** Si hay alternativas activas y el marcador no trae `personas` válidas, el bot lo pide con naturalidad (texto fijo localizado en `COTIZAR`/`LISTAR`; instrucción al modelo en `VERIFICAR`) sin inventar el dato ni derivar a una persona.
- Con grupo mayor a toda unidad, o ante cualquier error de lectura → comportamiento previo intacto.

## 4. Medición (sin cambiar el esquema)

Se aprovecha la infraestructura de GA4 del Lote 4 (no `core_search_log`): dos eventos nuevos en `src/lib/analytics.js`.

| Evento | Parámetros (todos agregados) | Cuándo |
|---|---|---|
| `view_alternatives` | `search_source` (`web_home`/`web_trek`/`web_unit`), `alt_stage` (`other_units`/`nearby_dates`), `alt_count` | una vez por presentación; la instancia oculta de la ficha (hay dos widgets montados) no mide |
| `select_alternative` | `search_source`, `alt_stage`, `alt_position`, `alt_shift_days` (valor absoluto), `alt_same_unit` | un clic = un evento |

Sin fechas exactas, unidades, importes, ids de búsqueda ni datos personales (la prueba `alternativas-medicion.spec.js` lo verifica). **No se creó ninguna dimensión ni se modificó GA4.**

**Dimensiones personalizadas propuestas (ámbito Evento) y por qué cada una:** GA4 solo permite reportar un parámetro de evento personalizado si se registra como dimensión (y hay un tope de 50 dimensiones de evento por propiedad; se proponen 5 nuevas, `search_source` ya existe desde el Lote 4).

| Dimensión | Para qué sirve | Sin ella |
|---|---|---|
| `alt_stage` (`other_units`/`nearby_dates`) | saber qué tipo de alternativa se ofrece y cuál convierte (cambiar de unidad vs cambiar de fechas) | no se puede decidir qué regla comercial afinar |
| `alt_count` (1–3) | cuántas opciones se mostraron; relaciona la oferta con la selección | no se distingue «pocas opciones» de «no gustaron» |
| `alt_position` (1–3) | verificar que el orden (cercanía → precio → capacidad) pone lo mejor primero | no se valida el ranking |
| `alt_shift_days` (0–5, absoluto) | cuánto desplazamiento de fechas aceptan los huéspedes; calibra la ventana de ±5 días | la ventana queda sin evidencia |
| `alt_same_unit` (booleano) | separa «misma unidad en otras fechas» de «otra unidad» en la ficha | se confunden dos comportamientos distintos |

Los cinco son agregados de baja cardinalidad (ninguno identifica a una persona ni lleva fechas, unidades o importes). Si se prefiere no registrar todas, el mínimo útil es `alt_stage` + `alt_position`; dejar las dimensiones sin registrar equivale a no medir sin afectar nada más.
Para el chatbot no hay medición nueva: queda registrado en logs de la función (`alternativas: estado=… etapa=… n=…`). Una medición persistente (alternativas ofrecidas/seleccionadas por fuente, conversión) **requiere modificar el esquema**: la propuesta está en `docs/LOTE5-PROPUESTA-ESQUEMA.md`, **separada y sin migración**.

## 5. Pruebas

| Archivo | Cubre |
|---|---|
| `tests/alternativas.test.mjs` (20) | núcleo: orden, máximo 3, ±5 días, fechas pasadas, mismas noches, capacidad exacta y desconocida, sin precio, México (11 personas), sin alternativas, entradas inválidas, determinismo |
| `tests/alternativas-web.test.mjs` (14) | lectores web con cliente PostgREST falso: una lectura de reservas y una de tarifas, rango ampliado, inquiry vencida/vigente, límite de filas (paginación), fallo de disponibilidad/tarifas (lanza), noche sin precio, México sin lecturas, estadía de 55 noches |
| `tests/whatsapp-bot-alternativas.test.mjs` (15) | handler real del bot: VERIFICAR/COTIZAR/LISTAR, fechas cercanas, México, sin `personas` (valores inválidos), monto inventado → texto determinístico, segunda llamada fallida, fallo de tarifas/recorte de lectura → camino previo, camino feliz sin lecturas, interruptor, prompt 5i, guardia de montos |
| `tests/e2e/lote5.spec.js` (19 × escritorio/móvil) | buscador, selección y nueva verificación, USD, 4 idiomas, México, sin alternativas, sin fechas pasadas, fallos, ficha (otras unidades, capacidad exacta, fechas cercanas + «Usar estas fechas» + verificar, exceso de capacidad, respuesta obsoleta) |
| `tests/e2e/alternativas-medicion.spec.js` (4) | un `view_alternatives` por presentación (también con dos widgets), `select_alternative`, sin PII ni fechas/unidades/importes. Build propio (`dist-ga`, puerto 4175, GA4 ficticio) |

Resultado final (tras la revisión): `npm test` **262/262 correctas** (incluye `search-log-sql` con PostgreSQL embebido, el interruptor web con Vite SSR y las regresiones de recursión del chatbot); `npx playwright test` **218/218 correctas** (con 3 trabajadores; con el paralelismo por defecto de 8 trabajadores aparecieron 1–2 fallos distintos por corrida, tiempos de espera de 10 s en pruebas de Lotes anteriores, que pasan en solitario y repetidas; es saturación de la máquina, no un fallo funcional); `vite build` correcto. Pruebas añadidas en la revisión: escenario de fin de año (4 adultos, 31-dic → 2-ene; alternativas 30-dic → 1-ene: Chilco $200.000, Lupino $200.000, Ciruelillo $240.000, datos simulados; se conserva la prueba de 11 huéspedes), textos de respaldo en 4 idiomas, validación de la introducción, pregunta de personas, interruptor del bot en los tres marcadores (`ALTERNATIVAS_ENABLED=false` restaura exactamente el texto previo, el número de llamadas al modelo y no pide personas), interruptor web (`tests/alternativas-interruptor.test.mjs` y `tests/e2e/alternativas-interruptor.spec.js`, build con `VITE_ALTERNATIVAS=false`).

## 6. Rendimiento (medido contra `origin/main`)

- **Bundle** (suma de todos los `.js` de `dist`, mismo `vite build`): main 986.477 B (291.842 B gzip) → Lote 5 1.002.762 B (297.349 B gzip): **+16,3 KB (+1,7 %) / +5,5 KB gzip (+1,9 %)**. El grueso entra en el chunk principal (+14 KB: núcleo, lector, componente y textos de 4 idiomas) y en la ficha (+1,9 KB). **Sin dependencias nuevas** (`package.json` y lockfile sin cambios).
- **Camino feliz (hay disponibilidad): 0 consultas y 0 llamadas extra** (verificado por Playwright: una sola lectura de reservas).
- Búsqueda general sin disponibilidad: +1 lectura de reservas (rango ampliado) y, si alguna unidad aparece libre, +1 de tarifas; el catálogo se reutiliza. Ficha: +1 catálogo, +1 reservas, +≤1 tarifas por intento (con parámetros de URL ambos widgets verifican, así que catálogo/reservas se repiten una vez).
- **Cómputo**: la selección y el orden de alternativas (20 unidades, 400 reservas, ±5 días) toman ~0,5 ms (p50) y ~1,2 ms (p95) en Node; el costo real es la latencia de las 2 lecturas adicionales de red (no medida contra Supabase real).
- **Chatbot**: +2 lecturas (reservas y tarifas) y **+1 llamada al modelo** solo en los casos con alternativas (antes `COTIZAR` ocupado y `LISTAR` vacío no hacían segunda llamada). Ahora la llamada pide solo una introducción (`max_tokens` 300 en vez de 1024, sin lista en el prompt), por lo que debería ser más corta que en la primera versión; no se midió contra Anthropic real.

## 7. Riesgos y límites

1. **El chatbot depende de que el modelo emita `personas`** (y `idioma`); sin `personas` pide el dato y no ofrece nada; sin `idioma` la plantilla sale en español aunque el huésped escriba en otro idioma (la introducción del modelo sí saldría en el suyo → mensaje mixto). Vigilar logs tras desplegar.
2. La introducción del modelo se valida con reglas léxicas (sin cifras, nombres, promesas), no se interpreta semánticamente: un texto sin cifras ni palabras vedadas pero poco acertado puede pasar. La parte comercial no depende de él.
3. Los textos fijos de «sin disponibilidad» de `COTIZAR`/`LISTAR` previos al lote siguen en español (solo se localiza lo nuevo y, vía `idioma`, la pregunta de personas).
4. USD no aparece en el chatbot (no existía antes). Decisión pendiente si se quiere.
5. Una alternativa puede quedar desactualizada entre su presentación y su selección: por diseño siempre se **vuelve a verificar** al seleccionar.
6. Etapa 1 (otras unidades) excluye las fechas cercanas cuando existe al menos una unidad libre, tal como pide el criterio.
7. Una consulta (`inquiry`) vigente bloquea 4 h (2 h última hora) igual que el resto del sistema.
8. No se probó contra Supabase real, Anthropic real ni producción: el bot se prueba con su handler real en Node y clientes simulados.
9. **Validación con Deno (aislada, sin tocar el repo ni producción)**: Deno 2.9.6 instalado vía npm en una carpeta temporal fuera del proyecto. `deno check` de `_shared/alternativas.ts` y `whatsapp-bot/alternativas.ts`: **sin errores**. `deno check` de `whatsapp-bot/index.ts` (con `nodeModulesDir: auto` para resolver los tipos de las dependencias remotas): 3 errores `TS7006` (parámetro `r` implícito `any`) en las líneas 215, 709 y 966, **código previo al Lote 5** (no tocado por este lote); ninguno en el código nuevo. Queda **pendiente** una validación completa en el entorno de funciones de Supabase (`supabase functions serve` / despliegue de prueba) y no debe darse por aprobada.

## 8. Interruptores y rollback

- **Web**: `VITE_ALTERNATIVAS=false` (compilación; probado con un build dedicado: sin tarjetas, sin lecturas extra, mismo mensaje de siempre) apaga la función; rollback completo = revertir el merge del PR (no hay esquema ni datos).
- **Chatbot**: `ALTERNATIVAS_ENABLED=false` en la función `whatsapp-bot` (vale desde la siguiente invocación, sin redeploy; probado en los tres marcadores: restaura el texto, las llamadas al modelo y la ausencia de pregunta de personas previos); rollback de código = redeploy de la versión previa (`supabase functions deploy whatsapp-bot` empaqueta `_shared/alternativas.ts`).
- GA4: los eventos nuevos no afectan a los existentes; dejar sin registrar las dimensiones equivale a no medir.
- Despliegue sugerido (solo con autorización): revisión independiente → merge → deploy web → deploy `whatsapp-bot` → observar logs `alternativas:` y GA4 `view_alternatives`.

## 9. Verificaciones previas a la publicación de la rama

- Diff acumulado contra `origin/main` revisado; solo archivos del lote (ningún archivo previo sin seguimiento, `.env`, ni credenciales).
- Escaneo de secretos del diff (patrones de claves Anthropic/Stripe/AWS, JWT, claves privadas, URLs de Supabase, IDs de GA4/Twilio, teléfonos): sin hallazgos; las únicas coincidencias son nombres de variables de entorno en documentación y el ID de GA4 ficticio `G-E2EFICTICIO` de las pruebas.
- Vista previa de Vercel: el proyecto `artebrisa-patagonia-web` tiene `VITE_READ_ONLY` definido **solo para Preview** (consulta de solo lectura, sin descifrar: no se verificó el valor `true`, que consta como confirmado visualmente el 5-dic-2026 en `docs/LOTE2-DISPONIBILIDAD-CAPACIDAD.md`). `VITE_ALTERNATIVAS` **no existe** en ningún entorno (la función queda activa al desplegar, sin cambiar variables). El lote no toca `previewGuard`, ni escrituras, ni variables; las pruebas `preview-guard` y el aislamiento de red siguen en verde.
