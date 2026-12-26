import assert from "node:assert/strict";
import { inspect } from "node:util";
import { afterEach, beforeEach, test } from "node:test";
import {
  APIError,
  AuthenticationError,
  ConnectionError,
  DeadlineExceededError,
  NotFoundError,
  QuotaExceededError,
  RateLimitError,
  ServerError,
  TaskFailedError,
  TimeoutError,
} from "../src/index.js";
import {
  API_KEY,
  TASK_ID,
  apiError,
  client,
  completed,
  drive,
  failed,
  fakeAPI,
  hang,
  processing,
  resetTime,
  useFakeTime,
} from "./helpers.js";

const V2 = { siteKey: "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI", pageUrl: "https://example.com/" };
const refused = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("socket"), { code: "ECONNRESET" }) });

beforeEach(useFakeTime);
afterEach(resetTime);

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return drive(promise).then(
    () => assert.fail("expected an error"),
    (error: unknown) => error,
  );
}

test("500 on solve without an idempotency key is not repeated", async () => {
  const api = fakeAPI([apiError(500, "internal_error"), completed("ok")]);
  const error = await failure(client(api, { idempotency: false }).recaptchaV2(V2));
  assert.ok(error instanceof ServerError);
  assert.equal(error.code, "internal_error");
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0]?.headers.get("Idempotency-Key"), null);
});

test("500 on solve with an idempotency key is repeated with the same key", async () => {
  const api = fakeAPI([apiError(500, "internal_error"), apiError(500, "unknown_status"), completed("ok")]);
  const solution = await drive(client(api).recaptchaV2(V2));
  assert.equal(solution.answer, "ok");
  const keys = new Set(api.calls.map((c) => c.headers.get("Idempotency-Key")));
  assert.equal(api.calls.length, 3);
  assert.equal(keys.size, 1);
});

test("an own idempotency key is sent unchanged in every repeat", async () => {
  const api = fakeAPI([apiError(500, "internal_error"), processing]);
  await drive(client(api).submit({ type: "text", text: "2 + 2?" }, { idempotencyKey: "order-42" }));
  assert.deepEqual(
    api.calls.map((c) => c.headers.get("Idempotency-Key")),
    ["order-42", "order-42"],
  );
});

test("429 ERROR_RATE_LIMIT as plain text and as JSON: pause 15 s, then again", async () => {
  const forms = [
    { status: 429, text: "ERROR_RATE_LIMIT" },
    { status: 429, json: { status: 0, request: "ERROR_RATE_LIMIT" } },
  ];
  for (const form of forms) {
    const api = fakeAPI([form, completed("ok")]);
    const solution = await drive(client(api, { idempotency: false }).image({ imageBase64: "AAAA" }));
    assert.equal(solution.answer, "ok");
    assert.equal((api.calls[1]?.at ?? 0) - (api.calls[0]?.at ?? 0), 15_000);
  }
  const api = fakeAPI([{ status: 429, text: "ERROR_RATE_LIMIT" }]);
  const error = await failure(client(api).image({ imageBase64: "AAAA" }));
  assert.ok(error instanceof RateLimitError);
  assert.equal(error.code, "ERROR_RATE_LIMIT");
  assert.equal(api.calls.length, 3);
});

test("Retry-After sets the pause; above 120 s there is no repeat", async () => {
  const api = fakeAPI([apiError(429, "ERROR_RATE_LIMIT", { "Retry-After": "3" }), processing]);
  await drive(client(api).result(TASK_ID));
  assert.equal((api.calls[1]?.at ?? 0) - (api.calls[0]?.at ?? 0), 3_000);

  const late = fakeAPI([apiError(429, "ERROR_RATE_LIMIT", { "Retry-After": "121" }), processing]);
  assert.ok((await failure(client(late).result(TASK_ID))) instanceof RateLimitError);
  assert.equal(late.calls.length, 1);
});

test("quota_exceeded is not repeated and is not a RateLimitError", async () => {
  const api = fakeAPI([apiError(429, "quota_exceeded"), completed("ok")]);
  const error = await failure(client(api).recaptchaV2(V2));
  assert.ok(error instanceof QuotaExceededError);
  assert.ok(!(error instanceof RateLimitError));
  assert.equal(api.calls.length, 1);
});

test("never repeated: not configured, 409, other 4xx", async () => {
  const cases = [
    apiError(503, "recaptcha_not_configured"),
    apiError(409, "task_not_completed"),
    apiError(422, "invalid_page_url"),
    apiError(401, "invalid_api_key"),
  ];
  for (const reply of cases) {
    const api = fakeAPI([reply, completed("ok")]);
    await failure(client(api).recaptchaV2(V2));
    assert.equal(api.calls.length, 1, String(reply.status));
  }
  const report = fakeAPI([apiError(409, "report_window_expired")]);
  await failure(client(report).report(TASK_ID, "good"));
  assert.equal(report.calls.length, 1);
});

test("503 before the task exists is repeated even without a key", async () => {
  const api = fakeAPI([apiError(503, "no_slot_available"), apiError(503, "quota_unavailable"), completed("ok")]);
  const solution = await drive(client(api, { idempotency: false }).recaptchaV2(V2));
  assert.equal(solution.answer, "ok");
  assert.equal(api.calls.length, 3);
});

