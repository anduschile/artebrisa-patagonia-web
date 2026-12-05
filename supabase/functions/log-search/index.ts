// ─── log-search Edge Function ─────────────────────────────────────────────────
// POST /functions/v1/log-search — registro interno de búsquedas de alojamiento del sitio público (Lote 4).
// Tipos de evento: {type:'log', ...búsqueda} y {type:'rendered', id}. La validación y el límite viven en
// ../_shared/search-log.ts, ./handler.ts y la función SQL core_search_log_register (atómica).
//
// Variables de entorno:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY — auto-inyectadas; la clave de servicio SOLO se usa aquí, en el servidor.
//   SEARCH_LOG_DAILY_LIMIT                  — opcional; tope diario de escrituras públicas (por defecto 2000).
// Las tablas son internas (RLS sin políticas, sin acceso para anon/authenticated): el navegador no puede
// leer ni escribir directamente por PostgREST.
// ──────────────────────────────────────────────────────────────────────────────

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { manejarSolicitud } from './handler.ts'

const LIMITE_DIARIO = Math.max(1, Number(Deno.env.get('SEARCH_LOG_DAILY_LIMIT') ?? '2000') || 2000)

const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
  auth: { persistSession: false, autoRefreshToken: false },
})

Deno.serve((req: Request) =>
  manejarSolicitud(req, {
    hoy: () => new Date().toISOString().slice(0, 10),
    async registrar(fila) {
      const { data, error } = await supabase.rpc('core_search_log_register', { p: fila, p_limit: LIMITE_DIARIO, p_bucket: 'public' })
      if (error) throw new Error('registro')
      return data
    },
    async marcarPresentada(id) {
      const { data, error } = await supabase.rpc('core_search_log_mark_rendered', { p_id: id })
      if (error) throw new Error('marcado')
      return data
    },
  }),
)
