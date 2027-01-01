import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  APIError,
  DeadlineExceededError,
  NotFoundError,
  ServerError,
  SkipCap,
  SkipCapError,
  TaskFailedError,
} from "../src/index.js";
import {
  type Reply,
  TASK_ID,
  advance,
  apiError,
  client,
  completed,
  drive,
  failed,
  fakeAPI,
  processing,
  resetTime,
  solveTimeout,
  useFakeTime,
} from "./helpers.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const V2 = { siteKey: "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI", pageUrl: "https://example.com/login" };

beforeEach(useFakeTime);
afterEach(resetTime);

test("200 completed gives a Solution in one request", async () => {
  const api = fakeAPI([completed("W68hP", { solve_time_ms: 210, extra: 1 })]);
  const bytes = new TextEncoder().encode("PNG bytes");
  const solution = await client(api).image({ image: bytes, caseSensitive: true, numeric: 4 });

  assert.deepEqual(solution, {
    taskId: TASK_ID,
    answer: "W68hP",
    solveTimeMs: 210,
    userAgent: undefined,
    respKey: undefined,
    requestId: "req_sample",
    metadata: { solve_time_ms: 210, extra: 1 },
    billing: { charged: true },
  });
  assert.equal(api.calls.length, 1);
  const [call] = api.calls;
  assert.equal(call?.method, "POST");
  assert.equal(call?.path, "/api/solve");
  assert.deepEqual(call?.body, {
    type: "image",
    image: Buffer.from("PNG bytes").toString("base64"),
    options: { case_sensitive: true, numeric: 4 },
  });
  assert.match(call?.headers.get("Idempotency-Key") ?? "", UUID);
  assert.equal(call?.headers.get("User-Agent"), "skipcap-typescript/0.4.0");
  assert.equal(call?.headers.get("X-Request-ID"), null);
});

test("200 failed throws TaskFailedError with the reason from error.message", async () => {
  const api = fakeAPI([failed("ERROR_BAD_PROXY")]);
  const error = await client(api).text({ text: "What is 5 + 3?" }).catch((e: unknown) => e);
  assert.ok(error instanceof TaskFailedError);
  assert.equal(error.code, "ERROR_BAD_PROXY");
  assert.equal(error.taskId, TASK_ID);
  assert.equal(api.calls.length, 1);
});

test("proxy_unreachable ends the call at once, with no new task", async () => {
  const api = fakeAPI([failed("ERROR_BAD_PROXY", "proxy_unreachable"), completed("token")]);
  const taskProxy = { type: "socks5", host: "203.0.113.7", port: 1080 } as const;
  const error = await client(api).recaptchaV2({ ...V2, taskProxy }).catch((e: unknown) => e);
  assert.ok(error instanceof TaskFailedError);
  assert.equal(error.code, "proxy_unreachable");
  assert.equal(api.calls.length, 1);
  assert.deepEqual(api.calls[0]?.body, {
    type: "recaptcha_v2",
    site_key: V2.siteKey,
    page_url: V2.pageUrl,
    options: { proxy: { type: "socks5", host: "203.0.113.7", port: 1080 } },
  });
});

test("a task proxy with a wrong type, port or half a login fails before any request", async () => {
  const api = fakeAPI([completed("token")]);
  const host = "203.0.113.7";
  const wrong: unknown[] = [
    { type: "ftp", host, port: 21 },
    { type: "http", host, port: 0 },
    { type: "http", host, port: 65536 },
    { type: "http", host, port: 80.5 },
    { type: "http", host, port: 80, login: "user" },
    { type: "http", host, port: 80, password: "secret-pass" },
    { type: "http", host, port: 80, login: "user", password: "" },
    { type: "http", host, port: 80, login: "", password: "secret-pass" },
    "http://user:secret-pass@203.0.113.7:8080",
  ];
  for (const taskProxy of wrong) {
    const error = await client(api)
      .turnstile({ siteKey: "0x4AAA", pageUrl: "https://example.com/", taskProxy } as never)
      .catch((e: unknown) => e);
    assert.ok(error instanceof RangeError || error instanceof TypeError, JSON.stringify(taskProxy));
    assert.ok(!String(error).includes("secret-pass"));
  }
  assert.equal(api.calls.length, 0);
});

