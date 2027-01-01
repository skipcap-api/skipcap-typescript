// One test or more for every rule of the cross-language review (C1–C15) and
// of the TypeScript items (T1–T7).
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, test } from "node:test";
import { inspect } from "node:util";
import {
  APIError,
  ConnectionError,
  DeadlineExceededError,
  InvalidRequestError,
  QuotaExceededError,
  RateLimitError,
  ServerError,
  SkipCap,
  TaskFailedError,
} from "../src/index.js";
import {
  TASK_ID,
  advance,
  apiError,
  type Call,
  client,
  completed,
  drive,
  failed,
  fakeAPI,
  processing,
  type Reply,
  resetTime,
  solveTimeout,
  useFakeTime,
} from "./helpers.js";

const V2 = { siteKey: "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI", pageUrl: "https://example.com/" };
const LONG_KEY = "sk_live_0123456789abcdef";
const rate = (after?: string) => apiError(429, "ERROR_RATE_LIMIT", after === undefined ? undefined : { "Retry-After": after });
const failure = (promise: Promise<unknown>) => drive(promise).then(() => assert.fail("expected an error"), (e: unknown) => e);
const since = (start: number) => Date.now() - start;

// POST /api/solve answers 504; GET /api/result answers from `reply`.
function afterTimeout(reply: (call: Call, n: number) => Reply | Error) {
  let n = 0;
  return fakeAPI((call) => (call.path === "/api/solve" ? solveTimeout : reply(call, n++)));
}

beforeEach(useFakeTime);
afterEach(resetTime);

test("C1: polling waits as long as the last answer asked, or ends at once", async () => {
  const api = fakeAPI([rate("30"), rate("30"), rate("30"), completed("token")]);
  const start = Date.now();
  assert.equal((await drive(client(api).wait(TASK_ID, { interval: 5 }))).answer, "token");
  assert.deepEqual(api.calls.map((c) => c.at - start), [0, 30_000, 60_000, 90_000]);

  const late = fakeAPI([rate("30")]);
  const begin = Date.now();
  const error = await failure(client(late).wait(TASK_ID, { interval: 5, deadline: 70 }));
  assert.ok(error instanceof DeadlineExceededError);
  assert.ok(error.cause instanceof RateLimitError);
  assert.equal(since(begin), 60_000);
});

test("C2: a new task whose pause does not fit: DeadlineExceededError of the failed task", async () => {
  const api = fakeAPI(() => {
    advance(6);
    return failed("ERROR_CAPTCHA_UNSOLVABLE");
  });
  const error = await failure(client(api).recaptchaV2(V2, { deadline: 15 }));
  assert.ok(error instanceof DeadlineExceededError);
  assert.equal(error.taskId, TASK_ID);
  assert.ok(error.cause instanceof TaskFailedError);
  assert.equal(api.calls.length, 1);
});

test("C3: the error class needs the status and the code", async () => {
  const cases: [Reply, new (...args: never[]) => APIError, boolean][] = [
    [apiError(429, "something_new"), APIError, false],
    [{ status: 429, text: "<html>Too many requests</html>" }, APIError, false],
    [apiError(429, "ERROR_RATE_LIMIT"), RateLimitError, true],
    [apiError(429, "quota_exceeded"), QuotaExceededError, true],
    [apiError(500, "quota_exceeded"), ServerError, true],
    [apiError(503, "invalid_api_key"), ServerError, true],
    [apiError(409, "idempotency_conflict"), InvalidRequestError, true],
    [apiError(409, "task_not_completed"), APIError, false],
  ];
  for (const [reply, kind, exact] of cases) {
    const error = await failure(client(fakeAPI([reply])).report(TASK_ID, "good"));
    assert.ok(error instanceof kind, `${reply.status} ${JSON.stringify(reply.json ?? reply.text)}`);
    if (!exact) {
      assert.ok(!(error instanceof RateLimitError) && !(error instanceof InvalidRequestError));
    }
  }
});

