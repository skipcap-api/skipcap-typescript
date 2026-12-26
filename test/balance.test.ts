import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  APIError,
  type Balance,
  InsufficientBalanceError,
  QuotaExceededError,
  RateLimitError,
  ServerError,
} from "../src/index.js";
import {
  API_KEY,
  type FakeAPI,
  type Reply,
  advance,
  apiError,
  client,
  drive,
  failed,
  fakeAPI,
  resetTime,
  useFakeTime,
} from "./helpers.js";

beforeEach(useFakeTime);
afterEach(resetTime);

const V2 = { siteKey: "6Le-test-key", pageUrl: "https://example.com/login" };

const ON_BALANCE = {
  currency: "USD",
  limited: true,
  real: "9.4820",
  bonus: "0.6000",
  frozen: "0.0000",
  available: "10.0700",
  bonus_expires_at: "2027-11-27T10:00:00Z",
  bonus_expiring: "0.6000",
};

const NO_SUMS = {
  real: undefined,
  bonus: undefined,
  frozen: undefined,
  available: undefined,
  bonusExpiresAt: undefined,
  bonusExpiring: undefined,
};

const read = (replies: Reply[]) => {
  const api = fakeAPI(replies);
  return { api, balance: drive(client(api).balance()) };
};

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => assert.fail("no error"),
    (error: unknown) => error,
  );
}

test("balance of an account on balance", async () => {
  const { api, balance } = read([{ json: ON_BALANCE }]);
  const want: Balance = {
    limited: true,
    real: "9.4820",
    bonus: "0.6000",
    frozen: "0.0000",
    available: "10.0700",
    bonusExpiresAt: "2027-11-27T10:00:00Z",
    bonusExpiring: "0.6000",
  };
  assert.deepEqual(await balance, want);
  assert.equal(api.calls.length, 1);
  const call = api.calls[0];
  assert.equal(`${call?.method} ${call?.path}`, "GET /api/balance");
  assert.equal([...(call?.query.keys() ?? [])].length, 0);
  assert.equal(call?.body, undefined);
  assert.equal(call?.headers.get("Authorization"), `Bearer ${API_KEY}`);
});

test("balance without bonus", async () => {
  const { balance } = read([
    {
      json: {
        ...ON_BALANCE,
        real: "1.0000",
        bonus: "0.0000",
        available: "0.9500",
        bonus_expires_at: null,
        bonus_expiring: null,
      },
    },
  ]);
  const got = await balance;
  assert.equal(got.limited, true);
  assert.equal(got.available, "0.9500");
  assert.equal(got.bonusExpiresAt, undefined);
  assert.equal(got.bonusExpiring, undefined);
});

test("balance of an account not limited", async () => {
  const { balance } = read([{ json: { currency: "USD", limited: false } }]);
  assert.deepEqual(await balance, { limited: false, ...NO_SUMS });
});

test("balance sums keep every digit", async () => {
  const big = "123456789012345678.0001";
  const { balance } = read([{ json: { ...ON_BALANCE, available: big } }]);
  assert.equal((await balance).available, big);
});

test("a balance that is not one is unexpected", async () => {
  const bodies: Reply[] = [
    { json: { ...ON_BALANCE, real: 9.482 } },
    { json: { ...ON_BALANCE, real: "9.48" } },
    { json: { ...ON_BALANCE, real: "9.4820\n" } },
    { json: { ...ON_BALANCE, real: null } },
    { json: { ...ON_BALANCE, currency: "EUR" } },
    { json: { ...ON_BALANCE, limited: "true" } },
    { json: { ...ON_BALANCE, bonus_expiring: "soon" } },
    { json: { ...ON_BALANCE, bonus_expires_at: "soon" } },
    { json: { ...ON_BALANCE, bonus_expires_at: "" } },
    { json: { ...ON_BALANCE, bonus_expires_at: "2027-11-27" } },
    { json: { ...ON_BALANCE, bonus_expires_at: null } },
    { json: { ...ON_BALANCE, bonus_expiring: null } },
    { json: { ...ON_BALANCE, bonus_expiring: undefined } },
    { json: { currency: "USD" } },
    { json: { currency: "USD", limited: true } },
    { text: "not json" },
  ];
  for (const body of bodies) {
    const error = await rejection(read([body]).balance);
    assert.ok(error instanceof APIError, JSON.stringify(body));
    assert.equal(error.status, 200);
    assert.equal(error.message, "HTTP 200: unexpected response");
  }
});