test("an empty login and password are not sent", async () => {
  const api = fakeAPI([completed("token")]);
  const taskProxy = { type: "http", host: "203.0.113.7", port: 8080, login: "", password: "" } as const;
  await client(api).turnstile({ siteKey: "0x4AAA", pageUrl: "https://example.com/", taskProxy });
  assert.deepEqual(api.calls[0]?.body, {
    type: "turnstile",
    site_key: "0x4AAA",
    page_url: "https://example.com/",
    options: { proxy: { type: "http", host: "203.0.113.7", port: 8080 } },
  });
});

test("a failed task with another error.code keeps that code", async () => {
  const api = fakeAPI([failed("anything", "some_new_code")]);
  const error = await client(api).text({ text: "2 + 2?" }).catch((e: unknown) => e);
  assert.ok(error instanceof TaskFailedError);
  assert.equal(error.code, "some_new_code");
});

test("504 then result?wait: the same task, no second task", async () => {
  const api = fakeAPI((call) => (call.path === "/api/solve" ? solveTimeout : completed("03AFcWeA")));
  const solution = await client(api).recaptchaV2(V2);

  assert.equal(solution.answer, "03AFcWeA");
  assert.deepEqual(
    api.calls.map((c) => c.path),
    ["/api/solve", "/api/result"],
  );
  const result = api.calls[1];
  assert.equal(result?.query.get("task_id"), TASK_ID);
  assert.equal(result?.query.get("wait"), "60");
  assert.equal(result?.headers.get("Idempotency-Key"), null);
});

test("504 then processing: waits on the API again until completed", async () => {
  let results = 0;
  const api = fakeAPI((call) => {
    if (call.path === "/api/solve") return solveTimeout;
    results += 1;
    advance(60);
    return results < 3 ? processing : completed("token");
  });
  const solution = await client(api).turnstile({ siteKey: "0x4AAA", pageUrl: "https://example.com/" });
  assert.equal(solution.answer, "token");
  assert.equal(api.calls.filter((c) => c.path === "/api/solve").length, 1);
  assert.equal(api.calls.filter((c) => c.path === "/api/submit").length, 0);
  assert.equal(results, 3);
});

test("504 for an image gives TaskFailedError(solve_timeout)", async () => {
  const api = fakeAPI((call) => (call.path === "/api/solve" ? solveTimeout : failed("solve_timeout")));
  const error = await client(api).image({ imageBase64: "iVBORw0K" }).catch((e: unknown) => e);
  assert.ok(error instanceof TaskFailedError);
  assert.equal(error.code, "solve_timeout");
  assert.equal(api.calls.filter((c) => c.path === "/api/solve").length, 1);
});

test("deadline gives DeadlineExceededError with the task ID", async () => {
  const waits: string[] = [];
  const api = fakeAPI((call) => {
    if (call.path === "/api/solve") {
      advance(60);
      return solveTimeout;
    }
    const wait = call.query.get("wait") ?? "0";
    waits.push(wait);
    advance(Number(wait));
    return processing;
  });
  const error = await client(api)
    .recaptchaV3({ ...V2, action: "login" }, { deadline: 200 })
    .catch((e: unknown) => e);
  assert.ok(error instanceof DeadlineExceededError);
  assert.equal(error.taskId, TASK_ID);
  assert.deepEqual(waits, ["60", "60", "20"]);
});

test("a task failed for a reason a new task may help is sent once more", async () => {
  const api = fakeAPI([failed("ERROR_CAPTCHA_UNSOLVABLE"), completed("ok")]);
  const solution = await drive(client(api).recaptchaV2(V2));
  assert.equal(solution.answer, "ok");
  assert.equal(api.calls.length, 2);
  const [first, second] = api.calls;
  assert.equal((second?.at ?? 0) - (first?.at ?? 0), 10_000);
  assert.notEqual(first?.headers.get("Idempotency-Key"), second?.headers.get("Idempotency-Key"));
});

