import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN")!;
const INTERNAL_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET")!;
const BOT_USERNAME = "BeautyHubAssistantBot";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
const ALLOWED_ORIGINS = new Set([
  "https://beauty-hub-mvp.vercel.app",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);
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
const db = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const enc = new TextEncoder();
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const fromHex = (value: string) => new Uint8Array((value.match(/.{2}/g) ?? []).map(x => parseInt(x, 16)));
async function sha256(value: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value))));
}
async function hmac(value: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(SERVICE_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(value))));
}
function randomHex(bytes = 32) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return hex(data);
}
function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}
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
function phoneValid(phone: unknown): phone is string {
  return typeof phone === "string" && /^\+[1-9][0-9]{7,14}$/.test(phone);
}
function providerValid(provider: unknown): provider is "telegram" | "max" {
  return provider === "telegram" || provider === "max";
}
async function body(req: Request) {
  try { return await req.json(); } catch { return null; }
}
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
async function rateLimit(scope: string, limit: number, seconds: number) {
  const key = await hmac(`rate|v1|${scope}`);
  const { data, error } = await db.rpc("auth_consume_rate_limit", {
    p_scope_key: key, p_limit: limit, p_window_seconds: seconds,
  });
  if (error) throw error;
  return data === true;
}
function getCookie(req: Request, name: string) {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}
function cookie(value: string, maxAge: number) {
  return `bh_session=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
function clearCookie() {
  return "bh_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
}
function constantTimeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function internal(req: Request) {
  const supplied = req.headers.get("x-bh-internal-secret") ?? "";
  return !!INTERNAL_SECRET && constantTimeEqual(supplied, INTERNAL_SECRET);
}


async function sessionUser(req: Request) {
  const token = getCookie(req, "bh_session");
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const { data, error } = await db.rpc("auth_get_session_user", {
    p_session_token_hash: await sha256(token),
  });
  if (error) throw error;
  return Array.isArray(data) ? data[0] ?? null : null;
}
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
    const { data, error } = await db.from("bookings")
      .select("id,client_id,master_id,service_id,slot_time,status,created_at,duration_minutes,services(title,price,duration_minutes,duration_max_minutes),users!bookings_master_id_fkey(id,full_name,specialization,avatar_url)")
      .eq("client_id", user.public_user_id)
      .order("slot_time", { ascending: false });
    if (error) throw error;
    return json({ bookings: data ?? [] }, 200, headers);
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

  if (path.endsWith("/client/bookings") && method === "POST") {
    if (!await rateLimit(`booking:${user.public_user_id}`, 8, 3600)) return json({ error: "rate_limited" }, 429, headers);
    const input = await body(req);
    if (typeof input?.master_id !== "string" || typeof input?.service_id !== "string" ||
        typeof input?.slot_time !== "string" || !Number.isFinite(Date.parse(input.slot_time))) {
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
    if (typeof input?.slot_time !== "string" || !Number.isFinite(Date.parse(input.slot_time))) {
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

Deno.serve(async (req: Request) => {
  const headers = cors(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  const origin = req.headers.get("origin");
  if (origin && !isAllowedOrigin(origin)) return json({ error: "origin_not_allowed" }, 403, headers);

  const path = new URL(req.url).pathname.replace(/\/$/, "");
  try {
    if (path.includes("/client/")) return await clientRoute(req, path, headers);

    if (path.endsWith("/health") && req.method === "GET") {
      return json({ ok: true, service: "auth-api" }, 200, headers);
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
      if (!token || !/^[a-f0-9]{64}$/.test(token)) return json({ authenticated: false }, 401, headers);
      const { data, error } = await db.rpc("auth_get_session_user", { p_session_token_hash: await sha256(token) });
      if (error) throw error;
      const user = Array.isArray(data) ? data[0] : null;
      if (!user) return json({ authenticated: false }, 401, { ...headers, "Set-Cookie": clearCookie() });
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
