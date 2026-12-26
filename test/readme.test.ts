// Every ```ts block of README.md is type-checked against the built package
// and run against a mocked API. A block without its own client gets the one
// of the quick start.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { type Call, TASK_ID, completed, drive, fakeAPI, processing, resetTime, useFakeTime } from "./helpers.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = join(root, ".test-build", "readme");
const PRELUDE = 'import { SkipCap } from "skipcap";\nconst client = new SkipCap();\n';

const blocks = [...readFileSync(join(root, "README.md"), "utf8").matchAll(/```ts\n([\s\S]*?)```/g)].map(
  (m) => m[1] ?? "",
);
const files = blocks.map((code, i) => {
  const path = join(dir, `example-${i + 1}.ts`);
  return { path, code: code.includes("new SkipCap(") ? code : PRELUDE + code };
});

function reply(call: Call) {
  switch (call.path) {
    case "/api/solve":
      return completed("ANSWER", { solve_time_ms: 180, user_agent: "Mozilla/5.0 Sample" });
    case "/api/submit":
      return processing;
    case "/api/result":
      return completed("ANSWER");
    case "/api/report":
      return { json: { task_id: TASK_ID, result: "good", status: "recorded" } };
    case "/api/balance":
      return {
        json: {
          currency: "USD",
          limited: true,
          real: "9.4820",
          bonus: "0.6000",
          frozen: "0.0000",
          available: "10.0700",
          bonus_expires_at: "2027-11-27T10:00:00Z",
          bonus_expiring: "0.6000",
        },
      };
    default:
      return { text: "ok" };
  }
}

before(() => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const { path, code } of files) writeFileSync(path, code);
  writeFileSync(join(dir, "captcha.png"), "PNG bytes");
  writeFileSync(join(dir, "grid.png"), "PNG bytes");
});
after(resetTime);

test("README has examples", () => {
  assert.ok(files.length >= 10, `only ${files.length} examples`);
});

test("README examples type-check", () => {
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      extends: "../../tsconfig.json",
      compilerOptions: { rootDir: ".", noEmit: true, declaration: false },
      include: ["*.ts"],
    }),
  );
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  try {
    execFileSync(process.execPath, [tsc, "-p", dir], { encoding: "utf8" });
  } catch (error) {
    const output = (error as { stdout?: string }).stdout ?? String(error);
    assert.fail(output);
  }
});

test("README examples run against a mocked API", async () => {
  const api = fakeAPI(reply);
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  globalThis.fetch = api.fetch;
  console.log = () => {};
  process.env.SKIPCAP_API_KEY = "sk_readme_example";
  process.chdir(dir);
  useFakeTime();
  try {
    for (const { path, code } of files) {
      const js = path.replace(/\.ts$/, ".mjs");
      writeFileSync(js, code);
      await drive(import(pathToFileURL(js).href)).catch((error: unknown) => {
        assert.fail(`${path}: ${String(error)}`);
      });
    }
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
  const paths = new Set(api.calls.map((c) => c.path));
  for (const path of ["/api/solve", "/api/submit", "/api/result", "/api/report", "/api/balance"]) {
    assert.ok(paths.has(path), `no example calls ${path}`);
  }
});
