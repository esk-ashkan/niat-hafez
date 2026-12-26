import faalsRaw from "../data/faals.json";
import { createClient } from "@supabase/supabase-js";
import { getCanonicalPaymentAmount, isVerifiedBlupalInvoice } from "./payment-validation";
import { validateInterpretation } from "./interpretation-validation";
import { getInterpretationProviders, type InterpretationProvider, type InterpretationProviderSlot } from "./interpretation-providers";
import { parseMarketingStartParam } from "./marketing-attribution";

export interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_KEY: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  WEB_APP_URL: string;
  BLUPAL_API_KEY: string;
  GROQ_API_KEY?: string;
  GROQ_API_KEY_2?: string;
  CANTRUSTAI_API_KEY?: string;
  CANTRUSTAI_API_KEY_2?: string;
  BLUPAL_MODE?: "sandbox" | "live";
}

type Faal = {
  id: number;
  title: string;
  poem: string;
  interpretation: string;
};

type ProfileRow = {
  tgid: number;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
  free_remaining: number;
  remained_hafez: number;
  ai_free_remaining: number;
  remained_ai: number;
  referral_code: string | null;
  referred_by: number | null;
  created_at?: string;
  last_visit?: string;
};

const PACKAGES: Record<
  string,
  { id: string; title: string; amount_rial: number; grant: number; service: "traditional" | "ai" }
> = {
  hafez_1: {
    id: "hafez_1",
    title: "۱ فال حافظ",
    amount_rial: 249_000,
    grant: 1,
    service: "traditional",
  },
  hafez_5: {
    id: "hafez_5",
    title: "۵ فال حافظ",
    amount_rial: 990_000,
    grant: 5,
    service: "traditional",
  },
  hafez_10: {
    id: "hafez_10",
    title: "۱۰ فال حافظ",
    amount_rial: 1_749_000,
    grant: 10,
    service: "traditional",
  },
  ai_1: { id: "ai_1", title: "۱ تعبیر شخصی هوشمند", amount_rial: 490_000, grant: 1, service: "ai" },
  ai_5: { id: "ai_5", title: "۵ تعبیر شخصی هوشمند", amount_rial: 1_990_000, grant: 5, service: "ai" },
  ai_10: { id: "ai_10", title: "۱۰ تعبیر شخصی هوشمند", amount_rial: 3_499_000, grant: 10, service: "ai" },
};

const list: Faal[] =
  typeof faalsRaw === "string"
    ? (JSON.parse(faalsRaw) as Faal[])
    : (faalsRaw as Faal[]);

type SubscriptionPackage = {
  id: string;
  title: string;
  amount_rial: number;
  plan: "daily" | "weekly";
  content_type: "traditional" | "ai";
  validity_days: number;
};

const SUBSCRIPTION_PACKAGES: Record<string, SubscriptionPackage> = {
  subscription_daily_traditional: { id: "subscription_daily_traditional", title: "اشتراک روزانه فال سنتی", amount_rial: 1_990_000, plan: "daily", content_type: "traditional", validity_days: 30 },
  subscription_daily_ai: { id: "subscription_daily_ai", title: "اشتراک روزانه تعبیر هوشمند", amount_rial: 3_990_000, plan: "daily", content_type: "ai", validity_days: 30 },
  subscription_weekly_traditional: { id: "subscription_weekly_traditional", title: "اشتراک هفتگی فال سنتی", amount_rial: 990_000, plan: "weekly", content_type: "traditional", validity_days: 28 },
  subscription_weekly_ai: { id: "subscription_weekly_ai", title: "اشتراک هفتگی تعبیر هوشمند", amount_rial: 1_990_000, plan: "weekly", content_type: "ai", validity_days: 28 },
};

const cors: HeadersInit = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...cors,
    },
  });
}

function sb(env: Env) {
  return createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY);
}

type TelegramUser = {
  id: number;
  username?: string;
  first_name?: string;
  last_name?: string;
  start_param?: string;
};

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

async function authenticateTelegram(request: Request, env: Env): Promise<TelegramUser | null> {
  const raw = request.headers.get("X-Telegram-Init-Data");
  if (!raw || raw.length > 8192) return null;

  const params = new URLSearchParams(raw);
  const hashes = params.getAll("hash");
  const dates = params.getAll("auth_date");
  const users = params.getAll("user");
  if (hashes.length !== 1 || dates.length !== 1 || users.length !== 1) return null;

  const receivedHash = hashes[0];
  const authDate = Number(dates[0]);
  const now = Math.floor(Date.now() / 1000);
  if (!/^[a-f0-9]{64}$/i.test(receivedHash) || !Number.isInteger(authDate) ||
      authDate > now + 30 || now - authDate > 86400) return null;

  const checkString = Array.from(params.entries())
    .filter(([key]) => key !== "hash")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value)
    .join("\n");

  const encoder = new TextEncoder();
  const secretKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(env.TELEGRAM_BOT_TOKEN));
  const signingKey = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const expectedHash = toHex(await crypto.subtle.sign("HMAC", signingKey, encoder.encode(checkString)));
  if (!constantTimeEqual(expectedHash, receivedHash.toLowerCase())) return null;

  try {
    const user = JSON.parse(users[0]) as TelegramUser;
    if (!Number.isSafeInteger(user.id) || user.id <= 0) return null;
    const startParams = params.getAll("start_param");
    if (startParams.length > 1) return null;
    user.start_param = startParams[0] || undefined;
    return user;
  } catch {
    return null;
  }
}

function publicProfile(p: ProfileRow) {
  return {
    tgid: p.tgid,
    username: p.username,
    first_name: p.first_name,
    last_name: p.last_name,
    free_remaining: p.free_remaining,
    remained_hafez: p.remained_hafez,
    ai_free_remaining: p.ai_free_remaining,
    remained_ai: p.remained_ai,
    referral_code: p.referral_code,
    referred_by: p.referred_by,
    total_credit: (p.free_remaining || 0) + (p.remained_hafez || 0),
    total_ai_credit: (p.ai_free_remaining || 0) + (p.remained_ai || 0),
  };
}

function randomFaal(): Faal {
  if (!list.length) {
    return { id: 0, title: "—", poem: "داده فال در دسترس نیست.", interpretation: "" };
  }
  return list[Math.floor(Math.random() * list.length)];
}

function tehranParts(date: Date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tehran", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value || 0);
  return { year: value("year"), month: value("month"), day: value("day"), hour: value("hour"), minute: value("minute"), second: value("second") };
}

function tehranWallTimeToUtc(year: number, month: number, day: number, hour: number, minute = 0) {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = tehranParts(new Date(guess));
    const represented = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    guess += target - represented;
  }
  return new Date(guess);
}

function nextTehranDelivery(after: Date, plan: "daily" | "weekly") {
  const p = tehranParts(after);
  const day = new Date(Date.UTC(p.year, p.month - 1, p.day));
  if (plan === "daily") {
    day.setUTCDate(day.getUTCDate() + 1);
  } else {
    const daysUntilSaturday = (6 - day.getUTCDay() + 7) % 7 || 7;
    day.setUTCDate(day.getUTCDate() + daysUntilSaturday);
  }
  return tehranWallTimeToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 6);
}

function followingTehranDelivery(current: Date, plan: "daily" | "weekly") {
  const p = tehranParts(current);
  const day = new Date(Date.UTC(p.year, p.month - 1, p.day));
  day.setUTCDate(day.getUTCDate() + (plan === "daily" ? 1 : 7));
  return tehranWallTimeToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 6);
}

function subscriptionExpiryTehran(activatedAt: Date, validityDays: number) {
  const p = tehranParts(activatedAt);
  const day = new Date(Date.UTC(p.year, p.month - 1, p.day));
  day.setUTCDate(day.getUTCDate() + validityDays);
  return tehranWallTimeToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 23, 59)
    .toISOString();
}