test("result: at most 2 repeats, then the error", async () => {
  const api = fakeAPI([apiError(500, "internal_error")]);
  const error = await failure(client(api).result(TASK_ID));
  assert.ok(error instanceof ServerError);
  assert.equal(api.calls.length, 3);
});

test("5xx that is not JSON: ServerError with the raw text", async () => {
  const api = fakeAPI([{ status: 502, text: "<html>Bad gateway</html>" }]);
  const error = await failure(client(api).result(TASK_ID));
  assert.ok(error instanceof ServerError);
  assert.equal(error.code, undefined);
  assert.equal(error.body, "<html>Bad gateway</html>");
  assert.equal(api.calls.length, 3);

  const post = fakeAPI([{ status: 502, text: "<html>Bad gateway</html>" }]);
  await failure(client(post, { idempotency: false }).recaptchaV2(V2));
  assert.equal(post.calls.length, 1);
});

test("POST without a key: repeated after a refused connection only", async () => {
  const api = fakeAPI((call) => (api.calls.length === 1 ? refused() : completed("ok")));
  assert.equal((await drive(client(api, { idempotency: false }).recaptchaV2(V2))).answer, "ok");
  assert.equal(api.calls.length, 2);

  const broken = fakeAPI(() => reset());
  const error = await failure(client(broken, { idempotency: false }).recaptchaV2(V2));
  assert.ok(error instanceof ConnectionError);
  assert.equal(broken.calls.length, 1);

  const keyed = fakeAPI(() => reset());
  await failure(client(keyed).recaptchaV2(V2));
  assert.equal(keyed.calls.length, 3);
});

test("a request timeout gives TimeoutError; result is repeated", async () => {
  resetTime();
  const api = fakeAPI(hang);
  const error = await client(api, { timeout: 0.02 }).result(TASK_ID).catch((e: unknown) => e);
  assert.ok(error instanceof TimeoutError);
  assert.ok(error instanceof ConnectionError);
  assert.equal(api.calls.length, 3);

  const post = fakeAPI(hang);
  await client(post, { idempotency: false }).submit({ type: "text", text: "2 + 2?" }, { timeout: 0.02 }).catch(() => {});
  assert.equal(post.calls.length, 1);
});

test("an abort of the caller stops at once with its reason", async () => {
  resetTime();
  const api = fakeAPI(hang);
  const controller = new AbortController();
  const pending = client(api).recaptchaV2(V2, { signal: controller.signal });
  setTimeout(() => controller.abort(new Error("stop")), 10);
  await assert.rejects(pending, /stop/);
  assert.equal(api.calls.length, 1);
});

test("caller abort while reading 402 or 429 body stops with its reason", async () => {
  resetTime();
  for (const status of [402, 429]) {
    const controller = new AbortController();
    let calls = 0;
    const skipcap = client({
      calls: [],
      fetch: async () => {
        calls += 1;
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            setTimeout(() => {
              controller.abort(new Error("caller-aborted"));
              stream.error(new Error("aborted"));
            }, 5);
          },
        });
        return new Response(body, { status });
      },
    });
    await assert.rejects(
      skipcap.submit({ type: "text", text: "2 + 2?" }, { signal: controller.signal }),
      /caller-aborted/,
    );
    assert.equal(calls, 1);
  }
});

test("the deadline also stops a request in flight", async () => {
  resetTime();
  const api = fakeAPI(hang);
  const error = await client(api).recaptchaV2(V2, { deadline: 0.05 }).catch((e: unknown) => e);
  assert.ok(error instanceof DeadlineExceededError);
  assert.equal(error.taskId, undefined);
});

test("error texts never carry the API key", async () => {
  const errors: unknown[] = [];
  const replies = [apiError(401, "invalid_api_key"), apiError(404, "task_not_found"), failed("ERROR_CAPTCHA_UNSOLVABLE")];
  for (const reply of replies) {
    errors.push(await failure(client(fakeAPI([reply])).result(TASK_ID)));
  }
  errors.push(await failure(client(fakeAPI(() => reset())).result(TASK_ID)));
  errors.push(await failure(client(fakeAPI([processing])).wait(TASK_ID, { interval: 5, deadline: 5 })));
  resetTime();
  errors.push(await client(fakeAPI(hang), { timeout: 0.02 }).result(TASK_ID).catch((e: unknown) => e));

  const kinds = [AuthenticationError, NotFoundError, TaskFailedError, ConnectionError, DeadlineExceededError, TimeoutError];
  kinds.forEach((kind, i) => assert.ok(errors[i] instanceof kind, kind.name));
  for (const error of errors) {
    const texts = [String(error), inspect(error, { depth: 10, showHidden: true }), JSON.stringify(error)];
    if (error instanceof APIError) texts.push(JSON.stringify(error.body));
    for (const text of texts) assert.ok(!text.includes(API_KEY), text);
  }
  assert.ok(!inspect(client(fakeAPI([])), { depth: 10, showHidden: true }).includes(API_KEY));
});
