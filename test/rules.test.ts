import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { DeadlineExceededError, RateLimitError, ServerError, SkipCap } from "../src/index.js";
import {
  TASK_ID,
  apiError,
  client,
  completed,
  drive,
  fakeAPI,
  processing,
  type Reply,
  resetTime,
  solveTimeout,
  useFakeTime,
} from "./helpers.js";

const V2 = { siteKey: "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI", pageUrl: "https://example.com/" };

beforeEach(useFakeTime);
afterEach(resetTime);

test("codes are repeated only with their own status", async () => {
  const cases: [Reply, number][] = [
    [apiError(503, "no_slot_available"), 2],
    [apiError(500, "no_slot_available"), 1],
    [apiError(429, "quota_unavailable"), 1],
    // Without a key: the request may have created a task.
    [apiError(503, "idempotency_unavailable"), 1],
    [apiError(429, "ERROR_RATE_LIMIT"), 2],
    [apiError(503, "ERROR_RATE_LIMIT"), 1],
  ];
  for (const [reply, calls] of cases) {
    const api = fakeAPI([reply, completed("ok")]);
    await drive(client(api, { idempotency: false }).recaptchaV2(V2)).catch(() => {});
    assert.equal(api.calls.length, calls, `${reply.status} ${JSON.stringify(reply.json)}`);
  }
});

test("solve_timeout counts only with HTTP 504", async () => {
  const replies: Reply[] = [
    { status: 500, json: { task_id: TASK_ID, error: { code: "solve_timeout", message: "x" } } },
    { status: 504, json: { error: { code: "solve_timeout", message: "x" } } },
    { status: 504, text: "<html>Gateway timeout</html>" },
  ];
  for (const reply of replies) {
    const api = fakeAPI((call) => (call.path === "/api/solve" ? reply : completed("token")));
    const error = await drive(client(api, { idempotency: false }).recaptchaV2(V2)).catch((e: unknown) => e);
    assert.ok(error instanceof ServerError, String(reply.status));
    assert.equal(api.calls.filter((c) => c.path === "/api/result").length, 0);
  }
  const api = fakeAPI((call) => (call.path === "/api/solve" ? solveTimeout : completed("token")));
  assert.equal((await client(api).recaptchaV2(V2)).answer, "token");
});

test("a pause that does not fit in the deadline ends the call at once", async () => {
  const start = Date.now();
  const api = fakeAPI((call) =>
    call.path === "/api/solve" ? solveTimeout : apiError(429, "ERROR_RATE_LIMIT", { "Retry-After": "30" }),
  );
  const error = await drive(client(api).recaptchaV2(V2, { deadline: 20 })).catch((e: unknown) => e);
  assert.ok(error instanceof DeadlineExceededError);
  assert.equal(error.taskId, TASK_ID);
  assert.ok(error.cause instanceof RateLimitError);
  assert.equal(Date.now(), start);

  const post = fakeAPI([{ status: 429, text: "ERROR_RATE_LIMIT" }]);
  const early = await drive(client(post).recaptchaV2(V2, { deadline: 10 })).catch((e: unknown) => e);
  assert.ok(early instanceof DeadlineExceededError);
  assert.equal(early.taskId, undefined);
  assert.equal(Date.now(), start);

  const poll = fakeAPI([processing]);
  const polled = await drive(client(poll).wait(TASK_ID, { interval: 5, deadline: 7 })).catch((e: unknown) => e);
  assert.ok(polled instanceof DeadlineExceededError);
  assert.equal(poll.calls.length, 2);
  assert.equal(Date.now(), start + 5_000);
});

test("invalid arguments fail before any request", async () => {
  const api = fakeAPI([completed("ok")]);
  const skipcap = client(api);
  const calls: (() => Promise<unknown>)[] = [
    () => skipcap.result(TASK_ID, { wait: -1 }),
    () => skipcap.result(TASK_ID, { wait: 61 }),
    () => skipcap.result(TASK_ID, { wait: 2.5 }),
    () => skipcap.recaptchaV2(V2, { attempts: 0 }),
    () => skipcap.recaptchaV2(V2, { attempts: 0, idempotencyKey: "own" }),
    () => skipcap.wait(TASK_ID, { interval: 0 }),
  ];
  for (const call of calls) await assert.rejects(call(), RangeError);
  // @ts-expect-error two image sources
  await assert.rejects(skipcap.image({ image: new Uint8Array([1]), imageBase64: "AQ==" }), TypeError);
  assert.equal(api.calls.length, 0);

  const saved = process.env.SKIPCAP_API_KEY;
  delete process.env.SKIPCAP_API_KEY;
  try {
    assert.throws(() => new SkipCap({ fetch: api.fetch }), /No API key/);
  } finally {
    if (saved !== undefined) process.env.SKIPCAP_API_KEY = saved;
  }
});
