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
| Casos históricos | **Estrés (11 personas):** 4 departamentos, 17–18 dic, 11 personas. Es una prueba de estrés (grupo mayor que la unidad individual más grande): el sistema **no combina unidades** y, en el bot, deriva a Karina (sección 11). **Caso real de México:** 4 adultos, del 31-dic-2026 al 2-ene-2027. Lo cubre el escenario de fin de año (alternativa 30-dic → 1-ene: Chilco $200.000, Lupino $200.000, Ciruelillo $240.000; datos simulados), en `tests/whatsapp-bot-alternativas.test.mjs`, prueba «caso histórico fin de año: 4 adultos, 31-dic → 2-ene…». |
| Pruebas | `@playwright/test` y `embedded-postgres` no estaban instalados en `node_modules` de este equipo (el `search-log-sql` fallaba por eso, antes de este lote); se instalaron con `npm install` (lockfile sin cambios). |

## 2. Reglas comerciales implementadas

1. **Otras unidades, mismas fechas** (con o sin una unidad concreta consultada; la consultada se excluye). Tienen prioridad sobre cualquier cambio de fechas: si las unidades pedidas están ocupadas pero otras aptas están libres, se ofrecen estas antes de buscar fechas cercanas (corregido en la segunda revisión: antes esta etapa exigía una unidad consultada).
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

**Chatbot (revisado tras la primera revisión independiente).** Los marcadores aceptan los campos opcionales `"personas":N` e `"idioma":"es|en|de|pt"`. Solo cuando la unidad consultada está ocupada (`VERIFICAR`/`COTIZAR`), no queda ninguna libre (`LISTAR`) o **las libres no tienen capacidad conocida y suficiente para el grupo** (`LISTAR`, filtro determinístico) y hay `personas` válidas, el **servidor** calcula las alternativas con lecturas estrictas (conteo exacto, **sin** respaldo a tarifa base).

- **Mensaje 100 % determinístico, sin llamada adicional al modelo (segunda revisión).** Introducción, lista (unidad, fechas, noches, desplazamiento, capacidad, total en CLP y orden) y cierre salen de plantillas del servidor en el idioma del huésped (es/en/de/pt, campo `idioma` del marcador). Se eliminaron la segunda llamada a Claude para la introducción, `introValida` y `promptIntroduccion`: el modelo no redacta, completa ni «respalda» alternativas, de modo que no puede cambiar ni confundir unidades, fechas, noches, capacidad ni precios, ni mezclar idiomas dentro del mensaje.
- **Error de verificación ≠ ausencia de disponibilidad.** Tres desenlaces distintos y localizados: lista de alternativas verificadas; «no encontré alternativas verificadas para tu grupo» (ausencia real, incluida la capacidad insuficiente en todo el catálogo); y «no pude verificar alternativas, prefiero no ofrecer opciones sin confirmar» (lectura fallida/incompleta). En ningún caso el modelo improvisa alternativas con el bloque de contexto.
- **Capacidad combinada con disponibilidad.** En `LISTAR`, si hay unidades libres pero ninguna con capacidad entera ≥ personas, se buscan alternativas (otras unidades aptas en las mismas fechas, luego fechas cercanas); nunca se ofrece una unidad que no cabe ni se combinan unidades. Sin `personas` o con el interruptor apagado se mantiene el camino previo.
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
| `tests/alternativas.test.mjs` (24) | núcleo: orden, máximo 3, ±5 días, fechas pasadas, mismas noches, capacidad exacta y desconocida, sin precio, México (11 personas), sin alternativas, entradas inválidas, determinismo |
| `tests/alternativas-web.test.mjs` (14) | lectores web con cliente PostgREST falso: una lectura de reservas y una de tarifas, rango ampliado, inquiry vencida/vigente, límite de filas (paginación), fallo de disponibilidad/tarifas (lanza), noche sin precio, México sin lecturas, estadía de 55 noches |
| `tests/whatsapp-bot-alternativas.test.mjs` (13) y `whatsapp-bot-alternativas-r2.test.mjs` (11) | handler real del bot: VERIFICAR/COTIZAR/LISTAR, fechas cercanas, México, sin `personas` (valores inválidos), monto inventado → texto determinístico, segunda llamada fallida, fallo de tarifas/recorte de lectura → camino previo, camino feliz sin lecturas, interruptor, prompt 5i, guardia de montos |
| `tests/e2e/lote5.spec.js` (19 × escritorio/móvil) | buscador, selección y nueva verificación, USD, 4 idiomas, México, sin alternativas, sin fechas pasadas, fallos, ficha (otras unidades, capacidad exacta, fechas cercanas + «Usar estas fechas» + verificar, exceso de capacidad, respuesta obsoleta) |
| `tests/e2e/alternativas-medicion.spec.js` (4) | un `view_alternatives` por presentación (también con dos widgets), `select_alternative`, sin PII ni fechas/unidades/importes. Build propio (`dist-ga`, puerto 4175, GA4 ficticio) |

