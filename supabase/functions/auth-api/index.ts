import { createClient } from "npm:@supabase/supabase-js@2";

// SUPABASE_URL — адрес проекта Supabase из серверного окружения.
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!
// SERVICE_KEY — секретный серверный ключ с привилегиями; никогда не передавать браузеру или логам.
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
// BOT_TOKEN — токен Telegram-бота, используется только сервером для Bot API.
const BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN")!
// INTERNAL_SECRET — общий секрет для аутентификации внутренних webhook-вызовов.
const INTERNAL_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET")!
// Имя Telegram-бота без @; используется для построения ссылки привязки аккаунта.
const BOT_USERNAME = "BeautyHubAssistantBot";
// SESSION_TTL_SECONDS — максимальный срок жизни собственной сессии в секундах (30 дней).
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
// ALLOWED_ORIGINS — точные разрешённые origin для локальной разработки и основного сайта.
const ALLOWED_ORIGINS = new Set([
  "https://beauty-hub-mvp.vercel.app",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);
// Проверяет, разрешён ли Origin для CORS; список ограничивает сайты, которым браузер может читать ответы API.
function isAllowedOrigin(origin: string) {
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const url = new URL(origin);
    return url.protocol === "https:" &&
      (url.hostname === "beauty-hub-mvp-beauty-hub3.vercel.app" ||
       url.hostname === "beauty-hub-mvp-git-main-beauty-hub3.vercel.app" ||
       (url.hostname.startsWith("beauty-hub-") && url.hostname.endsWith("-beauty-hub3.vercel.app")));
  } catch {
    return false;
  }
}
// Единый серверный Supabase-клиент с service-role ключом; доступен только внутри Edge Function.
const db = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// TextEncoder для безопасного преобразования строк в байты перед криптографическими операциями.
const enc = new TextEncoder();
// Преобразует массив байтов в шестнадцатеричную строку.
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
// Преобразует шестнадцатеричную строку обратно в массив байтов; оставлен как криптографический вспомогательный метод.
const fromHex = (value: string) => new Uint8Array((value.match(/.{2}/g) ?? []).map(x => parseInt(x, 16)));
// Возвращает SHA-256 хеш строки; используется для хранения/поиска сессии по хешу токена.
async function sha256(value: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value))));
}
// Создаёт HMAC-SHA-256 с серверным ключом для кодов OTP и ключей rate limit.
async function hmac(value: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(SERVICE_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(value))));
}
// Генерирует криптографически стойкую случайную строку в hex-формате.
function randomHex(bytes = 32) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return hex(data);
}
// Создаёт JSON HTTP-ответ с заданным статусом и заголовками.
function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}
// Формирует CORS-заголовки для запроса с проверенного Origin.
function cors(req: Request) {
  const origin = req.headers.get("origin") ?? "";
  const headers: Record<string, string> = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-bh-internal-secret",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Max-Age": "86400",
  };
  if (isAllowedOrigin(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}
// Проверяет международный номер телефона в формате E.164.
function phoneValid(phone: unknown): phone is string {
  return typeof phone === "string" && /^\+[1-9][0-9]{7,14}$/.test(phone);
}
// Ограничивает поддерживаемые каналы связи значениями telegram или max.
// Проверяет, что дата существует в календаре, а не только соответствует шаблону YYYY-MM-DD.
function validDateKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// Проверяет часы и минуты в 24-часовом формате до конвертации локального времени в UTC.
function validClock(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) return false;
  const [hour, minute] = value.split(":").map(Number);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}
function providerValid(provider: unknown): provider is "telegram" | "max" {
  return provider === "telegram" || provider === "max";
}
// Безопасно разбирает JSON тела запроса; возвращает null при некорректном JSON.
async function body(req: Request) {
  try { return await req.json(); } catch { return null; }
}
// Отправляет сообщение через Telegram Bot API; не возвращает содержимое секретов.
async function telegramSend(chatId: string, text: string) {
  if (!BOT_TOKEN) throw new Error("Telegram delivery is not configured");
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  const result = await res.json();
  if (!res.ok || !result.ok) throw new Error("Telegram delivery failed");
}
// Применяет серверный лимит частоты операций по HMAC-ключу scope.
async function rateLimit(scope: string, limit: number, seconds: number) {
  const key = await hmac(`rate|v1|${scope}`);
  const { data, error } = await db.rpc("auth_consume_rate_limit", {
    p_scope_key: key, p_limit: limit, p_window_seconds: seconds,
  });
  if (error) throw error;
  return data === true;
}
// Находит подтверждённый Telegram-чат пользователя и отправляет уведомление; ошибки доставки не пробрасываются.
async function notifyTelegram(userId: string, message: string) {
  try {
    const { data, error } = await db.rpc("auth_get_user_messenger", {
      p_public_user_id: userId, p_provider: "telegram",
    });
    if (error) throw error;
    if (typeof data === "string" && data) await telegramSend(data, message);
  } catch {
    console.warn("Telegram notification could not be delivered");
  }
}