const INTENTIONS: Record<string, string> = {
  general: "عمومی",
  love: "عشقی و عاطفی",
  career: "کاری و شغلی",
  financial: "مالی و اقتصادی",
  education: "تحصیلی",
  family: "خانوادگی",
  migration: "مهاجرت و سفر",
  decision: "تصمیم‌گیری",
};

async function requestInterpretation(
  provider: InterpretationProvider,
  providerSlot: InterpretationProviderSlot,
  apiKey: string,
  model: string,
  endpoint: string,
  faal: Faal,
  intention: string
): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 18000);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content: [
              "با توجه به فضای معنایی این شعر و پیام‌های پنهان در ابیات، یک فال حافظ بگیر.",
              "شعر را نقل نکن. ابیات را جداگانه تحلیل نکن. فقط نتیجهٔ فال را بده.",
              "لحن عرفانی، امیدوارکننده و کمی رمزآلود. بدون پیش‌گویی قطعی. حداکثر ۱۲۰ کلمه.",
            ].join("\n"),
          },
          {
            role: "user",
            content: [
              `نیت کاربر: ${INTENTIONS[intention] || INTENTIONS.general}`,
              `کد نیت: ${intention}`,
              "",
              `عنوان غزل: ${faal.title}`,
              "",
              "متن غزل:",
              faal.poem,
              "",
              "تعبیر اولیه (منبع اصلی؛ نباید تحریف شود):",
              faal.interpretation || "—",
              "",
              "وظیفه: تعبیری بنویس که روح و معنای تعبیر اولیه را حفظ کند، اما برداشت آن واقعاً با نیت کاربر ارتباط داشته باشد.",
              "به‌جای بازگویی تعبیر اولیه، از میان مفاهیم آن، مرتبط‌ترین نکته را برای این نیت انتخاب کن.",
              "اگر نیت با غزل فاصله دارد، ارتباطی ساختگی ایجاد نکن؛ صادقانه و با احتیاط یک زاویه نگاه مرتبط ارائه بده."
            ].join("\n"),
          },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorBody = await response.text();
      console.error(
        `${providerSlot.toUpperCase()}_HTTP_ERROR:`,
        response.status,
        errorBody.slice(0, 1200)
      );
      return null;
    }

    const data = await response.json() as {
      choices?: Array<{
        message?: {
          content?: string | Array<{ type?: string; text?: string }>;
        };
        finish_reason?: string;
      }>;
      usage?: {
        completion_tokens?: number;
        prompt_tokens?: number;
        total_tokens?: number;
      };
    };

    const choice = data.choices?.[0];
    const content = choice?.message?.content;

    const text = typeof content === "string"
      ? content.trim()
      : Array.isArray(content)
        ? content.map((part) => part.text || "").join("").trim()
        : "";

    console.log(
      "INTERPRETATION_RESPONSE_META",
      JSON.stringify({
        provider: providerSlot,
        finishReason: choice?.finish_reason,
        completionTokens: data.usage?.completion_tokens,
        promptTokens: data.usage?.prompt_tokens,
        responseLength: text.length,
      })
    );

    const validated = validateInterpretation(text);

    if (!validated && text) {
      console.warn(
        `${providerSlot.toUpperCase()}_INVALID_INTERPRETATION_FORMAT`,
        JSON.stringify({
          responseLength: text.length,
          wordCount: text.split(/\s+/).filter(Boolean).length,
          minimumLengthMet: text.trim().length >= 60,
          maximumWordLimitMet: text.split(/\s+/).filter(Boolean).length <= 140,
        })
      );
    }

    return validated;
  } catch (error) {
    console.error(
      `${providerSlot.toUpperCase()}_EXCEPTION:`,
      error instanceof Error ? error.message : String(error)
    );
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function enhanceInterpretation(env: Env, faal: Faal, intention: string) {
  const providers = getInterpretationProviders(env);

  for (const config of providers) {
    const result = await requestInterpretation(
      config.provider,
      config.slot,
      config.apiKey,
      config.model,
      config.endpoint,
      faal,
      intention
    );

    if (result) {
      console.log("INTERPRETATION_PROVIDER:", config.slot);
      return { text: result, provider: config.slot };
    }
  }

  if (!providers.length) {
    console.warn("No AI interpretation API keys are configured; using original interpretation.");
  } else {
    console.error("All configured AI interpretation providers failed; using original interpretation.");
  }
  return null;
}

async function getProfile(env: Env, tgid: number) {
  const { data, error } = await sb(env)
    .from("profile")
    .select("*")
    .eq("tgid", tgid)
    .maybeSingle();
  if (error) throw error;
  return data as ProfileRow | null;
}

async function ensureProfile(
  env: Env,
  user: {
    tgid: number;
    username?: string | null;
    first_name?: string | null;
    last_name?: string | null;
  }
) {
  const now = new Date().toISOString();
  const row = {
    tgid: user.tgid,
    username: user.username || null,
    first_name: user.first_name || null,
    last_name: user.last_name || null,
    free_remaining: 3,
    remained_hafez: 0,
    ai_free_remaining: 2,
    remained_ai: 0,
    referral_code: `H${user.tgid.toString(36).toUpperCase()}`,
    created_at: now,
    last_visit: now,
  };

  // Insert only when the profile does not exist. On a concurrent first request,
  // the primary-key conflict is ignored without overwriting existing credits.
  const { error: insertError } = await sb(env)
    .from("profile")
    .upsert(row, { onConflict: "tgid", ignoreDuplicates: true });
  if (insertError) throw insertError;

  // Refresh Telegram profile metadata after ensuring the row exists.
  const { error: updateError } = await sb(env)
    .from("profile")
    .update({
      username: user.username ?? undefined,
      first_name: user.first_name ?? undefined,
      last_name: user.last_name ?? undefined,
      last_visit: now,
    })
    .eq("tgid", user.tgid);
  if (updateError) throw updateError;

  const profile = await getProfile(env, user.tgid);
  if (!profile) throw new Error("profile_creation_failed");
  return profile;
}

async function isRateLimited(env: Env, key: string, limit: number, windowSeconds: number) {
  const { data, error } = await sb(env).rpc("consume_api_rate_limit", {
    p_key: key,
    p_limit: limit,
    p_window_seconds: windowSeconds,
  });
  if (error) throw new Error("rate_limit_check_failed: " + error.message);
  return data !== true;
}

async function consumeCredit(env: Env, tgid: number) {
  const { data, error } = await sb(env).rpc("consume_hafez_credit", {
    p_tgid: tgid,
  });
  if (error) throw new Error("credit_consumption_failed: " + error.message);

  const result = data as {
    ok?: boolean;
    reason?: string;
    profile?: ProfileRow | null;
  } | null;

  if (!result?.ok || !result.profile) {
    const existing = result?.profile ?? await getProfile(env, tgid);
    return {
      ok: false as const,
      error: result?.reason === "no_profile" || !existing
        ? "no_profile" as const
        : "no_credit" as const,
      profile: existing,
    };
  }

  return { ok: true as const, profile: result.profile };
}

async function consumeAiCredit(env: Env, tgid: number) {
  const { data, error } = await sb(env).rpc("consume_ai_credit", { p_tgid: tgid });
  if (error) throw new Error("ai_credit_consumption_failed: " + error.message);
  const result = data as { ok?: boolean; reason?: string; profile?: ProfileRow | null } | null;
  if (!result?.ok || !result.profile) {
    const existing = result?.profile ?? await getProfile(env, tgid);
    return { ok: false as const, error: result?.reason === "no_profile" || !existing ? "no_profile" as const : "no_credit" as const, profile: existing };
  }
  return { ok: true as const, profile: result.profile };
}

async function processPaidAiPayment(env: Env, invoiceId: number) {
  const { data, error } = await sb(env).rpc("process_paid_ai_payment", { p_invoice_id: invoiceId });
  if (error) throw new Error(JSON.stringify(error));
  return data as { ok: boolean; reason?: string; already_paid?: boolean; granted?: number };
}

class TelegramApiRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramApiRejectedError";
  }
}

