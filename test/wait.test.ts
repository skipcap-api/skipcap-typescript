import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  APIError,
  AuthenticationError,
  DeadlineExceededError,
  InvalidRequestError,
  NotFoundError,
  QuotaExceededError,
  RateLimitError,
  ServerError,
} from "../src/index.js";
import {
  TASK_ID,
  advance,
  apiError,
  type Call,
  client,
  completed,
  drive,
  fakeAPI,
  type Reply,
  resetTime,
  solveTimeout,
  useFakeTime,
} from "./helpers.js";

const V2 = { siteKey: "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI", pageUrl: "https://example.com/" };
const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("socket"), { code: "ECONNRESET" }) });

beforeEach(useFakeTime);
afterEach(resetTime);

// POST /api/solve answers 504, then GET /api/result answers from `results`
// in order (the last one repeats).
function afterTimeout(results: (Reply | Error)[]) {
  const reads: Call[] = [];
  const api = fakeAPI((call) => {
    if (call.path === "/api/solve") return solveTimeout;
    reads.push(call);
    return results[Math.min(reads.length - 1, results.length - 1)] ?? {};
  });
  return { api, reads };
}

const gap = (reads: Call[], i: number) => (reads[i]?.at ?? 0) - (reads[i - 1]?.at ?? 0);

test("the long wait goes on through transient failures", async () => {
  const { api, reads } = afterTimeout([
    reset(),
    apiError(500, "internal_error"),
    apiError(500, "unknown_status"),
    { status: 502, text: "<html>Bad gateway</html>" },
    apiError(503, "no_slot_available"),
    apiError(429, "ERROR_RATE_LIMIT", { "Retry-After": "7" }),
    { status: 429, text: "ERROR_RATE_LIMIT" },
    completed("token"),
  ]);
  const solution = await drive(client(api).recaptchaV2(V2));
  assert.equal(solution.answer, "token");
  assert.equal(reads.length, 8);
  assert.equal(gap(reads, 6), 7_000);
  assert.equal(gap(reads, 7), 15_000);
  assert.equal(api.calls.filter((c) => c.path === "/api/solve").length, 1);
});

test("wait without interval goes on through transient failures too", async () => {
  const api = fakeAPI([apiError(500, "internal_error"), apiError(500, "internal_error"), apiError(500, "internal_error"), completed("token")]);
  const solution = await drive(client(api).wait(TASK_ID));
  assert.equal(solution.answer, "token");
  assert.equal(api.calls.length, 4);
});

test("Retry-After above 120 s is cut to 120 s while waiting", async () => {
  const { api, reads } = afterTimeout([apiError(429, "ERROR_RATE_LIMIT", { "Retry-After": "300" }), completed("token")]);
  await drive(client(api).recaptchaV2(V2));
  assert.equal(gap(reads, 1), 120_000);
});

test("transient failures until the deadline: DeadlineExceededError with the last error", async () => {
  const { api } = afterTimeout([apiError(500, "internal_error")]);
  const error = await drive(client(api).recaptchaV2(V2, { deadline: 30 })).catch((e: unknown) => e);
  assert.ok(error instanceof DeadlineExceededError);
  assert.equal(error.taskId, TASK_ID);
  assert.ok(error.cause instanceof ServerError);
});

test("these end the long wait at once", async () => {
  const cases: [Reply, new (...args: never[]) => Error][] = [
    [apiError(404, "task_not_found"), NotFoundError],
    [apiError(400, "invalid_wait"), InvalidRequestError],
    [apiError(401, "invalid_api_key"), AuthenticationError],
    [apiError(429, "quota_exceeded"), QuotaExceededError],
    [apiError(403, "forbidden"), Error],
  ];
  for (const [reply, kind] of cases) {
    const { api, reads } = afterTimeout([reply, completed("token")]);
    const error = await drive(client(api).recaptchaV2(V2)).catch((e: unknown) => e);
    assert.ok(error instanceof kind, String(reply.status));
    assert.ok(!(error instanceof DeadlineExceededError));
    assert.equal(reads.length, 1, String(reply.status));
  }
});

