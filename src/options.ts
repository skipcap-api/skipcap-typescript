import type { Fetch } from "./http.js";

/** All durations are in seconds. */
export const DEFAULTS = {
  baseURL: "https://api.skipcap.io",
  timeout: 30,
  waitTimeout: 75,
  quickDeadline: 70,
  tokenDeadline: 300,
  pollDeadline: 180,
  attempts: 2,
  resendPause: 10,
} as const;

export interface ClientOptions {
  /** Default: the SKIPCAP_API_KEY environment variable. */
  apiKey?: string;
  /** Default: SKIPCAP_BASE_URL, then https://api.skipcap.io. */
  baseURL?: string;
  /**
   * Your own fetch: a proxy for the SDK, other connection settings, tests.
   * It keeps its own redirect policy; the built-in one does not follow
   * redirects.
   */
  fetch?: Fetch;
  /** Seconds for one request that does not wait for an answer. Default 30. */
  timeout?: number;
  /**
   * Seconds for one request that waits for an answer: POST /api/solve and
   * GET /api/result with `wait`. Default 75; 10 at least, keep it at 65–75.
   */
  waitTimeout?: number;
  /** Seconds for a whole call, by kind of call. */
  deadlines?: Deadlines;
  /**
   * How many tasks solve() creates at most, when a task fails for a reason
   * where a new one may help. Default 2; 1 turns it off.
   */
  attempts?: number;
  /**
   * Send an Idempotency-Key with POST /api/solve and /api/submit, so that a
   * repeated request never creates a second task. Default true.
   */
  idempotency?: boolean;
  /**
   * The API key is secret: keep it on your server. Set this to create the
   * client in a browser or a web worker anyway.
   */
  dangerouslyAllowBrowser?: boolean;
}

export interface Deadlines {
  /** solve() of image, text and grid. Default 70. */
  image?: number;
  /** solve() of reCAPTCHA, Turnstile, AWS WAF, hCaptcha and Akamai Web, and wait() without interval. Default 300. */
  token?: number;
  /** wait() with interval. Default 180. */
  poll?: number;
}

export interface CallOptions {
  /** Seconds for each request of this call. */
  timeout?: number;
  signal?: AbortSignal;
}

export interface SolveOptions extends CallOptions {
  /** Seconds for the whole call, including a new task after a failed one. */
  deadline?: number;
  /** Overrides `attempts` of the client for this call. */
  attempts?: number;
  /** Your own key; it also turns off new tasks after a failed one. */
  idempotencyKey?: string;
}

export interface SubmitOptions extends CallOptions {
  idempotencyKey?: string;
}

export interface ResultOptions extends CallOptions {
  /** Seconds the API may wait for the task to finish before it answers, 0–60. */
  wait?: number;
}

export interface WaitOptions extends CallOptions {
  /**
   * Seconds between plain requests. Without it, each request waits on the
   * API until the task finishes.
   */
  interval?: number;
  /**
   * Seconds in all. Default: the token deadline of the client (300), or its
   * poll deadline (180) with `interval`.
   */
  deadline?: number;
}

export type Verdict = "good" | "bad";