Resultado final (tras la revisión): `npm test` **272/272 correctas** (incluye `search-log-sql` con PostgreSQL embebido, el interruptor web con Vite SSR y las regresiones de recursión del chatbot); `npx playwright test` **232/232 correctas** (con 3 trabajadores; con el paralelismo por defecto de 8 trabajadores aparecieron 1–2 fallos distintos por corrida, tiempos de espera de 10 s en pruebas de Lotes anteriores, que pasan en solitario y repetidas; es saturación de la máquina, no un fallo funcional); `vite build` correcto; `deno check` de `index.ts` sin errores. Pruebas añadidas en la revisión: escenario de fin de año (4 adultos, 31-dic → 2-ene; alternativas 30-dic → 1-ene: Chilco $200.000, Lupino $200.000, Ciruelillo $240.000, datos simulados; se conserva la prueba de 11 huéspedes), textos de respaldo en 4 idiomas, validación de la introducción, pregunta de personas, interruptor del bot en los tres marcadores (`ALTERNATIVAS_ENABLED=false` restaura exactamente el texto previo, el número de llamadas al modelo y no pide personas), interruptor web (`tests/alternativas-interruptor.test.mjs` y `tests/e2e/alternativas-interruptor.spec.js`, build con `VITE_ALTERNATIVAS=false`).

## 6. Rendimiento (medido contra `origin/main`)

- **Bundle** (suma de todos los `.js` de `dist`, mismo `vite build`): main 986.477 B (291.842 B gzip) → Lote 5 1.002.762 B (297.349 B gzip): **+16,3 KB (+1,7 %) / +5,5 KB gzip (+1,9 %)**. El grueso entra en el chunk principal (+14 KB: núcleo, lector, componente y textos de 4 idiomas) y en la ficha (+1,9 KB). **Sin dependencias nuevas** (`package.json` y lockfile sin cambios).
- **Camino feliz (hay disponibilidad): 0 consultas y 0 llamadas extra** (verificado por Playwright: una sola lectura de reservas).
- Búsqueda general sin disponibilidad: +1 lectura de reservas (rango ampliado) y, si alguna unidad aparece libre, +1 de tarifas; el catálogo se reutiliza. Ficha: +1 catálogo, +1 reservas, +≤1 tarifas por intento (con parámetros de URL ambos widgets verifican, así que catálogo/reservas se repiten una vez).
- **Cómputo**: la selección y el orden de alternativas (20 unidades, 400 reservas, ±5 días) toman ~0,5 ms (p50) y ~1,2 ms (p95) en Node; el costo real es la latencia de las 2 lecturas adicionales de red (no medida contra Supabase real).
- **Chatbot**: +2 lecturas (reservas y tarifas) solo en los casos con alternativas y **0 llamadas adicionales al modelo** (se eliminó la de la introducción en la segunda revisión; `VERIFICAR` ocupado, que ya hacía segunda llamada, deja de hacerla cuando hay desenlace de alternativas). La latencia añadida es solo la de las dos lecturas; no se midió contra Supabase real.

## 7. Riesgos y límites