test("C4: idempotency_unavailable is repeated only with an Idempotency-Key", async () => {
  const keyed = fakeAPI([apiError(503, "idempotency_unavailable"), processing]);
  await drive(client(keyed).submit({ type: "text", text: "2 + 2?" }));
  assert.equal(keyed.calls.length, 2);
  const plain = fakeAPI([apiError(503, "idempotency_unavailable"), processing]);
  await failure(client(plain, { idempotency: false }).submit({ type: "text", text: "2 + 2?" }));
  assert.equal(plain.calls.length, 1);
});

test("C5 and T1: each request of the long wait, repeats included, gets a fresh wait", async () => {
  const waits: string[] = [];
  const api = afterTimeout((call, n) => {
    waits.push(call.query.get("wait") ?? "");
    if (n === 0) {
      advance(30);
      return apiError(500, "internal_error");
    }
    return completed("token");
  });
  await drive(client(api, { waitTimeout: 20 }).recaptchaV2(V2, { deadline: 40 }));
  // 15 = the request timeout 20 − 5; then 9 s were left.
  assert.deepEqual(waits, ["15", "9"]);
});

test("C6: 429 without a code goes on in the long wait and in polling", async () => {
  const page: Reply = { status: 429, text: "<html>Too many requests</html>" };
  const wait = afterTimeout((_, n) => (n < 3 ? page : completed("token")));
  assert.equal((await drive(client(wait).recaptchaV2(V2))).answer, "token");
  const poll = fakeAPI([page, page, page, page, completed("token")]);
  assert.equal((await drive(client(poll).wait(TASK_ID, { interval: 5 }))).answer, "token");
});

test("C7: a waiting request timeout below 10 s is refused before any request", async () => {
  const api = fakeAPI([completed("ok")]);
  assert.throws(() => client(api, { waitTimeout: 9 }), RangeError);
  const skipcap = client(api);
  await assert.rejects(skipcap.recaptchaV2(V2, { timeout: 5 }), RangeError);
  await assert.rejects(skipcap.result(TASK_ID, { wait: 10, timeout: 5 }), RangeError);
  await assert.rejects(skipcap.wait(TASK_ID, { timeout: 5 }), RangeError);
  assert.equal(api.calls.length, 0);
  await skipcap.result(TASK_ID, { timeout: 5 });
  assert.equal(api.calls.length, 1);
});

test("C8: Retry-After below 0 is 0, not a number is absent", async () => {
  for (const [header, pause] of [["-3", 0], ["soon", 15_000], ["Wed, 21 Oct 2026 07:28:00 GMT", 15_000]] as const) {
    const api = fakeAPI([rate(header), processing]);
    await drive(client(api).result(TASK_ID));
    assert.equal((api.calls[1]?.at ?? 0) - (api.calls[0]?.at ?? 0), pause, header);
  }
});

