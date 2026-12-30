import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { inspect } from "node:util";
import {
  type AwsWafTask,
  DeadlineExceededError,
  InvalidRequestError,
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

const PROXY = {
  type: "http",
  host: "203.0.113.7",
  port: 8080,
  login: "aws-login",
  password: "aws-password-1",
} as const;
const PROXY_URL = "http://aws-login:aws-password-1@203.0.113.7:8080";
const LONG_KEY = "sk_live_0123456789abcdef";

beforeEach(useFakeTime);
afterEach(resetTime);

test("awsWaf encodes URL-only and full challenge payloads and returns userAgent", async () => {
  const api = fakeAPI([
    completed("aws-token", { solve_time_ms: 350, user_agent: "Mozilla/5.0 Effective" }),
    completed("aws-token-2", { solve_time_ms: 410, user_agent: "Mozilla/5.0 Requested" }),
  ]);
  const skipcap = client(api);

  const sol1 = await skipcap.awsWaf({
    websiteUrl: "  https://example.com/app  ",
    taskProxy: PROXY,
    key: "   ",
    iv: "\t",
    context: "",
    challengeScript: "  ",
    captchaScript: "",
    userAgent: " ",
  });
  assert.equal(sol1.answer, "aws-token");
  assert.equal(sol1.solveTimeMs, 350);
  assert.equal(sol1.userAgent, "Mozilla/5.0 Effective");
  assert.deepEqual(api.calls[0]?.body, {
    type: "aws_waf",
    website_url: "https://example.com/app",
    options: {
      proxy: {
        type: "http",
        host: "203.0.113.7",
        port: 8080,
        login: "aws-login",
        password: "aws-password-1",
      },
    },
  });

  const task: AwsWafTask = {
    type: "aws_waf",
    websiteUrl: " https://example.com/challenge ",
    taskProxy: { type: "socks5", host: "203.0.113.7", port: 1080 },
    key: " key-val ",
    iv: " iv-val ",
    context: " ctx-val ",
    challengeScript: " https://cdn.example/challenge.js ",
    captchaScript: " https://cdn.example/captcha.js ",
    userAgent: " Mozilla/5.0 Requested ",
  };
  const sol2 = await skipcap.solve(task);
  assert.equal(sol2.userAgent, "Mozilla/5.0 Requested");
  assert.deepEqual(api.calls[1]?.body, {
    type: "aws_waf",
    website_url: "https://example.com/challenge",
    options: {
      proxy: { type: "socks5", host: "203.0.113.7", port: 1080 },
      key: "key-val",
      iv: "iv-val",
      context: "ctx-val",
      challenge_script: "https://cdn.example/challenge.js",
      captcha_script: "https://cdn.example/captcha.js",
      user_agent: "Mozilla/5.0 Requested",
    },
  });
});

test("awsWaf validates websiteUrl, taskProxy and challenge tuple before any request", async () => {
  const api = fakeAPI([completed("ok")]);
  const skipcap = client(api);
  const bad: unknown[] = [
    { websiteUrl: "", taskProxy: PROXY },
    { websiteUrl: "  \t\n", taskProxy: PROXY },
    { websiteUrl: 123, taskProxy: PROXY },
    { websiteUrl: "https://example.com/" },
    { websiteUrl: "https://example.com/", taskProxy: null },
    { websiteUrl: "https://example.com/", taskProxy: "http://aws-login:secret-pass@203.0.113.7:8080" },
    { websiteUrl: "https://example.com/", taskProxy: { type: "ftp", host: "203.0.113.7", port: 21 } },
    { websiteUrl: "https://example.com/", taskProxy: { type: "http", host: "203.0.113.7", port: 0 } },
    { websiteUrl: "https://example.com/", taskProxy: { type: "http", host: "203.0.113.7", port: 80, password: "secret-pass" } },
    { websiteUrl: "https://example.com/", taskProxy: PROXY, key: "k" },
    { websiteUrl: "https://example.com/", taskProxy: PROXY, iv: "i" },
    { websiteUrl: "https://example.com/", taskProxy: PROXY, context: "c" },
    { websiteUrl: "https://example.com/", taskProxy: PROXY, key: "k", iv: "i" },
    { websiteUrl: "https://example.com/", taskProxy: PROXY, key: "k", context: "c" },
    { websiteUrl: "https://example.com/", taskProxy: PROXY, iv: "i", context: "c" },
    { websiteUrl: "https://example.com/", taskProxy: PROXY, key: "k", iv: "   ", context: "c" },
  ];
  for (const params of bad) {
    const error = await skipcap.awsWaf(params as never).catch((e: unknown) => e);
    assert.ok(error instanceof TypeError || error instanceof RangeError, JSON.stringify(params));
    assert.ok(!String(error).includes("secret-pass"));
  }
  await assert.rejects(
    skipcap.submit({ type: "aws_waf", websiteUrl: "https://example.com/" } as never),
    TypeError,
  );
  assert.equal(api.calls.length, 0);
});

test("awsWaf uses token deadline and respects resendability rules", async () => {
  let started = 0;
  const deadlineAPI = fakeAPI((call) => {
    started ||= call.at;
    if (call.path === "/api/solve") return solveTimeout;
    advance(Number(call.query.get("wait") ?? "0"));
    return processing;
  });
  const deadlineErr = await drive(
    client(deadlineAPI, { deadlines: { image: 7, token: 13, poll: 11 } }).awsWaf({
      websiteUrl: "https://example.com/",
      taskProxy: PROXY,
    }),
  ).catch((e: unknown) => e);
  assert.ok(deadlineErr instanceof DeadlineExceededError);
  assert.equal(deadlineErr.taskId, TASK_ID);
  assert.ok(Date.now() - started <= 13_000);
  assert.ok(Date.now() - started >= 12_000);

  // URL-only (and whitespace-only challenge fields) is resendable.
  const urlOnlyAPI = fakeAPI([failed("ERROR_CAPTCHA_UNSOLVABLE"), completed("ok")]);
  const urlOnlySol = await drive(
    client(urlOnlyAPI).awsWaf({
      websiteUrl: "https://example.com/",
      taskProxy: PROXY,
      key: "   ",
      iv: " ",
      context: "",
    }),
  );
  assert.equal(urlOnlySol.answer, "ok");
  assert.equal(urlOnlyAPI.calls.length, 2);

  // Challenge params (key, iv, context) are single-use and never resent.
  const challengeAPI = fakeAPI([failed("ERROR_CAPTCHA_UNSOLVABLE"), completed("ok")]);
  const challengeErr = await drive(
    client(challengeAPI).awsWaf({
      websiteUrl: "https://example.com/",
      taskProxy: PROXY,
      key: "k",
      iv: "i",
      context: "c",
    }),
  ).catch((e: unknown) => e);
  assert.ok(challengeErr instanceof TaskFailedError);
  assert.equal(challengeAPI.calls.length, 1);
});

test("awsWaf redacts proxy credentials and handles invalid_params and aws_waf_not_configured", async () => {
  const echo = fakeAPI([
    {
      status: 422,
      json: {
        error: { code: "invalid_params", message: `bad ${PROXY_URL} and ${LONG_KEY}` },
      },
    },
  ]);
  const invalidErr = await client(echo, { apiKey: LONG_KEY })
    .awsWaf({ websiteUrl: "https://example.com/", taskProxy: PROXY })
    .catch((e: unknown) => e);
  assert.ok(invalidErr instanceof InvalidRequestError);
  assert.equal(invalidErr.code, "invalid_params");
  const text = `${invalidErr.message} ${JSON.stringify(invalidErr.body)} ${inspect(invalidErr, { depth: 5 })}`;
  assert.ok(!text.includes("aws-login"));
  assert.ok(!text.includes("aws-password-1"));
  assert.ok(!text.includes(LONG_KEY));
  assert.ok(invalidErr.message.includes("[redacted]"));

  const unconfigured = fakeAPI([apiError(503, "aws_waf_not_configured"), completed("ok")]);
  const serverErr = await client(unconfigured)
    .awsWaf({ websiteUrl: "https://example.com/", taskProxy: PROXY })
    .catch((e: unknown) => e);
  assert.ok(serverErr instanceof ServerError);
  assert.equal(serverErr.code, "aws_waf_not_configured");
  assert.equal(unconfigured.calls.length, 1);

  let resultCalls = 0;
  const waitAPI = fakeAPI((call) => {
    if (call.path === "/api/solve") return solveTimeout;
    resultCalls += 1;
    return resultCalls === 1 ? apiError(503, "aws_waf_not_configured") : completed("aws-token");
  });
  const waitedSol = await drive(
    client(waitAPI).awsWaf({ websiteUrl: "https://example.com/", taskProxy: PROXY }),
  );
  assert.equal(waitedSol.answer, "aws-token");

  // Short proxy credentials (< 8 chars) echoed under explicit JSON credential fields are redacted.
  const shortProxy = { type: "http" as const, host: "203.0.113.7", port: 8080, login: "usr", password: "pass" };
  const shortEcho = fakeAPI([
    {
      status: 422,
      json: {
        error: {
          code: "invalid_proxy",
          message: "bad proxy",
          proxy: { login: "usr", password: "pass" },
        },
      },
    },
  ]);
  const shortErr = await client(shortEcho)
    .awsWaf({ websiteUrl: "https://example.com/", taskProxy: shortProxy })
    .catch((e: unknown) => e);
  assert.ok(shortErr instanceof InvalidRequestError);
  assert.deepEqual(shortErr.body, {
    error: {
      code: "invalid_proxy",
      message: "bad proxy",
      proxy: { login: "[redacted]", password: "[redacted]" },
    },
  });
});
