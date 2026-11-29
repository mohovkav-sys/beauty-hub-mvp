import { createClient } from '@supabase/supabase-js'

// Читаем параметры подключения к Supabase без приставки VITE_
const supabaseUrl = import.meta.env.SUPABASE_URL
const supabaseAnonKey = import.meta.env.SUPABASE_ANON_KEY

// Проверяем наличие обязательных переменных, чтобы сразу увидеть проблему при запуске
if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    'Не заданы SUPABASE_URL или SUPABASE_ANON_KEY. Проверьте файл .env.local или переменные окружения.'
  )
}

// Единый экземпляр клиента Supabase для работы с таблицами users, services, bookings и schedule
export const supabase = createClient(supabaseUrl, supabaseAnonKey)