test("C9: secrets, answers and raw bodies stay out of errors and logs", async () => {
  const proxy = { type: "http", host: "203.0.113.7", port: 8080, login: "proxyuser", password: "proxypass123" } as const;
  const url = "http://proxyuser:proxypass123@203.0.113.7:8080";
  const echo = fakeAPI([
    { status: 422, json: { error: { code: "invalid_proxy", message: `bad ${url} for ${LONG_KEY}` }, echo: proxy } },
  ]);
  const skipcap = client(echo, { apiKey: LONG_KEY });
  const error = await failure(skipcap.turnstile({ siteKey: "0x4AAA", pageUrl: "https://example.com/", taskProxy: proxy }));
  assert.ok(error instanceof InvalidRequestError);
  const stored = `${error.message} ${JSON.stringify(error.body)}`;
  assert.ok(!stored.includes(LONG_KEY) && !stored.includes("proxypass123") && !stored.includes("proxyuser"), stored);
  assert.ok(!inspect(error, { depth: 5 }).includes("proxypass123"));

  // Eight code points are hidden even as 4 UTF-16 pairs; seven are not.
  const wide = { type: "http", host: "203.0.113.7", port: 8080, login: "😀😀😀", password: "😀😀😀😀" } as const;
  const wideEcho = fakeAPI([{ status: 422, json: { error: { code: "invalid_proxy", message: "пароль12 😀😀😀😀 x" } } }]);
  const wideError = await failure(
    client(wideEcho).turnstile({ siteKey: "0x4AAA", pageUrl: "https://example.com/", taskProxy: wide }),
  );
  assert.ok(wideError instanceof InvalidRequestError);
  assert.ok(wideError.message.includes("😀😀😀😀"), "4 code points stay");
  const cyrillic = { type: "http", host: "203.0.113.7", port: 8080, login: "логин", password: "пароль12" } as const;
  const cyrillicEcho = fakeAPI([{ status: 422, json: { error: { code: "invalid_proxy", message: "bad пароль12" } } }]);
  const cyrillicError = await failure(
    client(cyrillicEcho).turnstile({ siteKey: "0x4AAA", pageUrl: "https://example.com/", taskProxy: cyrillic }),
  );
  assert.ok(cyrillicError instanceof InvalidRequestError);
  assert.ok(!cyrillicError.message.includes("пароль12"), cyrillicError.message);

  const unreachable = fakeAPI([
    { json: { task_id: TASK_ID, status: "failed", error: { code: "proxy_unreachable", message: `ERROR_BAD_PROXY ${url}` } } },
  ]);
  const failedTask = await failure(client(unreachable).recaptchaV2({ ...V2, taskProxy: proxy }));
  assert.ok(failedTask instanceof TaskFailedError);
  const shown = `${String(failedTask)} ${failedTask.message} ${inspect(failedTask, { depth: 5 })}`;
  assert.ok(!shown.includes("proxypass123") && !shown.includes("proxyuser"), shown);

  // solver_error maps error.message into TaskFailedError.code; secrets reflected there must be redacted.
  const solverFailed = fakeAPI([
    {
      json: {
        task_id: TASK_ID,
        status: "failed",
        error: { code: "solver_error", message: `ERROR_BAD_PROXY ${url} ${LONG_KEY}` },
        billing: { charged: false, reason: `reflected ${LONG_KEY}` },
      },
    },
  ]);
  const solverErr = await failure(
    client(solverFailed, { apiKey: LONG_KEY }).recaptchaV2({ ...V2, taskProxy: proxy }),
  );
  assert.ok(solverErr instanceof TaskFailedError);
  const solverShown = `${solverErr.code} ${solverErr.message} ${JSON.stringify(solverErr.billing)} ${inspect(solverErr, { depth: 5 })}`;
  assert.ok(!solverShown.includes("proxypass123") && !solverShown.includes("proxyuser") && !solverShown.includes(LONG_KEY), solverShown);
  assert.ok(solverErr.code.includes("[redacted]"));

  // Reflected secrets in HTTP error.code, X-Request-ID, short URL userinfo, and Bearer header are redacted.
  const shortProxy = { type: "http", host: "203.0.113.7", port: 8080, login: "usr", password: "pw" } as const;
  const reflectedCode = fakeAPI([
    {
      status: 422,
      headers: { "X-Request-ID": `req_${LONG_KEY}` },
      json: {
        error: {
          code: `bad_${LONG_KEY}`,
          message: "failed via http://usr:pw@203.0.113.7:8080 with Authorization: Bearer shortkey",
        },
      },
    },
  ]);
  const codeErr = await failure(
    client(reflectedCode, { apiKey: LONG_KEY }).turnstile({
      siteKey: "0x4AAA",
      pageUrl: "https://example.com/",
      taskProxy: shortProxy,
    }),
  );
  assert.ok(codeErr instanceof InvalidRequestError);
  const codeShown = `${codeErr.code} ${codeErr.message} ${codeErr.requestId} ${inspect(codeErr, { depth: 5 })}`;
  assert.ok(!codeShown.includes(LONG_KEY) && !codeShown.includes("usr:pw") && !codeShown.includes("shortkey"), codeShown);
  assert.ok(codeErr.message.includes("http://[redacted]@203.0.113.7:8080"), codeErr.message);
  assert.ok(codeErr.message.includes("Bearer [redacted]"), codeErr.message);

  assert.ok(stored.includes("[redacted]"));
  assert.ok(!inspect(error, { depth: 5 }).includes("echo"), "body is not logged");

  const odd = fakeAPI([{ json: { task_id: TASK_ID, status: "done", answer: "SECRET_TOKEN" } }]);
  const unexpected = await failure(client(odd).recaptchaV2(V2));
  assert.ok(unexpected instanceof APIError);
  assert.ok(!JSON.stringify(unexpected.body).includes("SECRET_TOKEN"));

  const refused = new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED", headers: { Authorization: `Bearer ${LONG_KEY}` } }) });
  const down = await failure(client(fakeAPI(() => refused), { apiKey: LONG_KEY }).result(TASK_ID));
  assert.ok(down instanceof ConnectionError);
  assert.equal(down.cause, undefined);
  assert.match(down.message, /ECONNREFUSED/);

  const solution = await client(fakeAPI([completed("SECRET_TOKEN", { cookie: "c" })])).text({ text: "2 + 2?" });
  assert.equal(solution.answer, "SECRET_TOKEN");
  const logged = inspect(solution);
  assert.ok(!logged.includes("SECRET_TOKEN") && !logged.includes("cookie"), logged);
  assert.ok(!inspect(skipcap, { depth: 5, showHidden: true }).includes(LONG_KEY));
});