1. **El chatbot depende de que el modelo emita `personas`** (y `idioma`); sin `personas` pide el dato y no ofrece nada; sin `idioma` válido la plantilla sale completa en español aunque el huésped escriba en otro idioma (ya no hay mezcla de idiomas dentro de un mismo mensaje, pero el idioma puede ser el equivocado). Vigilar logs tras desplegar.
2. Los marcadores `personas` e `idioma` los emite el modelo: un valor erróneo (p. ej. personas mal inferidas) cambia la capacidad filtrada. Mitigación: solo se aceptan enteros 1–99 y el servidor verifica todo lo demás.
3. Los textos fijos de «sin disponibilidad» de `COTIZAR`/`LISTAR` previos al lote siguen en español (solo se localiza lo nuevo y, vía `idioma`, la pregunta de personas).
4. USD no aparece en el chatbot (no existía antes). Decisión pendiente si se quiere.
5. Una alternativa puede quedar desactualizada entre su presentación y su selección: por diseño siempre se **vuelve a verificar** al seleccionar.
6. Etapa 1 (otras unidades) excluye las fechas cercanas cuando existe al menos una unidad libre, tal como pide el criterio.
7. Una consulta (`inquiry`) vigente bloquea 4 h (2 h última hora) igual que el resto del sistema.
8. No se probó contra Supabase real, Anthropic real ni producción: el bot se prueba con su handler real en Node y clientes simulados.
9. **Validación con Deno (aislada, sin tocar el repo ni producción)**: Deno 2.9.6 instalado vía npm en una carpeta temporal fuera del proyecto. `deno check` de `_shared/alternativas.ts` y `whatsapp-bot/alternativas.ts`: **sin errores**. `deno check` de `whatsapp-bot/index.ts` (con `nodeModulesDir: auto`): tras la segunda revisión **sin errores** (los 3 `TS7006` previos —parámetro `r` en `overrides?.forEach` y en dos `.filter` de conflictos— se resolvieron solo con tipado de los parámetros, sin cambiar el comportamiento). Queda **pendiente** una validación completa en el entorno de funciones de Supabase (`supabase functions serve` / despliegue de prueba) y no debe darse por aprobada.

## 8. Interruptores y rollback

> **Por defecto ambos interruptores están ENCENDIDOS si no se configuran**: la web solo se apaga con `VITE_ALTERNATIVAS=false` en la compilación y el bot solo con `ALTERNATIVAS_ENABLED=false` (cualquier otro valor, o su ausencia, deja la función activa). Por eso la secuencia de lanzamiento exige configurarlos en `false` antes de fusionar.
>
> **Consecuencia de `ALTERNATIVAS_ENABLED=false`**: además de las alternativas, apaga la derivación de grupos grandes a Karina y el filtro de capacidad de `LISTAR_PRECIOS` (ver sección 11). Con el interruptor apagado el bot **vuelve a poder cotizar o verificar unidades donde el grupo no cabe**, como antes del lote; solo la instrucción 6c del prompt (que el modelo derive con `##DERIVAR##`) sigue protegiendo ese caso.

- **Web**: `VITE_ALTERNATIVAS=false` (compilación; probado con un build dedicado: sin tarjetas, sin lecturas extra, mismo mensaje de siempre) apaga la función; rollback completo = revertir el merge del PR (no hay esquema ni datos).
- **Chatbot**: `ALTERNATIVAS_ENABLED=false` en la función `whatsapp-bot` (vale desde la siguiente invocación, sin redeploy; probado en los tres marcadores: restaura el texto, las llamadas al modelo y la ausencia de pregunta de personas previos); rollback de código = redeploy de la versión previa (`supabase functions deploy whatsapp-bot` empaqueta `_shared/alternativas.ts`).
- GA4: los eventos nuevos no afectan a los existentes; dejar sin registrar las dimensiones equivale a no medir.
- **Secuencia de lanzamiento apagado** (cada paso solo con autorización expresa):
  1. Configurar **ANTES de fusionar** `VITE_ALTERNATIVAS=false` (Vercel, producción) y `ALTERNATIVAS_ENABLED=false` (secreto de la función `whatsapp-bot`).
  2. Fusionar, desplegar la web y desplegar `whatsapp-bot`. Con ambos apagados esto solo verifica que la función arranca y que nada cambió. Observar 24 a 48 horas los correos de alerta técnica y las respuestas de respaldo del guardián 12b.
  3. Encender **primero el bot** (cambio en caliente, sin redeploy). Probar desde un número propio con fechas futuras y el escenario de México. El bot no crea reservas ni pagos en estos marcadores.
  4. Encender **la web después** (requiere un nuevo despliegue, porque es un interruptor de compilación). Registrar antes las dimensiones de GA4.
  Requisitos previos al paso 3: sección 12 (derivación a humano) y GA4 (sección 12, punto e).

## 9. Verificaciones previas a la publicación de la rama

