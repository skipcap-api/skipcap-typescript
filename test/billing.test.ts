import assert from "node:assert/strict";
import { test } from "node:test";
import { type Solution, TaskFailedError } from "../src/index.js";
import { type Reply, TASK_ID, client, fakeAPI } from "./helpers.js";

const V2 = { siteKey: "6Le-test-key", pageUrl: "https://example.com/login" };

const completedWith = (billing: unknown): Reply => ({
  json: { task_id: TASK_ID, status: "completed", answer: "03AF-token", billing },
});

const proxyFailed = (billing: unknown): Reply => ({
  json: {
    task_id: TASK_ID,
    status: "failed",
    error: { code: "proxy_unreachable", message: "ERROR_BAD_PROXY" },
    billing,
  },
});

const solve = (reply: Reply): Promise<Solution> =>
  client(fakeAPI([reply])).recaptchaV2(V2);

async function failure(reply: Reply): Promise<TaskFailedError> {
  const error = await solve(reply).catch((e: unknown) => e);
  assert.ok(error instanceof TaskFailedError);
  return error;
}

test("completed task carries billing", async () => {
  const solution = await solve(completedWith({ charged: true }));
  assert.deepEqual(solution.billing, { charged: true });
});

test("result() carries billing too", async () => {
  const api = fakeAPI([completedWith({ charged: true })]);
  const solution = await client(api).result(TASK_ID);
  assert.deepEqual(solution?.billing, { charged: true });
});

test("failed proxy task is free", async () => {
  const error = await failure(
    proxyFailed({ charged: false, reason: "client_proxy_failure" }),
  );
  assert.equal(error.code, "proxy_unreachable");
  assert.deepEqual(error.billing, { charged: false, reason: "client_proxy_failure" });
});

test("failed proxy task over the free limit is charged", async () => {
  const error = await failure(
    proxyFailed({ charged: true, reason: "client_proxy_failure_limit" }),
  );
  assert.deepEqual(error.billing, {
    charged: true,
    reason: "client_proxy_failure_limit",
  });
});

test("failed page task is free within allowance and charged over the limit", async () => {
  const free = await failure({
    json: {
      task_id: TASK_ID,
      status: "failed",
      error: { code: "solver_error", message: "ERROR_RECAPTCHA_PARAMS" },
      billing: { charged: false, reason: "client_page_failure" },
    },
  });
  assert.equal(free.code, "ERROR_RECAPTCHA_PARAMS");
  assert.deepEqual(free.billing, { charged: false, reason: "client_page_failure" });

  const over = await failure({
    json: {
      task_id: TASK_ID,
      status: "failed",
      error: { code: "solver_error", message: "ERROR_TURNSTILE_PARAMS" },
      billing: { charged: true, reason: "client_page_failure_limit" },
    },
  });
  assert.equal(over.code, "ERROR_TURNSTILE_PARAMS");
  assert.deepEqual(over.billing, { charged: true, reason: "client_page_failure_limit" });
});

test("unknown billing reason is kept as a string", async () => {
  const solution = await solve(completedWith({ charged: false, reason: "promo" }));
  assert.deepEqual(solution.billing, { charged: false, reason: "promo" });
});

test("billing is undefined when the answer has none", async () => {
  const solution = await solve({
    json: { task_id: TASK_ID, status: "completed", answer: "tok" },
  });
  assert.equal(solution.billing, undefined);
  const error = await failure({
    json: {
      task_id: TASK_ID,
      status: "failed",
      error: { code: "proxy_unreachable", message: "ERROR_BAD_PROXY" },
    },
  });
  assert.equal(error.billing, undefined);
});

test("malformed billing is undefined", async () => {
  for (const billing of [null, "charged", [true], {}, { charged: "true" }, { charged: 1 }]) {
    const solution = await solve(completedWith(billing));
    assert.equal(solution.billing, undefined, JSON.stringify(billing));
    const error = await failure(proxyFailed(billing));
    assert.equal(error.billing, undefined, JSON.stringify(billing));
  }
});

test("malformed billing reason is dropped", async () => {
  const solution = await solve(completedWith({ charged: true, reason: 7 }));
  assert.deepEqual(solution.billing, { charged: true });
});