async function tgApi(env: Env, method: string, body: unknown) {
  const res = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );

  let data: { ok?: boolean; description?: string; result?: any };
  try {
    data = await res.json() as { ok?: boolean; description?: string; result?: any };
  } catch {
    throw new Error("telegram_delivery_outcome_uncertain: invalid_response");
  }

  // Telegram's explicit ok:false response confirms that the message was rejected.
  if (data.ok === false) {
    throw new TelegramApiRejectedError("telegram_api_rejected: " + (data.description || res.status));
  }
  if (!res.ok || data.ok !== true) {
    throw new Error("telegram_delivery_outcome_uncertain: http_" + res.status);
  }
  return data;
}

async function recordMarketingEvent(
  env: Env,
  tgid: number,
  eventName: "bot_started" | "mini_app_opened" | "first_faal" | "first_ai_faal" | "first_payment" | "faal_generated" | "ai_faal_generated",
  metadata: Record<string, unknown> = {}
) {
  try {
    const { data: attribution, error: lookupError } = await sb(env)
      .from("marketing_attributions").select("tgid").eq("tgid", tgid).maybeSingle();
    if (lookupError) throw lookupError;
    if (!attribution) return;
    const { error } = await sb(env).from("marketing_events").insert(
      { tgid, event_name: eventName, metadata }
    );
    // First-conversion milestones are unique per user. Repeated reading events are not.
    if (error && error.code === "23505" &&
        ["bot_started", "mini_app_opened", "first_faal", "first_ai_faal", "first_payment"].includes(eventName)) return;
    if (error) throw error;
  } catch (error) {
    // Analytics must never interrupt a reading, payment, or bot response.
    console.error("MARKETING_EVENT_RECORD_FAILED:", eventName, error instanceof Error ? error.message : String(error));
  }
}

async function captureMarketingStart(env: Env, user: TelegramUser, startParam: string) {
  const attribution = parseMarketingStartParam(startParam);
  if (!attribution) return;
  const { campaign, source } = attribution;
  // Campaign prefixes classify the acquisition source; this is campaign tagging,
  // not cryptographic proof of the platform that delivered the click.
  const { error } = await sb(env).from("marketing_attributions").upsert(
    { tgid: user.id, source, campaign, start_param: campaign },
    { onConflict: "tgid", ignoreDuplicates: true }
  );
  if (error) throw error;
  const { data: firstTouch, error: readError } = await sb(env)
    .from("marketing_attributions").select("campaign").eq("tgid", user.id).single();
  if (readError) throw readError;
  await recordMarketingEvent(env, user.id, "bot_started", { campaign: firstTouch.campaign });
}

function escapeTelegramHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function handleTelegramUpdate(env: Env, update: any) {
  const webAppUrl = env.WEB_APP_URL || "https://niat-hafez.pages.dev";
  const callback = update.callback_query;
  if (callback?.data === "get_free_faal") {
    const chat = callback.message?.chat;
    const chatId = chat?.id;
    const user = callback.from as TelegramUser | undefined;
    if (callback.id) await tgApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "در حال آماده‌سازی فال شما…" });
    if (!chatId || !user?.id || !Number.isSafeInteger(user.id)) return;
    if (chat?.type !== "private") {
      await tgApi(env, "sendMessage", { chat_id: chatId, text: "برای دریافت فال رایگان، لطفاً از گفت‌وگوی خصوصی ربات استفاده کنید." });
      return;
    }

    const profile = await ensureProfile(env, { tgid: user.id, username: user.username ?? null, first_name: user.first_name ?? null, last_name: user.last_name ?? null });
    const messageId = callback.message?.message_id;
    if (!Number.isSafeInteger(messageId) || messageId <= 0) {
      console.error("FREE_FAAL_CALLBACK_MISSING_MESSAGE_ID", user.id);
      return;
    }

    // The key is stable for Telegram retries of this exact onboarding button.
    const requestKey = `onboarding:${user.id}:${chatId}:${messageId}`;
    const faal = randomFaal();
    const { data: reservation, error: reserveError } = await sb(env).rpc("reserve_free_faal_delivery", {
      p_request_key: requestKey,
      p_tgid: user.id,
      p_payload: { title: faal.title, poem: faal.poem, interpretation: faal.interpretation || "برای این غزل تعبیری ثبت نشده است.", faal_id: faal.id },
    });
    if (reserveError) throw new Error("free_faal_reservation_failed: " + reserveError.message);

    if (!reservation?.ok) {
      if (reservation?.reason === "no_credit") {
        const current = await getProfile(env, user.id);
        const balances = publicProfile(current ?? profile);
        await tgApi(env, "sendMessage", {
          chat_id: chatId,
          text: "اعتبار رایگان فال سنتی شما به پایان رسیده است. 🌱\n\n" +
            `اعتبار باقی‌مانده فال سنتی: ${balances.total_credit}\n` +
            `اعتبار باقی‌مانده تعبیر هوشمند: ${balances.total_ai_credit}\n\n` +
            "برای دریافت اعتبار بیشتر یا استفاده از اشتراک، فال‌نامه را باز کنید.",
          reply_markup: { inline_keyboard: [[{ text: "📖 باز کردن فال‌نامه", web_app: { url: webAppUrl } }]] },
        });
        await tgApi(env, "editMessageReplyMarkup", {
          chat_id: chatId, message_id: messageId,
          reply_markup: { inline_keyboard: [[{ text: "📖 باز کردن فال‌نامه", web_app: { url: webAppUrl } }]] },
        });
      }
      return;
    }

    const deliveryId = reservation.delivery_id as string;
    const deliveryStatus = reservation.status as string;
    if (deliveryStatus === "delivered" || deliveryStatus === "uncertain" || deliveryStatus === "failed") {
      // Never resend an already delivered, refunded, or outcome-unknown request.
      return;
    }

    // Finish fallible profile reads and message preparation before claiming the
    // delivery. Once claimed, the next operation should be the Telegram send.
    const currentProfile = await getProfile(env, user.id);
    const balances = publicProfile(currentProfile ?? profile);
    const payload = reservation.payload as { title: string; poem: string; interpretation: string };

    const { data: claimed, error: claimError } = await sb(env).rpc("claim_free_faal_delivery", {
      p_delivery_id: deliveryId,
    });
    if (claimError) throw new Error("free_faal_claim_failed: " + claimError.message);
    const delivery = Array.isArray(claimed) ? claimed[0] : null;
    if (!delivery) return; // Another concurrent callback already owns the send.
    const message = `<b>✨ فال حافظ شما</b>\n<b>${escapeTelegramHtml(payload.title)}</b>\n\n` +
      `${escapeTelegramHtml(payload.poem)}\n\n━━━━━━━━━━━━━━\n<b>🔮 تعبیر فال</b>\n` +
      `${escapeTelegramHtml(payload.interpretation || "برای این غزل تعبیری ثبت نشده است.")}\n\n━━━━━━━━━━━━━━\n` +
      `<b>اعتبار باقی‌مانده</b>\n📖 فال سنتی: ${balances.total_credit}\n✨ تعبیر هوشمند: ${balances.total_ai_credit}`;

    let sent: any;
    try {
      sent = await tgApi(env, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: message });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (error instanceof TelegramApiRejectedError) {
        const { error: refundError } = await sb(env).rpc("fail_free_faal_delivery", {
          p_delivery_id: deliveryId, p_error_message: reason,
        });
        if (refundError) console.error("FREE_FAAL_CONFIRMED_FAILURE_REFUND_FAILED", deliveryId, refundError.message);
      } else {
        const { error: uncertainError } = await sb(env).rpc("mark_free_faal_delivery_uncertain", {
          p_delivery_id: deliveryId, p_error_message: reason,
        });
        if (uncertainError) console.error("FREE_FAAL_UNCERTAIN_STATE_SAVE_FAILED", deliveryId, uncertainError.message);
      }
      throw error;
    }

    const telegramMessageId = Number(sent?.result?.message_id);
    const { data: completed, error: completeError } = await sb(env).rpc("complete_free_faal_delivery", {
      p_delivery_id: deliveryId,
      p_telegram_message_id: Number.isSafeInteger(telegramMessageId) ? telegramMessageId : null,
    });
    if (completeError || completed !== true) {
      // Telegram has accepted the message. Do not refund or send it again.
      // Close the sending lease as uncertain so the delivery is not left stuck.
      const { error: uncertainError } = await sb(env).rpc("mark_free_faal_delivery_uncertain", {
        p_delivery_id: deliveryId,
        p_error_message: completeError?.message || "telegram_accepted_completion_not_confirmed",
      });
      if (uncertainError) {
        console.error("FREE_FAAL_UNCERTAIN_STATE_SAVE_FAILED", deliveryId, uncertainError.message);
      }
      console.error("FREE_FAAL_DELIVERED_STATE_SAVE_FAILED", deliveryId, completeError?.message || "completion_not_confirmed");
      return;
    }

    try {
      await tgApi(env, "editMessageReplyMarkup", {
        chat_id: chatId, message_id: messageId,
        reply_markup: { inline_keyboard: [[{ text: "📖 باز کردن فال‌نامه", web_app: { url: webAppUrl } }]] },
      });
    } catch (error) {
      // The reading is delivered; keyboard cleanup is best-effort and must not affect credits.
      console.error("FREE_FAAL_BUTTON_UPDATE_FAILED", deliveryId, error instanceof Error ? error.message : String(error));
    }
    await recordMarketingEvent(env, user.id, "first_faal", { content_type: "traditional", channel: "bot_button" });
    await recordMarketingEvent(env, user.id, "faal_generated", { content_type: "traditional", channel: "bot_button" });
    return;
  }
  const msg = update.message;
  if (!msg?.text || !msg.chat?.id) return;

  const text = String(msg.text);
  const chatId = msg.chat.id;

  if (/^\/start(?:\s|$)/i.test(text)) {
    const startParam = text.trim().split(/\s+/, 2)[1] || "";
    const telegramUser = msg.from as TelegramUser | undefined;
    if (telegramUser?.id && Number.isSafeInteger(telegramUser.id)) {
      try {
        await captureMarketingStart(env, telegramUser, startParam);
      } catch (error) {
        // Bot onboarding remains available even if attribution storage is unavailable.
        console.error("MARKETING_ATTRIBUTION_CAPTURE_FAILED:", error instanceof Error ? error.message : String(error));
      }
    }
    await tgApi(env, "sendMessage", {
      chat_id: chatId,
      text:
        "به فال‌نامه حافظ خوش آمدید! 🌿\n\n" +
        "نیت کنید و یک غزل از حافظ همراه با تعبیر آن دریافت کنید.\n\n" +
        "🎴 برای دریافت فال رایگان فقط دکمه «دریافت فال رایگان» را بزنید.\n\n" +
        "📖 برای تجربه کامل فال‌نامه، دکمه زیر را بزنید.\n\n" +
        "این سرویس برای تأمل و سرگرمی است؛ برای تصمیم‌های مهم به عقل و تجربه تکیه کنید.",
      reply_markup: {
        inline_keyboard: [
          [{ text: "🎴 دریافت فال رایگان", callback_data: "get_free_faal" }],
          [{ text: "📖 باز کردن فال‌نامه", web_app: { url: webAppUrl } }],
        ],
      },
    });
    return;
  }

  const faalCommand = text.match(/^\/fal(?:@\w+)?(?:\s|$)/i);
  if (faalCommand) {
    if (msg.chat.type !== "private") {
      await tgApi(env, "sendMessage", {
        chat_id: chatId,
        text: "برای دریافت فال، لطفاً در گفت‌وگوی خصوصی ربات از دستور /fal استفاده کنید.",
      });
      return;
    }

    const telegramUser = msg.from;
    if (!telegramUser?.id || !Number.isSafeInteger(telegramUser.id)) {
      await tgApi(env, "sendMessage", {
        chat_id: chatId,
        text: "اطلاعات حساب تلگرام دریافت نشد. لطفاً دوباره تلاش کنید.",
      });
      return;
    }

    const profile = await ensureProfile(env, {
      tgid: telegramUser.id,
      username: telegramUser.username ?? null,
      first_name: telegramUser.first_name ?? null,
      last_name: telegramUser.last_name ?? null,
    });
    const consumed = await consumeCredit(env, telegramUser.id);

    if (!consumed.ok) {
      const currentProfile = consumed.profile ?? profile;
      const balances = publicProfile(currentProfile);
      await tgApi(env, "sendMessage", {
        chat_id: chatId,
        text:
          "اعتبار فال سنتی شما کافی نیست. 🌱\n\n" +
          `اعتبار باقی‌مانده فال سنتی: ${balances.total_credit}\n` +
          `اعتبار باقی‌مانده تعبیر هوشمند: ${balances.total_ai_credit}\n\n` +
          "برای تهیه اعتبار یا استفاده از اشتراک، برنامه را از دکمه زیر باز کنید.",
        reply_markup: {
          inline_keyboard: [[{ text: "📖 باز کردن فال‌نامه", web_app: { url: webAppUrl } }]],
        },
      });
      return;
    }

    const faal = randomFaal();
    await recordMarketingEvent(env, telegramUser.id, "first_faal", { content_type: "traditional", channel: "bot_command" });
    await recordMarketingEvent(env, telegramUser.id, "faal_generated", { content_type: "traditional", channel: "bot_command" });
    const balances = publicProfile(consumed.profile);
    await tgApi(env, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text:
        `<b>✨ فال حافظ</b>\n` +
        `<b>${escapeTelegramHtml(faal.title)}</b>\n\n` +
        `${escapeTelegramHtml(faal.poem)}\n\n` +
        `━━━━━━━━━━━━━━\n` +
        `<b>🔮 تعبیر فال</b>\n` +
        `${escapeTelegramHtml(faal.interpretation || "برای این غزل تعبیری ثبت نشده است.")}\n\n` +
        `━━━━━━━━━━━━━━\n` +
        `<b>اعتبار باقی‌مانده</b>\n` +
        `📖 فال سنتی: ${balances.total_credit}\n` +
        `✨ تعبیر هوشمند: ${balances.total_ai_credit}`,
    });
    return;
  }

  if (text.startsWith("/terms")) {
    await tgApi(env, "sendMessage", {
      chat_id: chatId,
      text:
        "شرایط استفاده / Terms\n\n" +
        "این سرویس برای سرگرمی و تأمل است و توصیه قطعی یا جایگزین مشاوره تخصصی نیست.\n" +
        "This service is for reflection and entertainment, not professional advice.",
    });
    return;
  }

  await tgApi(env, "sendMessage", {
    chat_id: chatId,
    text: "برای شروع /start را بزنید یا از دکمه منو برنامه را باز کنید.",
  });
}

async function createBlupalInvoice(env: Env, amountRial: number) {
  const res = await fetch("https://blupal.top/api/v1/invoices/create", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": env.BLUPAL_API_KEY,
    },
    body: JSON.stringify({ amount: amountRial }),
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(data.message || data.error || "blupal_create_failed");
  }
  return data as {
    invoice_id: number;
    payment_link: string;
    amount: number;
    final_amount: number;
    status: string;
    mode: string;
  };
}

async function grantHafez(env: Env, tgid: number, grant: number) {
  const { data: profile, error: gErr } = await sb(env)
    .from("profile")
    .select("tgid, remained_hafez")
    .eq("tgid", tgid)
    .maybeSingle();
  if (gErr) throw new Error(JSON.stringify(gErr));
  if (!profile) throw new Error("no_profile");

  const next = Number(profile.remained_hafez || 0) + Number(grant);

  const { error: uErr } = await sb(env)
    .from("profile")
    .update({ remained_hafez: next })
    .eq("tgid", tgid);
  if (uErr) throw new Error(JSON.stringify(uErr));
}

