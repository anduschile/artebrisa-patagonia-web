// Lógica HTTP de `log-search` (sin Deno ni Supabase: se inyecta lo externo para poder probarla en Node).
// SEGURIDAD: este endpoint es PÚBLICO. CORS y la clave anónima NO son autenticación: cualquiera puede llamarlo.
// Por eso: validación estricta con lista permitida, fuente `chatbot` imposible desde aquí, deduplicación por UUID y
// límite diario atómico (en la base de datos). No se guarda ni se usa IP, user-agent ni ningún dato del visitante.
import { MAX_BYTES_CUERPO, validarEvento, type FilaBusqueda } from '../_shared/search-log.ts'

export const ORIGENES_PERMITIDOS = ['https://artebrisapatagonia.com', 'https://www.artebrisapatagonia.com']

export interface Dependencias {
  registrar(fila: FilaBusqueda): Promise<'inserted' | 'duplicate' | 'limit'>
  marcarPresentada(id: string): Promise<string>
  hoy(): string // fecha UTC 'YYYY-MM-DD'
  /** Códigos reales de alojamiento (core_units). Si falla, el evento se rechaza con 500: la telemetría es opcional. */
  codigosUnidad(): Promise<ReadonlySet<string>>
}

function cabeceras(req: Request): Record<string, string> {
  const origen = req.headers.get('origin') ?? ''
  return {
    'Access-Control-Allow-Origin': ORIGENES_PERMITIDOS.includes(origen) ? origen : ORIGENES_PERMITIDOS[0],
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Vary': 'Origin',
    'Cache-Control': 'no-store',
  }
}

function responder(req: Request, status: number, cuerpo: Record<string, unknown> | null): Response {
  return new Response(cuerpo ? JSON.stringify(cuerpo) : null, {
    status,
    headers: { ...cabeceras(req), ...(cuerpo ? { 'Content-Type': 'application/json' } : {}) },
  })
}

export async function manejarSolicitud(req: Request, deps: Dependencias): Promise<Response> {
  if (req.method === 'OPTIONS') return responder(req, 204, null)
  if (req.method !== 'POST') return responder(req, 405, { ok: false, error: 'method' })
  if (!(req.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) return responder(req, 415, { ok: false, error: 'content_type' })

  const declarado = Number(req.headers.get('content-length') ?? '0')
  if (Number.isFinite(declarado) && declarado > MAX_BYTES_CUERPO) return responder(req, 413, { ok: false, error: 'too_large' })

  let texto: string
  try { texto = await req.text() } catch { return responder(req, 400, { ok: false, error: 'invalid', reason: 'lectura' }) }
  if (new TextEncoder().encode(texto).length > MAX_BYTES_CUERPO) return responder(req, 413, { ok: false, error: 'too_large' })

  let cuerpo: unknown
  try { cuerpo = JSON.parse(texto) } catch { return responder(req, 400, { ok: false, error: 'invalid', reason: 'json' }) }

  // Solo se consultan los códigos reales cuando el evento trae unidades (los resultados vacíos no los necesitan).
  let codigosUnidad: ReadonlySet<string> = new Set()
  const c = cuerpo as { type?: unknown; unit_codes?: unknown } | null
  if (c && typeof c === 'object' && c.type === 'log' && Array.isArray(c.unit_codes) && c.unit_codes.length > 0) {
    try { codigosUnidad = await deps.codigosUnidad() } catch { return responder(req, 500, { ok: false, error: 'unavailable' }) }
  }
  const v = validarEvento(cuerpo, { hoy: deps.hoy(), origen: 'publico', codigosUnidad })
  if (!v.ok) return responder(req, 400, { ok: false, error: 'invalid', reason: v.motivo })

  try {
    if (v.tipo === 'rendered') return responder(req, 200, { ok: true, status: await deps.marcarPresentada(v.id) })
    const estado = await deps.registrar(v.fila)
    if (estado === 'limit') return responder(req, 429, { ok: false, error: 'limit' })
    return responder(req, 200, { ok: true, status: estado })
  } catch {
    // Sin detalles del error: nunca se devuelve texto de la base de datos al navegador.
    return responder(req, 500, { ok: false, error: 'unavailable' })
  }
}
