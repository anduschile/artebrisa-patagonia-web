# Propuesta (NO aplicada): token de lock atómico y acciones «comparar y actuar»

Estado: **solo propuesta**. No hay migración en `supabase/migrations/` ni se aplicó nada a producción. Requiere revisión y aprobación explícita.

## Problema
`acquire_chat_conversation_lock` devuelve `boolean`. El bot debe leer `processing_lock_until` en una consulta aparte para saber «qué valor es el mío». Hoy se mitiga con un reloj local conservador (Lote 6.2b), pero la lectura no es atómica con la adquisición, y cada efecto comercial se comprueba justo antes (no dentro de la misma transacción).

## Propuesta 1 — la RPC devuelve el token
```sql
-- Nueva función (no reemplaza la actual: permite despliegue gradual y rollback)
CREATE OR REPLACE FUNCTION acquire_chat_conversation_lock_v2(p_conversation_id uuid, p_lock_seconds integer DEFAULT 30)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_until timestamptz;
BEGIN
    UPDATE core_chat_conversations
    SET processing_lock_until = clock_timestamp() + make_interval(secs => p_lock_seconds)  -- clock_timestamp: valor distinto por adquisición
    WHERE id = p_conversation_id
      AND (processing_lock_until IS NULL OR processing_lock_until < now())
    RETURNING processing_lock_until INTO v_until;
    RETURN v_until;   -- NULL = no adquirido; si no, ES el token, obtenido en la misma sentencia
END; $$;
```
Con esto desaparece la lectura posterior y la ventana de captura. Alternativa más explícita: columna `processing_lock_token uuid` escrita en el mismo `UPDATE`.

## Propuesta 2 — vigencia con el reloj de la base
`RETURNS TABLE(token timestamptz, ahora timestamptz)` (o un `p_token` + función `chat_lock_vigente(p_conversation_id, p_token) RETURNS boolean` con `processing_lock_until = p_token AND processing_lock_until > now()`), para no depender del reloj local.

## Propuesta 3 — acciones comparar-y-actuar en una transacción
Funciones `SECURITY DEFINER` que comprueben token y vigencia **y** actúen en la misma sentencia, p. ej.:
- `chat_marcar_humano(p_conversation_id, p_token)` (hoy se aproxima con `UPDATE … WHERE processing_lock_until = token AND status <> 'closed'`).
- `chat_crear_reserva_whatsapp(p_conversation_id, p_token, …)`: inserta la reserva solo si el lock sigue siendo del llamante y no existe una reserva `inquiry` equivalente (con restricción única/exclusión por unidad y fechas para cerrar la carrera de lectura-luego-inserción).
- Idempotencia persistente para `create-payment` (clave por `reservation_id`), que está fuera del alcance de este lote (Mercado Pago).

## Riesgos de la propuesta
Despliegue coordinado (función nueva + bot), pruebas con base real o de staging, privilegios (`SECURITY DEFINER`, `search_path`), y la renovación (heartbeat) del lock si se quiere turnos > 45 s. Rollback: el bot sigue pudiendo usar la RPC actual.