async function processPaidPayment(env: Env, invoiceId: number) {
  const { data, error } = await sb(env).rpc("process_paid_payment", {
    p_invoice_id: invoiceId,
  });

  if (error) throw new Error(JSON.stringify(error));

  return data as {
    ok: boolean;
    reason?: string;
    already_paid?: boolean;
    granted?: number;
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/api/telegram/webhook") {
        if (request.method !== "POST") {
          return json({ error: "method_not_allowed" }, 405);
        }
        if (!env.TELEGRAM_WEBHOOK_SECRET) {
          console.error("TELEGRAM_WEBHOOK_SECRET is not configured");
          return json({ error: "webhook_not_configured" }, 503);
        }
        const suppliedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
        if (!constantTimeEqual(suppliedSecret, env.TELEGRAM_WEBHOOK_SECRET)) {
          return json({ error: "unauthorized" }, 401);
        }

        const contentLength = Number(request.headers.get("Content-Length") || 0);
        if (contentLength > 1_000_000) return json({ error: "payload_too_large" }, 413);

        let update: unknown;
        try {
          update = await request.json();
        } catch {
          return json({ error: "invalid_json" }, 400);
        }
        if (!update || typeof update !== "object" || Array.isArray(update)) {
          return json({ error: "invalid_update" }, 400);
        }

        await handleTelegramUpdate(env, update);
        return json({ ok: true });
      }

      if (path === "/" || path === "/health") {
        return json({ ok: true, service: "niat-hafez-api" });
      }

      if (path === "/api/profile") {
        if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
        const user = await authenticateTelegram(request, env);
        if (!user) return json({ error: "unauthorized" }, 401);
        if (await isRateLimited(env, `profile:${user.id}`, 60, 60)) {
          return json({ error: "rate_limited" }, 429);
        }
        const profile = await ensureProfile(env, { tgid: user.id, username: user.username, first_name: user.first_name, last_name: user.last_name });
        if (user.start_param) await captureMarketingStart(env, user, user.start_param);
        await recordMarketingEvent(env, user.id, "mini_app_opened");
        return json({ profile: publicProfile(profile) });
      }

      if (path === "/api/fal") {
        if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
        const user = await authenticateTelegram(request, env);
        if (!user) return json({ error: "unauthorized" }, 401);
        const tgid = user.id;
        if (await isRateLimited(env, `fal:${tgid}`, 12, 60)) {
          return json({ error: "rate_limited" }, 429);
        }

        await ensureProfile(env, { tgid: user.id, username: user.username, first_name: user.first_name, last_name: user.last_name });
        const currentProfile = await getProfile(env, tgid);
        if (!currentProfile) return json({ error: "no_profile" }, 404);
        if ((currentProfile.free_remaining || 0) + (currentProfile.remained_hafez || 0) <= 0) {
          return json({ error: "no_credit", profile: publicProfile(currentProfile) }, 402);
        }
        const faal = randomFaal();
        const spent = await consumeCredit(env, tgid);
        if (!spent.ok) return json({ error: spent.error || "no_credit", profile: spent.profile ? publicProfile(spent.profile) : null }, 402);
        await recordMarketingEvent(env, tgid, "first_faal", { content_type: "traditional" });
        await recordMarketingEvent(env, tgid, "faal_generated", { content_type: "traditional", channel: "mini_app" });
        return json({ faal: { ...faal, aiEnhanced: false }, profile: publicProfile(spent.profile!) });
      }

      if (path === "/api/ai/fal") {
        if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
        const user = await authenticateTelegram(request, env);
        if (!user) return json({ error: "unauthorized" }, 401);
        const tgid = user.id;
        if (await isRateLimited(env, `ai-fal:${tgid}`, 8, 60)) return json({ error: "rate_limited" }, 429);
        const requested = url.searchParams.get("intention") || "general";
        const intention = Object.prototype.hasOwnProperty.call(INTENTIONS, requested) ? requested : "general";
        await ensureProfile(env, { tgid, username: user.username, first_name: user.first_name, last_name: user.last_name });
        const current = await getProfile(env, tgid);
        if (!current) return json({ error: "no_profile" }, 404);
        if ((current.ai_free_remaining || 0) + (current.remained_ai || 0) <= 0) return json({ error: "no_ai_credit", profile: publicProfile(current) }, 402);
        const original = randomFaal();
        const enhanced = await enhanceInterpretation(env, original, intention);
        if (!enhanced) return json({ error: "ai_unavailable" }, 503);
        const spent = await consumeAiCredit(env, tgid);
        if (!spent.ok) return json({ error: spent.error || "no_ai_credit", profile: spent.profile ? publicProfile(spent.profile) : null }, 402);
        await recordMarketingEvent(env, tgid, "first_faal", { content_type: "ai" });
        await recordMarketingEvent(env, tgid, "first_ai_faal", { content_type: "ai" });
        await recordMarketingEvent(env, tgid, "ai_faal_generated", { content_type: "ai", channel: "mini_app" });
        return json({ faal: { ...original, interpretation: enhanced.text, defaultInterpretation: original.interpretation, aiEnhanced: true, interpretationProvider: enhanced.provider, intention }, profile: publicProfile(spent.profile!) });
      }

      if (path === "/api/ai/interpret" && request.method === "POST") {
        const user = await authenticateTelegram(request, env);
        if (!user) return json({ error: "unauthorized" }, 401);
        if (await isRateLimited(env, `ai-interpret:${user.id}`, 8, 60)) return json({ error: "rate_limited" }, 429);
        const body = await request.json() as { faal_id?: number; intention?: string };
        const faalId = Number(body.faal_id);
        const requested = body.intention || "general";
        const intention = Object.prototype.hasOwnProperty.call(INTENTIONS, requested) ? requested : "general";
        if (!Number.isSafeInteger(faalId)) return json({ error: "invalid_faal_id" }, 400);
        await ensureProfile(env, { tgid: user.id, username: user.username, first_name: user.first_name, last_name: user.last_name });
        const current = await getProfile(env, user.id);
        if (!current) return json({ error: "no_profile" }, 404);
        if ((current.ai_free_remaining || 0) + (current.remained_ai || 0) <= 0) return json({ error: "no_ai_credit", profile: publicProfile(current) }, 402);
        const original = list.find((item) => item.id === faalId);
        if (!original) return json({ error: "faal_not_found" }, 404);
        const enhanced = await enhanceInterpretation(env, original, intention);
        if (!enhanced) return json({ error: "ai_unavailable" }, 503);
        const spent = await consumeAiCredit(env, user.id);
        if (!spent.ok) return json({ error: spent.error || "no_ai_credit", profile: spent.profile ? publicProfile(spent.profile) : null }, 402);
        await recordMarketingEvent(env, user.id, "first_faal", { content_type: "ai" });
        await recordMarketingEvent(env, user.id, "first_ai_faal", { content_type: "ai" });
        await recordMarketingEvent(env, user.id, "ai_faal_generated", { content_type: "ai", channel: "mini_app" });
        return json({ faal: { ...original, interpretation: enhanced.text, defaultInterpretation: original.interpretation, aiEnhanced: true, interpretationProvider: enhanced.provider, intention }, profile: publicProfile(spent.profile!) });
      }

      if (path === "/payments/packages") {
        return json({ packages: Object.values(PACKAGES) });
      }

      if (path === "/subscriptions/packages") {
        return json({ packages: Object.values(SUBSCRIPTION_PACKAGES).map((item) => ({
          ...item, amount_toman: item.amount_rial / 10,
        })) });
      }

      if (path === "/api/subscriptions") {
        if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
        const user = await authenticateTelegram(request, env);
        if (!user) return json({ error: "unauthorized" }, 401);
        const { data, error } = await sb(env).from("faal_subscriptions").select("*")
          .eq("tgid", user.id).order("created_at", { ascending: false });
        if (error) throw error;
        const now = new Date().toISOString();
        const active = (data || []).filter((item) => item.status === "active" && item.expires_at > now);
        return json({ subscriptions: data || [], active_subscription: active[0] || null });
      }

      if (path === "/api/subscriptions/intention" && request.method === "POST") {
        const user = await authenticateTelegram(request, env);
        if (!user) return json({ error: "unauthorized" }, 401);
        const body = await request.json() as { subscription_id?: string; intention?: string };
        if (!body.subscription_id || !body.intention) return json({ error: "invalid_request" }, 400);
        const { data, error } = await sb(env).rpc("update_faal_subscription_intention", {
          p_subscription_id: body.subscription_id, p_tgid: user.id, p_intention: body.intention,
        });
        if (error) throw error;
        if (data !== true) return json({ error: "subscription_not_found_or_invalid_intention" }, 404);
        return json({ ok: true });
      }


      if (path === "/api/pay/create" && request.method === "POST") {
        const user = await authenticateTelegram(request, env);
        if (!user) return json({ error: "unauthorized" }, 401);
        const body = (await request.json()) as { package_id?: string };
        const package_id = String(body.package_id || "");
        const pkg = PACKAGES[package_id];
        const subscriptionPkg = SUBSCRIPTION_PACKAGES[package_id];
        if (!pkg && !subscriptionPkg) return json({ error: "invalid_request" }, 400);
        const tgid = user.id;
        if (await isRateLimited(env, `pay-create:${tgid}`, 5, 600)) {
          return json({ error: "rate_limited" }, 429);
        }

        await ensureProfile(env, { tgid: user.id, username: user.username, first_name: user.first_name, last_name: user.last_name });

        const amountRial = pkg?.amount_rial ?? subscriptionPkg!.amount_rial;
        const inv = await createBlupalInvoice(env, amountRial);
        if (!Number.isSafeInteger(Number(inv.invoice_id)) || Number(inv.invoice_id) <= 0 ||
            typeof inv.payment_link !== "string" || !/^https:\/\//i.test(inv.payment_link) ||
            Number(inv.amount) !== amountRial ||
            !env.BLUPAL_MODE || inv.mode !== env.BLUPAL_MODE) {
          throw new Error("invalid_blupal_invoice_response");
        }

        const { error } = subscriptionPkg
          ? await sb(env).from("faal_subscription_payments").insert({
              invoice_id: inv.invoice_id, tgid, plan: subscriptionPkg.plan,
              content_type: subscriptionPkg.content_type, amount_rial: amountRial, status: "PENDING",
            })
          : await sb(env).from("payment").insert({
              invoice_id: inv.invoice_id, tgid, package_id: pkg!.id,
              amount_rial: amountRial, status: "PENDING",
            });
        if (error) throw error;

        return json({
          invoice_id: inv.invoice_id,
          payment_link: inv.payment_link,
          amount: inv.amount,
          final_amount: inv.final_amount,
          mode: inv.mode,
        });
      }

      if (path === "/api/pay/webhook" && request.method === "POST") {
        const sourceIp = request.headers.get("CF-Connecting-IP") || "unknown";
        if (await isRateLimited(env, `webhook:${sourceIp}`, 60, 60)) {
          return json({ error: "rate_limited" }, 429);
        }
        const payload = (await request.json()) as {
          event?: string;
          invoice_id?: number;
        };

        if (payload.event !== "payment.completed" || !payload.invoice_id) {
          return json({ received: true });
        }

        const invoiceId = Number(payload.invoice_id);

        const { data: subscriptionPay, error: subscriptionPayError } = await sb(env)
          .from("faal_subscription_payments").select("*").eq("invoice_id", invoiceId).maybeSingle();
        if (subscriptionPayError) throw new Error(JSON.stringify(subscriptionPayError));
        const { data: pay, error } = subscriptionPay
          ? { data: null, error: null }
          : await sb(env).from("payment").select("*").eq("invoice_id", invoiceId).maybeSingle();
        if (error) throw new Error(JSON.stringify(error));
        if (!subscriptionPay && !pay) return json({ received: true, note: "unknown_invoice" });
        if (subscriptionPay?.status === "PAID" || pay?.status === "PAID") {
          return json({ received: true, note: "already_paid" });
        }
        const pkg = pay ? PACKAGES[pay.package_id] : null;
        if (pay && !pkg) return json({ received: true, note: "unknown_package" });

        const expectedAmount = getCanonicalPaymentAmount(
          subscriptionPay
            ? {
                plan: subscriptionPay.plan,
                content_type: subscriptionPay.content_type,
                amount_rial: subscriptionPay.amount_rial,
              }
            : {
                package_id: pay?.package_id,
                amount_rial: pay?.amount_rial,
              },
          PACKAGES,
          SUBSCRIPTION_PACKAGES
        );
        if (expectedAmount === null) {
          return json({ error: "payment_amount_mismatch" }, 400);
        }

        const verifyRes = await fetch(
          `https://blupal.top/api/v1/invoices/${invoiceId}`,
          {
            headers: {
              "X-API-Key": env.BLUPAL_API_KEY,
            },
          }
        );

        let verified: any;

        try {
          verified = await verifyRes.json();
        } catch {
          return json({ error: "invalid_blupal_response" }, 502);
        }

        if (!isVerifiedBlupalInvoice(
          verifyRes.ok,
          verified,
          invoiceId,
          expectedAmount,
          env.BLUPAL_MODE
        )) {
          return json({ error: "payment_not_verified" }, 400);
        }

        if (subscriptionPay) {
          const activatedAt = new Date();
          const expiresAt = new Date(subscriptionExpiryTehran(activatedAt, subscriptionPay.plan === "daily" ? 30 : 28));
          const nextDeliveryAt = nextTehranDelivery(activatedAt, subscriptionPay.plan);
          if (nextDeliveryAt >= expiresAt) return json({ error: "subscription_schedule_outside_validity" }, 400);
          const { data: result, error: activationError } = await sb(env).rpc("activate_faal_subscription", {
            p_invoice_id: invoiceId, p_activated_at: activatedAt.toISOString(),
            p_expires_at: expiresAt.toISOString(), p_next_delivery_at: nextDeliveryAt.toISOString(),
          });
          if (activationError) throw activationError;
          if (!result?.ok) return json({ error: result?.reason || "subscription_activation_failed" }, 400);
          await recordMarketingEvent(env, Number(subscriptionPay.tgid), "first_payment", { payment_type: "subscription", plan: subscriptionPay.plan, content_type: subscriptionPay.content_type });
          return json({ received: true, subscription_id: result.subscription_id, already_paid: result.already_paid });
        }
        const result = pkg!.service === "ai"
          ? await processPaidAiPayment(env, invoiceId)
          : await processPaidPayment(env, invoiceId);
        if (!result.ok) return json({ error: result.reason || "payment_processing_failed" }, 400);
        await recordMarketingEvent(env, Number(pay.tgid), "first_payment", { payment_type: "credits", package_id: pay.package_id });
        return json({ received: true, granted: result.granted, already_paid: result.already_paid });
      }

      if (path === "/api/pay/status") {
        const user = await authenticateTelegram(request, env);
        if (!user) return json({ error: "unauthorized" }, 401);
        if (await isRateLimited(env, `pay-status:${user.id}`, 30, 60)) {
          return json({ error: "rate_limited" }, 429);
        }
        const invoiceId = Number(url.searchParams.get("invoice_id") || 0);
        if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) return json({ error: "invoice_id_required" }, 400);
        const { data: subscriptionPay, error: subError } = await sb(env).from("faal_subscription_payments")
          .select("invoice_id,status,tgid").eq("invoice_id", invoiceId).eq("tgid", user.id).maybeSingle();
        if (subError) throw subError;
        const { data: pay, error } = subscriptionPay ? { data: null, error: null } : await sb(env)
          .from("payment").select("invoice_id, status, tgid").eq("invoice_id", invoiceId).eq("tgid", user.id).maybeSingle();
        if (error) throw error;
        const found = subscriptionPay || pay;
        if (!found) return json({ error: "not_found" }, 404);
        return json({ invoice_id: found.invoice_id, status: found.status });
      }

      if (path === "/api/pay/reconcile" && request.method === "POST") {
        const user = await authenticateTelegram(request, env);
        if (!user) return json({ error: "unauthorized" }, 401);
        const body = (await request.json()) as { invoice_id?: number };
        if (await isRateLimited(env, `pay-reconcile:${user.id}`, 5, 60)) {
          return json({ error: "rate_limited" }, 429);
        }
        const invoiceId = Number(body.invoice_id || 0);
        if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) return json({ error: "invoice_id_required" }, 400);

        const { data: subscriptionPay, error: subError } = await sb(env).from("faal_subscription_payments")
          .select("*").eq("invoice_id", invoiceId).eq("tgid", user.id).maybeSingle();
        if (subError) throw subError;
        const { data: pay, error } = subscriptionPay ? { data: null, error: null } : await sb(env)
          .from("payment").select("*").eq("invoice_id", invoiceId).eq("tgid", user.id).maybeSingle();
        if (error) throw error;
        const currentPay = subscriptionPay || pay;
        if (!currentPay) return json({ error: "not_found" }, 404);
        if (currentPay.status === "PAID") return json({ status: "PAID", note: "already" });

        const pkg = pay ? PACKAGES[pay.package_id] : null;
        if (pay && !pkg) return json({ error: "unknown_package" }, 400);

        const expectedAmount = getCanonicalPaymentAmount(
          subscriptionPay
            ? {
                plan: subscriptionPay.plan,
                content_type: subscriptionPay.content_type,
                amount_rial: subscriptionPay.amount_rial,
              }
            : {
                package_id: pay?.package_id,
                amount_rial: pay?.amount_rial,
              },
          PACKAGES,
          SUBSCRIPTION_PACKAGES
        );
        if (expectedAmount === null) {
          return json({ status: currentPay.status, error: "payment_amount_mismatch" }, 400);
        }

        const res = await fetch(
          `https://blupal.top/api/v1/invoices/${invoiceId}`,
          { headers: { "X-API-Key": env.BLUPAL_API_KEY } }
        );
        const remote = await res.json();
        if (!isVerifiedBlupalInvoice(
          res.ok,
          remote,
          invoiceId,
          expectedAmount,
          env.BLUPAL_MODE
        )) {
          return json({
            status: currentPay.status,
            error: "payment_not_verified",
          }, 400);
        }

        if (subscriptionPay) {
          const activatedAt = new Date();
          const expiresAt = new Date(subscriptionExpiryTehran(activatedAt, subscriptionPay.plan === "daily" ? 30 : 28));
          const nextDeliveryAt = nextTehranDelivery(activatedAt, subscriptionPay.plan);
          if (nextDeliveryAt >= expiresAt) return json({ error: "subscription_schedule_outside_validity" }, 400);
          const { data: result, error: activationError } = await sb(env).rpc("activate_faal_subscription", {
            p_invoice_id: invoiceId, p_activated_at: activatedAt.toISOString(),
            p_expires_at: expiresAt.toISOString(), p_next_delivery_at: nextDeliveryAt.toISOString(),
          });
          if (activationError) throw activationError;
          if (!result?.ok) return json({ error: result?.reason || "subscription_activation_failed" }, 400);
          await recordMarketingEvent(env, user.id, "first_payment", { payment_type: "subscription", plan: subscriptionPay.plan, content_type: subscriptionPay.content_type });
          return json({ status: "PAID", subscription_id: result.subscription_id, already_paid: result.already_paid });
        }
        const result = pkg!.service === "ai" ? await processPaidAiPayment(env, invoiceId) : await processPaidPayment(env, invoiceId);
        if (!result.ok) return json({ error: result.reason || "payment_processing_failed" }, 400);
        await recordMarketingEvent(env, user.id, "first_payment", { payment_type: "credits", package_id: pay!.package_id });
        return json({ status: "PAID", granted: result.granted, already_paid: result.already_paid });
      }

      return json({ error: "not_found" }, 404);
    } catch (e: unknown) {
        const errorInfo =
          e && typeof e === "object"
            ? {
                name: "name" in e ? e.name : undefined,
                message: "message" in e ? e.message : undefined,
                code: "code" in e ? e.code : undefined,
                details: "details" in e ? e.details : undefined,
                hint: "hint" in e ? e.hint : undefined,
                status: "status" in e ? e.status : undefined,
              }
            : { message: String(e) };

        console.error("API_REQUEST_FAILED", JSON.stringify(errorInfo));
        return json({ error: "server_error" }, 500);
      }
  }
  ,
  async scheduled(_controller: { cron: string; scheduledTime: number }, env: Env, _ctx: { waitUntil: (promise: Promise<unknown>) => void }) {
    const now = new Date();
    const nowIso = now.toISOString();
    const client = sb(env);

    // Step 1: materialize every due calendar occurrence. Advancing the
    // subscription cursor is transactional in the reserve RPC.
    const { data: due, error: dueError } = await client
      .from("faal_subscriptions")
      .select("*")
      .eq("status", "active")
      .lte("next_delivery_at", nowIso)
      .order("next_delivery_at", { ascending: true })
      .limit(100);
    if (dueError) throw dueError;

    for (const subscription of due || []) {
      const scheduledFor = new Date(subscription.next_delivery_at);
      const expiresAt = new Date(subscription.expires_at);
      if (scheduledFor >= expiresAt) {
        await client.from("faal_subscriptions")
          .update({ status: "expired", updated_at: nowIso }).eq("id", subscription.id);
        continue;
      }

      const next = followingTehranDelivery(scheduledFor, subscription.plan);
      const nextValue = next < expiresAt ? next.toISOString() : subscription.expires_at;
      const { data: reservation, error: reserveError } = await client.rpc(
        "reserve_faal_subscription_delivery",
        {
          p_subscription_id: subscription.id,
          p_scheduled_for: scheduledFor.toISOString(),
          p_next_delivery_at: nextValue,
        }
      );
      if (reserveError) {
        console.error("SUBSCRIPTION_RESERVE_FAILED", subscription.id, reserveError.message);
        continue;
      }
      if (!reservation?.ok) continue;

      // Preserve the last in-validity occurrence; the subscription can expire
      // now because the reserved delivery is stored independently.
      if (next >= expiresAt) {
        const { error: expireError } = await client.from("faal_subscriptions")
          .update({ status: "expired", updated_at: nowIso }).eq("id", subscription.id);
        if (expireError) console.error("SUBSCRIPTION_EXPIRY_UPDATE_FAILED", expireError.message);
      }
    }

    // A stale processing lease is still pre-send: safely make it retryable.
    // The attempt-count fence prevents the old worker from crossing the send
    // boundary after a newer attempt has claimed this occurrence.
    const { data: stalePreparing, error: preparingError } = await client
      .from("faal_subscription_deliveries")
      .select("id")
      .eq("status", "processing")
      .lt("lease_until", nowIso)
      .limit(100);
    if (preparingError) throw preparingError;

    for (const item of stalePreparing || []) {
      const { error: resetError } = await client
        .from("faal_subscription_deliveries")
        .update({
          status: "failed",
          lease_until: nowIso,
          error_message: "pre_send_lease_expired_safe_to_retry",
        })
        .eq("id", item.id)
        .eq("status", "processing")
        .lt("lease_until", nowIso);
      if (resetError) console.error("SUBSCRIPTION_PRE_SEND_LEASE_RESET_FAILED", item.id, resetError.message);
    }

    // Only a stale lease after the atomic send transition has an unknown
    // Telegram outcome and must become terminally uncertain.
    const { data: staleSending, error: sendingError } = await client
      .from("faal_subscription_deliveries")
      .select("id")
      .eq("status", "sending")
      .lt("lease_until", nowIso)
      .limit(100);
    if (sendingError) throw sendingError;

    for (const item of staleSending || []) {
      try {
        const { error: uncertainError } = await client.rpc("mark_faal_subscription_delivery_uncertain", {
          p_delivery_id: item.id,
          p_error_message: "sending_lease_expired_unknown_telegram_outcome",
        });
        if (uncertainError) console.error("SUBSCRIPTION_UNCERTAIN_STATE_SAVE_FAILED", item.id, uncertainError.message);
      } catch (error) {
        console.error("SUBSCRIPTION_UNCERTAIN_STATE_SAVE_FAILED", item.id, error instanceof Error ? error.message : String(error));
      }
    }

    // Only pending occurrences and explicitly rejected sends are retryable.
    // Unknown Telegram outcomes must never be automatically sent a second time.
    const { data: retryQueue, error: retryError } = await client
      .from("faal_subscription_deliveries")
      .select("id")
      .or(`status.eq.pending,and(status.eq.failed,lease_until.lte.${nowIso})`)
      .order("scheduled_for", { ascending: true })
      .limit(100);
    if (retryError) throw retryError;

    for (const item of retryQueue || []) {
      const { data: claimed, error: claimError } = await client.rpc(
        "claim_faal_subscription_delivery",
        { p_delivery_id: item.id }
      );
      if (claimError) {
        console.error("SUBSCRIPTION_CLAIM_FAILED", item.id, claimError.message);
        continue;
      }
      if (!claimed?.length) continue;

      const delivery = claimed[0];
      let subscription: any;
      let payload = delivery.payload as { title: string; poem: string; interpretation: string } | null;

      const retryAt = () => {
        const attempts = Number(delivery.attempt_count || 1);
        const retryMinutes = Math.min(60, Math.pow(2, Math.min(attempts, 6)));
        return new Date(Date.now() + retryMinutes * 60_000).toISOString();
      };

      const saveFailedForRetry = async (error: unknown, expectedStatus: "processing" | "sending") => {
        const message = error instanceof Error ? error.message : String(error);
        const { data: failedRow, error: failError } = await client
          .from("faal_subscription_deliveries")
          .update({
            status: "failed",
            error_message: message.slice(0, 1000),
            lease_until: retryAt(),
          })
          .eq("id", delivery.id)
          .eq("status", expectedStatus)
          .eq("attempt_count", delivery.attempt_count)
          .select("id")
          .maybeSingle();
        if (failError) {
          console.error("SUBSCRIPTION_FAILURE_STATE_SAVE_FAILED", delivery.id, failError.message);
        } else if (!failedRow) {
          // A stale-lease sweep may already have moved this occurrence to uncertain.
          // Never turn that terminal state back into a retryable failure.
          console.error("SUBSCRIPTION_FAILURE_STATE_NOT_UPDATED", delivery.id, `delivery is no longer ${expectedStatus}`);
        }
        console.error("SUBSCRIPTION_DELIVERY_FAILED", delivery.id, message);
      };

      const markUncertain = async (reason: string) => {
        try {
          const { error: uncertainError } = await client.rpc("mark_faal_subscription_delivery_uncertain", {
            p_delivery_id: delivery.id,
            p_error_message: reason.slice(0, 1000),
          });
          if (uncertainError) console.error("SUBSCRIPTION_UNCERTAIN_STATE_SAVE_FAILED", delivery.id, uncertainError.message);
        } catch (error) {
          console.error("SUBSCRIPTION_UNCERTAIN_STATE_SAVE_FAILED", delivery.id, error instanceof Error ? error.message : String(error));
        }
      };

      // Failures before sendMessage are safe to retry: Telegram has not been called.
      try {
        const { data: foundSubscription, error: subscriptionError } = await client
          .from("faal_subscriptions")
          .select("*")
          .eq("id", delivery.subscription_id)
          .maybeSingle();
        if (subscriptionError) throw subscriptionError;
        if (!foundSubscription) throw new Error("subscription_not_found");
        subscription = foundSubscription;

        if (!payload) {
          const faal = randomFaal();
          let interpretation = faal.interpretation;
          if (subscription.content_type === "ai") {
            const enhanced = await enhanceInterpretation(env, faal, subscription.intention || "general");
            if (!enhanced) throw new Error("ai_interpretation_unavailable");
            interpretation = enhanced.text;
          }
          payload = { title: faal.title, poem: faal.poem, interpretation };
          const { data: payloadRow, error: saveError } = await client
            .from("faal_subscription_deliveries")
            .update({ payload })
            .eq("id", delivery.id)
            .eq("status", "processing")
            .eq("attempt_count", delivery.attempt_count)
            .select("id")
            .maybeSingle();
          if (saveError) throw saveError;
          if (!payloadRow) throw new Error("delivery_claim_lost_before_payload_save");
        }
      } catch (error) {
        await saveFailedForRetry(error, "processing");
        continue;
      }

      // Atomically cross the send boundary. The attempt counter fences off an
      // older worker if its pre-send lease expired and another attempt claimed
      // the same occurrence.
      const { data: sendStarted, error: sendStartError } = await client.rpc(
        "start_faal_subscription_delivery_send",
        { p_delivery_id: delivery.id, p_attempt_count: delivery.attempt_count }
      );
      if (sendStartError) {
        console.error("SUBSCRIPTION_SEND_CLAIM_FAILED", delivery.id, sendStartError.message);
        continue;
      }
      if (sendStarted !== true) {
        console.error("SUBSCRIPTION_SEND_CLAIM_LOST", delivery.id, delivery.attempt_count);
        continue;
      }

      const message = `🌿 فال حافظ شما\\n\\n${payload.title}\\n\\n${payload.poem}\\n\\n✨ تعبیر فال\\n${payload.interpretation}\\n\\nبرای تأمل و سرگرمی.`;
      let sent: any;
      try {
        sent = await tgApi(env, "sendMessage", { chat_id: subscription.tgid, text: message });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (error instanceof TelegramApiRejectedError) {
          // Telegram explicitly rejected the request, so retrying cannot duplicate a message.
          await saveFailedForRetry(error, "sending");
        } else {
          // A timeout, connection loss, or malformed response does not prove that
          // Telegram rejected the send. Never automatically send this occurrence again.
          await markUncertain(reason);
        }
        continue;
      }

      const messageId = Number(sent?.result?.message_id);
      if (!Number.isSafeInteger(messageId) || messageId <= 0) {
        await markUncertain("telegram_accepted_without_valid_message_id");
        continue;
      }

      // Telegram accepted the message. A database error from here onward is an
      // uncertain delivery, not a retryable failure.
      try {
        const { data: sentRow, error: sentError } = await client
          .from("faal_subscription_deliveries")
          .update({
            status: "sent",
            sent_at: new Date().toISOString(),
            telegram_message_id: String(messageId),
            lease_until: null,
            error_message: null,
          })
          .eq("id", delivery.id)
          .eq("status", "sending")
          .eq("attempt_count", delivery.attempt_count)
          .select("id")
          .maybeSingle();
        if (sentError) throw sentError;
        if (!sentRow) {
          // The stale-lease sweeper may have marked this delivery uncertain while
          // Telegram was processing the request. Preserve that terminal state.
          console.error("SUBSCRIPTION_SENT_STATE_NOT_UPDATED", delivery.id, "delivery is no longer processing");
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await markUncertain("telegram_accepted_but_sent_state_save_failed: " + reason);
        console.error("SUBSCRIPTION_SENT_STATE_SAVE_FAILED", delivery.id, reason);
      }
    }
  }

};