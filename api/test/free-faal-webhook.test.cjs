const test = require("node:test");
const assert = require("node:assert/strict");

const worker = require("../.test-build/worker/src/index.js").default;

const USER_ID = 424242;
const CHAT_ID = 424242;
const MESSAGE_ID = 3001;
const SECRET = "test-webhook-secret";

function makeHarness(options = {}) {
  const calls = {
    telegram: [],
    rpc: [],
    sends: 0,
    fail: 0,
    uncertain: 0,
    complete: 0,
  };
  const profile = {
    tgid: USER_ID,
    username: "test-user",
    first_name: "Test",
    last_name: null,
    free_remaining: 3,
    remained_hafez: 0,
    ai_free_remaining: 2,
    remained_ai: 0,
    referral_code: "H424242",
    referred_by: null,
  };
  let delivery = null;
  let nextId = 1;
  let profileReads = 0;
  let profileReadFailureUsed = false;

  global.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(String(init.body)) : null;

    if (url.hostname === "api.telegram.org") {
      const method = url.pathname.split("/").pop();
      calls.telegram.push({ method, body });
      if (method === "answerCallbackQuery" || method === "editMessageReplyMarkup") {
        return Response.json({ ok: true, result: true });
      }
      if (method === "sendMessage") {
        calls.sends++;
        if (options.sendMode === "network_error") {
          throw new TypeError("simulated network interruption");
        }
        if (options.sendMode === "rejected") {
          return Response.json({ ok: false, description: "chat not found" });
        }
        return Response.json({ ok: true, result: { message_id: 9000 + calls.sends } });
      }
      throw new Error("Unexpected Telegram method: " + method);
    }

    if (url.pathname === "/rest/v1/profile") {
      if (init.method === "POST") {
        return new Response(null, { status: 201 });
      }
      if (init.method === "PATCH") {
        Object.assign(profile, body || {});
        return Response.json([]);
      }
      if (!init.method || init.method === "GET") {
        profileReads++;
        if (options.failSecondProfileReadOnce && profileReads === 2 && !profileReadFailureUsed) {
          profileReadFailureUsed = true;
          return Response.json({ message: "simulated profile read failure" }, { status: 500 });
        }
        return Response.json(profile);
      }
    }

    if (url.pathname === "/rest/v1/marketing_attributions") {
      return Response.json([]);
    }
    if (url.pathname === "/rest/v1/marketing_events") {
      return new Response(null, { status: 201 });
    }

    if (url.pathname.startsWith("/rest/v1/rpc/")) {
      const rpc = url.pathname.split("/").pop();
      calls.rpc.push({ rpc, body });
      if (rpc === "reserve_free_faal_delivery") {
        if (!delivery) {
          profile.free_remaining--;
          delivery = {
            id: String(nextId++),
            request_key: body.p_request_key,
            tgid: body.p_tgid,
            payload: body.p_payload,
            status: "pending",
          };
        }
        return Response.json({
          ok: true,
          delivery_id: delivery.id,
          status: delivery.status,
          payload: delivery.payload,
        });
      }
      if (rpc === "claim_free_faal_delivery") {
        if (delivery?.id === body.p_delivery_id && delivery.status === "pending") {
          delivery.status = "sending";
          return Response.json([{ ...delivery }]);
        }
        return Response.json([]);
      }
      if (rpc === "complete_free_faal_delivery") {
        calls.complete++;
        if (options.completeFails) {
          return Response.json({ message: "simulated database failure" }, { status: 500 });
        }
        if (delivery?.id === body.p_delivery_id && delivery.status === "sending" &&
            Number.isSafeInteger(body.p_telegram_message_id) && body.p_telegram_message_id > 0) {
          delivery.status = "delivered";
          delivery.telegram_message_id = body.p_telegram_message_id;
          return Response.json(true);
        }
        return Response.json(false);
      }
      if (rpc === "fail_free_faal_delivery") {
        calls.fail++;
        if (delivery?.id === body.p_delivery_id && delivery.status === "sending") {
          delivery.status = "failed";
          profile.free_remaining++;
        }
        return Response.json(true);
      }
      if (rpc === "mark_free_faal_delivery_uncertain") {
        calls.uncertain++;
        if (delivery?.id === body.p_delivery_id && delivery.status === "sending") {
          delivery.status = "uncertain";
        }
        return Response.json(true);
      }
      throw new Error("Unexpected Supabase RPC: " + rpc);
    }

    throw new Error("Unexpected fetch URL: " + url.href);
  };

  const env = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_KEY: "test-service-key",
    TELEGRAM_BOT_TOKEN: "123456:test-token",
    TELEGRAM_WEBHOOK_SECRET: SECRET,
    WEB_APP_URL: "https://example.pages.dev",
    BLUPAL_API_KEY: "test-blupal-key",
    BLUPAL_MODE: "sandbox",
  };

  async function sendCallback() {
    const response = await worker.fetch(
      new Request("https://worker.test/api/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": SECRET,
        },
        body: JSON.stringify({
          update_id: 7001,
          callback_query: {
            id: "callback-1",
            data: "get_free_faal",
            from: { id: USER_ID, first_name: "Test", username: "test-user" },
            message: {
              message_id: MESSAGE_ID,
              chat: { id: CHAT_ID, type: "private" },
            },
          },
        }),
      }),
      env
    );
    return response;
  }

  return { calls, profile, sendCallback, getDelivery: () => delivery };
}