test("balance_unavailable is repeated", async () => {
  const once = read([apiError(503, "balance_unavailable"), { json: ON_BALANCE }]);
  assert.equal((await once.balance).available, "10.0700");
  assert.equal(once.api.calls.length, 2);

  const always = read([apiError(503, "balance_unavailable")]);
  const error = await rejection(always.balance);
  assert.ok(error instanceof ServerError);
  assert.equal(error.code, "balance_unavailable");
  assert.equal(always.api.calls.length, 3);
});

// The balance limit is per minute: without Retry-After the 429 comes back at once.
test("balance after too many requests", async () => {
  const plain = read([
    { status: 429, json: { status: 0, request: "ERROR_RATE_LIMIT" } },
    { json: ON_BALANCE },
  ]);
  assert.ok((await rejection(plain.balance)) instanceof RateLimitError);
  assert.equal(plain.api.calls.length, 1);

  const named = read([
    apiError(429, "ERROR_RATE_LIMIT", { "Retry-After": "2" }),
    { json: ON_BALANCE },
  ]);
  assert.equal((await named.balance).real, "9.4820");
  assert.equal((named.api.calls[1]?.at ?? 0) - (named.api.calls[0]?.at ?? 0), 2_000);
});

test("balance of a key without the scope", async () => {
  const { api, balance } = read([apiError(403, "insufficient_scope")]);
  const error = await rejection(balance);
  assert.ok(error instanceof APIError);
  assert.equal(error.code, "insufficient_scope");
  assert.equal(error.status, 403);
  assert.equal(api.calls.length, 1);
});

test("insufficient balance is its own error", async () => {
  const calls: Record<string, (api: ReturnType<typeof fakeAPI>) => Promise<unknown>> = {
    solve: (api) => client(api).recaptchaV2(V2),
    submit: (api) => client(api).submit({ type: "text", text: "2 + 2" }),
  };
  for (const [name, run] of Object.entries(calls)) {
    const api = fakeAPI([apiError(402, "insufficient_balance")]);
    const error = await rejection(drive(run(api)));
    assert.ok(error instanceof InsufficientBalanceError, name);
    assert.ok(error instanceof APIError, name);
    assert.ok(!(error instanceof QuotaExceededError), name);
    assert.ok(!(error instanceof RateLimitError), name);
    assert.equal(error.status, 402);
    assert.equal(error.code, "insufficient_balance");
    assert.equal(error.requestId, "req_sample");
    assert.match(error.message, /insufficient_balance/);
    assert.equal(api.calls.length, 1, name);
  }
});

test("a 402 with another code is an API error", async () => {
  const api = fakeAPI([apiError(402, "brand_new_code")]);
  const error = await rejection(drive(client(api).recaptchaV2(V2)));
  assert.ok(error instanceof APIError);
  assert.ok(!(error instanceof InsufficientBalanceError));
});

test("a new task after a failed one meets the balance", async () => {
  const api = fakeAPI([failed("ERROR_CAPTCHA_UNSOLVABLE"), apiError(402, "insufficient_balance")]);
  const error = await rejection(drive(client(api).recaptchaV2(V2)));
  assert.ok(error instanceof InsufficientBalanceError);
  assert.equal(api.calls.filter((c) => c.path === "/api/solve").length, 2);
});