test("no new task with attempts: 1, an own key, or a challenge page", async () => {
  const runs: [string, (c: SkipCap) => Promise<unknown>][] = [
    ["attempts", (c) => c.recaptchaV2(V2, { attempts: 1 })],
    ["own key", (c) => c.recaptchaV2(V2, { idempotencyKey: "my-key" })],
    ["challenge", (c) => c.turnstile({ siteKey: "0x4AAA", pageUrl: "https://example.com/", pageData: "8b6e" })],
  ];
  for (const [name, run] of runs) {
    const api = fakeAPI([failed("ERROR_CAPTCHA_UNSOLVABLE"), completed("ok")]);
    const error = await drive(run(client(api))).catch((e: unknown) => e);
    assert.ok(error instanceof TaskFailedError, name);
    assert.equal(api.calls.length, 1, name);
  }
});

test("opt-in polling: submit, then wait with interval 5", async () => {
  let results = 0;
  const api = fakeAPI((call) => {
    if (call.path === "/api/submit") return processing;
    results += 1;
    if (results === 2) return { status: 500, json: { error: { code: "unknown_status", message: "x" } } };
    return results < 4 ? processing : completed("token");
  });
  const skipcap = client(api);
  const taskId = await skipcap.submit({ type: "recaptcha_v2", ...V2 });
  assert.equal(taskId, TASK_ID);
  const solution = await drive(skipcap.wait(taskId, { interval: 5 }));

  assert.equal(solution.answer, "token");
  const reads = api.calls.filter((c) => c.path === "/api/result");
  assert.ok(reads.every((c) => !c.query.has("wait")));
  // The first request at once, then every 5 s.
  assert.equal(reads[0]?.at, api.calls[0]?.at);
  assert.equal((reads[1]?.at ?? 0) - (reads[0]?.at ?? 0), 5_000);
  assert.equal(api.calls.filter((c) => c.path === "/api/report").length, 0);
});

test("opt-in polling stops at its deadline", async () => {
  const api = fakeAPI([processing]);
  const error = await drive(client(api).wait(TASK_ID, { interval: 5, deadline: 20 })).catch(
    (e: unknown) => e,
  );
  assert.ok(error instanceof DeadlineExceededError);
  assert.deepEqual(
    api.calls.map((c) => c.at - (api.calls[0]?.at ?? 0)),
    [0, 5_000, 10_000, 15_000],
  );
});

test("wait without interval waits on the API", async () => {
  const api = fakeAPI([completed("token")]);
  const solution = await client(api).wait(TASK_ID);
  assert.equal(solution.answer, "token");
  assert.equal(api.calls[0]?.query.get("wait"), "60");
});

test("result: null while processing, wait is passed on", async () => {
  const api = fakeAPI([processing]);
  assert.equal(await client(api).result(TASK_ID, { wait: 10 }), null);
  assert.equal(api.calls[0]?.query.get("wait"), "10");
  await client(api).result(TASK_ID);
  assert.equal(api.calls[1]?.query.has("wait"), false);
});

test("report sends the verdict; solve never sends one", async () => {
  const api = fakeAPI((call) =>
    call.path === "/api/report"
      ? { json: { task_id: TASK_ID, result: "bad", status: "recorded" } }
      : failed("ERROR_CAPTCHA_UNSOLVABLE"),
  );
  const skipcap = client(api);
  await drive(skipcap.recaptchaV2(V2)).catch(() => {});
  assert.equal(api.calls.filter((c) => c.path === "/api/report").length, 0);

  await skipcap.report(TASK_ID, "bad");
  const report = api.calls.at(-1);
  assert.equal(report?.path, "/api/report");
  assert.deepEqual(report?.body, { task_id: TASK_ID, result: "bad" });
});

test("task fields reach the API under their wire names", async () => {
  const api = fakeAPI([completed("token", { user_agent: "Mozilla/5.0 Sample" })]);
  const solution = await client(api).turnstile({
    siteKey: "0x4AAA",
    pageUrl: "https://example.com/",
    action: "managed",
    data: "3f1c",
    pageData: "8b6e",
    userAgent: "Mozilla/5.0 Sample",
    taskProxy: { type: "http", host: "203.0.113.7", port: 8080, login: "user", password: "pass" },
  });
  assert.equal(solution.userAgent, "Mozilla/5.0 Sample");
  assert.deepEqual(api.calls[0]?.body, {
    type: "turnstile",
    site_key: "0x4AAA",
    page_url: "https://example.com/",
    options: {
      action: "managed",
      data: "3f1c",
      page_data: "8b6e",
      user_agent: "Mozilla/5.0 Sample",
      proxy: { type: "http", host: "203.0.113.7", port: 8080, login: "user", password: "pass" },
    },
  });

  await client(api).grid({ imageBase64: "R0lG", instructions: "Select all buses", rows: 4, cols: 4 });
  assert.deepEqual(api.calls[1]?.body, {
    type: "grid",
    image: "R0lG",
    options: { instructions: "Select all buses", rows: 4, cols: 4 },
  });
  await client(api).recaptchaV3({ ...V2, action: "login" });
  assert.deepEqual(api.calls[2]?.body, {
    type: "recaptcha_v3",
    site_key: V2.siteKey,
    page_url: V2.pageUrl,
    options: { action: "login" },
  });
});

