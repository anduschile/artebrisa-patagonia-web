# Decisión comercial definitiva: precios mostrados (para el Lote 3)

**Fecha:** 5 de diciembre de 2026 · **Estado:** decidida; implementada en la rama `feat/lote3-precios-continuidad` (ver `docs/LOTE3-PRECIOS-CONTINUIDAD.md`), pendiente de revisión y fusión.
**Reemplaza** cualquier instrucción anterior sobre mostrar una tarifa máxima o conservadora.

## Regla

Mantener la **tarifa base acompañada de «Desde»** mientras el visitante no haya elegido fechas.

### 1. Sin fechas seleccionadas
- Mostrar la tarifa base real del alojamiento por noche con «Desde» (en: «From»; de y pt: equivalentes).
- Aclarar que la tarifa puede variar según fechas y temporada.
- Verificar antes de tocar código si producción ya lo hace (`common.from` ya existe y `SearchWidget`/`UnitCard` lo usan), para evitar cambios innecesarios.
- No usar una tarifa base ficticia o desactualizada: debe ser una tarifa efectivamente aplicable.

### 2. Con fechas y huéspedes
- Mostrar el precio real de las fechas consultadas y el total aplicando la tarifa vigente de **cada noche**.
- Indicar noches, promedio por noche y total en CLP.
- USD referencial en los idiomas internacionales, según la implementación vigente.
- Aclarar que el cobro se realiza en CLP.

### 3. Continuidad hacia la reserva
- Conservar fechas y cantidad de huéspedes al elegir una unidad.
- El precio de los resultados y el del formulario de reserva deben coincidir para las mismas condiciones.
- Si cambia la tarifa o las condiciones, explicarlo antes de continuar.
- Si falla la consulta de tarifas, **no** sustituir automáticamente el precio de la estadía por la tarifa base.

## Pruebas de aceptación futuras
1. Sin fechas: se ve «Desde» junto a la tarifa base.
2. Con fechas: se ve el total real.
3. Temporada alta, baja y estadías que mezclan tarifas.
4. Resultados del buscador y formulario de reserva coinciden.
5. Caso Florida del 4 de diciembre como regresión comercial.

Las pruebas E2E del Lote 1 (`tests/e2e/`) son la base sobre la que se agregarán estos casos.