test("C10: the deadline and the signal also bound reading the image file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skipcap-"));
  const imagePath = join(dir, "captcha.png");
  await writeFile(imagePath, "PNG bytes");
  const api = fakeAPI([completed("ok")]);
  const controller = new AbortController();
  controller.abort(new Error("stop"));
  await assert.rejects(client(api).image({ imagePath }, { signal: controller.signal }), /stop/);
  const late = await failure(client(api).image({ imagePath }, { deadline: 0 }));
  assert.ok(late instanceof DeadlineExceededError);
  assert.equal(api.calls.length, 0);
});

test("C11: unexpected answers say so; a message without a code is kept", async () => {
  const odd = await failure(client(fakeAPI([{ json: { status: "done" } }])).result(TASK_ID));
  assert.ok(odd instanceof APIError);
  assert.match(odd.message, /unexpected response/);
  const plain = await failure(client(fakeAPI([{ status: 400, json: { error: { message: "Something is off" } } }])).result(TASK_ID));
  assert.ok(plain instanceof APIError);
  assert.equal(plain.code, undefined);
  assert.match(plain.message, /Something is off/);
});

test("C12: an answer at the deadline is returned; a failure after it ends the call", async () => {
  const ready = afterTimeout(() => {
    advance(400);
    return completed("token");
  });
  assert.equal((await drive(client(ready).recaptchaV2(V2))).answer, "token");

  const late = fakeAPI(() => {
    advance(400);
    return apiError(500, "internal_error");
  });
  const error = await failure(client(late).recaptchaV2(V2));
  assert.ok(error instanceof DeadlineExceededError);
  assert.ok(error.cause instanceof ServerError);
  assert.equal(late.calls.length, 1);
});