- Diff acumulado contra `origin/main` revisado; solo archivos del lote (ningún archivo previo sin seguimiento, `.env`, ni credenciales).
- Escaneo de secretos del diff (patrones de claves Anthropic/Stripe/AWS, JWT, claves privadas, URLs de Supabase, IDs de GA4/Twilio, teléfonos): sin hallazgos; las únicas coincidencias son nombres de variables de entorno en documentación y el ID de GA4 ficticio `G-E2EFICTICIO` de las pruebas.
- Vista previa de Vercel: el proyecto `artebrisa-patagonia-web` tiene `VITE_READ_ONLY` definido **solo para Preview** (consulta de solo lectura, sin descifrar: no se verificó el valor `true`, que consta como confirmado visualmente el 5-dic-2026 en `docs/LOTE2-DISPONIBILIDAD-CAPACIDAD.md`). `VITE_ALTERNATIVAS` **no existe** en ningún entorno (la función queda activa al desplegar, sin cambiar variables). El lote no toca `previewGuard`, ni escrituras, ni variables; las pruebas `preview-guard` y el aislamiento de red siguen en verde.


## 10. Segunda revisión independiente (commit posterior a `2fd15e7`)

Hallazgos y resolución (todos con prueba; las contrapruebas se ejecutaron contra el código anterior y fallaron antes de la corrección):

| # | Hallazgo | Corrección | Pruebas |
|---|---|---|---|
| 1 | Las otras unidades en las fechas originales solo se buscaban con `unidadSolicitadaId`; en `LISTAR` (sin unidad) se saltaba a fechas cercanas | Etapa 1 siempre activa (excluye solo la consultada, si existe) | `alternativas.test.mjs` (núcleo sin unidad consultada); bot r2 «1)» (2 casos) |
| 2 | Con unidades libres pero demasiado pequeñas el bot no buscaba alternativas | `ningunaLibreCabe()` determinístico (capacidad entera conocida ≥ personas) antes de listar precios; situación `grupo` | bot r2 «2)» (6 casos: no caben, pedidas explícitas, no cabe en el catálogo, sí cabe → flujo normal, sin personas → previo) |
| 3 | `SearchWidget` mostraba/seleccionaba alternativas de una búsqueda anterior | Cada conjunto lleva su `busqueda` (fechas+huéspedes); cualquier cambio del formulario lo invalida (`altSeq`), se ignoran respuestas pendientes, solo se renderiza si coincide con el formulario y se selecciona con los huéspedes calculados. `ReservationWidget`: token propio por consulta + clave de estadía en cada conjunto | `tests/e2e/alternativas-obsoletas.spec.js` (7 × 2 proyectos); 3 pruebas del buscador fallan con el componente anterior |
| 4 | Llamada adicional a Claude solo para la introducción | Eliminada; plantillas en 4 idiomas; error ≠ sin disponibilidad | bot r2 «4)» y `whatsapp-bot-alternativas.test.mjs` |
| 5 | Fechas originales pasadas/inválidas; escrituras; TS7006 | Núcleo y lectores (web/bot) devuelven `entrada_invalida` si `checkIn < hoy`; prueba estática de que ninguna pieza escribe (`insert/update/upsert/delete/rpc/fetch`); tipado de 3 parámetros | `alternativas.test.mjs`, `alternativas-web.test.mjs`, `deno check` limpio |

Nota sobre la contraprueba de `ReservationWidget`: su invalidación por generación ya existía; el token por consulta y la clave de estadía son un endurecimiento para consultas repetidas dentro de la misma generación y no cambia ningún resultado observable en las pruebas, por lo que no hay una prueba que falle antes de ese cambio concreto (las pruebas de la ficha confirman que el comportamiento se mantiene).

## 11. Ajuste comercial de cierre (sobre `ff2dd50`)