// Извлекает cookie по имени из заголовка Cookie.
function getCookie(req: Request, name: string) {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}
// Формирует HttpOnly/Secure/SameSite cookie сессии и сроком жизни.
function cookie(value: string, maxAge: number) {
  return `bh_session=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
// Формирует заголовок немедленного удаления cookie сессии.
function clearCookie() {
  return "bh_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
}
// Сравнивает секреты без раннего выхода по позиции несовпадающего символа.
function constantTimeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
// Проверяет внутренний заголовок по серверному секрету.
function internal(req: Request) {
  const supplied = req.headers.get("x-bh-internal-secret") ?? "";
  return !!INTERNAL_SECRET && constantTimeEqual(supplied, INTERNAL_SECRET);
}


// Проверяет cookie, хеширует токен и получает пользователя из действующей серверной сессии.
async function sessionUser(req: Request) {
  const token = getCookie(req, "bh_session");
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const { data, error } = await db.rpc("auth_get_session_user", {
    p_session_token_hash: await sha256(token),
  });
  if (error) throw error;
  return Array.isArray(data) ? data[0] ?? null : null;
}
// Публичные маршруты каталога и гостевой записи — доступны без клиентской сессии.
async function publicRoute(req: Request, path: string, headers: HeadersInit) {
// Публичный каталог активных услуг и мастеров без утечки телефонов и служебных полей
if (path.endsWith("/public/services") && req.method === "GET") {
  const { data, error } = await db
    .from("services")
    .select("id,title,price,duration_minutes,duration_max_minutes,description,direction,image_url,master_id,users!services_master_id_fkey(id,full_name,specialization,avatar_url,bio,timezone,role)")
    .eq("is_active", true)
    .order("title");
  if (error) throw error;

  const services = (data ?? [])
    .filter((row: any) => row?.users && row.users.role === "master")
    .map((row: any) => ({
      id: row.id,
      title: row.title,
      price: row.price,
      duration_minutes: row.duration_minutes,
      duration_max_minutes: row.duration_max_minutes,
      description: row.description ?? null,
      direction: row.direction ?? null,
      image_url: row.image_url ?? null,
      master_id: row.master_id,
      users: {
        id: row.users.id,
        full_name: row.users.full_name,
        specialization: row.users.specialization ?? null,
        avatar_url: row.users.avatar_url ?? null,
        bio: row.users.bio ?? null,
        timezone: row.users.timezone ?? null,
      },
    }));

  return json({ services }, 200, headers);
}

// Публичная проверка доступных слотов по мастеру, услуге и дате (YYYY-MM-DD в таймзоне мастера)
if (path.endsWith("/public/availability") && req.method === "GET") {
  const url = new URL(req.url);
  const masterId = url.searchParams.get("master_id") || "";
  const serviceId = url.searchParams.get("service_id") || "";
  const date = url.searchParams.get("date") || "";
  if (!/^[0-9a-f-]{36}$/i.test(masterId) || !/^[0-9a-f-]{36}$/i.test(serviceId) || !validDateKey(date)) {
    return json({ error: "invalid_input" }, 400, headers);
  }
  if (!await rateLimit(`public-availability:${masterId}:${date}`, 120, 900)) {
    return json({ error: "rate_limited" }, 429, headers);
  }

  const { data: service, error: serviceError } = await db
    .from("services")
    .select("id,master_id,duration_minutes,duration_max_minutes")
    .eq("id", serviceId)
    .eq("master_id", masterId)
    .eq("is_active", true)
    .maybeSingle();
  if (serviceError) throw serviceError;
  if (!service) return json({ error: "service_not_available" }, 404, headers);

  const { data: masterProfile, error: masterError } = await db
    .from("users")
    .select("id,role,timezone")
    .eq("id", masterId)
    .eq("role", "master")
    .maybeSingle();
  if (masterError) throw masterError;
  if (!masterProfile) return json({ error: "master_not_found" }, 404, headers);

  const tz = masterProfile.timezone || "Asia/Irkutsk";
  const durationMs = Number(service.duration_max_minutes ?? service.duration_minutes ?? 30) * 60000;

  // Берём базовые слоты из RPC при наличии и фильтруем по bookings + guest_bookings
  let candidateSlots: string[] = [];
  const { data: rpcSlots, error: rpcError } = await db.rpc("client_get_availability", {
    p_master_id: masterId,
    p_service_id: serviceId,
    p_date: date,
  });
  if (!rpcError && Array.isArray(rpcSlots)) {
    candidateSlots = rpcSlots
      .map((item: { slot_time?: string } | string) => typeof item === "string" ? item : item?.slot_time || "")
      .filter(Boolean);
  }

  const dayStartIso = localSlotIso(date, "00:00", tz);
  const [y, m, d] = date.split("-").map(Number);
  const nextDateKey = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  const dayEndIso = localSlotIso(nextDateKey, "00:00", tz);

  const [{ data: activeBookings, error: bErr }, { data: activeGuestBookings, error: gErr }] = await Promise.all([
    db.from("bookings")
      .select("slot_time,duration_minutes,service:services(duration_minutes,duration_max_minutes)")
      .eq("master_id", masterId)
      .in("status", ["pending", "confirmed"])
      .gte("slot_time", dayStartIso)
      .lt("slot_time", dayEndIso),
    db.from("guest_bookings")
      .select("slot_time,duration_minutes,service:services(duration_minutes,duration_max_minutes)")
      .eq("master_id", masterId)
      .in("status", ["pending", "confirmed"])
      .gte("slot_time", dayStartIso)
      .lt("slot_time", dayEndIso),
  ]);
  if (bErr) throw bErr;
  if (gErr) throw gErr;

  const busyIntervals = [...(activeBookings ?? []), ...(activeGuestBookings ?? [])].map((row: any) => {
    const start = new Date(row.slot_time).getTime();
    const durMin = Number(row.duration_minutes ?? row.service?.duration_max_minutes ?? row.service?.duration_minutes ?? 30);
    return { start, end: start + durMin * 60000 };
  });

  const nowMs = Date.now();
  const freeSlots = candidateSlots.filter((iso) => {
    const start = new Date(iso).getTime();
    if (!Number.isFinite(start) || start <= nowMs) return false;
    const end = start + durationMs;
    return !busyIntervals.some((b) => start < b.end && end > b.start);
  });

  return json({ slots: freeSlots, timezone: tz }, 200, headers);
}

// Публичная гостевая запись без регистрации в users -> запись в guest_bookings со статусом pending
if (path.endsWith("/public/bookings") && req.method === "POST") {
  const input = await body(req);
  const fullName = typeof input?.full_name === "string" ? input.full_name.trim() : "";
  const phone = typeof input?.phone === "string" ? input.phone.trim() : "";
  const masterId = typeof input?.master_id === "string" ? input.master_id : "";
  const serviceId = typeof input?.service_id === "string" ? input.service_id : "";
  const date = typeof input?.date === "string" ? input.date : "";
  const time = typeof input?.time === "string" ? input.time : "";

  if (!fullName || fullName.length > 120 || !phoneValid(phone) ||
      !/^[0-9a-f-]{36}$/i.test(masterId) || !/^[0-9a-f-]{36}$/i.test(serviceId) ||
      !validDateKey(date) || !validClock(time)) {
    return json({ error: "invalid_input" }, 400, headers);
  }

  if (!await rateLimit(`public-booking:${phone}:${masterId}`, 10, 3600)) {
    return json({ error: "rate_limited" }, 429, headers);
  }

  const { data: service, error: serviceError } = await db
    .from("services")
    .select("id,title,price,duration_minutes,duration_max_minutes,master_id")
    .eq("id", serviceId)
    .eq("master_id", masterId)
    .eq("is_active", true)
    .maybeSingle();
  if (serviceError) throw serviceError;
  if (!service) return json({ error: "service_not_available" }, 409, headers);

  const { data: masterProfile, error: masterError } = await db
    .from("users")
    .select("id,full_name,role,timezone")
    .eq("id", masterId)
    .eq("role", "master")
    .maybeSingle();
  if (masterError) throw masterError;
  if (!masterProfile) return json({ error: "master_not_found" }, 404, headers);

  const tz = masterProfile.timezone || "Asia/Irkutsk";
  const slotIso = localSlotIso(date, time, tz);
  const startMs = new Date(slotIso).getTime();
  const durationMin = Number(service.duration_max_minutes ?? service.duration_minutes ?? 30);
  const endMs = startMs + durationMin * 60000;

  if (!Number.isFinite(startMs) || startMs <= Date.now()) {
    return json({ error: "slot_in_past" }, 409, headers);
  }

  // Проверка перекрёстной записи по bookings и guest_bookings на выбранную дату
  const dayStartIso = localSlotIso(date, "00:00", tz);
  const [y, m, d] = date.split("-").map(Number);
  const nextDateKey = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  const dayEndIso = localSlotIso(nextDateKey, "00:00", tz);

  const [{ data: activeBookings, error: bErr }, { data: activeGuestBookings, error: gErr }] = await Promise.all([
    db.from("bookings")
      .select("slot_time,duration_minutes,service:services(duration_minutes,duration_max_minutes)")
      .eq("master_id", masterId)
      .in("status", ["pending", "confirmed"])
      .gte("slot_time", dayStartIso)
      .lt("slot_time", dayEndIso),
    db.from("guest_bookings")
      .select("slot_time,duration_minutes,service:services(duration_minutes,duration_max_minutes)")
      .eq("master_id", masterId)
      .in("status", ["pending", "confirmed"])
      .gte("slot_time", dayStartIso)
      .lt("slot_time", dayEndIso),
  ]);
  if (bErr) throw bErr;
  if (gErr) throw gErr;

  const busyIntervals = [...(activeBookings ?? []), ...(activeGuestBookings ?? [])].map((row: any) => {
    const s = new Date(row.slot_time).getTime();
    const dur = Number(row.duration_minutes ?? row.service?.duration_max_minutes ?? row.service?.duration_minutes ?? 30);
    return { start: s, end: s + dur * 60000 };
  });

  const hasOverlap = busyIntervals.some((b) => startMs < b.end && endMs > b.start);
  if (hasOverlap) {
    // Ищем ближайшее свободное время у этого мастера на эту дату (с шагом 30 минут в рамках дня)
    const timeFormatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    const candidateClocks: string[] = [];
    for (let mins = 8 * 60; mins <= 21 * 60; mins += 30) {
      const hh = String(Math.floor(mins / 60)).padStart(2, "0");
      const mm = String(mins % 60).padStart(2, "0");
      candidateClocks.push(`${hh}:${mm}`);
    }
    const freeClocks = candidateClocks
      .map((hhmm) => {
        const cIso = localSlotIso(date, hhmm, tz);
        const cStart = new Date(cIso).getTime();
        const cEnd = cStart + durationMin * 60000;
        const free = cStart > Date.now() && !busyIntervals.some((b) => cStart < b.end && cEnd > b.start);
        return { hhmm, cStart, free };
      })
      .filter((item) => item.free);

    const afterSelected = freeClocks.find((item) => item.cStart >= startMs);
    const nearestSlot = (afterSelected || freeClocks[0])?.hhmm ?? null;

    return json({
      error: "slot_already_booked",
      nearest_slot: nearestSlot,
      date,
      master_name: masterProfile.full_name || "Мастер",
    }, 409, headers);
  }

  // Не создаём запись в users — сохраняем заявку в guest_bookings со статусом pending
  const { data: created, error: insertError } = await db
    .from("guest_bookings")
    .insert({
      guest_full_name: fullName,
      guest_phone: phone,
      master_id: masterId,
      service_id: serviceId,
      slot_time: slotIso,
      status: "pending",
      duration_minutes: durationMin,
      service_title_snapshot: service.title,
      price_snapshot: service.price,
      requires_lk_for_notifications: true,
    })
    .select("id,status,slot_time,requires_lk_for_notifications")
    .single();
  if (insertError) throw insertError;

  const whenLabel = new Intl.DateTimeFormat("ru-RU", {
    timeZone: tz, dateStyle: "long", timeStyle: "short",
  }).format(new Date(slotIso));

  await notifyTelegram(
    masterId,
    [
      "Новая гостевая заявка в Beauty Hub!",
      "Время: " + whenLabel,
      "Гость: " + fullName,
      "Телефон: " + phone,
      "Услуга: " + service.title,
      "Статус: ожидает подтверждения мастером.",
    ].join("\n")
  );

  return json({
    ok: true,
    booking_id: created.id,
    status: created.status,
    slot_time: created.slot_time,
    requires_lk_for_notifications: true,
    message: "Заявка отправлена, Ожидайте подтверждение заявки мастром.",
  }, 201, headers);
}
  return json({ error: "not_found" }, 404, headers);
}

// Обрабатывает API клиента после проверки сессии и роли; все выборки ограничиваются ID текущего клиента.
async function clientRoute(req: Request, path: string, headers: HeadersInit) {
  const user = await sessionUser(req);
  if (!user) return json({ error: "unauthenticated" }, 401, headers);
  if (user.role !== "client") return json({ error: "forbidden" }, 403, headers);
  const method = req.method;

  if (path.endsWith("/client/services") && method === "GET") {
    const { data, error } = await db.from("services")
      .select("id,title,price,duration_minutes,duration_max_minutes,description,direction,image_url,master_id,users!services_master_id_fkey(id,full_name,specialization,avatar_url,bio,timezone)")
      .eq("is_active", true).order("title");
    if (error) throw error;
    return json({ services: data ?? [] }, 200, headers);
  }

  if (path.endsWith("/client/bookings") && method === "GET") {
    const clientId = user?.public_user_id ?? user?.id;
    if (!clientId) {
      return json({ error: "unauthorized" }, 401, headers);
    }
  
    const url = new URL(req.url);
    const fromIso = url.searchParams.get("from");
    const toIso = url.searchParams.get("to");
  
    // Сверьте название таблицы и колонки клиента с вашей схемой (например, bookings / client_id)
    let query = db
      .from("bookings")
      .select("*")
      .eq("client_id", clientId)
      .order("slot_time", { ascending: false });
  
    if (fromIso) query = query.gte("slot_time", fromIso);
    if (toIso) query = query.lte("slot_time", toIso);
  
    const { data, error } = await query;
    if (error) throw error;
  
    return json({ bookings: data ?? [] }, 200, headers);
  }

  if (path.endsWith("/client/availability-range") && method === "GET") {
    if (!await rateLimit(`availability-range:${user.public_user_id}`, 30, 900)) return json({ error: "rate_limited" }, 429, headers);
    const url = new URL(req.url);
    const masterId = url.searchParams.get("master_id") || "";
    const serviceId = url.searchParams.get("service_id") || "";
    const from = url.searchParams.get("from") || "";
    const days = Number(url.searchParams.get("days") || "62");
    if (!/^[0-9a-f-]{36}$/i.test(masterId) || !/^[0-9a-f-]{36}$/i.test(serviceId) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(from) || !Number.isInteger(days) || days < 1 || days > 62) {
      return json({ error: "invalid_input" }, 400, headers);
    }
    const dates: Record<string, string[]> = {};
    const [year, month, day] = from.split("-").map(Number);
    const startDate = new Date(Date.UTC(year, month - 1, day));
    const range = Array.from({ length: days }, (_, i) =>
      new Date(startDate.getTime() + i * 86400000).toISOString().slice(0, 10)
    );
    for (let offset = 0; offset < range.length; offset += 8) {
      const batch = range.slice(offset, offset + 8);
      const results = await Promise.all(batch.map(async (date) => {
        const { data, error } = await db.rpc("client_get_availability", {
          p_master_id: masterId, p_service_id: serviceId, p_date: date,
        });
        if (error) throw error;
        return [date, (data ?? []).map((slot: { slot_time: string } | string) =>
          typeof slot === "string" ? slot : slot.slot_time
        )] as const;
      }));
      for (const [date, slots] of results) dates[date] = slots;
    }
    return json({ dates }, 200, headers);
  }

  if (path.endsWith("/client/availability") && method === "GET") {
    if (!await rateLimit(`availability:${user.public_user_id}`, 120, 900)) return json({ error: "rate_limited" }, 429, headers);
    const url = new URL(req.url);
    const masterId = url.searchParams.get("master_id");
    const serviceId = url.searchParams.get("service_id");
    const date = url.searchParams.get("date");
    if (!masterId || !serviceId || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return json({ error: "invalid_input" }, 400, headers);
    }
    const { data, error } = await db.rpc("client_get_availability", {
      p_master_id: masterId, p_service_id: serviceId, p_date: date,
    });
    if (error) throw error;
    return json({ slots: data ?? [] }, 200, headers);
  }
  if (path.endsWith("/login/password") && method === "POST") {
    const input = await body(req);
    const phone = typeof input?.phone === "string" ? input.phone.trim() : "";
    const password = typeof input?.password === "string" ? input.password : "";
  
    if (!phoneValid(phone) || !password) {
      return json({ error: "invalid_input" }, 400, headers);
    }
  
    if (!await rateLimit("login-password:" + phone, 10, 900)) {
      return json({ error: "rate_limited" }, 429, headers);
    }
  
    // Сверьте имена полей пароля/хеша в вашей таблице users (например, password_hash)
    const { data: account, error } = await db
      .from("users")
      .select("id,role,full_name,phone,password_hash")
      .eq("phone", phone)
      .maybeSingle();
    if (error) throw error;
  
    // Замените verifyPassword(password, account.password_hash) на вашу реальную функцию проверки пароля в index_2.ts
    if (!account || !account.password_hash || !(await verifyPassword(password, account.password_hash))) {
      return json({ error: "invalid_credentials" }, 401, headers);
    }
  
    // Замените createSessionForUser(account.id, req, headers) на ваш реальный хелпер создания сессии в index_2.ts
    const sessionHeaders = await createSessionForUser(account.id, req, headers);
  
    return json(
      {
        ok: true,
        user: {
          id: account.id,
          role: account.role,
          full_name: account.full_name,
          phone: account.phone,
        },
      },
      200,
      sessionHeaders
    );
  }
  if (path.endsWith("/client/bookings") && method === "POST") {
    if (!await rateLimit(`booking:${user.public_user_id}`, 8, 3600)) return json({ error: "rate_limited" }, 429, headers);
    const input = await body(req);
    if (typeof input?.master_id !== "string" || typeof input?.service_id !== "string" ||
        typeof input?.slot_time !== "string" || !Number.isFinite(Date.parse(input.slot_time)) ||
        Date.parse(input.slot_time) <= Date.now()) {
      return json({ error: "invalid_input" }, 400, headers);
    }
    const { data, error } = await db.rpc("client_create_booking", {
      p_client_id: user.public_user_id,
      p_master_id: input.master_id,
      p_service_id: input.service_id,
      p_slot_time: input.slot_time,
    });
    if (error) {
      const known = ["slot_already_booked","master_not_working","slot_outside_working_hours",
        "slot_overlaps_break","service_not_available"];
      const message = error.message ?? "";
      const reason = known.find(x => message.includes(x));
      return json({ error: reason ?? "booking_failed" }, reason ? 409 : 400, headers);
    }

    // Новая запись от клиента — единственный тип события о записи, который отправляем мастеру в Telegram.
    const { data: notice, error: noticeError } = await db.from("bookings")
      .select("slot_time,client:users!bookings_client_id_fkey(full_name,phone),service:services(title),master:users!bookings_master_id_fkey(full_name,timezone)")
      .eq("id", data).single();
    if (noticeError) throw noticeError;
    if (notice) {
      const zone = notice.master?.timezone || "Asia/Irkutsk";
      const when = new Intl.DateTimeFormat("ru-RU", {
        timeZone: zone, dateStyle: "long", timeStyle: "short",
      }).format(new Date(notice.slot_time));
      const message = [
        "Новая запись в Beauty Hub!",
        "Время: " + when,
        "Клиент: " + (notice.client?.full_name || "Клиент"),
        "Телефон: " + (notice.client?.phone || "не указан"),
        "Услуга: " + (notice.service?.title || "Услуга"),
      ].join("\n");
      await notifyTelegram(input.master_id, message);
    }
    return json({ ok: true, booking_id: data, status: "pending" }, 201, headers);
  }

  const cancelMatch = path.match(/\/client\/bookings\/([0-9a-f-]+)\/cancel$/i);
  if (cancelMatch && method === "POST") {
    if (!await rateLimit(`cancel:${user.public_user_id}`, 12, 3600)) return json({ error: "rate_limited" }, 429, headers);
    const { data, error } = await db.rpc("client_cancel_booking", {
      p_client_id: user.public_user_id, p_booking_id: cancelMatch[1],
    });
    if (error) {
      const reason = (error.message ?? "").includes("cancellation_window_closed")
        ? "cancellation_window_closed" : (error.message ?? "").includes("booking_not_found")
        ? "booking_not_found" : "cancellation_failed";
      return json({ error: reason }, reason === "cancellation_failed" ? 400 : 409, headers);
    }
    return json({ ok: data === true, status: "cancelled" }, 200, headers);
  }

  const rescheduleMatch = path.match(/\/client\/bookings\/([0-9a-f-]+)\/reschedule$/i);
  if (rescheduleMatch && method === "POST") {
    if (!await rateLimit(`reschedule:${user.public_user_id}`, 8, 3600)) return json({ error: "rate_limited" }, 429, headers);
    const input = await body(req);
    if (typeof input?.slot_time !== "string" || !Number.isFinite(Date.parse(input.slot_time)) ||
        Date.parse(input.slot_time) <= Date.now()) {
      return json({ error: "invalid_input" }, 400, headers);
    }
    const { data, error } = await db.rpc("client_request_reschedule", {
      p_client_id: user.public_user_id,
      p_booking_id: rescheduleMatch[1],
      p_requested_slot_time: input.slot_time,
    });
    if (error) return json({ error: "reschedule_failed", reason:
      (error.message ?? "").includes("reschedule_window_closed") ? "reschedule_window_closed" :
      (error.message ?? "").includes("slot_already_booked") ? "slot_already_booked" : "invalid_slot" }, 409, headers);
    return json({ ok: true, request_id: data, status: "pending" }, 201, headers);
  }

  if (path.endsWith("/client/favorites") && method === "GET") {
    const { data, error } = await db.from("favorites")
      .select("master_id,created_at,users!favorites_master_id_fkey(id,full_name,specialization,avatar_url,bio)")
      .eq("client_id", user.public_user_id).order("created_at", { ascending: false });
    if (error) throw error;
    return json({ favorites: data ?? [] }, 200, headers);
  }

  if (path.endsWith("/client/favorites") && method === "POST") {
    const input = await body(req);
    if (typeof input?.master_id !== "string") return json({ error: "invalid_input" }, 400, headers);
    const { data: master, error: masterError } = await db.from("users").select("id,role").eq("id", input.master_id).maybeSingle();
    if (masterError) throw masterError;
    if (!master || master.role !== "master") return json({ error: "master_not_found" }, 404, headers);
    const { error } = await db.from("favorites").upsert({
      client_id: user.public_user_id, master_id: input.master_id,
    }, { onConflict: "client_id,master_id", ignoreDuplicates: true });
    if (error) throw error;
    return json({ ok: true }, 200, headers);
  }

  const favoriteMatch = path.match(/\/client\/favorites\/([0-9a-f-]+)$/i);
  if (favoriteMatch && method === "POST") {
    const { error } = await db.from("favorites")
      .delete().eq("client_id", user.public_user_id).eq("master_id", favoriteMatch[1]);
    if (error) throw error;
    return json({ ok: true }, 200, headers);
  }

  if (path.endsWith("/client/profile") && method === "GET") {
    const { data, error } = await db.from("users")
      .select("id,full_name,phone,role,specialization,bio,avatar_url,timezone")
      .eq("id", user.public_user_id).single();
    if (error) throw error;
    return json({ profile: data }, 200, headers);
  }

  if (path.endsWith("/client/profile") && method === "POST") {
    const input = await body(req);
    if (typeof input?.full_name !== "string" || !input.full_name.trim() || input.full_name.trim().length > 100) {
      return json({ error: "invalid_input" }, 400, headers);
    }
    const { data, error } = await db.from("users")
      .update({ full_name: input.full_name.trim() })
      .eq("id", user.public_user_id)
      .select("id,full_name,phone,role,specialization,bio,avatar_url,timezone").single();
    if (error) throw error;
    return json({ ok: true, profile: data }, 200, headers);
  }
  return json({ error: "not_found" }, 404, headers);
}



// Переводит локальные дату/время мастера в UTC ISO timestamp с учётом часового пояса.
function localSlotIso(date: string, time: string, timezone: string) {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = target;
  for (let i = 0; i < 4; i++) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(guess));
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const represented = Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day),
      Number(values.hour), Number(values.minute), Number(values.second));
    const delta = target - represented;
    if (!delta) break;
    guess += delta;
  }
  return new Date(guess).toISOString();
}

// Обрабатывает API мастера после проверки сессии/роли; операции ограничиваются ID текущего мастера.
async function masterRoute(req: Request, path: string, headers: HeadersInit) {
  const user = await sessionUser(req);
  if (!user) return json({ error: "unauthenticated" }, 401, headers);
  if (user.role !== "master") return json({ error: "forbidden" }, 403, headers);
  const masterId = user.public_user_id;
  const method = req.method;

  // Ищет будущие записи, которые перестанут помещаться в изменённое расписание.
  async function findScheduleConflicts(rows: Array<Record<string, unknown>>, weeklyMode: boolean) {
    const { data: masterProfile, error: masterProfileError } = await db.from("users")
      .select("timezone").eq("id", masterId).single();
    if (masterProfileError) throw masterProfileError;
    const timezone = masterProfile?.timezone || "Asia/Irkutsk";
    let query = db.from("bookings")
      .select("id,slot_time,duration_minutes,client:users!bookings_client_id_fkey(full_name),service:services!bookings_service_id_fkey(title,duration_minutes,duration_max_minutes)")
      .eq("master_id", masterId).in("status", ["pending", "confirmed"])
      .gte("slot_time", new Date().toISOString());

    if (weeklyMode) {
      query = query.lt("slot_time", new Date(Date.now() + 90 * 86400000).toISOString());
    } else {
      const dates = rows.map((row) => String(row.work_date || ""));
      const sorted = dates.filter(Boolean).sort();
      if (!sorted.length) return [];
      const from = localSlotIso(sorted[0], "00:00", timezone);
      // Конечную границу вычисляем календарно, чтобы включить все записи последнего дня.
      const [year, month, day] = sorted[sorted.length - 1].split("-").map(Number);
      const nextDay = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
      query = query.gte("slot_time", from).lt("slot_time", localSlotIso(nextDay, "00:00", timezone));
    }

    const { data: bookings, error: bookingsError } = await query.order("slot_time", { ascending: true });
    if (bookingsError) throw bookingsError;
    const conflicts: Array<Record<string, unknown>> = [];

    for (const booking of bookings || []) {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
      }).formatToParts(new Date(booking.slot_time));
      const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
      const localDate = values.year + "-" + values.month + "-" + values.day;
      const weekdayIndex: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
      const row = weeklyMode
        ? rows.find((item) => Number(item.weekday) === weekdayIndex[values.weekday])
        : rows.find((item) => item.work_date === localDate);
      if (!row) continue;

      const isWorking = row.is_working === true;
      const start = isWorking ? String(row.start_time || "").slice(0, 5) : "";
      const end = isWorking ? String(row.end_time || "").slice(0, 5) : "";
      const startMinutes = Number(values.hour) * 60 + Number(values.minute);
      const duration = Number(booking.duration_minutes || booking.service?.duration_max_minutes ||
        booking.service?.duration_minutes || 0);
      const endMinutes = startMinutes + duration;
      const toMinutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
      const breakStart = row.break_start ? toMinutes(String(row.break_start)) : null;
      const breakEnd = row.break_end ? toMinutes(String(row.break_end)) : null;
      const outside = !isWorking || !start || !end ||
        startMinutes < toMinutes(start) || endMinutes > toMinutes(end) ||
        (breakStart !== null && breakEnd !== null && startMinutes < breakEnd && endMinutes > breakStart);
      if (!outside) continue;

      const reason = !isWorking ? "день закрывается" :
        breakStart !== null && breakEnd !== null && startMinutes < breakEnd && endMinutes > breakStart
          ? "запись пересекается с перерывом" : "запись выходит за новые рабочие часы";
      conflicts.push({
        booking_id: booking.id,
        conflict_type: !isWorking ? "schedule_closed" : "schedule_changed",
        description: (booking.client?.full_name || "Клиент") + " — " +
          (booking.service?.title || "услуга") + ": " + reason,
      });
    }
    return conflicts;
  }

  // Сохраняет активные конфликты без повторного создания дублей для одной записи.
  async function recordScheduleConflicts(conflicts: Array<Record<string, unknown>>) {
    if (!conflicts.length) return;
    const ids = conflicts.map((item) => String(item.booking_id));
    const { data: existing, error: existingError } = await db.from("booking_conflicts")
      .select("booking_id").eq("master_id", masterId).is("resolved_at", null).in("booking_id", ids);
    if (existingError) throw existingError;
    const activeIds = new Set((existing || []).map((item) => item.booking_id));
    const fresh = conflicts.filter((item) => !activeIds.has(String(item.booking_id)));
    if (!fresh.length) return;
    const batchId = crypto.randomUUID();
    const { error } = await db.from("booking_conflicts").insert(fresh.map((item) => ({
      batch_id: batchId,
      master_id: masterId,
      booking_id: item.booking_id,
      conflict_type: item.conflict_type,
      description: item.description,
    })));
    if (error) throw error;
  }

  if (path.endsWith("/master/profile") && method === "GET") {
    const { data, error } = await db.from("users")
      .select("id,full_name,phone,role,specialization,bio,avatar_url,timezone")
      .eq("id", masterId).eq("role", "master").single();
    if (error) throw error;
    return json({ profile: data }, 200, headers);
  }

  if (path.endsWith("/master/services") && method === "GET") {
    const { data, error } = await db.from("services")
      .select("id,master_id,title,price,duration_minutes,duration_max_minutes,description,direction,image_url,equipment,show_equipment,materials,show_materials,is_active")
      .eq("master_id", masterId).order("created_at", { ascending: true });
    if (error) throw error;
    return json({ services: data ?? [] }, 200, headers);
  }

  if (path.endsWith("/master/services") && method === "POST") {
    const input = await body(req);
    const title = typeof input?.title === "string" ? input.title.trim() : "";
    const price = Number(input?.price);
    const duration = Number(input?.duration_minutes);
    const maxDuration = input?.duration_max_minutes == null ? duration : Number(input.duration_max_minutes);
    if (!title || title.length > 120 || !Number.isFinite(price) || price < 0 ||
        !Number.isInteger(duration) || duration < 5 || duration > 600 ||
        !Number.isInteger(maxDuration) || maxDuration < duration || maxDuration > 600) {
      return json({ error: "invalid_input" }, 400, headers);
    }
    const payload = {
      title, price, duration_minutes: duration, duration_max_minutes: maxDuration,
      description: typeof input.description === "string" ? input.description.slice(0, 3000) : null,
      direction: typeof input.direction === "string" ? input.direction.slice(0, 100) : null,
      equipment: typeof input.equipment === "string" ? input.equipment.slice(0, 2000) : null,
      show_equipment: input.show_equipment === true,
      materials: typeof input.materials === "string" ? input.materials.slice(0, 2000) : null,
      show_materials: input.show_materials === true,
      image_url: typeof input.image_url === "string" ? input.image_url.slice(0, 2000) : null,
      is_active: input.is_active !== false,
    };
    if (typeof input.id === "string" && /^[0-9a-f-]{36}$/i.test(input.id)) {
      const { data: currentService, error: currentServiceError } = await db.from("services")
        .select("id,title,price,duration_minutes,duration_max_minutes")
        .eq("id", input.id).eq("master_id", masterId).maybeSingle();
      if (currentServiceError) throw currentServiceError;
      if (!currentService) return json({ error: "service_not_found" }, 404, headers);

      const { data: futureBookings, error: futureBookingsError } = await db.from("bookings")
        .select("id,slot_time,duration_minutes,client:users!bookings_client_id_fkey(full_name),service:services!bookings_service_id_fkey(duration_minutes,duration_max_minutes)")
        .eq("master_id", masterId).eq("service_id", input.id)
        .in("status", ["pending", "confirmed"]).gte("slot_time", new Date().toISOString());
      if (futureBookingsError) throw futureBookingsError;

      const priceChanged = Number(currentService.price) !== price;
      const durationChanged = Number(currentService.duration_max_minutes || currentService.duration_minutes) !== maxDuration;
      const timeConflicts: Array<{ booking_id: string; conflict_type: string; description: string }> = [];

      if (durationChanged && futureBookings?.length) {
        const { data: allFuture, error: allFutureError } = await db.from("bookings")
          .select("id,slot_time,duration_minutes,service:services!bookings_service_id_fkey(title,duration_minutes,duration_max_minutes)")
          .eq("master_id", masterId).in("status", ["pending", "confirmed"])
          .gte("slot_time", new Date().toISOString()).order("slot_time", { ascending: true });
        if (allFutureError) throw allFutureError;

        for (const booking of futureBookings) {
          const startAt = new Date(booking.slot_time).getTime();
          const newEnd = startAt + maxDuration * 60000;
          for (const other of allFuture || []) {
            if (other.id === booking.id) continue;
            const otherStart = new Date(other.slot_time).getTime();
            const otherDuration = Number(other.duration_minutes || other.service?.duration_max_minutes ||
              other.service?.duration_minutes || 0);
            const otherEnd = otherStart + otherDuration * 60000;
            if (otherStart < newEnd && otherEnd > startAt) {
              const description = (booking.client?.full_name || "Клиент") + " — " + currentService.title +
                ": новая длительность пересекается с записью «" + (other.service?.title || "услуга") + "».";
              timeConflicts.push({ booking_id: booking.id, conflict_type: "service_duration_changed", description });
              timeConflicts.push({
                booking_id: other.id,
                conflict_type: "service_duration_changed",
                description: "Конфликт с записью " + (booking.client?.full_name || "клиента") +
                  " после изменения длительности услуги «" + currentService.title + "».",
              });
            }
          }
        }
      }

      const needsConfirmation = (priceChanged && (futureBookings?.length || 0) > 0) || timeConflicts.length > 0;
      if (needsConfirmation && input.force !== true) {
        return json({
          error: "service_change_requires_confirmation",
          price_changed: priceChanged,
          future_bookings_count: futureBookings?.length || 0,
          conflicts: timeConflicts,
        }, 409, headers);
      }

      const { data, error } = await db.from("services").update(payload)
        .eq("id", input.id).eq("master_id", masterId)
        .select("id,master_id,title,price,duration_minutes,duration_max_minutes,description,direction,image_url,equipment,show_equipment,materials,show_materials,is_active").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "service_not_found" }, 404, headers);
      if (input.force === true && timeConflicts.length) {
        const { data: existing, error: existingError } = await db.from("booking_conflicts")
          .select("booking_id").eq("master_id", masterId).is("resolved_at", null)
          .in("booking_id", [...new Set(timeConflicts.map((item) => item.booking_id))]);
        if (existingError) throw existingError;
        const activeIds = new Set((existing || []).map((item) => item.booking_id));
        const fresh = timeConflicts.filter((item) => !activeIds.has(item.booking_id));
        if (fresh.length) {
          const batchId = crypto.randomUUID();
          const { error: conflictError } = await db.from("booking_conflicts").insert(fresh.map((item) => ({
            batch_id: batchId, master_id: masterId, booking_id: item.booking_id,
            conflict_type: item.conflict_type, description: item.description,
          })));
          if (conflictError) throw conflictError;
        }
      }
      return json({ ok: true, service: data, conflicts: timeConflicts.length }, 200, headers);
    }
    const { data, error } = await db.from("services")
      .insert({ ...payload, master_id: masterId })
      .select("id,master_id,title,price,duration_minutes,duration_max_minutes,description,direction,image_url,equipment,show_equipment,materials,show_materials,is_active").single();
    if (error) throw error;
    return json({ ok: true, service: data }, 201, headers);
  }

  const serviceMatch = path.match(/\/master\/services\/([0-9a-f-]{36})$/i);
  if (serviceMatch && method === "DELETE") {
    const { count, error: countError } = await db.from("bookings")
      .select("id", { count: "exact", head: true })
      .eq("master_id", masterId).eq("service_id", serviceMatch[1])
      .in("status", ["pending", "confirmed"]).gte("slot_time", new Date().toISOString());
    if (countError) throw countError;
    if ((count || 0) > 0) return json({ error: "service_has_future_bookings", future_bookings_count: count }, 409);
    const { data, error } = await db.from("services").update({ is_active: false })
      .eq("id", serviceMatch[1]).eq("master_id", masterId)
      .select("id,is_active").maybeSingle();
    if (error) throw error;
    if (!data) return json({ error: "service_not_found" }, 404, headers);
    return json({ ok: true, archived: true }, 200, headers);
  }
  if (serviceMatch && method === "POST") {
    const input = await body(req);
    if (typeof input?.is_active !== "boolean") return json({ error: "invalid_input" }, 400, headers);
    if (input.is_active === false) {
      const { count, error: countError } = await db.from("bookings")
        .select("id", { count: "exact", head: true })
        .eq("master_id", masterId).eq("service_id", serviceMatch[1])
        .in("status", ["pending", "confirmed"]).gte("slot_time", new Date().toISOString());
      if (countError) throw countError;
      if ((count || 0) > 0 && input.force !== true) {
        return json({ error: "service_has_future_bookings", future_bookings_count: count }, 409, headers);
      }
    }
    const { data, error } = await db.from("services").update({ is_active: input.is_active })
      .eq("id", serviceMatch[1]).eq("master_id", masterId)
      .select("id,is_active").maybeSingle();
    if (error) throw error;
    if (!data) return json({ error: "service_not_found" }, 404, headers);
    return json({ ok: true, service: data }, 200, headers);
  }



  const changeResolveMatch = path.match(/\/master\/change-requests\/([0-9a-f-]{36})\/resolve$/i);
  if (changeResolveMatch && method === "POST") {
    const input = await body(req);
    if (typeof input?.accept !== "boolean") return json({ error: "invalid_input" }, 400, headers);
    const { data, error } = await db.rpc("master_resolve_booking_change_request", {
      p_master_id: masterId, p_request_id: changeResolveMatch[1], p_accept: input.accept,
    });
    if (error) {
      const reason = String(error.message || "");
      const known = ["change_request_not_found", "change_request_already_resolved", "booking_not_reschedulable",
        "requested_time_expired", "master_not_working", "slot_outside_working_hours", "slot_overlaps_break", "slot_already_booked"];
      const matched = known.find((item) => reason.includes(item));
      return json({ error: matched || "change_request_failed" }, 409, headers);
    }
    const { data: changedBooking } = await db.from("bookings")
      .select("client_id,slot_time,service:services(title)").eq("id", data).single();
    const { data: masterProfile } = await db.from("users").select("timezone").eq("id", masterId).single();
    if (changedBooking) {
      const when = new Intl.DateTimeFormat("ru-RU", {
        timeZone: masterProfile?.timezone || "Asia/Irkutsk", dateStyle: "long", timeStyle: "short",
      }).format(new Date(changedBooking.slot_time));
      await notifyTelegram(changedBooking.client_id, input.accept
        ? "Мастер подтвердил перенос записи. " + (changedBooking.service?.title || "") + " — " + when + "."
        : "Мастер отклонил запрос на перенос. Свяжитесь с мастером, чтобы выбрать другое время.");
    }
    return json({ ok: true, booking_id: data, status: input.accept ? "accepted" : "declined" }, 200, headers);
  }

  if (path.endsWith("/master/bookings") && method === "POST") {
    if (!await rateLimit("master-manual-booking:" + masterId, 20, 3600)) {
      return json({ error: "rate_limited" }, 429, headers);
    }
    const input = await body(req);
    const fullName = typeof input?.full_name === "string" ? input.full_name.trim() : "";
    const phone = typeof input?.phone === "string" ? input.phone.trim() : "";
    const serviceId = typeof input?.service_id === "string" ? input.service_id : "";
    const date = typeof input?.date === "string" ? input.date : "";
    const time = typeof input?.time === "string" ? input.time : "";
    if (!fullName || fullName.length > 120 || !phoneValid(phone) ||
        !/^[0-9a-f-]{36}$/i.test(serviceId) || !validDateKey(date) || !validClock(time)) {
      return json({ error: "invalid_input" }, 400, headers);
    }

    const { data: service, error: serviceError } = await db.from("services")
      .select("id,title,price,duration_minutes,duration_max_minutes")
      .eq("id", serviceId).eq("master_id", masterId).eq("is_active", true).maybeSingle();
    if (serviceError) throw serviceError;
    if (!service) return json({ error: "service_not_available" }, 409, headers);

    const { data: client, error: clientError } = await db.from("users")
      .select("id,role").eq("phone", phone).maybeSingle();
    if (clientError) throw clientError;
    if (client && client.role !== "client") {
      return json({ error: "phone_belongs_to_non_client" }, 409, headers);
    }

    const { data: profile, error: profileError } = await db.from("users")
      .select("timezone").eq("id", masterId).single();
    if (profileError) throw profileError;
    const slotTime = localSlotIso(date, time, profile.timezone || "Asia/Irkutsk");

    // Если клиента ещё нет в users — не создаём аккаунт, а сохраняем гостевую запись.
    if (!client) {
      const duration = Number(service.duration_max_minutes ?? service.duration_minutes ?? 30);
      const { data: guestBooking, error: guestError } = await db.from("guest_bookings")
        .insert({
          guest_full_name: fullName,
          guest_phone: phone,
          master_id: masterId,
          service_id: serviceId,
          slot_time: slotTime,
          status: "confirmed",
          duration_minutes: duration,
          service_title_snapshot: service.title,
          price_snapshot: service.price,
          requires_lk_for_notifications: true,
        })
        .select("id,status,requires_lk_for_notifications")
        .single();
      if (guestError) throw guestError;

      return json({
        ok: true,
        booking_id: guestBooking.id,
        status: guestBooking.status,
        guest_booking: true,
        requires_lk_for_notifications: true,
      }, 201, headers);
    }

    const { data: bookingId, error: bookingError } = await db.rpc("client_create_booking", {
      p_client_id: client.id, p_master_id: masterId, p_service_id: serviceId, p_slot_time: slotTime,
    });
    if (bookingError) {
      const reason = String(bookingError.message || "");
      const known = ["slot_already_booked", "master_not_working", "slot_outside_working_hours", "slot_overlaps_break", "service_not_available", "invalid_requested_time"];
      const matched = known.find((item) => reason.includes(item));
      return json({ error: matched || "booking_creation_failed" }, 409, headers);
    }

    const { error: confirmError } = await db.from("bookings").update({ status: "confirmed" })
      .eq("id", bookingId).eq("master_id", masterId).eq("status", "pending");
    if (confirmError) throw confirmError;

    await notifyTelegram(
      client.id,
      "Мастер записал вас на услугу «" + service.title + "». Дата и время: " + date + " в " + time + ". Запись подтверждена."
    );

    return json({
      ok: true,
      booking_id: bookingId,
      status: "confirmed",
      guest_booking: false,
      requires_lk_for_notifications: false,
    }, 201, headers);
  }

  // История услуг клиента видна мастеру только в рамках его собственных завершённых/прошлых записей.
  const clientHistoryMatch = path.match(/\/master\/clients\/([0-9a-f-]{36})\/history$/i);
  if (clientHistoryMatch && method === "GET") {
    const clientId = clientHistoryMatch[1];
    const { data: client, error: clientError } = await db.from("users")
      .select("id,full_name,phone").eq("id", clientId).eq("role", "client").maybeSingle();
    if (clientError) throw clientError;
    if (!client) return json({ error: "client_not_found" }, 404, headers);

    const { data: bookings, error: historyError } = await db.from("bookings")
      .select("id,slot_time,status,duration_minutes,service_title_snapshot,price_snapshot,service:services(title,price,duration_minutes)")
      .eq("master_id", masterId).eq("client_id", clientId).eq("status", "completed")
      .order("slot_time", { ascending: false });
    if (historyError) throw historyError;
    return json({ client, history: bookings ?? [] }, 200, headers);
  }

  if (path.endsWith("/master/bookings") && method === "GET") {
    const url = new URL(req.url);
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) {
      return json({ error: "invalid_date_range" }, 400, headers);
    }
    const { data: profile, error: profileError } = await db.from("users")
      .select("timezone").eq("id", masterId).single();
    if (profileError) throw profileError;
    const startIso = localSlotIso(from, "00:00", profile.timezone || "Asia/Irkutsk");
    const [year, month, day] = to.split("-").map(Number);
    const nextDate = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
    const endIso = localSlotIso(nextDate, "00:00", profile.timezone || "Asia/Irkutsk");
    const { data, error } = await db.from("bookings")
      .select("id,client_id,master_id,service_id,slot_time,status,created_at,duration_minutes,service_title_snapshot,price_snapshot,notification_channel,client:users!bookings_client_id_fkey(id,full_name,phone),service:services!bookings_service_id_fkey(id,title,price,duration_minutes,duration_max_minutes),change_requests:booking_change_requests(id,requested_slot_time,status,created_at),conflicts:booking_conflicts(id,conflict_type,description,created_at,resolved_at)")
      .eq("master_id", masterId).gte("slot_time", startIso).lt("slot_time", endIso)
      .order("slot_time", { ascending: true });
    if (error) throw error;
    return json({ bookings: data ?? [] }, 200, headers);
  }

  // Изменяет длительность одной записи атомарно: проверка пересечений и запись конфликтов выполняются в PostgreSQL.
  const bookingDurationMatch = path.match(/\/master\/bookings\/([0-9a-f-]{36})\/duration\/?$/i);
  if (bookingDurationMatch && method === "POST") {
    const input = await body(req);
    const duration = Number(input?.duration_minutes);
    if (!Number.isInteger(duration) || duration < 5 || duration > 600) {
      return json({ error: "invalid_duration" }, 400, headers);
    }
    const { data, error } = await db.rpc("master_update_booking_duration", {
      p_master_id: masterId,
      p_booking_id: bookingDurationMatch[1],
      p_duration_minutes: duration,
      p_force: input?.force === true,
    });
    if (error) {
      if (error.message?.includes("booking_not_found_or_not_editable")) {
        return json({ error: "booking_not_found_or_not_editable" }, 404, headers);
      }
      if (error.message?.includes("invalid_duration")) return json({ error: "invalid_duration", message: "Длительность должна быть от 5 до 600 минут." }, 400, headers);
      console.error("master_update_booking_duration failed", { code: error.code, message: error.message, details: error.details, hint: error.hint });
      return json({
        error: "booking_duration_update_failed",
        message: "База данных отклонила изменение длительности. Запись не была изменена.",
        details: [error.code ? "Код: " + error.code : "", error.message || "", error.details || ""].filter(Boolean).join(" — ").slice(0, 700)
      }, 500, headers);
    }
    if (data?.requires_confirmation) {
      return json({ error: "booking_duration_requires_confirmation", ...data }, 409, headers);
    }
    return json(data, 200, headers);
  }

  // Закрывает конфликт только в кабинете его владельца; история остаётся для аудита.
  const conflictResolveMatch = path.match(/\/master\/conflicts\/([0-9a-f-]{36})\/resolve$/i);
  if (conflictResolveMatch && method === "POST") {
    const { data, error } = await db.from("booking_conflicts")
      .update({ resolved_at: new Date().toISOString(), resolved_by: masterId })
      .eq("id", conflictResolveMatch[1]).eq("master_id", masterId).is("resolved_at", null)
      .select("id,booking_id,resolved_at").maybeSingle();
    if (error) throw error;
    if (!data) return json({ error: "conflict_not_found_or_already_resolved" }, 404, headers);
    return json({ ok: true, conflict: data }, 200, headers);
  }

  const bookingStatusMatch = path.match(/\/master\/bookings\/([0-9a-f-]{36})\/status$/i);
  const guestBookingStatusMatch = path.match(/\/master\/guest-bookings\/([0-9a-f-]+)\/status$/i);
  if (guestBookingStatusMatch && method === "POST") {
    const input = await body(req);
    const nextStatus = input?.status;
    if (!["confirmed", "cancelled", "completed"].includes(nextStatus)) {
      return json({ error: "invalid_status" }, 400, headers);
    }
    const allowedCurrent = nextStatus === "confirmed" ? ["pending"] :
      nextStatus === "completed" ? ["confirmed"] : ["pending", "confirmed"];

    const { data, error } = await db
      .from("guest_bookings")
      .update({ status: nextStatus })
      .eq("id", guestBookingStatusMatch[1])
      .eq("master_id", masterId)
      .in("status", allowedCurrent)
      .select("id,status,requires_lk_for_notifications")
      .maybeSingle();
    if (error) throw error;
    if (!data) return json({ error: "guest_booking_not_found_or_transition_invalid" }, 409, headers);

    return json({ ok: true, booking: data, is_guest: true }, 200, headers);
  }
  if (bookingStatusMatch && method === "POST") {
    const input = await body(req);
    const nextStatus = input?.status;
    if (!["confirmed", "cancelled", "completed"].includes(nextStatus)) return json({ error: "invalid_status" }, 400, headers);
    const allowedCurrent = nextStatus === "confirmed" ? ["pending"] :
      nextStatus === "completed" ? ["confirmed"] : ["pending", "confirmed"];
    const { data, error } = await db.from("bookings").update({ status: nextStatus })
      .eq("id", bookingStatusMatch[1]).eq("master_id", masterId).in("status", allowedCurrent)
      .select("id,status").maybeSingle();
    if (error) throw error;
    if (!data) return json({ error: "booking_not_found_or_transition_invalid" }, 409, headers);
    if (nextStatus === "cancelled") {
      const { error: requestError } = await db.from("booking_change_requests")
        .update({ status: "cancelled", resolved_at: new Date().toISOString() })
        .eq("booking_id", data.id).eq("status", "pending");
      if (requestError) throw requestError;
    }
    if (nextStatus === "confirmed" || nextStatus === "cancelled") {
      const { data: notice } = await db.from("bookings")
        .select("client_id,slot_time,service:services(title)").eq("id", data.id).single();
      const { data: masterProfile } = await db.from("users").select("timezone").eq("id", masterId).single();
      if (notice) {
        const when = new Intl.DateTimeFormat("ru-RU", {
          timeZone: masterProfile?.timezone || "Asia/Irkutsk", dateStyle: "long", timeStyle: "short",
        }).format(new Date(notice.slot_time));
        const message = nextStatus === "confirmed"
          ? "Ваша запись подтверждена мастером. " + (notice.service?.title || "") + " — " + when + "."
          : "Мастер отменил вашу запись на " + when + ". Если нужна новая дата, выберите время в личном кабинете.";
        await notifyTelegram(notice.client_id, message);
      }
    }
    return json({ ok: true, booking: data }, 200, headers);
  }

  if (path.endsWith("/master/availability-range") && method === "GET") {
    const url = new URL(req.url);
    const serviceId = url.searchParams.get("service_id") || "";
    const from = url.searchParams.get("from") || "";
    const days = Number(url.searchParams.get("days") || "62");
    if (!/^[0-9a-f-]{36}$/i.test(serviceId) || !/^\d{4}-\d{2}-\d{2}$/.test(from) ||
        !Number.isInteger(days) || days < 1 || days > 62) {
      return json({ error: "invalid_input" }, 400, headers);
    }
    const dates: Record<string, string[]> = {};
    const [year, month, day] = from.split("-").map(Number);
    const startDate = new Date(Date.UTC(year, month - 1, day));
    const range = Array.from({ length: days }, (_, i) =>
      new Date(startDate.getTime() + i * 86400000).toISOString().slice(0, 10)
    );
    for (let offset = 0; offset < range.length; offset += 8) {
      const batch = range.slice(offset, offset + 8);
      const results = await Promise.all(batch.map(async (date) => {
        const { data, error } = await db.rpc("client_get_availability", {
          p_master_id: masterId, p_service_id: serviceId, p_date: date,
        });
        if (error) throw error;
        return [date, (data ?? []).map((slot: { slot_time: string } | string) =>
          typeof slot === "string" ? slot : slot.slot_time
        )] as const;
      }));
      for (const [date, slots] of results) dates[date] = slots;
    }
    return json({ dates }, 200, headers);
  }

  if (path.endsWith("/master/availability") && method === "GET") {
    const url = new URL(req.url);
    const serviceId = url.searchParams.get("service_id") || "";
    const date = url.searchParams.get("date") || "";
    if (!/^[0-9a-f-]{36}$/i.test(serviceId) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return json({ error: "invalid_input" }, 400, headers);
    }
    const { data, error } = await db.rpc("client_get_availability", {
      p_master_id: masterId, p_service_id: serviceId, p_date: date,
    });
    if (error) throw error;
    return json({ slots: (data ?? []).map((item: { slot_time: string }) => item.slot_time) }, 200, headers);
  }

  if (path.endsWith("/master/schedule") && method === "GET") {
    const url = new URL(req.url);
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) {
      return json({ error: "invalid_date_range" }, 400, headers);
    }
    const [{ data: weekly, error: weeklyError }, { data: overrides, error: overridesError }] = await Promise.all([
      db.from("master_working_hours").select("weekday,is_working,start_time,end_time,break_start,break_end").eq("master_id", masterId),
      db.from("master_schedule_overrides").select("work_date,is_working,start_time,end_time,break_start,break_end,note").eq("master_id", masterId).gte("work_date", from).lte("work_date", to),
    ]);
    if (weeklyError) throw weeklyError;
    if (overridesError) throw overridesError;
    return json({ weekly: weekly ?? [], overrides: overrides ?? [] }, 200, headers);
  }

  if (path.endsWith("/master/schedule/overrides") && method === "POST") {
    const input = await body(req);
    if (!Array.isArray(input?.overrides) || input.overrides.length < 1 || input.overrides.length > 14) {
      return json({ error: "invalid_input" }, 400, headers);
    }
    const rows = [];
    for (const item of input.overrides) {
      if (typeof item?.work_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.work_date) ||
          typeof item.is_working !== "boolean") return json({ error: "invalid_input" }, 400, headers);
      const start = item.is_working ? item.start_time : null;
      const end = item.is_working ? item.end_time : null;
      const timePattern = /^\d{2}:\d{2}(:\d{2})?$/;
      if (item.is_working && (!timePattern.test(start ?? "") || !timePattern.test(end ?? "") || end <= start)) {
        return json({ error: "invalid_time_range" }, 400, headers);
      }
      const breakStart = item.is_working ? item.break_start ?? null : null;
      const breakEnd = item.is_working ? item.break_end ?? null : null;
      if ((breakStart && !timePattern.test(breakStart)) || (breakEnd && !timePattern.test(breakEnd)) ||
          (!!breakStart !== !!breakEnd) || (breakStart && (breakStart < start || breakEnd <= breakStart || breakEnd > end))) {
        return json({ error: "invalid_break" }, 400, headers);
      }
      rows.push({ master_id: masterId, work_date: item.work_date, is_working: item.is_working,
        start_time: start, end_time: end, break_start: breakStart, break_end: breakEnd,
        note: typeof item.note === "string" ? item.note.slice(0, 500) : null });
    }
    const conflicts = await findScheduleConflicts(rows, false);
    if (conflicts.length && input.force !== true) {
      return json({ error: "schedule_conflicts", conflicts }, 409, headers);
    }
    const { data, error } = await db.from("master_schedule_overrides").upsert(rows, { onConflict: "master_id,work_date" })
      .select("work_date,is_working,start_time,end_time,break_start,break_end,note");
    if (error) throw error;
    if (input.force === true) await recordScheduleConflicts(conflicts);
    return json({ ok: true, overrides: data ?? [], conflicts: conflicts.length }, 200, headers);
  }

  if (path.endsWith("/master/schedule/weekly") && method === "POST") {
    const input = await body(req);
    if (!Array.isArray(input?.days) || input.days.length !== 7) return json({ error: "invalid_input" }, 400, headers);
    const rows = [];
    const seen = new Set();
    for (const item of input.days) {
      const weekday = Number(item?.weekday);
      if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6 || seen.has(weekday) || typeof item?.is_working !== "boolean") {
        return json({ error: "invalid_input" }, 400, headers);
      }
      seen.add(weekday);
      const start = item.is_working ? item.start_time : null;
      const end = item.is_working ? item.end_time : null;
      const timePattern = /^\d{2}:\d{2}(:\d{2})?$/;
      if (item.is_working && (!timePattern.test(start ?? "") || !timePattern.test(end ?? "") || end <= start)) {
        return json({ error: "invalid_time_range" }, 400, headers);
      }
      const breakStart = item.is_working ? item.break_start ?? null : null;
      const breakEnd = item.is_working ? item.break_end ?? null : null;
      if ((breakStart && !timePattern.test(breakStart)) || (breakEnd && !timePattern.test(breakEnd)) ||
          (!!breakStart !== !!breakEnd) || (breakStart && (breakStart < start || breakEnd <= breakStart || breakEnd > end))) {
        return json({ error: "invalid_break" }, 400, headers);
      }
      rows.push({ master_id: masterId, weekday, is_working: item.is_working,
        start_time: start, end_time: end, break_start: breakStart, break_end: breakEnd });
    }
    const conflicts = await findScheduleConflicts(rows, true);
    if (conflicts.length && input.force !== true) {
      return json({ error: "schedule_conflicts", conflicts }, 409, headers);
    }
    const { data, error } = await db.from("master_working_hours").upsert(rows, { onConflict: "master_id,weekday" })
      .select("weekday,is_working,start_time,end_time,break_start,break_end");
    if (error) throw error;
    if (input.force === true) await recordScheduleConflicts(conflicts);
    return json({ ok: true, weekly: data ?? [], conflicts: conflicts.length }, 200, headers);
  }

  return json({ error: "not_found" }, 404, headers);
}


Deno.serve(async (req: Request) => {
  const headers = cors(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  const origin = req.headers.get("origin");
  if (origin && !isAllowedOrigin(origin)) return json({ error: "origin_not_allowed" }, 403, headers);

  // Убираем служебный префикс Supabase Functions: маршруты ниже ожидают путь от корня auth-api.
  const path = new URL(req.url).pathname
  .replace(/^\/(?:functions\/v1\/auth-api|api\/auth|auth-api)(?=\/|$)/, "")
  .replace(/\/$/, "") || "/";
      console.log("AUTH ROUTE DEBUG:", {
  method: req.method,
  pathname: new URL(req.url).pathname,
  path,
});
  try {
    if (path.startsWith("/public/")) return await publicRoute(req, path, headers);
    if (path.includes("/master/")) return await masterRoute(req, path, headers);
    if (path.includes("/client/")) return await clientRoute(req, path, headers);

    if (path.endsWith("/health") && req.method === "GET") {
      return json({ ok: true, service: "auth-api" }, 200, headers);
    }

    // Проверка существования пользователя по номеру телефона.
    if (path === "/check-phone" && req.method === "POST") {
      const input = await body(req);
      const phone = input?.phone;

      if (!phoneValid(phone)) {
        return json({ error: "invalid_input" }, 400, headers);
      }

      // Ограничиваем частоту проверок одного номера.
      if (!await rateLimit(`check-phone:${phone}`, 10, 900)) {
        return json({ error: "rate_limited" }, 429, headers);
      }

      // Ищем пользователя в таблице users.
      const { data: user, error: userError } = await db
        .from("users")
        .select("id, password_hash")
        .eq("phone", phone)
        .maybeSingle();

      if (userError) throw userError;

      // Пользователь не найден.
      if (!user) {
        return json({
          exists: false,
          has_password: false,
          tg_linked: false,
        }, 200, headers);
      }

      // Проверяем привязку Telegram через существующую RPC.
      const { data: telegramId, error: telegramError } = await db.rpc(
        "auth_get_user_messenger",
        {
          p_public_user_id: user.id,
          p_provider: "telegram",
        }
      );

      if (telegramError) throw telegramError;

      return json({
        exists: true,
        has_password: Boolean(user.password_hash),
        tg_linked: typeof telegramId === "string" && telegramId.length > 0,
      }, 200, headers);
    }

    // Регистрация нового клиента (для номеров, которых нет в users)
    if (path.endsWith("/register") && req.method === "POST") {
      const input = await body(req);
      const fullName = typeof input?.full_name === "string" ? input.full_name.trim() : "";
      const phone = typeof input?.phone === "string" ? input.phone.trim() : "";
      const password = typeof input?.password === "string" ? input.password : "";

      if (!fullName || fullName.length > 120 || !phoneValid(phone) || password.length < 8 || password.length > 128) {
        return json({ error: "invalid_input" }, 400, headers);
      }

      if (!await rateLimit(`register:${phone}`, 5, 900)) {
        return json({ error: "rate_limited" }, 429, headers);
      }

      const { data: existing, error: existErr } = await db
        .from("users")
        .select("id")
        .eq("phone", phone)
        .maybeSingle();
      if (existErr) throw existErr;
      if (existing) {
        return json({ error: "phone_exists" }, 409, headers);
      }

      const salt = randomHex(16);
      const passwordHash = `${salt}:${await sha256(`${salt}:${password}`)}`;

      const { data: createdUser, error: insertUserErr } = await db
        .from("users")
        .insert({
          phone,
          full_name: fullName,
          role: "client",
          timezone: "Asia/Irkutsk",
          password_hash: passwordHash,
        })
        .select("id,full_name,phone,role,timezone")
        .single();
      if (insertUserErr) throw insertUserErr;

      return json({
        ok: true,
        user_id: createdUser.id,
        user: createdUser,
      }, 201, headers);
    }
    if (path.endsWith("/link/start") && req.method === "POST") {
      const input = await body(req);
      const phone = input?.phone;
      const provider = input?.provider;
      if (!phoneValid(phone) || !providerValid(provider) || provider !== "telegram") {
        return json({ error: "invalid_input" }, 400, headers);
      }
      if (!await rateLimit(`link:${phone}:${provider}`, 4, 3600)) {
        return json({ error: "rate_limited" }, 429, headers);
      }
      const token = randomHex(32);
      const tokenHash = await sha256(token);
      const { error } = await db.rpc("auth_create_messenger_link_token", {
        p_phone: phone, p_provider: provider, p_token_hash: tokenHash, p_ttl_seconds: 600,
      });
      if (error) throw error;
      return json({
        ok: true,
        provider,
        expires_in: 600,
        bot_url: `https://t.me/${BOT_USERNAME}?start=${token}`,
      }, 200, headers);
    }

    if (path.endsWith("/login/request") && req.method === "POST") {
      const input = await body(req);
      const phone = input?.phone;
      const provider = input?.provider;
      if (!phoneValid(phone) || !providerValid(provider)) return json({ error: "invalid_input" }, 400, headers);
      if (provider !== "telegram") return json({ error: "provider_not_enabled_yet" }, 400, headers);
      if (!await rateLimit(`otp:${phone}:${provider}`, 5, 900)) return json({ error: "rate_limited" }, 429, headers);

      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      const codeHash = await hmac(`otp|v1|${phone}|${provider}|${code}`);
      const { data, error } = await db.rpc("auth_create_login_challenge", {
        p_phone: phone, p_provider: provider, p_code_hash: codeHash, p_ttl_seconds: 300,
      });
      if (error) throw error;
      const challenge = Array.isArray(data) ? data[0] : null;
      if (!challenge?.challenge_id || !challenge?.external_user_id) {
        return json({ error: "messenger_not_linked" }, 409, headers);
      }
      try {
        await telegramSend(String(challenge.external_user_id), `Код входа в Beauty Hub: ${code}\nСрок действия — 5 минут. Никому не сообщайте этот код.`);
      } catch {
        await db.rpc("auth_cancel_login_challenge", { p_challenge_id: challenge.challenge_id });
        return json({ error: "delivery_failed" }, 502, headers);
      }
      return json({ ok: true, challenge_id: challenge.challenge_id, expires_in: 300 }, 200, headers);
    }

    if (path.endsWith("/login/verify") && req.method === "POST") {
      const input = await body(req);
      const phone = input?.phone;
      const provider = input?.provider;
      const challengeId = input?.challenge_id;
      const code = input?.code;
      if (!phoneValid(phone) || !providerValid(provider) || provider !== "telegram" ||
          typeof challengeId !== "string" || typeof code !== "string" || !/^\d{6}$/.test(code)) {
        return json({ error: "invalid_input" }, 400, headers);
      }
      const codeHash = await hmac(`otp|v1|${phone}|${provider}|${code}`);
      const sessionToken = randomHex(32);
      const sessionHash = await sha256(sessionToken);
      const { data, error } = await db.rpc("auth_verify_login_challenge", {
        p_challenge_id: challengeId,
        p_phone: phone,
        p_provider: provider,
        p_code_hash: codeHash,
        p_session_token_hash: sessionHash,
        p_session_ttl_seconds: SESSION_TTL_SECONDS,
      });
      if (error) throw error;
      const result = Array.isArray(data) ? data[0] : null;
      if (!result?.ok) return json({ error: result?.reason ?? "invalid_code" }, 401, headers);
      return json({ ok: true, user_id: result.public_user_id, expires_at: result.expires_at }, 200, {
        ...headers, "Set-Cookie": cookie(sessionToken, SESSION_TTL_SECONDS),
      });
    }

    if (path.endsWith("/session") && req.method === "GET") {
      const token = getCookie(req, "bh_session");
      if (!token || !/^[a-f0-9]{64}$/.test(token)) return json({ authenticated: false }, 200, headers);
      const { data, error } = await db.rpc("auth_get_session_user", { p_session_token_hash: await sha256(token) });
      if (error) throw error;
      const user = Array.isArray(data) ? data[0] : null;
      if (!user) return json({ authenticated: false }, 200, { ...headers, "Set-Cookie": clearCookie() });
      return json({ authenticated: true, user }, 200, headers);
    }

    if (path.endsWith("/logout") && req.method === "POST") {
      const token = getCookie(req, "bh_session");
      if (token && /^[a-f0-9]{64}$/.test(token)) {
        const { error } = await db.rpc("auth_revoke_session", { p_session_token_hash: await sha256(token) });
        if (error) throw error;
      }
      return json({ ok: true }, 200, { ...headers, "Set-Cookie": clearCookie() });
    }

    if (path.endsWith("/internal/telegram/start") && req.method === "POST") {
      if (!internal(req)) return json({ error: "unauthorized" }, 401);
      const input = await body(req);
      const token = input?.token;
      const telegramUserId = input?.telegram_user_id;
      if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) ||
          (typeof telegramUserId !== "string" && typeof telegramUserId !== "number")) {
        return json({ error: "invalid_input" }, 400);
      }
      const { data, error } = await db.rpc("auth_set_telegram_pending", {
        p_telegram_user_id: String(telegramUserId),
        p_token_hash: await sha256(token),
        p_ttl_seconds: 600,
      });
      if (error) throw error;
      return json({ ok: data === true }, data === true ? 200 : 400);
    }

    if (path.endsWith("/internal/telegram/contact") && req.method === "POST") {
      if (!internal(req)) return json({ error: "unauthorized" }, 401);
      const input = await body(req);
      const telegramUserId = String(input?.telegram_user_id ?? "");
      const contactUserId = String(input?.contact_user_id ?? "");
      const phone = input?.phone;
      if (!telegramUserId || telegramUserId !== contactUserId || !phoneValid(phone)) {
        return json({ error: "contact_must_belong_to_sender" }, 400);
      }
      const { data: tokenHash, error: takeError } = await db.rpc("auth_take_telegram_pending", {
        p_telegram_user_id: telegramUserId,
      });
      if (takeError) throw takeError;
      if (typeof tokenHash !== "string") return json({ error: "link_expired" }, 410);
      const { data, error } = await db.rpc("auth_complete_messenger_link", {
        p_token_hash: tokenHash,
        p_provider: "telegram",
        p_external_user_id: telegramUserId,
        p_phone: phone,
        p_full_name: typeof input?.full_name === "string" ? input.full_name.slice(0, 120) : null,
      });
      if (error) throw error;
      const result = Array.isArray(data) ? data[0] : null;
      if (!result?.public_user_id) return json({ error: "link_rejected" }, 409);
      return json({ ok: true, linked: true, was_created: result.was_created === true });
    }

    return json({ error: "not_found" }, 404, headers);
  } catch (error) {
    console.error("auth-api request failed", error instanceof Error ? error.message : "unknown");
    return json({ error: "internal_error" }, 500, headers);
  }
});
