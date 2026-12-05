// Capacidad de los alojamientos: se usa SIEMPRE capacity_total de cada unidad. Si el dato falta o es
// inválido, la capacidad es desconocida (null): no se inventa ningún valor.

/** Capacidad máxima de una unidad, o null si el dato no es confiable. */
export function capacidadUnidad(unit) {
    const c = unit?.capacity_total
    return Number.isInteger(c) && c > 0 ? c : null
}

/** Mayor capacidad entre unidades individuales con dato confiable; null si ninguna lo tiene. */
export function capacidadMaximaCatalogo(units) {
    const caps = (units || []).map(capacidadUnidad).filter(c => c !== null)
    return caps.length ? Math.max(...caps) : null
}

/** Convierte lo que escribe el usuario en un entero ≥ min (vacío/negativo/NaN → min). Los decimales se truncan. */
export function enteroDesde(valor, min = 0) {
    const n = Math.trunc(Number(valor))
    return Number.isFinite(n) && n >= min ? n : min
}

/**
 * Valida adultos + niños. Capacidad desconocida: no se confirma que el grupo cabe.
 * @returns {{ ok: true, total: number } | { ok: false, motivo: 'adultos'|'ninos'|'invalido'|'excede'|'desconocida', max?: number }}
 */
export function validarHuespedes({ adults, children = 0, capacidad = null }) {
    const entero = v => typeof v === 'number' ? Number.isInteger(v) : /^\d+$/.test(String(v ?? '').trim())
    if (!entero(adults) || !entero(children)) return { ok: false, motivo: 'invalido' }
    const a = Number(adults), n = Number(children)
    if (a < 1) return { ok: false, motivo: 'adultos' }
    if (n < 0) return { ok: false, motivo: 'ninos' }
    const total = a + n
    if (!Number.isSafeInteger(total)) return { ok: false, motivo: 'invalido' }
    if (!Number.isSafeInteger(capacidad) || capacidad <= 0) return { ok: false, motivo: 'desconocida' }
    if (capacidad !== null && total > capacidad) return { ok: false, motivo: 'excede', max: capacidad }
    return { ok: true, total }
}