test("imagePath reads the file; exactly one image source is required", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skipcap-"));
  const path = join(dir, "captcha.png");
  await writeFile(path, "PNG bytes");
  const api = fakeAPI([completed("W68hP")]);
  await client(api).image({ imagePath: path });
  assert.deepEqual(api.calls[0]?.body, {
    type: "image",
    image: Buffer.from("PNG bytes").toString("base64"),
  });

  // @ts-expect-error two sources at once
  const both = client(api).image({ imagePath: path, imageBase64: "AAAA" });
  await assert.rejects(both, TypeError);
});

test("the client needs a key and refuses the browser without the flag", () => {
  const saved = process.env.SKIPCAP_API_KEY;
  delete process.env.SKIPCAP_API_KEY;
  try {
    assert.throws(() => new SkipCap(), SkipCapError);
    process.env.SKIPCAP_API_KEY = "from-env";
    assert.ok(new SkipCap());
  } finally {
    if (saved === undefined) delete process.env.SKIPCAP_API_KEY;
    else process.env.SKIPCAP_API_KEY = saved;
  }

  const scope = globalThis as { document?: unknown };
  scope.document = {};
  try {
    assert.throws(() => new SkipCap({ apiKey: "k" }), /dangerouslyAllowBrowser/);
    assert.ok(new SkipCap({ apiKey: "k", dangerouslyAllowBrowser: true }));
  } finally {
    delete scope.document;
  }
});

test("baseURL keeps its path", async () => {
  const api = fakeAPI([processing]);
  await client(api, { baseURL: "https://gateway.example/skipcap/" }).result(TASK_ID);
  assert.equal(api.calls[0]?.path, "/skipcap/api/result");
});

test("invalid baseURL fails immediately with SkipCapError", () => {
  const api = fakeAPI([completed("ok")]);
  for (const bad of ["", "   ", "not-a-url", "ftp://example.com", "http://", "file:///etc/passwd"]) {
    assert.throws(() => new SkipCap({ apiKey: "k", baseURL: bad, fetch: api.fetch }), SkipCapError, JSON.stringify(bad));
  }
  const saved = process.env.SKIPCAP_BASE_URL;
  try {
    process.env.SKIPCAP_BASE_URL = "ftp://bad.example";
    assert.throws(() => new SkipCap({ apiKey: "k", fetch: api.fetch }), SkipCapError);
    process.env.SKIPCAP_BASE_URL = "";
    assert.ok(new SkipCap({ apiKey: "k", fetch: api.fetch }));
  } finally {
    if (saved === undefined) delete process.env.SKIPCAP_BASE_URL;
    else process.env.SKIPCAP_BASE_URL = saved;
  }
  assert.equal(api.calls.length, 0);
});

test("grid requires non-empty instructions before reading files or sending", async () => {
  const api = fakeAPI([completed("click:1")]);
  const skipcap = client(api);
  for (const instructions of [undefined, "", "   ", 123]) {
    const error = await skipcap
      .grid({ imagePath: "/nonexistent/grid.png", instructions } as never)
      .catch((e: unknown) => e);
    assert.ok(error instanceof TypeError, String(instructions));
  }
  assert.equal(api.calls.length, 0);
});

