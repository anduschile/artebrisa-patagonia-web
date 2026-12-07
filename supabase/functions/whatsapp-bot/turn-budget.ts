// Lote 6.2: presupuesto de tiempo compartido por TODAS las llamadas a Claude de un turno del whatsapp-bot.
// Módulo puro (sin red, sin base de datos, sin datos personales): recibe un reloj inyectable para poder probarlo.
//
// Idea: el lock de conversación dura LOCK_MS. Las llamadas a Claude deben terminar con tiempo de sobra para lo que viene
// después (relectura de estado, guardado, envío por Twilio, liberación del lock), así que el trabajo con el modelo se corta
// en `LOCK_MS - reservaFinalMs`. Cada llamada pide su plazo al presupuesto; si no cabe, no se hace y se usa la respuesta
// determinística que ya existe para ese punto.

export type RegistroLlamada = { etiqueta: string; ms: number; resultado: string }

export type PresupuestoTurno = {
    /** ms desde que se tomó el lock. */
    transcurridoMs(): number
    /** ms que quedan para trabajo con el modelo (nunca negativo). */
    restanteClaudeMs(): number
    /**
     * Plazo (ms) para una llamada: min(maxMs, restante). null si queda menos de minMs: la llamada NO debe hacerse.
     */
    plazoParaLlamada(maxMs: number, minMs: number): number | null
    /** true si el lock (de `lockMs`) ya pudo expirar por tiempo. */
    lockPudoExpirar(): boolean
    /**
     * true si queda menos de `margenMs` para que el lock expire (o ya expiró). El reloj arranca ANTES de pedir el lock, así que
     * el lock real (que nace después) vence siempre más tarde que este cálculo: la estimación es conservadora y no depende
     * del reloj de la base de datos.
     */
    lockVencido(margenMs: number): boolean
    registrar(etiqueta: string, ms: number, resultado: string): void
    llamadas(): RegistroLlamada[]
}

export function crearPresupuestoTurno(opts: {
    lockMs: number
    reservaFinalMs: number
    ahora?: () => number
    /** Instante (según `ahora`) en que se SOLICITÓ el lock; por defecto, el de creación del presupuesto. */
    inicioMs?: number
}): PresupuestoTurno {
    const ahora = opts.ahora ?? (() => Date.now())
    const inicio = opts.inicioMs ?? ahora()
    const limiteClaude = opts.lockMs - opts.reservaFinalMs
    const registro: RegistroLlamada[] = []
    const transcurridoMs = () => ahora() - inicio
    const restanteClaudeMs = () => Math.max(0, limiteClaude - transcurridoMs())
    return {
        transcurridoMs,
        restanteClaudeMs,
        plazoParaLlamada(maxMs, minMs) {
            const restante = restanteClaudeMs()
            if (restante < minMs) return null
            return Math.min(maxMs, restante)
        },
        lockPudoExpirar: () => transcurridoMs() >= opts.lockMs,
        lockVencido: (margenMs) => transcurridoMs() >= opts.lockMs - margenMs,
        registrar(etiqueta, ms, resultado) { registro.push({ etiqueta, ms, resultado }) },
        llamadas: () => registro.slice(),
    }
}