| # | Punto | Corrección | Pruebas |
|---|---|---|---|
| 1 | Grupo mayor que la unidad individual más grande: sugerir otras fechas no lo soluciona | El bot **deriva a Karina** con el mecanismo existente (conversación a `human` + correo y WhatsApp con la plantilla de derivación; mismo destino que `##DERIVAR##` de la instrucción 6c). No calcula, cotiza ni garantiza combinaciones. **Sin alerta técnica a José** (consulta comercial legítima). Una sola derivación por turno (`grupoGrandeDerivado`) y, con la conversación ya en `human`, el bot no responde ni vuelve a avisar. Aplica en `LISTAR_PRECIOS`, `COTIZAR` y `VERIFICAR_DISPONIBILIDAD` cuando el modelo informa `personas` (total que ocupa plaza, criterio 6b). Texto en es/en/de/pt (`textoGrupoGrande`). | `whatsapp-bot-alternativas-r3.test.mjs`: caso México (11 personas), 4 idiomas sin mezcla, sin reservas/pagos/llamadas externas/alerta a José, sin duplicar, control con 6 personas e interruptor apagado |
| 2 | Filtro por capacidad en `LISTAR_PRECIOS` | Con `personas` conocido y disponibilidad verificada, **antes de cotizar** se descartan las unidades libres sin capacidad entera conocida ≥ personas; el modelo sólo recibe precios de las aptas y una nota «libres pero no admiten al grupo: no las cotices ni las ofrezcas». Sin `personas` o con `ALTERNATIVAS_ENABLED=false` no se filtra (comportamiento previo). Si ninguna cabe se siguen buscando alternativas. | r3: 6 personas con CAB1 (6), CAB2 (4), TINY1 (2) libres → sólo CAB1 se cotiza; sin personas → sin filtro |
| 2b | Introducción contradictoria | Si la alternativa es una unidad apta libre en las **mismas fechas** y la situación es «ninguna» o «grupo», la introducción es neutral («Para tu grupo … encontré estas unidades libres con capacidad suficiente:»); ya no afirma que no hay ninguna unidad libre. | r3 (4 idiomas × 2 situaciones) |
| 3 | «Sin disponibilidad» cambiaba al editar el formulario | `SearchWidget` muestra el texto, el enlace de exceso de capacidad y la cabecera con los datos de la **búsqueda ejecutada** (`stay`), no con el formulario. Además la rama de exceso de capacidad no actualizaba `stay` (quedaba el de la búsqueda anterior): ahora sí. | `alternativas-obsoletas.spec.js` (3 × 2 proyectos; 2 fallan con el componente anterior) |

Pruebas anteriores que fijaban el comportamiento previo para grupos de 11 (`whatsapp-bot-alternativas.test.mjs` ×2, `…-r2.test.mjs` ×1) se actualizaron a la nueva directriz (derivación). Contrapruebas contra el código anterior: 7 de 11 pruebas r3 y 2 de 3 E2E fallaron antes de la corrección (el resto son controles). Resultados finales: ver informe de entrega.

Notas: la derivación depende de que el modelo informe `personas`; si no lo informa se mantiene la instrucción 6c del prompt (derivar con `##DERIVAR##`), que no cambió. El tope usa la capacidad máxima de las unidades **activas** leídas en esa invocación.

## 12. Requisitos previos al encendido y decisiones pendientes

**d) Derivación a humano de grupos grandes (riesgo operativo).** Con un grupo de **más de 6 personas** (capacidad de la unidad individual más grande) la conversación pasa a estado `human` y **el bot deja de responder** a ese huésped. El texto que recibe promete que el equipo le escribirá. **Si nadie responde, el lead queda sin atención.** El envío del aviso es best-effort: si Resend o Twilio fallan solo se registra en logs y el huésped igual recibe la promesa.

- Función: `notificarDerivacionAKarina` (`supabase/functions/whatsapp-bot/index.ts`); correo con Resend (asunto «Chat requiere atención humana») y WhatsApp con la plantilla `derivacion_humano_v1`.
- Variables de entorno que usa (solo nombres): `RESEND_API_KEY`, `KARINA_WHATSAPP_PHONE`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM` y, opcional, `TWILIO_CONTENT_SID_DERIVACION_HUMANO` (el código trae un valor por defecto). El correo de destino y el remitente son constantes del código, no variables.
- **Requisito previo al encendido del bot:** (1) probar de punta a punta que el aviso a Karina llega **por correo y por WhatsApp**; (2) acordar **quién responde y en cuánto tiempo**.

**e) GA4.** Los eventos `view_alternatives` y `select_alternative` se emiten desde el despliegue de la web **con el interruptor encendido**. Las dimensiones personalizadas solo reportan si se registran y **no hay datos retroactivos**. Mínimo recomendado: `alt_stage` y `alt_position`, registradas **antes de encender la web**.

**f) Decisiones pendientes para José** (no se cambió código ni textos por ellas):
1. `textoGrupoGrande` (mensaje al huésped en los cuatro idiomas) lleva un emoji.
2. Mantener **un solo interruptor** para alternativas, derivación de grupos grandes y filtro de capacidad, o **separarlos** (hoy `ALTERNATIVAS_ENABLED=false` apaga los tres).
