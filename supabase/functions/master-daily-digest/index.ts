import { createClient } from "npm:@supabase/supabase-js@2";

// Секреты доступны только серверной Edge Function; ни один из них не передаётся клиенту.
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN")!;
const CRON_SECRET = Deno.env.get("CRON_SECRET")!;

const db = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// Переводит локальную дату/время мастера в UTC, учитывая смещение часового пояса.
function localSlotIso(date: string, time: string, timezone: string) {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = target;
  for (let i = 0; i < 4; i++) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(guess));
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const represented = Date.UTC(
      Number(values.year), Number(values.month) - 1, Number(values.day),
      Number(values.hour), Number(values.minute), Number(values.second),
    );
    const delta = target - represented;
    if (!delta) break;
    guess += delta;
  }
  return new Date(guess).toISOString();
}

// Возвращает календарную дату и час в часовом поясе мастера для текущего момента.
function localNowParts(timezone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

// Добавляет календарные сутки без привязки к часовому поясу сервера.
function nextDateKey(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

// Отправляет сводку одному мастеру. Запись в журнал защищает от повторных сообщений при повторном запуске cron.
async function sendMasterDigest(master: { id: string; timezone: string | null }) {
  const timezone = master.timezone || "Europe/Moscow";
  let local: Record<string, string>;
  try {
    local = localNowParts(timezone);
  } catch {
    local = localNowParts("Europe/Moscow");
  }

  // Сводка отправляется ровно в 20:00 по локальному времени каждого мастера.
  if (local.hour !== "20") return "not_due";

  const localDate = local.year + "-" + local.month + "-" + local.day;
  const tomorrow = nextDateKey(localDate);
  const startIso = localSlotIso(tomorrow, "00:00", timezone);
  const endIso = localSlotIso(nextDateKey(tomorrow), "00:00", timezone);

  // Уникальность master_id + local_date гарантирует не более одной успешной отправки за день.
  const { data: reservation, error: reserveError } = await db
    .from("master_daily_digest_logs")
    .insert({ master_id: master.id, local_date: localDate })
    .select("id")
    .maybeSingle();

  if (reserveError?.code === "23505") return "already_sent_or_processing";
  if (reserveError) throw reserveError;
  if (!reservation) return "already_sent_or_processing";

  try {
    const { data: messenger, error: messengerError } = await db.rpc("auth_get_user_messenger", {
      p_public_user_id: master.id,
      p_provider: "telegram",
    });
    if (messengerError) throw messengerError;
    if (typeof messenger !== "string" || !messenger) {
      await db.from("master_daily_digest_logs").delete().eq("id", reservation.id);
      return "telegram_not_linked";
    }

    const { data: bookings, error: bookingsError } = await db
      .from("bookings")
      .select("slot_time,client:users!bookings_client_id_fkey(full_name,phone),service:services!bookings_service_id_fkey(title)")
      .eq("master_id", master.id)
      .in("status", ["pending", "confirmed"])
      .gte("slot_time", startIso)
      .lt("slot_time", endIso)
      .order("slot_time", { ascending: true });

    if (bookingsError) throw bookingsError;

    const lines = ["Ваше расписание на завтра (" + tomorrow + "):"];
    if (!bookings?.length) {
      lines.push("Записей нет.");
    } else {
      for (const booking of bookings) {
        const time = new Intl.DateTimeFormat("ru-RU", {
          timeZone: timezone,
          hour: "2-digit",
          minute: "2-digit",
        }).format(new Date(booking.slot_time));
        lines.push(
          "",
          time + " — " + (booking.client?.full_name || "Клиент"),
          "Телефон: " + (booking.client?.phone || "не указан"),
          "Услуга: " + (booking.service?.title || "Услуга"),
        );
      }
    }

    const response = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: messenger, text: lines.join("\n") }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error("telegram_delivery_failed");

    const { error: markError } = await db
      .from("master_daily_digest_logs")
      .update({ sent_at: new Date().toISOString() })
      .eq("id", reservation.id);
    if (markError) throw markError;
    return "sent";
  } catch (error) {
    // При ошибке удаляем резерв, чтобы следующий часовой запуск мог повторить отправку.
    await db.from("master_daily_digest_logs").delete().eq("id", reservation.id);
    throw error;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== "GET" && req.method !== "POST") {
    return Response.json({ error: "method_not_allowed" }, { status: 405 });
  }

  if (!CRON_SECRET || req.headers.get("authorization") !== "Bearer " + CRON_SECRET) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!BOT_TOKEN || !SERVICE_KEY) {
    return Response.json({ error: "server_configuration_missing" }, { status: 503 });
  }

  const { data: masters, error } = await db
    .from("users")
    .select("id,timezone")
    .eq("role", "master");
  if (error) {
    console.error("Could not load master list for daily digest");
    return Response.json({ error: "master_lookup_failed" }, { status: 500 });
  }

  const counts = { sent: 0, not_due: 0, already_sent_or_processing: 0, telegram_not_linked: 0, failed: 0 };
  for (const master of masters || []) {
    try {
      const result = await sendMasterDigest(master);
      counts[result as keyof typeof counts]++;
    } catch {
      counts.failed++;
      console.error("Daily digest delivery failed for one master");
    }
  }

  return Response.json({ ok: counts.failed === 0, counts }, { status: counts.failed ? 207 : 200 });
});