test("empty Turnstile pageData counts as widget and omits page_data", async () => {
  const api = fakeAPI([failed("ERROR_CAPTCHA_UNSOLVABLE"), completed("token")]);
  const solution = await drive(
    client(api).turnstile({ siteKey: "0x4AAA", pageUrl: "https://example.com/", pageData: "" }),
  );
  assert.equal(solution.answer, "token");
  assert.equal(api.calls.length, 2);
  assert.deepEqual(api.calls[0]?.body, {
    type: "turnstile",
    site_key: "0x4AAA",
    page_url: "https://example.com/",
  });
});

test("deadline above 32-bit timer limit works without TimeoutOverflowWarning", async () => {
  resetTime();
  const warnings: Error[] = [];
  const onWarning = (w: Error) => {
    warnings.push(w);
  };
  process.on("warning", onWarning);
  try {
    const api = fakeAPI(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return completed("ok");
    });
    const solution = await client(api).text(
      { text: "2 + 2?" },
      { deadline: 3_000_000, timeout: 3_000_000 },
    );
    assert.equal(solution.answer, "ok");
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("stop")), 15);
    await assert.rejects(
      client(fakeAPI([processing])).wait(TASK_ID, {
        interval: 2_500_000,
        deadline: 3_000_000,
        signal: controller.signal,
      }),
      /stop/,
    );
    assert.deepEqual(
      warnings.filter((w) => w.name === "TimeoutOverflowWarning"),
      [],
    );
  } finally {
    process.off("warning", onWarning);
  }
});

test("polling goes on through failures that outlast one request's repeats", async () => {
  const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("socket"), { code: "ECONNRESET" }) });
  const replies: (Reply | Error)[] = [reset(), reset(), reset(), { status: 502, text: "bad gateway" }, { status: 502, text: "bad gateway" }, { status: 502, text: "bad gateway" }, completed("token")];
  const api = fakeAPI(() => replies[Math.min(api.calls.length - 1, replies.length - 1)] ?? {});
  const solution = await drive(client(api).wait(TASK_ID, { interval: 5 }));
  assert.equal(solution.answer, "token");
  assert.equal(api.calls.length, 7);
});

test("polling: the last failure is the cause at the deadline; 404 ends it at once", async () => {
  const api = fakeAPI([apiError(500, "internal_error")]);
  const error = await drive(client(api).wait(TASK_ID, { interval: 5, deadline: 30 })).catch((e: unknown) => e);
  assert.ok(error instanceof DeadlineExceededError);
  assert.ok(error.cause instanceof ServerError);

  const gone = fakeAPI([apiError(404, "task_not_found"), completed("token")]);
  const missing = await drive(client(gone).wait(TASK_ID, { interval: 5 })).catch((e: unknown) => e);
  assert.ok(missing instanceof NotFoundError);
  assert.equal(gone.calls.length, 1);
});

test("three client deadlines: image, token and poll", async () => {
  const runs: [string, (c: SkipCap) => Promise<unknown>, number][] = [
    ["image", (c) => c.image({ imageBase64: "AAAA" }), 7],
    ["text", (c) => c.text({ text: "2 + 2?" }), 7],
    ["token", (c) => c.recaptchaV2(V2), 11],
    ["wait", (c) => c.wait(TASK_ID), 11],
    ["poll", (c) => c.wait(TASK_ID, { interval: 1 }), 13],
    ["per call", (c) => c.recaptchaV2(V2, { deadline: 3 }), 3],
  ];
  for (const [name, run, seconds] of runs) {
    let started = 0;
    const api = fakeAPI((call) => {
      started ||= call.at;
      if (call.path === "/api/solve") return solveTimeout;
      advance(Number(call.query.get("wait") ?? "0"));
      return processing;
    });
    const skipcap = client(api, { deadlines: { image: 7, token: 11, poll: 13 } });
    const error = await drive(run(skipcap)).catch((e: unknown) => e);
    assert.ok(error instanceof DeadlineExceededError, name);
    assert.ok(Date.now() - started <= seconds * 1000, name);
    assert.ok(Date.now() - started >= (seconds - 1) * 1000, name);
  }
});

test("a failed task without a string error.code is an unexpected answer", async () => {
  const api = fakeAPI([{ json: { task_id: TASK_ID, status: "failed", error: { message: "x" } } }]);
  const error = await client(api).text({ text: "2 + 2?" }).catch((e: unknown) => e);
  assert.ok(error instanceof APIError);
  assert.match(error.message, /unexpected response/);
});
