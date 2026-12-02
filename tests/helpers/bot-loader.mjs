// Hook de resolución: el import de supabase-js por URL (esm.sh) no existe en Node;
// se reemplaza por un módulo mínimo que delega en globalThis.__createClient.
export async function resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('https://esm.sh/@supabase/supabase-js')) {
        return {
            url: 'data:text/javascript,export const createClient = (...a) => globalThis.__createClient(...a)',
            shortCircuit: true,
        }
    }
    return nextResolve(specifier, context)
}