test("an abort of the caller ends the long wait at once", async () => {
  const controller = new AbortController();
  const { api, reads } = afterTimeout([apiError(500, "internal_error")]);
  const pending = client(api).recaptchaV2(V2, { signal: controller.signal });
  const error = await drive(
    (async () => {
      while (reads.length < 3) await new Promise((resolve) => setImmediate(resolve));
      controller.abort(new Error("stop"));
      return pending;
    })(),
  ).catch((e: unknown) => e);
  assert.match(String(error), /stop/);
  const count = reads.length;
  advance(600);
  assert.equal(reads.length, count);
});

test("GET /api/result: 429 in every form; Retry-After is honored", async () => {
  const forms: Reply[] = [
    { status: 429, text: "ERROR_RATE_LIMIT" },
    { status: 429, json: { status: 0, request: "ERROR_RATE_LIMIT" } },
    apiError(429, "ERROR_RATE_LIMIT", { "Retry-After": "5" }),
  ];
  for (const form of forms) {
    const api = fakeAPI([form, completed("token")]);
    const solution = await drive(client(api).result(TASK_ID));
    assert.equal(solution?.answer, "token");
    assert.equal((api.calls[1]?.at ?? 0) - (api.calls[0]?.at ?? 0), form.headers ? 5_000 : 15_000);

    const refused = fakeAPI([form]);
    const error = await drive(client(refused).result(TASK_ID)).catch((e: unknown) => e);
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.code, "ERROR_RATE_LIMIT");
  }
});

test("idempotency codes: unavailable is repeated with the same key, the others are not", async () => {
  const api = fakeAPI([apiError(503, "idempotency_unavailable"), completed("ok")]);
  assert.equal((await drive(client(api).recaptchaV2(V2))).answer, "ok");
  const keys = api.calls.map((c) => c.headers.get("Idempotency-Key"));
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);

  for (const reply of [apiError(400, "invalid_idempotency_key"), apiError(409, "idempotency_conflict")]) {
    const refused = fakeAPI([reply, completed("ok")]);
    const error = await drive(client(refused).submit({ type: "text", text: "2 + 2?" })).catch((e: unknown) => e);
    assert.ok(error instanceof InvalidRequestError, String(reply.status));
    assert.equal(refused.calls.length, 1);
  }
});

test("other 409s stay a plain APIError", async () => {
  for (const code of ["task_not_completed", "report_window_expired"]) {
    const api = fakeAPI([apiError(409, code)]);
    const error = await drive(client(api).report(TASK_ID, "bad")).catch((e: unknown) => e);
    assert.ok(error instanceof APIError, code);
    assert.ok(!(error instanceof InvalidRequestError), code);
    assert.equal(api.calls.length, 1);
  }
});

test("Retry-After: 0 means no pause; above 120 s a single call is not repeated", async () => {
  const { api, reads } = afterTimeout([apiError(429, "ERROR_RATE_LIMIT", { "Retry-After": "0" }), completed("token")]);
  await drive(client(api).recaptchaV2(V2));
  assert.equal(gap(reads, 1), 0);

  const single = fakeAPI([apiError(429, "ERROR_RATE_LIMIT", { "Retry-After": "121" }), completed("token")]);
  const error = await drive(client(single).result(TASK_ID, { wait: 10 })).catch((e: unknown) => e);
  assert.ok(error instanceof RateLimitError);
  assert.equal(single.calls.length, 1);
});

test("less than 1 s left: DeadlineExceededError without another request", async () => {
  const api = fakeAPI((call) => {
    advance(call.path === "/api/solve" ? 29.5 : Number(call.query.get("wait")));
    return call.path === "/api/solve" ? solveTimeout : completed("token");
  });
  const error = await drive(client(api).recaptchaV2(V2, { deadline: 30 })).catch((e: unknown) => e);
  assert.ok(error instanceof DeadlineExceededError);
  assert.equal(api.calls.length, 1);
});