test("C13: the built-in fetch does not follow redirects", { timeout: 10_000 }, async () => {
  resetTime();
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    if (req.url?.startsWith("/api/result")) {
      res.writeHead(302, { Location: "/elsewhere" }).end();
    } else {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ task_id: TASK_ID, status: "completed", answer: "x" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const skipcap = new SkipCap({ apiKey: "k", baseURL: `http://127.0.0.1:${port}` });
    const error = await skipcap.result(TASK_ID).catch((e: unknown) => e);
    assert.ok(error instanceof APIError);
    assert.equal(error.status, 302);
    assert.deepEqual(paths.filter((p) => p === "/elsewhere"), []);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("C14: durations must be finite and not negative", async () => {
  const api = fakeAPI([completed("ok")]);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.throws(() => client(api, { timeout: bad }), RangeError);
    assert.throws(() => client(api, { deadlines: { image: bad } }), RangeError);
    assert.throws(() => client(api, { deadlines: { poll: bad } }), RangeError);
    const skipcap = client(api);
    await assert.rejects(skipcap.recaptchaV2(V2, { deadline: bad }), RangeError);
    await assert.rejects(skipcap.wait(TASK_ID, { interval: bad }), RangeError);
    await assert.rejects(skipcap.wait(TASK_ID, { deadline: bad }), RangeError);
    await assert.rejects(skipcap.submit({ type: "text", text: "x" }, { timeout: bad }), RangeError);
    await assert.rejects(skipcap.report(TASK_ID, "good", { timeout: bad }), RangeError);
  }
  assert.equal(api.calls.length, 0);
});

test("C15: a processing answer without task_id counts for the asked task", async () => {
  const api = fakeAPI([{ json: { status: "processing" } }, completed("token")]);
  assert.equal(await client(api).result(TASK_ID), null);
  assert.equal((await drive(client(api).wait(TASK_ID))).answer, "token");
  const bare = await failure(client(fakeAPI([{ json: { status: "processing" } }])).recaptchaV2(V2));
  assert.ok(bare instanceof APIError);
});

test("T2: attempts on the client; the call overrides it", async () => {
  const once = fakeAPI([failed("ERROR_CAPTCHA_UNSOLVABLE"), completed("ok")]);
  await failure(client(once, { attempts: 1 }).recaptchaV2(V2));
  assert.equal(once.calls.length, 1);
  const twice = fakeAPI([failed("ERROR_CAPTCHA_UNSOLVABLE"), completed("ok")]);
  await drive(client(twice, { attempts: 1 }).recaptchaV2(V2, { attempts: 2 }));
  assert.equal(twice.calls.length, 2);
  assert.throws(() => client(once, { attempts: 0 }), RangeError);
});

test("T3: the browser guard catches workers, not Node", () => {
  const scope = globalThis as { self?: unknown; WorkerGlobalScope?: unknown };
  scope.self = globalThis;
  try {
    assert.ok(new SkipCap({ apiKey: "k" }), "self with Node is still Node");
    scope.WorkerGlobalScope = function WorkerGlobalScope() {};
    assert.throws(() => new SkipCap({ apiKey: "k" }), /dangerouslyAllowBrowser/);
    assert.ok(new SkipCap({ apiKey: "k", dangerouslyAllowBrowser: true }));
  } finally {
    delete scope.self;
    delete scope.WorkerGlobalScope;
  }
});

test("T4: solver_error with an empty message keeps the code solver_error", async () => {
  const error = await failure(client(fakeAPI([failed("")])).text({ text: "2 + 2?" }));
  assert.ok(error instanceof TaskFailedError);
  assert.equal(error.code, "solver_error");
});

test("T5: polling keeps the cause of a deadline reached inside a request", async () => {
  const api = fakeAPI(() => {
    advance(400);
    return apiError(500, "internal_error");
  });
  const error = await failure(client(api).wait(TASK_ID, { interval: 5 }));
  assert.ok(error instanceof DeadlineExceededError);
  assert.ok(error.cause instanceof ServerError);
});

test("T7: report accepts the 200 answer of the contract", async () => {
  const api = fakeAPI([{ json: { task_id: TASK_ID, result: "good", status: "recorded" } }]);
  await client(api).report(TASK_ID, "good");
  assert.equal(api.calls.length, 1);
});
