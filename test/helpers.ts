import { mock } from "node:test";
import { SkipCap, type ClientOptions } from "../src/index.js";
import type { Fetch } from "../src/http.js";

export const API_KEY = "sk_test_9f8e7d6c5b4a3f2e1d0c";
export const TASK_ID = "task_01HSAMPLE";

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: unknown;
  // Mocked clock time of the call, in ms.
  at: number;
}

export interface Reply {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

// A reply, a promise of one, or an error to throw instead of answering.
export type Handler = (call: Call) => Reply | Promise<Reply> | Error;

export interface FakeAPI {
  fetch: Fetch;
  calls: Call[];
}

// A fetch that answers from `handler`, or from `replies` in order (the last
// one repeats).
export function fakeAPI(handler: Handler | Reply[]): FakeAPI {
  const calls: Call[] = [];
  const pick: Handler = Array.isArray(handler)
    ? () => handler[Math.min(calls.length - 1, handler.length - 1)] ?? {}
    : handler;
  const fetch: Fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: new Headers(init?.headers),
      body,
      at: Date.now(),
    };
    calls.push(call);
    const reply = pick(call);
    if (reply instanceof Error) throw reply;
    const signal = init?.signal ?? undefined;
    const settled = await abortable(Promise.resolve(reply), signal);
    const text = settled.text ?? JSON.stringify(settled.json ?? {});
    return new Response(text, {
      status: settled.status ?? 200,
      headers: { "X-Request-ID": "req_sample", ...settled.headers },
    });
  };
  return { fetch, calls };
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined) {
  if (!signal) return promise;
  // AbortSignal.timeout does not keep the process alive; a real request does
  // through its socket. Without this the process may exit while the request
  // is pending.
  const alive = setInterval(() => {}, 1000);
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve, reject);
  }).finally(() => clearInterval(alive));
}

export function client(api: FakeAPI, options: ClientOptions = {}): SkipCap {
  return new SkipCap({ apiKey: API_KEY, fetch: api.fetch, ...options });
}

// Replies with an endless promise until the request is aborted.
export const hang = (): Promise<Reply> => new Promise(() => {});

export const completed = (
  answer: string,
  metadata: object = { solve_time_ms: 210 },
  billing: object = { charged: true },
): Reply => ({
  json: { task_id: TASK_ID, status: "completed", answer, metadata, billing },
});

export const failed = (message: string, code = "solver_error"): Reply => ({
  json: { task_id: TASK_ID, status: "failed", error: { code, message } },
});

export const processing: Reply = {
  json: { task_id: TASK_ID, status: "processing" },
};

export const solveTimeout: Reply = {
  status: 504,
  json: {
    task_id: TASK_ID,
    error: { code: "solve_timeout", message: "Task did not finish before the timeout" },
  },
};

export const apiError = (status: number, code: string, headers?: Record<string, string>): Reply => ({
  status,
  json: { error: { code, message: `Sample ${code}` } },
  ...(headers ? { headers } : {}),
});

// Mocked setTimeout and Date: pauses of the SDK pass at once and move the
// clock forward.
export function useFakeTime(): void {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
}

export function resetTime(): void {
  mock.timers.reset();
}

export function advance(seconds: number): void {
  mock.timers.tick(seconds * 1000);
}

// Runs `promise` to the end, firing every pending timer as it appears.
export async function drive<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  const settled = promise.finally(() => {
    done = true;
  });
  settled.catch(() => {});
  while (!done) {
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.runAll();
  }
  return promise;
}
