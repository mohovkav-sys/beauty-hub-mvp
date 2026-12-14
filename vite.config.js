import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Загружаем переменные окружения из .env / окружения (включая имена без префикса VITE_)
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')

  return {
    plugins: [react(), tailwindcss()],
    build: { rollupOptions: { input: { main: 'index.html', client: 'client.html', master: 'master.html' } } },
    // Пробрасываем SUPABASE_URL и SUPABASE_ANON_KEY в код приложения без приставки VITE_
    define: {
      'import.meta.env.SUPABASE_URL': JSON.stringify(env.SUPABASE_URL ?? process.env.SUPABASE_URL ?? ''),
      'import.meta.env.SUPABASE_ANON_KEY': JSON.stringify(env.SUPABASE_ANON_KEY ?? process.env.SUPABASE_ANON_KEY ?? ''),
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
      proxy: {
        '/api/auth': {
          target: 'https://hwjkdvozvmrdowxcguih.supabase.co',
          changeOrigin: true,
          secure: true,
          rewrite: (path) =>
            path.replace(
              /^\/api\/auth/,
              '/functions/v1/auth-api'
            ),
        },
      },
    },
  }
})