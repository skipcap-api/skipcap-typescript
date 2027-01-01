import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { inspect } from "node:util";
import {
  type AkamaiWebTask,
  DeadlineExceededError,
  InvalidRequestError,
  NotFoundError,
  ServerError,
  TaskFailedError,
} from "../src/index.js";
import {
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

const LONG_KEY = "sk_live_0123456789abcdef";

beforeEach(useFakeTime);
afterEach(resetTime);

test("akamaiWeb encodes sensor_v3, empty strings, zeros, false and xhr_overrides", async () => {
  const api = fakeAPI([
    completed('{"payload":"v1_ok"}', { solve_time_ms: 410 }),
  ]);
  const skipcap = client(api);

  const sol = await skipcap.akamaiWeb({
    pageUrl: " https://example.com/checkout ",
    userAgent: " Mozilla/5.0 Chrome/136.0 ",
    acceptLanguage: " en-US,en;q=0.9 ",
    cookies: { ak_bmsc: "secret-ak-bmsc", " ": "ignored" },
    material: {
      family: " sensor_v3 ",
      profile: " mac154 ",
      scriptUrl: " https://example.com/sensor.js ",
      clientIp: " 203.0.113.10 ",
      abck: "",
      bmsz: "secret-bmsz",
      script: "window._secret=1;",
      scriptHash: ` ${"a".repeat(64)} `,
      scriptUnits: [
        { src: " https://example.com/sensor.js ", code: "window._unit=1;" },
        { src: "   ", code: "window._inline=1;" },
      ],
      xhrOverrides: [
        { urlContains: " /aux/config ", status: 200, body: "" },
        { urlContains: "/aux/token", status: 201, body: "secret-body", contentType: " text/plain " },
      ],
      timerTicks: 0,
      mouseRounds: 0,
      emitJudgeProbe: false,
    },
  });
  assert.equal(sol.answer, '{"payload":"v1_ok"}');
  assert.equal(sol.solveTimeMs, 410);
  assert.deepEqual(api.calls[0]?.body, {
    type: "akamai_web",
    page_url: "https://example.com/checkout",
    user_agent: "Mozilla/5.0 Chrome/136.0",
    accept_language: "en-US,en;q=0.9",
    cookies: { ak_bmsc: "secret-ak-bmsc" },
    material: {
      family: "sensor_v3",
      profile: "mac154",
      script_url: "https://example.com/sensor.js",
      client_ip: "203.0.113.10",
      abck: "",
      bmsz: "secret-bmsz",
      script: "window._secret=1;",
      script_hash: "a".repeat(64),
      script_units: [
        { src: "https://example.com/sensor.js", code: "window._unit=1;" },
        { src: "", code: "window._inline=1;" },
      ],
      xhr_overrides: [
        { url_contains: "/aux/config", status: 200, body: "" },
        { url_contains: "/aux/token", status: 201, body: "secret-body", content_type: "text/plain" },
      ],
      timer_ticks: 0,
      mouse_rounds: 0,
      emit_judge_probe: false,
    },
  });
});

test("akamaiWeb validates arguments before sending requests", async () => {
  const api = fakeAPI([completed("ok")]);
  const skipcap = client(api);
  const bad: unknown[] = [
    { pageUrl: "https://example.com/", material: { family: "" } },
    { pageUrl: "  ", material: { family: "sensor_v3" } },
    { pageUrl: "https://example.com/", material: { family: "sensor_v3", timerTicks: -1 } },
    { pageUrl: "https://example.com/", material: { family: "sensor_v3", scriptUnits: [{ src: "", code: "  " }] } },
    {
      pageUrl: "https://example.com/",
      material: { family: "sensor_v3", xhrOverrides: [{ urlContains: "/x", status: 99, body: "" }] },
    },
    { material: { family: "sec_cpt", secCptCookie: "seed~1" } },
  ];
  for (const params of bad) {
    const err = await skipcap.akamaiWeb(params as never).catch((e: unknown) => e);
    assert.ok(err instanceof TypeError || err instanceof RangeError, JSON.stringify(params));
  }
  await assert.rejects(
    skipcap.submit({ type: "akamai_web", material: { family: "sensor_v3" } } as AkamaiWebTask),
    TypeError,
  );
  assert.equal(api.calls.length, 0);
});

test("akamaiWeb uses token deadline, resend rules, and exposes AkamaiFailure", async () => {
  let started = 0;
  const deadlineAPI = fakeAPI((call) => {
    started ||= call.at;
    if (call.path === "/api/solve") return solveTimeout;
    advance(Number(call.query.get("wait") ?? "0"));
    return processing;
  });
  const deadlineErr = await drive(
    client(deadlineAPI, { deadlines: { image: 7, token: 13, poll: 11 } }).akamaiWeb({
      pageUrl: "https://example.com/",
      material: { family: "sensor_v3" },
    }),
  ).catch((e: unknown) => e);
  assert.ok(deadlineErr instanceof DeadlineExceededError);
  assert.equal(deadlineErr.taskId, TASK_ID);
  assert.ok(Date.now() - started <= 13_000);

  // sec_cpt is single-attempt even on runtime_failed.
  const secAPI = fakeAPI([
    { status: 200, json: { task_id: TASK_ID, status: "failed", error: { code: "runtime_failed", message: "step failed" } } },
    completed("ok"),
  ]);
  const secErr = await drive(
    client(secAPI).akamaiWeb({
      material: {
        family: "sec_cpt",
        secCptCookie: "seed~tok",
        secCptChallenge: { token: "t", timestamp: 100, nonce: "n", difficulty: 10, count: 1 },
      },
    }),
  ).catch((e: unknown) => e);
  assert.ok(secErr instanceof TaskFailedError);
  assert.equal(secErr.code, "runtime_failed");
  assert.equal(secAPI.calls.length, 1);

  // Stateless sensor_v3 resends on runtime_failed, does not resend on akamai_error.
  const resendAPI = fakeAPI([
    { status: 200, json: { task_id: TASK_ID, status: "failed", error: { code: "runtime_failed", message: "step failed" } } },
    completed("ok2"),
  ]);
  const sol = await drive(
    client(resendAPI).akamaiWeb({ pageUrl: "https://example.com/", material: { family: "sensor_v3" } }),
  );
  assert.equal(sol.answer, "ok2");
  assert.equal(resendAPI.calls.length, 2);

  const stopAPI = fakeAPI([
    {
      status: 200,
      json: {
        task_id: TASK_ID,
        status: "failed",
        error: {
          code: "akamai_error",
          message: "rejected",
          akamai_failure: { code: "akamai_error", disposition: "evidence_only", retryable: false },
        },
        billing: { charged: false },
      },
    },
    completed("ok3"),
  ]);
  const stopErr = await drive(
    client(stopAPI).akamaiWeb({ pageUrl: "https://example.com/", material: { family: "sensor_v3" } }),
  ).catch((e: unknown) => e);
  assert.ok(stopErr instanceof TaskFailedError);
  assert.equal(stopErr.code, "akamai_error");
  assert.deepEqual(stopErr.akamaiFailure, { code: "akamai_error", disposition: "evidence_only", retryable: false });
  assert.equal(stopAPI.calls.length, 1);

  for (const code of ["akamai_context_expired", "akamai_context_invalid", "akamai_script_unavailable"] as const) {
    const termAPI = fakeAPI([
      {
        status: 200,
        json: {
          task_id: TASK_ID,
          status: "failed",
          error: {
            code,
            message: "terminal",
            akamai_failure: { code, disposition: "terminal", retryable: false },
          },
          billing: { charged: false },
        },
      },
      completed("ok-never"),
    ]);
    const termErr = await drive(
      client(termAPI).akamaiWeb({ pageUrl: "https://example.com/", material: { family: "sensor_v3" } }),
    ).catch((e: unknown) => e);
    assert.ok(termErr instanceof TaskFailedError);
    assert.equal(termErr.code, code);
    assert.deepEqual(termErr.akamaiFailure, { code, disposition: "terminal", retryable: false });
    assert.equal(termAPI.calls.length, 1);
  }

  const unconfigured = fakeAPI([apiError(503, "akamai_not_configured"), completed("ok4")]);
  const srvErr = await client(unconfigured)
    .akamaiWeb({ pageUrl: "https://example.com/", material: { family: "sensor_v3" } })
    .catch((e: unknown) => e);
  assert.ok(srvErr instanceof ServerError);
  assert.equal(srvErr.code, "akamai_not_configured");
});

test("akamaiWeb redacts secrets echoed in error responses", async () => {
  const echo = fakeAPI([
    {
      status: 422,
      headers: { "X-Request-ID": `req-${LONG_KEY}` },
      json: {
        error: {
          code: `invalid_params:${LONG_KEY}`,
          message: `bad secret-sec-cpt-cookie~1 and secret-url-needle and ${LONG_KEY}`,
          akamai_failure: {
            code: "err:secret-url-needle",
            disposition: "disp:secret-sec-cpt-cookie~1",
            retryable: false,
          },
        },
      },
    },
  ]);
  const taskParams = {
    pageUrl: "https://example.com/",
    material: {
      family: "sec_cpt" as const,
      secCptCookie: "secret-sec-cpt-cookie~1",
      xhrOverrides: [{ urlContains: "secret-url-needle", status: 200, body: "secret" }],
      secCptChallenge: { token: "secret-tok", timestamp: 100, nonce: "secret-nonce", difficulty: 5, count: 1 },
    },
  };
  const err = await client(echo, { apiKey: LONG_KEY })
    .akamaiWeb(taskParams)
    .catch((e: unknown) => e);
  assert.ok(err instanceof InvalidRequestError);
  assert.ok(err.akamaiFailure);
  const text = `${err.code} ${err.message} ${err.requestId} ${JSON.stringify(err.body)} ${inspect(err.akamaiFailure, { depth: 5 })} ${inspect(err, { depth: 5 })}`;
  assert.ok(!text.includes("secret-sec-cpt-cookie"));
  assert.ok(!text.includes("secret-url-needle"));
  assert.ok(!text.includes(LONG_KEY));
  assert.ok(err.message.includes("[redacted]"));
  assert.ok(err.akamaiFailure.code.includes("[redacted]"));
  assert.ok(err.akamaiFailure.disposition.includes("[redacted]"));

  const taskFail = fakeAPI([
    {
      status: 200,
      json: {
        task_id: TASK_ID,
        status: "failed",
        billing: { charged: false, reason: `why:${LONG_KEY}` },
        error: {
          code: `akamai_error:${LONG_KEY}`,
          message: "rejected",
          akamai_failure: {
            code: "code:secret-url-needle",
            disposition: "disp:secret-sec-cpt-cookie~1",
            retryable: false,
          },
        },
      },
    },
  ]);
  const failErr = await client(taskFail, { apiKey: LONG_KEY })
    .akamaiWeb(taskParams)
    .catch((e: unknown) => e);
  assert.ok(failErr instanceof TaskFailedError);
  assert.ok(failErr.akamaiFailure);
  assert.ok(failErr.billing?.reason);
  for (const field of [
    failErr.code,
    failErr.billing.reason,
    failErr.akamaiFailure.code,
    failErr.akamaiFailure.disposition,
  ]) {
    assert.ok(!field.includes("secret-sec-cpt-cookie"));
    assert.ok(!field.includes("secret-url-needle"));
    assert.ok(!field.includes(LONG_KEY));
    assert.ok(field.includes("[redacted]"));
  }
  void failed;
});

function makeSecretAkamaiTask(tag: string): AkamaiWebTask {
  return {
    type: "akamai_web",
    pageUrl: "https://example.com/",
    cookies: { _abck: `secret-cookie-${tag}` },
    material: {
      family: "sec_cpt",
      secCptCookie: `secret-seccpt-${tag}~1`,
      xhrOverrides: [{ urlContains: `secret-url-${tag}`, status: 200, body: "ok" }],
      secCptChallenge: {
        token: `tok-${tag}`,
        timestamp: 100,
        nonce: `nonce-${tag}`,
        difficulty: 1,
        count: 1,
      },
    },
  };
}

test("submit, result, wait, and report redact tracked task secrets", async () => {
  const api = fakeAPI([
    { status: 200, json: { task_id: TASK_ID } },
    {
      status: 404,
      json: {
        error: {
          code: `task_not_found:${LONG_KEY}`,
          message: `bad secret-cookie-sub secret-seccpt-sub~1 secret-url-sub ${LONG_KEY}`,
        },
      },
    },
    {
      status: 200,
      json: {
        task_id: TASK_ID,
        status: "failed",
        error: {
          code: `akamai_error:${LONG_KEY}`,
          message: "rejected",
          akamai_failure: {
            code: "code:secret-url-sub",
            disposition: "disp:secret-seccpt-sub~1",
            retryable: false,
          },
        },
      },
    },
    {
      status: 400,
      json: {
        error: {
          code: "invalid_params",
          message: `report secret-cookie-sub secret-seccpt-sub~1 secret-url-sub ${LONG_KEY}`,
        },
      },
    },
  ]);
  const c = client(api, { apiKey: LONG_KEY });
  const id = await c.submit(makeSecretAkamaiTask("sub"));
  assert.equal(id, TASK_ID);

  const resErr = await c.result(id).catch((e: unknown) => e);
  assert.ok(resErr instanceof NotFoundError);
  for (const secret of ["secret-cookie-sub", "secret-seccpt-sub", "secret-url-sub", LONG_KEY]) {
    assert.ok(!resErr.message.includes(secret));
  }
  assert.ok(resErr.message.includes("[redacted]"));

  const waitErr = await c.wait(id).catch((e: unknown) => e);
  assert.ok(waitErr instanceof TaskFailedError);
  assert.ok(waitErr.akamaiFailure);
  assert.ok(!waitErr.akamaiFailure.code.includes("secret-url-sub"));
  assert.ok(!waitErr.akamaiFailure.disposition.includes("secret-seccpt-sub"));
  assert.ok(waitErr.akamaiFailure.disposition.includes("[redacted]"));

  const reportErr = await c.report(id, "bad").catch((e: unknown) => e);
  assert.ok(reportErr instanceof InvalidRequestError);
  for (const secret of ["secret-cookie-sub", "secret-seccpt-sub", "secret-url-sub", LONG_KEY]) {
    assert.ok(!reportErr.message.includes(secret));
  }
  assert.ok(reportErr.message.includes("[redacted]"));
});

test("solve 504 timeout and taskProxy short fields redact across subsequent polling", async () => {
  const api = fakeAPI([
    solveTimeout,
    {
      status: 429,
      json: { error: { code: "ERROR_RATE_LIMIT", message: "slow down" } },
      headers: { "Retry-After": "15" },
    },
    {
      status: 200,
      json: {
        task_id: TASK_ID,
        status: "failed",
        error: {
          code: "akamai_error",
          message: "secret-cookie-to",
          akamai_failure: {
            code: "akamai_error",
            disposition: "secret-seccpt-to~1",
            retryable: false,
          },
        },
      },
    },
  ]);
  const c = client(api, { apiKey: LONG_KEY });
  const pending = c.solve(makeSecretAkamaiTask("to"), { deadline: 1 });
  const settled = await drive(
    (async () => {
      try {
        await pending;
        return undefined;
      } catch (error) {
        return error;
      }
    })(),
  );
  assert.ok(settled instanceof DeadlineExceededError);
  assert.equal(settled.taskId, TASK_ID);

  const resErr = await c.result(TASK_ID).catch((e: unknown) => e);
  assert.ok(resErr instanceof TaskFailedError);
  assert.ok(resErr.akamaiFailure);
  assert.ok(!resErr.akamaiFailure.disposition.includes("secret-seccpt-to"));
  assert.ok(resErr.akamaiFailure.disposition.includes("[redacted]"));

  const proxyApi = fakeAPI([
    { status: 200, json: { task_id: "task_proxy_1" } },
    {
      status: 404,
      json: { error: { code: "task_not_found", message: "missing" }, proxy_password: "pw" },
    },
  ]);
  const pc = client(proxyApi, { apiKey: LONG_KEY });
  const proxyTaskId = await pc.submit({
    type: "turnstile",
    siteKey: "0x4AAAAAAA",
    pageUrl: "https://example.com/",
    taskProxy: { type: "http", host: "203.0.113.9", port: 8080, login: "usr", password: "pw" },
  });
  const proxyErr = await pc.result(proxyTaskId).catch((e: unknown) => e);
  assert.ok(proxyErr instanceof NotFoundError);
  assert.equal((proxyErr.body as { proxy_password?: string }).proxy_password, "[redacted]");
});

test("tracked task secret cache bounds at 1024 entries", async () => {
  let seq = 0;
  const api = fakeAPI((call) => {
    if (call.path === "/api/submit") {
      const id = `task_${seq}`;
      seq += 1;
      return { status: 200, json: { task_id: id } };
    }
    const taskId = call.query.get("task_id") ?? "";
    return {
      status: 404,
      json: { error: { code: "task_not_found", message: `secret-cookie-${taskId}` } },
    };
  });
  const c = client(api, { apiKey: LONG_KEY });
  for (let i = 0; i <= 1024; i += 1) {
    await c.submit(makeSecretAkamaiTask(`task_${i}`));
  }
  const evicted = await c.result("task_0").catch((e: unknown) => e);
  assert.ok(evicted instanceof NotFoundError);
  assert.ok(evicted.message.includes("secret-cookie-task_0"));

  const retained = await c.result("task_1024").catch((e: unknown) => e);
  assert.ok(retained instanceof NotFoundError);
  assert.ok(!retained.message.includes("secret-cookie-task_1024"));
  assert.ok(retained.message.includes("[redacted]"));
});

test("redact tolerates lone UTF-16 surrogates, longer-prefix overlap, and refreshes LRU on result()", async () => {
  const loneSurrogate = "secret-\uD800-cookie";
  const overlapCookie = `${LONG_KEY}_longer_suffix_999`;

  let seq = 0;
  const api = fakeAPI((call) => {
    if (call.path === "/api/solve") {
      return {
        status: 404,
        json: {
          error: {
            code: "task_not_found",
            message: `bad ${loneSurrogate} and ${overlapCookie}`,
          },
        },
      };
    }
    if (call.path === "/api/submit") {
      const id = `lru_${seq}`;
      seq += 1;
      return { status: 200, json: { task_id: id } };
    }
    const taskId = call.query.get("task_id") ?? "";
    return {
      status: 404,
      json: { error: { code: "task_not_found", message: `secret-cookie-${taskId}` } },
    };
  });
  const c = client(api, { apiKey: LONG_KEY });

  const solveErr = await c
    .solve({
      type: "akamai_web",
      pageUrl: "https://example.com/",
      cookies: { a: loneSurrogate, b: overlapCookie },
      material: {
        family: "sensor_v3",
        scriptUrl: "https://example.com/s.js",
        script: "var x=1;",
      },
    })
    .catch((e: unknown) => e);
  assert.ok(solveErr instanceof NotFoundError);
  assert.ok(!solveErr.message.includes(loneSurrogate));
  assert.ok(!solveErr.message.includes("_longer_suffix_999"));
  assert.ok(solveErr.message.includes("[redacted]"));

  for (let i = 0; i < 1024; i += 1) {
    await c.submit(makeSecretAkamaiTask(`lru_${i}`));
  }
  // Reading lru_0 refreshes recency before the 1025th entry arrives.
  const firstRead = await c.result("lru_0").catch((e: unknown) => e);
  assert.ok(firstRead instanceof NotFoundError);
  assert.ok(!firstRead.message.includes("secret-cookie-lru_0"));

  await c.submit(makeSecretAkamaiTask("lru_1024"));
  const kept = await c.result("lru_0").catch((e: unknown) => e);
  assert.ok(kept instanceof NotFoundError);
  assert.ok(!kept.message.includes("secret-cookie-lru_0"));

  const evicted = await c.result("lru_1").catch((e: unknown) => e);
  assert.ok(evicted instanceof NotFoundError);
  assert.ok(evicted.message.includes("secret-cookie-lru_1"));

  // Byte-budget cap (4 MiB) evicts oldest heavy entries and skips >4 MiB entries.
  const chunk = "k".repeat(1500 * 1024);
  const byteApi = fakeAPI((call) => {
    if (call.path === "/api/submit") {
      const id = `byte_${seq}`;
      seq += 1;
      return { status: 200, json: { task_id: id } };
    }
    return {
      status: 404,
      json: { error: { code: "task_not_found", message: chunk } },
    };
  });
  seq = 0;
  const bc = client(byteApi, { apiKey: LONG_KEY });
  for (let i = 0; i < 3; i += 1) {
    await bc.submit({
      type: "akamai_web",
      pageUrl: "https://example.com/",
      cookies: { _abck: chunk },
      material: { family: "sensor_v3", scriptUrl: "https://example.com/s.js", script: "var x=1;" },
    });
  }
  const b0Evicted = await bc.result("byte_0").catch((e: unknown) => e);
  assert.ok(b0Evicted instanceof NotFoundError);
  assert.ok(b0Evicted.message.includes(chunk));
});

test("secretsOf redacts normalized trimmed values and submit snapshots before toWire mutation", async () => {
  const mutableCookies = { _abck: "before-prepare-secret" };
  const api = fakeAPI([
    { status: 200, json: { task_id: "snap_ts_1" } },
    {
      status: 404,
      json: {
        error: {
          code: "task_not_found",
          message:
            "leaked before-prepare-secret DEMO_sample_context DEMO_sample_seccpt DEMO_sample_tok DEMO_sample_nonce DEMO_sample_url",
        },
      },
    },
  ]);
  const c = client(api, { apiKey: LONG_KEY });
  const id = await c.submit({
    type: "akamai_web",
    cookies: mutableCookies,
    material: {
      family: "sec_cpt",
      get script() {
        mutableCookies._abck = "mutated-during-prepare";
        return undefined;
      },
      context: " DEMO_sample_context ",
      secCptCookie: " DEMO_sample_seccpt ",
      secCptChallenge: {
        token: " DEMO_sample_tok ",
        timestamp: 1700000000,
        nonce: " DEMO_sample_nonce ",
        difficulty: 1,
        count: 1,
      },
      xhrOverrides: [{ urlContains: " DEMO_sample_url ", status: 200, body: "ok" }],
    },
  });
  const err = await c.result(id).catch((e: unknown) => e);
  assert.ok(err instanceof NotFoundError);
  for (const needle of [
    "before-prepare-secret",
    "DEMO_sample_context",
    "DEMO_sample_seccpt",
    "DEMO_sample_tok",
    "DEMO_sample_nonce",
    "DEMO_sample_url",
  ]) {
    assert.ok(!err.message.includes(needle), `leaked ${needle}: ${err.message}`);
  }
});

test("secret byte-budget tracking works without Node Buffer global", async () => {
  const g = globalThis as { Buffer?: unknown };
  const savedBuffer = g.Buffer;
  g.Buffer = undefined;
  try {
    let seq = 0;
    const chunk = "ы".repeat(800 * 1024); // 1.6 MiB UTF-8 per task
    const c = client(
      {
        calls: [],
        fetch: async (input) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.pathname === "/api/submit") {
            const id = `nobuf_${seq}`;
            seq += 1;
            const bodyText = JSON.stringify({ task_id: id });
            return { status: 200, headers: new Headers(), text: async () => bodyText } as Response;
          }
          const errText = JSON.stringify({ error: { code: "task_not_found", message: chunk } });
          return { status: 404, headers: new Headers(), text: async () => errText } as Response;
        },
      },
      { apiKey: LONG_KEY, dangerouslyAllowBrowser: true },
    );
    for (let i = 0; i < 3; i += 1) {
      await c.submit({
        type: "akamai_web",
        pageUrl: "https://example.com/",
        cookies: { _abck: chunk },
        material: { family: "sensor_v3", scriptUrl: "https://example.com/s.js", script: "var x=1;" },
      });
    }
    const oldestErr = await c.result("nobuf_0").catch((e: unknown) => e);
    assert.ok(oldestErr instanceof NotFoundError);
    assert.ok(oldestErr.message.includes(chunk));

    const newestErr = await c.result("nobuf_2").catch((e: unknown) => e);
    assert.ok(newestErr instanceof NotFoundError);
    assert.ok(!newestErr.message.includes(chunk));
    assert.ok(newestErr.message.includes("[redacted]"));
  } finally {
    g.Buffer = savedBuffer;
  }
});