test("a delivered callback retry does not send or charge a second time", async () => {
  const h = makeHarness();

  const first = await h.sendCallback();
  assert.equal(first.status, 200);
  assert.equal(h.getDelivery().status, "delivered");
  assert.equal(h.calls.sends, 1);
  assert.equal(h.profile.free_remaining, 2);

  const retry = await h.sendCallback();
  assert.equal(retry.status, 200);
  assert.equal(h.calls.sends, 1);
  assert.equal(h.profile.free_remaining, 2);
  assert.equal(h.calls.complete, 1);
});

test("concurrent callbacks for one button produce only one Telegram message", async () => {
  const h = makeHarness();

  const responses = await Promise.all([h.sendCallback(), h.sendCallback()]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  assert.equal(h.calls.sends, 1);
  assert.equal(h.profile.free_remaining, 2);
  assert.equal(h.calls.complete, 1);
});

test("an explicit Telegram rejection refunds the reserved credit", async () => {
  const h = makeHarness({ sendMode: "rejected" });

  const response = await h.sendCallback();
  assert.equal(response.status, 500);
  assert.equal(h.calls.sends, 1);
  assert.equal(h.calls.fail, 1);
  assert.equal(h.calls.uncertain, 0);
  assert.equal(h.profile.free_remaining, 3);
  assert.equal(h.getDelivery().status, "failed");
});

test("a network interruption is uncertain and is not refunded", async () => {
  const h = makeHarness({ sendMode: "network_error" });

  const response = await h.sendCallback();
  assert.equal(response.status, 500);
  assert.equal(h.calls.sends, 1);
  assert.equal(h.calls.fail, 0);
  assert.equal(h.calls.uncertain, 1);
  assert.equal(h.profile.free_remaining, 2);
  assert.equal(h.getDelivery().status, "uncertain");
});

test("a database completion failure after Telegram accepts the message is marked uncertain", async () => {
  const h = makeHarness({ completeFails: true });

  const response = await h.sendCallback();
  assert.equal(response.status, 200);
  assert.equal(h.calls.sends, 1);
  assert.equal(h.calls.complete, 1);
  assert.equal(h.calls.uncertain, 1);
  assert.equal(h.calls.fail, 0);
  assert.equal(h.profile.free_remaining, 2);
  assert.equal(h.getDelivery().status, "uncertain");

  const retry = await h.sendCallback();
  assert.equal(retry.status, 200);
  assert.equal(h.calls.sends, 1);
  assert.equal(h.profile.free_remaining, 2);
});

test("a profile read failure before claim leaves the reservation retryable", async () => {
  const h = makeHarness({ failSecondProfileReadOnce: true });

  const first = await h.sendCallback();
  assert.equal(first.status, 500);
  assert.equal(h.calls.sends, 0);
  assert.equal(h.calls.rpc.filter(({ rpc }) => rpc === "claim_free_faal_delivery").length, 0);
  assert.equal(h.calls.fail, 0);
  assert.equal(h.calls.uncertain, 0);
  assert.equal(h.getDelivery().status, "pending");
  assert.equal(h.profile.free_remaining, 2);

  const retry = await h.sendCallback();
  assert.equal(retry.status, 200);
  assert.equal(h.calls.sends, 1);
  assert.equal(h.getDelivery().status, "delivered");
  assert.equal(h.profile.free_remaining, 2);
});