// A 402 whose body broke off is still final: a repeat could create a paid task.
test("insufficient balance without its body", async () => {
  for (const chunk of ['{"error":{"code":"insufficient_bal', ""]) {
    const api: FakeAPI = {
      calls: [],
      fetch: async () => {
        api.calls.push({
          method: "POST",
          path: "/api/submit",
          query: new URLSearchParams(),
          headers: new Headers(),
          body: undefined,
          at: Date.now(),
        });
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(chunk));
            controller.error(new Error("connection closed"));
          },
        });
        return new Response(body, { status: 402 });
      },
    };
    const error = await rejection(drive(client(api).submit({ type: "text", text: "2 + 2" })));
    assert.ok(error instanceof InsufficientBalanceError, chunk);
    assert.equal(error.code, "insufficient_balance");
    assert.equal(api.calls.length, 1);
  }
});

// A balance 429 whose body broke off is still a 429: no repeat inside the window.
test("balance limit without its body", async () => {
  const api: FakeAPI = {
    calls: [],
    fetch: async () => {
      api.calls.push({
        method: "GET",
        path: "/api/balance",
        query: new URLSearchParams(),
        headers: new Headers(),
        body: undefined,
        at: Date.now(),
      });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"status":0,"requ'));
          controller.error(new Error("connection closed"));
        },
      });
      return new Response(body, { status: 429 });
    },
  };
  const error = await rejection(drive(client(api).balance()));
  assert.ok(error instanceof APIError);
  assert.equal(error.status, 429);
  assert.equal(api.calls.length, 1);
});

test("balance limit without its body keeps its retry after", async () => {
  const api: FakeAPI = {
    calls: [],
    fetch: async () => {
      api.calls.push({
        method: "GET",
        path: "/api/balance",
        query: new URLSearchParams(),
        headers: new Headers(),
        body: undefined,
        at: Date.now(),
      });
      if (api.calls.length > 1) return Response.json(ON_BALANCE);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"status":0,"requ'));
          controller.error(new Error("connection closed"));
        },
      });
      return new Response(body, { status: 429, headers: { "Retry-After": "1" } });
    },
  };
  assert.equal((await drive(client(api).balance())).real, "9.4820");
  assert.equal(api.calls.length, 2);
  assert.equal((api.calls[1]?.at ?? 0) - (api.calls[0]?.at ?? 0), 1_000);
});

// The same strings in every SDK.
const GOOD_EXPIRIES = [
  "2027-11-27T10:00:00Z",
  "2027-11-27T10:00:00.123+03:00",
  "2027-03-28T02:30:00Z",
  "2027-02-30T00:00:00Z",
  "2027-11-27T23:59:59-23:59",
];
const BAD_EXPIRIES = [
  "",
  "soon",
  "2027-11-27",
  "2027-11-27T1:00:00Z",
  "2027-11-27T24:00:00Z",
  "2027-11-27T10:00:60Z",
  "2027-11-27T10:00:00+99:99",
  "2027-11-27T10:00:00+0\u00e9:0",
  "2027-13-01T00:00:00Z",
  "2027-00-10T00:00:00Z",
  "2027-11-32T00:00:00Z",
  "2027-11-27t10:00:00z",
  "\uff12027-11-27T10:00:00Z",
  "2027-11-27T10:00:00Z\n",
  "2027-11-27T10:00:00",
];

test("balance expiry format", async () => {
  for (const expiry of GOOD_EXPIRIES) {
    const balance = await read([{ json: { ...ON_BALANCE, bonus_expires_at: expiry } }]).balance;
    assert.equal(balance.bonusExpiresAt, expiry);
  }
  for (const expiry of BAD_EXPIRIES) {
    const error = await rejection(read([{ json: { ...ON_BALANCE, bonus_expires_at: expiry } }]).balance);
    assert.ok(error instanceof APIError && error.message.includes("unexpected response"), JSON.stringify(expiry));
  }
});

// The deadline of solve ends while the body of a 402 is read: the refusal is the answer.
test("insufficient balance when the deadline ends on its body", async () => {
  let posts = 0;
  const api: FakeAPI = {
    calls: [],
    fetch: async () => {
      posts += 1;
      advance(71);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("connection closed"));
        },
      });
      return new Response(body, { status: 402 });
    },
  };
  const error = await rejection(drive(client(api).text({ text: "2 + 2" })));
  assert.ok(error instanceof InsufficientBalanceError, String(error));
  assert.equal(posts, 1);
});
