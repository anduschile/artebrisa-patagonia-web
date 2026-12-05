import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  // Versión desplegada (solo el hash corto del commit, sin datos sensibles) para el registro de búsquedas.
  define: {
    __CLIENT_VERSION__: JSON.stringify((process.env.VERCEL_GIT_COMMIT_SHA || 'local').slice(0, 12)),
  },
})
