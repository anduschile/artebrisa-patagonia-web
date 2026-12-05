// Cliente falso con la semántica de PostgREST que importa aquí: filtros, orden, rango, conteo exacto y un
// LÍMITE DE FILAS del servidor (max_rows) que recorta cada respuesta sin avisar (como Supabase).
export function crearClienteFalso(tablas, { maxRows = 1000, fallar = null, sinConteo = false } = {}) {
    const llamadas = []
    function from(tabla) {
        const q = { tabla, filtros: [], orden: null, desde: 0, hasta: null, conteo: false }
        const b = {
            select(_cols, opts = {}) { q.conteo = opts.count === 'exact'; return b },
            eq(c, v) { q.filtros.push(r => String(r[c]) === String(v)); q.f = [...(q.f || []), ['eq', c, v]]; return b },
            in(c, vs) { q.filtros.push(r => vs.includes(r[c])); q.f = [...(q.f || []), ['in', c, vs]]; return b },
            lt(c, v) { q.filtros.push(r => r[c] < v); q.f = [...(q.f || []), ['lt', c, v]]; return b },
            gte(c, v) { q.filtros.push(r => r[c] >= v); q.f = [...(q.f || []), ['gte', c, v]]; return b },
            lte(c, v) { q.filtros.push(r => r[c] <= v); q.f = [...(q.f || []), ['lte', c, v]]; return b },
            gt(c, v) { q.filtros.push(r => r[c] > v); q.f = [...(q.f || []), ['gt', c, v]]; return b },
            order(c, { ascending = true } = {}) { q.orden = [c, ascending]; return b },
            range(a, z) { q.desde = a; q.hasta = z; return b },
            then(ok, ko) {
                llamadas.push(q)
                if (fallar) return Promise.resolve({ data: null, error: { message: fallar }, count: null }).then(ok, ko)
                let filas = (tablas[tabla] || []).filter(r => q.filtros.every(f => f(r)))
                const total = filas.length
                if (q.orden) { const [c, asc] = q.orden; filas = [...filas].sort((x, y) => (x[c] < y[c] ? -1 : x[c] > y[c] ? 1 : 0) * (asc ? 1 : -1)) }
                const pedido = q.hasta === null ? filas.length : q.hasta - q.desde + 1
                const entregadas = filas.slice(q.desde, q.desde + Math.min(pedido, maxRows))
                return Promise.resolve({ data: entregadas, error: null, count: q.conteo && !sinConteo ? total : null }).then(ok, ko)
            },
        }
        return b
    }
    return { from, llamadas }
}
