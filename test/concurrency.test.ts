// One client, many calls at once: nothing in the SDK may serialize or cap
// them, and no call may see the state of another.
import assert from "node:assert/strict";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { SkipCap } from "../src/index.js";
import { fakeAPI } from "./helpers.js";

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

test("100 parallel solve calls with a mocked fetch: own answers, own keys", async () => {
  let tasks = 0;
  const api = fakeAPI(async (call) => {
    const body = call.body as { text: string } | undefined;
    if (call.path === "/api/solve") {
      tasks += 1;
      const n = Number(body?.text);
      // Let the calls interleave.
      await new Promise((resolve) => setTimeout(resolve, n % 7));
      if (n % 2 === 1) {
        return { status: 504, json: { task_id: `task_${n}`, error: { code: "solve_timeout", message: "x" } } };
      }
      return { json: { task_id: `task_${n}`, status: "completed", answer: `answer_${n}` } };
    }
    const id = call.query.get("task_id") ?? "";
    return { json: { task_id: id, status: "completed", answer: id.replace("task_", "answer_") } };
  });
  const client = new SkipCap({ apiKey: "k", fetch: api.fetch });

  const solutions = await Promise.all(range(100).map((n) => client.text({ text: String(n) })));

  solutions.forEach((solution, n) => {
    assert.equal(solution.answer, `answer_${n}`);
    assert.equal(solution.taskId, `task_${n}`);
  });
  assert.equal(tasks, 100);
  const solves = api.calls.filter((c) => c.path === "/api/solve");
  assert.equal(new Set(solves.map((c) => c.headers.get("Idempotency-Key"))).size, 100);
  const results = api.calls.filter((c) => c.path === "/api/result");
  assert.equal(results.length, 50);
  assert.ok(results.every((c) => c.query.get("wait") === "60"));
});

interface Server {
  url: string;
  tasks: Map<string, string>;
  keys: Set<string>;
  sockets: Set<string>;
  maxInFlight: number;
  close(): Promise<void>;
}

// A local API that holds every POST /api/solve until `barrier` of them are
// in flight at once. Odd tasks answer 504 and finish on GET /api/result.
async function barrierServer(barrier: number): Promise<Server> {
  const held: (() => void)[] = [];
  let inFlight = 0;
  const state = {
    tasks: new Map<string, string>(),
    keys: new Set<string>(),
    sockets: new Set<string>(),
    maxInFlight: 0,
  };
  const send = (res: ServerResponse, status: number, body: object) => {
    res.writeHead(status, { "Content-Type": "application/json", "X-Request-ID": "req_local" });
    res.end(JSON.stringify(body));
  };
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    state.sockets.add(String(req.socket.remotePort));
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/result") {
      const id = url.searchParams.get("task_id") ?? "";
      const answer = state.tasks.get(id);
      return answer === undefined
        ? send(res, 404, { error: { code: "task_not_found", message: "x" } })
        : send(res, 200, { task_id: id, status: "completed", answer });
    }
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const { text } = JSON.parse(raw) as { text: string };
    state.keys.add(String(req.headers["idempotency-key"]));
    const id = `task_${text}`;
    state.tasks.set(id, `answer_${text}`);

    inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, inFlight);
    await new Promise<void>((resolve) => {
      held.push(resolve);
      if (held.length >= barrier) for (const release of held.splice(0)) release();
    });
    inFlight -= 1;
    if (Number(text) % 2 === 1) {
      return send(res, 504, { task_id: id, error: { code: "solve_timeout", message: "x" } });
    }
    send(res, 200, { task_id: id, status: "completed", answer: `answer_${text}` });
  };
  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => send(res, 500, { error: { code: "internal_error", message: String(error) } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    ...state,
    get maxInFlight() {
      return state.maxInFlight;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

for (const n of [100, 200]) {
  test(`${n} parallel solve calls over real sockets: no cap, own answers`, { timeout: 30_000 }, async () => {
    const server = await barrierServer(n);
    try {
      // The built-in fetch, as a user gets it.
      const client = new SkipCap({ apiKey: "k", baseURL: server.url, timeout: 20 });
      const solutions = await Promise.all(range(n).map((i) => client.text({ text: String(i) })));

      solutions.forEach((solution, i) => {
        assert.equal(solution.answer, `answer_${i}`);
        assert.equal(solution.taskId, `task_${i}`);
      });
      assert.equal(server.tasks.size, n);
      assert.equal(server.keys.size, n);
      assert.equal(server.maxInFlight, n);
      assert.ok(server.sockets.size >= n, `${server.sockets.size} sockets`);
    } finally {
      await server.close();
    }
  });
}
