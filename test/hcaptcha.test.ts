import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { inspect } from "node:util";
import {
  DeadlineExceededError,
  type HCaptchaTask,
  InvalidRequestError,
  ServerError,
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

const SITE_KEY = "10000000-ffff-ffff-ffff-000000000001";
const PROXY = {
  type: "http",
  host: "203.0.113.7",
  port: 8080,
  login: "hc-login",
  password: "hc-password-1",
} as const;
const PROXY_URL = "http://hc-login:hc-password-1@203.0.113.7:8080";
const LONG_KEY = "sk_live_0123456789abcdef";

beforeEach(useFakeTime);
afterEach(resetTime);

test("hcaptcha encodes proxyless, empty enterprise payload and full options and reads respKey", async () => {
  const api = fakeAPI([
    completed("P1_hcaptcha-token", {
      solve_time_ms: 420,
      user_agent: "Mozilla/5.0 Effective",
      resp_key: "E0_resp",
    }),
    completed("P1_hcaptcha-token-2", { solve_time_ms: 390 }),
    completed("P1_hcaptcha-token-3", { solve_time_ms: 310 }),
  ]);
  const skipcap = client(api);

  const sol1 = await skipcap.hcaptcha({
    siteKey: `  ${SITE_KEY}  `,
    websiteUrl: "  https://example.com/register#/step-1  ",
    domain: "   ",
    userAgent: "\t",
  });
  assert.equal(sol1.answer, "P1_hcaptcha-token");
  assert.equal(sol1.solveTimeMs, 420);
  assert.equal(sol1.userAgent, "Mozilla/5.0 Effective");
  assert.equal(sol1.respKey, "E0_resp");
  assert.ok(!inspect(sol1).includes("E0_resp"));
  assert.deepEqual(api.calls[0]?.body, {
    type: "hcaptcha",
    site_key: SITE_KEY,
    website_url: "https://example.com/register#/step-1",
  });

  const sol2 = await skipcap.hcaptcha({
    siteKey: SITE_KEY,
    websiteUrl: "https://example.com/enterprise",
    enterprisePayload: { rqdata: "   " },
  });
  assert.equal(sol2.respKey, undefined);
  assert.deepEqual(api.calls[1]?.body, {
    type: "hcaptcha",
    site_key: SITE_KEY,
    website_url: "https://example.com/enterprise",
    options: { enterprise_payload: {} },
  });

  const task: HCaptchaTask = {
    type: "hcaptcha",
    siteKey: ` ${SITE_KEY} `,
    websiteUrl: " https://example.com/full ",
    taskProxy: PROXY,
    isInvisible: true,
    enterprisePayload: { rqdata: " rqdata-value " },
    domain: " hcaptcha.com ",
    userAgent: " Mozilla/5.0 Requested ",
    fallbackToActualUa: false,
  };
  const sol3 = await skipcap.solve(task);
  assert.equal(sol3.respKey, undefined);
  assert.deepEqual(api.calls[2]?.body, {
    type: "hcaptcha",
    site_key: SITE_KEY,
    website_url: "https://example.com/full",
    options: {
      proxy: {
        type: "http",
        host: "203.0.113.7",
        port: 8080,
        login: "hc-login",
        password: "hc-password-1",
      },
      is_invisible: true,
      enterprise_payload: { rqdata: "rqdata-value" },
      domain: "hcaptcha.com",
      user_agent: "Mozilla/5.0 Requested",
      fallback_to_actual_ua: false,
    },
  });
});

test("hcaptcha validates required fields and optional types before any request", async () => {
  const api = fakeAPI([completed("ok")]);
  const skipcap = client(api);
  const bad: unknown[] = [
    { siteKey: "", websiteUrl: "https://example.com/" },
    { siteKey: "   \t\n", websiteUrl: "https://example.com/" },
    { siteKey: 123, websiteUrl: "https://example.com/" },
    { siteKey: SITE_KEY, websiteUrl: "" },
    { siteKey: SITE_KEY, websiteUrl: "   \t\n" },
    { siteKey: SITE_KEY, websiteUrl: 123 },
    { siteKey: SITE_KEY, websiteUrl: "https://example.com/", taskProxy: "http://hc-login:secret-pass@203.0.113.7:8080" },
    { siteKey: SITE_KEY, websiteUrl: "https://example.com/", isInvisible: "true" },
    { siteKey: SITE_KEY, websiteUrl: "https://example.com/", enterprisePayload: null },
    { siteKey: SITE_KEY, websiteUrl: "https://example.com/", enterprisePayload: [] },
    { siteKey: SITE_KEY, websiteUrl: "https://example.com/", enterprisePayload: { rqdata: 123 } },
    { siteKey: SITE_KEY, websiteUrl: "https://example.com/", fallbackToActualUa: 0 },
  ];
  for (const params of bad) {
    const error = await skipcap.hcaptcha(params as never).catch((e: unknown) => e);
    assert.ok(error instanceof TypeError || error instanceof RangeError, JSON.stringify(params));
    assert.ok(!String(error).includes("secret-pass"));
  }
  await assert.rejects(
    skipcap.submit({ type: "hcaptcha", siteKey: "", websiteUrl: "https://example.com/" } as never),
    TypeError,
  );
  assert.equal(api.calls.length, 0);
});

test("hcaptcha uses token deadline and allows resend after transient failure", async () => {
  let started = 0;
  const deadlineAPI = fakeAPI((call) => {
    started ||= call.at;
    if (call.path === "/api/solve") return solveTimeout;
    advance(Number(call.query.get("wait") ?? "0"));
    return processing;
  });
  const deadlineErr = await drive(
    client(deadlineAPI, { deadlines: { image: 7, token: 13, poll: 11 } }).hcaptcha({
      siteKey: SITE_KEY,
      websiteUrl: "https://example.com/",
    }),
  ).catch((e: unknown) => e);
  assert.ok(deadlineErr instanceof DeadlineExceededError);
  assert.equal(deadlineErr.taskId, TASK_ID);
  assert.ok(Date.now() - started <= 13_000);
  assert.ok(Date.now() - started >= 12_000);

  const resendAPI = fakeAPI([failed("ERROR_CAPTCHA_UNSOLVABLE"), completed("P1_ok")]);
  const sol = await drive(
    client(resendAPI).hcaptcha({ siteKey: SITE_KEY, websiteUrl: "https://example.com/" }),
  );
  assert.equal(sol.answer, "P1_ok");
  assert.equal(resendAPI.calls.length, 2);
});

test("hcaptcha redacts proxy credentials and handles hcaptcha_not_configured", async () => {
  const echo = fakeAPI([
    {
      status: 422,
      json: {
        error: { code: "invalid_params", message: `bad ${PROXY_URL} and ${LONG_KEY}` },
      },
    },
  ]);
  const invalidErr = await client(echo, { apiKey: LONG_KEY })
    .hcaptcha({ siteKey: SITE_KEY, websiteUrl: "https://example.com/", taskProxy: PROXY })
    .catch((e: unknown) => e);
  assert.ok(invalidErr instanceof InvalidRequestError);
  assert.equal(invalidErr.code, "invalid_params");
  const text = `${invalidErr.message} ${JSON.stringify(invalidErr.body)} ${inspect(invalidErr, { depth: 5 })}`;
  assert.ok(!text.includes("hc-login"));
  assert.ok(!text.includes("hc-password-1"));
  assert.ok(!text.includes(LONG_KEY));
  assert.ok(invalidErr.message.includes("[redacted]"));

  const unconfigured = fakeAPI([apiError(503, "hcaptcha_not_configured"), completed("ok")]);
  const serverErr = await client(unconfigured)
    .hcaptcha({ siteKey: SITE_KEY, websiteUrl: "https://example.com/" })
    .catch((e: unknown) => e);
  assert.ok(serverErr instanceof ServerError);
  assert.equal(serverErr.code, "hcaptcha_not_configured");
  assert.equal(unconfigured.calls.length, 1);

  let resultCalls = 0;
  const waitAPI = fakeAPI((call) => {
    if (call.path === "/api/solve") return solveTimeout;
    resultCalls += 1;
    return resultCalls === 1 ? apiError(503, "hcaptcha_not_configured") : completed("P1_token");
  });
  const waitedSol = await drive(
    client(waitAPI).hcaptcha({ siteKey: SITE_KEY, websiteUrl: "https://example.com/" }),
  );
  assert.equal(waitedSol.answer, "P1_token");
});
