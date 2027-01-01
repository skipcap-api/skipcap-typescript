import { akamaiFailureOf } from "./answers.js";
import { NOT_CREATED_CODES, POLL_AGAIN_CODES } from "./codes.js";
import {
  APIError,
  type AkamaiFailure,
  ConnectionError,
  DeadlineExceededError,
  InsufficientBalanceError,
  SkipCapError,
  TimeoutError,
  apiError,
} from "./errors.js";

export type Fetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface Transport {
  fetch: Fetch;
  baseURL: string;
  apiKey: string;
  userAgent: string;
}

/** The end of one SDK call. `taskId` is filled in once the API names the task. */
export interface Deadline {
  at: number;
  signal: AbortSignal;
  taskId: string | undefined;
}

export interface HttpRequest {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  idempotencyKey?: string | undefined;
  /**
   * "post": a POST that can create a task and has no idempotency key, so it
   * is sent again only when the task surely was not created.
   */
  retry: "safe" | "post";
  /** Repeats of this one request. Default MAX_RETRIES. */
  retries?: number;
  timeout: number;
  signal?: AbortSignal | undefined;
  deadline?: Deadline | undefined;
  /** Values that must never appear in a stored error, such as a task proxy. */
  secrets?: readonly string[];
}

export interface HttpResponse {
  status: number;
  body: unknown;
  requestId: string | undefined;
}

export const MAX_RETRIES = 2;
export const MAX_RETRY_AFTER = 120;
const RATE_LIMIT_PAUSE = 15;
const MAX_TIMER_MS = 2_147_483_647;
export const REDACTED = "[redacted]";

// Error codes of a refused connection: the request body was not sent.
const CONNECT_ERRORS = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

// The pause the last answer asked for (Retry-After, or the pause of
// ERROR_RATE_LIMIT), for loops that go on after send() gave up.
const pauses = new WeakMap<SkipCapError, number>();

export function askedPause(error: SkipCapError): number | undefined {
  return pauses.get(error);
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof timer.unref === "function"
  ) {
    timer.unref();
  }
}

function createTimeoutSignal(ms: number): {
  signal: AbortSignal;
  cancel: () => void;
} {
  if (ms <= 0) {
    return {
      signal: AbortSignal.abort(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      ),
      cancel: () => {},
    };
  }
  if (ms <= MAX_TIMER_MS) {
    return { signal: AbortSignal.timeout(ms), cancel: () => {} };
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let remaining = ms;
  const schedule = () => {
    if (cancelled || remaining - MAX_TIMER_MS === remaining) return;
    const chunk = Math.min(remaining, MAX_TIMER_MS);
    remaining -= chunk;
    timer = setTimeout(() => {
      timer = undefined;
      if (cancelled) return;
      if (remaining > 0) {
        schedule();
      } else {
        controller.abort(
          new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        );
      }
    }, chunk);
    unrefTimer(timer);
  };
  schedule();
  return {
    signal: controller.signal,
    cancel: () => {
      cancelled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

export function makeDeadline(seconds: number): Deadline {
  const ms = Math.ceil(seconds * 1000);
  const { signal } = createTimeoutSignal(ms);
  return { at: Date.now() + ms, signal, taskId: undefined };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function signalOf(
  signal: AbortSignal | undefined,
  deadline: Deadline | undefined,
): AbortSignal | undefined {
  const signals = [signal, deadline?.signal].filter(
    (s): s is AbortSignal => s !== undefined,
  );
  return signals.length === 0 ? undefined : AbortSignal.any(signals);
}

// The error for a stopped call: the caller's own abort reason, or the end of
// the deadline.
export function stopped(
  signal: AbortSignal | undefined,
  deadline: Deadline | undefined,
  cause?: SkipCapError,
): unknown {
  if (signal?.aborted) return signal.reason;
  if (deadline && (deadline.signal.aborted || Date.now() >= deadline.at)) {
    return new DeadlineExceededError(deadline.taskId, cause && { cause });
  }
  return undefined;
}

// Whether a pause ends before the deadline.
export function fits(seconds: number, deadline: Deadline | undefined): boolean {
  return deadline === undefined || Date.now() + seconds * 1000 < deadline.at;
}

export function sleep(
  seconds: number,
  signal?: AbortSignal,
  deadline?: Deadline,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const signals = [signal, deadline?.signal].filter(
      (s): s is AbortSignal => s !== undefined,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let remaining = Math.max(0, seconds * 1000);
    let finished = false;
    const done = () => {
      finished = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const s of signals) s.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (finished) return;
      done();
      reject(stopped(signal, deadline));
    };
    const schedule = () => {
      if (finished) return;
      const chunk = Math.min(remaining, MAX_TIMER_MS);
      remaining -= chunk;
      timer = setTimeout(() => {
        timer = undefined;
        if (finished) return;
        if (remaining > 0) {
          schedule();
        } else {
          done();
          resolve();
        }
      }, chunk);
    };
    for (const s of signals) {
      if (s.aborted) return onAbort();
      s.addEventListener("abort", onAbort, { once: true });
    }
    schedule();
  });
}

export function backoff(retry: number): number {
  return Math.min(0.5 * 2 ** retry, 8) * (1 - Math.random() * 0.25);
}

// While a task is being solved, only these failures keep the wait going.
export function transient(error: unknown): error is SkipCapError {
  if (error instanceof ConnectionError) return true;
  if (!(error instanceof APIError)) return false;
  if (error.status === 429) return error.code !== "quota_exceeded";
  return error.status >= 500;
}

export async function send(
  transport: Transport,
  request: HttpRequest,
): Promise<HttpResponse> {
  const retries = request.retries ?? MAX_RETRIES;
  for (let retry = 0; ; retry += 1) {
    const outcome = await attempt(transport, request);
    if ("response" in outcome) return outcome.response;
    const { error, pause } = outcome;
    // A refused balance is the answer, even when the deadline ended on its body.
    if (error instanceof InsufficientBalanceError) throw error;
    // The whole deadline is used up: say so, with the failure as the cause.
    const late = stopped(undefined, request.deadline, error);
    if (late !== undefined) throw late;
    const again =
      outcome.retryable &&
      retry < retries &&
      (pause === undefined || pause <= MAX_RETRY_AFTER);
    if (!again) throw error;
    const wait = pause ?? backoff(retry);
    if (!fits(wait, request.deadline)) {
      throw new DeadlineExceededError(request.deadline?.taskId, { cause: error });
    }
    await sleep(wait, request.signal, request.deadline);
  }
}

type Outcome =
  | { response: HttpResponse }
  | { error: SkipCapError; retryable: boolean; pause?: number | undefined };

async function attempt(
  transport: Transport,
  request: HttpRequest,
): Promise<Outcome> {
  const halt = stopped(request.signal, request.deadline);
  if (halt !== undefined) throw halt;

  const url = new URL(transport.baseURL.replace(/\/+$/, "") + request.path);
  for (const [name, value] of Object.entries(request.query ?? {})) {
    url.searchParams.set(name, value);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${transport.apiKey}`,
    Accept: "application/json",
    "User-Agent": transport.userAgent,
  };
  if (request.body !== undefined) headers["Content-Type"] = "application/json";
  const keyed = request.idempotencyKey !== undefined;
  if (request.idempotencyKey !== undefined) {
    headers["Idempotency-Key"] = request.idempotencyKey;
  }
  const { signal: timeout, cancel: cancelTimeout } = createTimeoutSignal(
    Math.ceil(request.timeout * 1000),
  );
  const signal = AbortSignal.any(
    [timeout, request.signal, request.deadline?.signal].filter(
      (s): s is AbortSignal => s !== undefined,
    ),
  );

  let status: number;
  let text: string;
  let responseHeaders: Headers;
  try {
    try {
      const response = await transport.fetch(url, {
        method: request.method,
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        signal,
      });
      status = response.status;
      responseHeaders = response.headers;
      try {
        text = await response.text();
      } catch (cause) {
        if (request.signal?.aborted) throw request.signal.reason;
        // A 402 or 429 is acted on by its status and headers even without its
        // body: a repeat after a 402 could create a paid task once money is
        // there, and a repeat inside the limit window only meets the limit.
        if (status !== 402 && status !== 429) throw cause;
        text = "";
      }
    } catch (cause) {
      const halted = stopped(request.signal, request.deadline);
      if (halted !== undefined) throw halted;
      if (timeout.aborted) {
        const error = new TimeoutError(
          `No answer from the API within ${request.timeout} s`,
        );
        // The body may have been sent: a POST without a key is not repeated.
        return { error, retryable: request.retry === "safe" };
      }
      // The raw exception may hold the request with its headers: keep its kind.
      const error = new ConnectionError(`Could not reach the API (${kindOf(cause)})`);
      return {
        error,
        retryable: request.retry === "safe" || refusedConnection(cause),
      };
    }
  } finally {
    cancelTimeout();
  }

  const secrets = [transport.apiKey, ...(request.secrets ?? [])];
  const requestId = responseHeaders.get("X-Request-ID") ?? undefined;
  const body = parseJSON(text);
  if (status >= 200 && status < 300) {
    if (body === undefined) {
      const error = unexpectedAnswer({ status, body: text, requestId }, secrets);
      return { error, retryable: false };
    }
    return { response: { status, body, requestId } };
  }

  const fields = errorFields(body, text, secrets);
  const message = fields.message;
  const rawCode = fields.code ?? (status === 402 ? "insufficient_balance" : undefined);
  const code = rawCode === undefined ? undefined : redact(rawCode, secrets);
  const safeRequestId = requestId === undefined ? undefined : redact(requestId, secrets);
  const redactedBody = redact(body ?? text, secrets);
  const redactedFields = errorFields(redactedBody, redact(text, secrets), secrets);
  const error = apiError({
    status,
    code,
    message: redact(message ?? `HTTP ${status}`, secrets),
    requestId: safeRequestId,
    body: redactedBody,
    akamaiFailure: redactedFields.akamaiFailure ?? fields.akamaiFailure,
  });
  const retryAfter = parseRetryAfter(responseHeaders.get("Retry-After"));
  const pause =
    retryAfter ??
    (status === 429 && code === "ERROR_RATE_LIMIT" ? RATE_LIMIT_PAUSE : undefined);
  if (pause !== undefined) pauses.set(error, pause);
  // The balance limit is counted per minute: a repeat without the API's
  // Retry-After would only be refused again.
  const balanceLimited =
    request.path === "/api/balance" && status === 429 && retryAfter === undefined;
  // A balance 429 whose body broke off is still the limit; its Retry-After
  // decides the repeat.
  const cutLimit = request.path === "/api/balance" && status === 429 && text === "";
  const retryable =
    !balanceLimited && (cutLimit || canRetry(status, code, request.retry, keyed));
  return { error, retryable, pause };
}

// An answer of the API that the SDK does not understand. The answer field
// is dropped: it may be a token.
export function unexpectedAnswer(
  response: HttpResponse,
  secrets: readonly string[],
): APIError {
  const body = isRecord(response.body)
    ? Object.fromEntries(Object.entries(response.body).filter(([k]) => k !== "answer"))
    : response.body;
  return new APIError({
    status: response.status,
    code: undefined,
    message: "unexpected response",
    requestId:
      response.requestId === undefined ? undefined : redact(response.requestId, secrets),
    body: redact(body, secrets),
  });
}

function canRetry(
  status: number,
  code: string | undefined,
  policy: HttpRequest["retry"],
  keyed: boolean,
): boolean {
  if (code === "ERROR_RATE_LIMIT") return status === 429;
  if (code === "idempotency_unavailable") return status === 503 && keyed;
  if (code !== undefined && NOT_CREATED_CODES.has(code)) return status === 503;
  if (policy === "post" || status < 500) return false;
  return code === undefined || POLL_AGAIN_CODES.has(code) || code === "balance_unavailable";
}

// Shorter values are not secrets worth hiding in arbitrary text, and hiding
// them would garble prose. Explicit JSON credential fields, URL userinfo, and
// Bearer headers still redact regardless of length.
const MIN_SECRET = 8;
const URL_USERINFO_RE = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/\s?#\\"']+)@/g;
const BEARER_TOKEN_RE = /(\bBearer\s+)([^\s"',;}\]]+)/gi;
const SENSITIVE_CREDENTIAL_FIELDS = new Set([
  "password",
  "proxy_password",
  "proxypassword",
  "login",
  "proxy_login",
  "proxylogin",
]);

function redactString(text: string, hidden: readonly string[]): string {
  let out = text
    .replace(URL_USERINFO_RE, `$1${REDACTED}@`)
    .replace(BEARER_TOKEN_RE, `$1${REDACTED}`);
  for (const secret of hidden) {
    out = out.split(secret).join(REDACTED);
  }
  return out;
}

function redactInner(
  value: unknown,
  hidden: readonly string[],
  exactFieldSecrets: ReadonlySet<string>,
): unknown {
  if (typeof value === "string") {
    return redactString(value, hidden);
  }
  if (Array.isArray(value)) return value.map((v) => redactInner(v, hidden, exactFieldSecrets));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        if (k === "task_id") return [k, v];
        if (
          SENSITIVE_CREDENTIAL_FIELDS.has(k.toLowerCase()) &&
          typeof v === "string" &&
          exactFieldSecrets.has(v)
        ) {
          return [k, REDACTED];
        }
        return [k, redactInner(v, hidden, exactFieldSecrets)];
      }),
    );
  }
  return value;
}

function safeEncodeURIComponent(value: string): string | undefined {
  try {
    return encodeURIComponent(value);
  } catch {
    return undefined;
  }
}

// Every secret in strings of `value` becomes REDACTED; task_id stays as it
// is, the SDK reads it.
export function redact<T>(value: T, secrets: readonly string[]): T;
export function redact(value: unknown, secrets: readonly string[]): unknown {
  const hiddenSet = new Set<string>();
  for (const s of secrets) {
    if ([...s].length >= MIN_SECRET) {
      hiddenSet.add(s);
      const encoded = safeEncodeURIComponent(s);
      if (encoded !== undefined && encoded !== s) hiddenSet.add(encoded);
    }
  }
  const hidden = Array.from(hiddenSet).sort((a, b) => b.length - a.length);
  const exactFieldSecrets = new Set(secrets.filter((s) => s.length > 0));
  return redactInner(value, hidden, exactFieldSecrets);
}

function kindOf(cause: unknown): string {
  for (let error = cause, depth = 0; isRecord(error) && depth < 4; depth += 1) {
    if (typeof error.code === "string") return error.code;
    error = error.cause;
  }
  return cause instanceof Error ? cause.name : "unknown";
}

function refusedConnection(cause: unknown): boolean {
  for (let error = cause, depth = 0; isRecord(error) && depth < 4; depth += 1) {
    if (typeof error.code === "string" && CONNECT_ERRORS.has(error.code)) {
      return true;
    }
    // Several addresses of one host were tried: all of them must refuse.
    if (Array.isArray(error.errors) && error.errors.length > 0) {
      return error.errors.every(refusedConnection);
    }
    error = error.cause;
  }
  return false;
}

function parseJSON(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// The code and message of an error answer. ERROR_RATE_LIMIT may also come as
// plain text or as {"status": 0, "request": "ERROR_RATE_LIMIT"}.
function errorFields(
  body: unknown,
  text: string,
  secrets: readonly string[] = [],
): {
  code: string | undefined;
  message: string | undefined;
  akamaiFailure: AkamaiFailure | undefined;
} {
  if (isRecord(body)) {
    const error = body.error;
    if (isRecord(error)) {
      return {
        code: typeof error.code === "string" ? error.code : undefined,
        message: typeof error.message === "string" ? error.message : undefined,
        akamaiFailure: akamaiFailureOf(error.akamai_failure, secrets),
      };
    }
    if (body.status === 0 && typeof body.request === "string") {
      return {
        code: body.request,
        message: body.request,
        akamaiFailure: undefined,
      };
    }
  }
  const plain = text.trim();
  if (plain === "ERROR_RATE_LIMIT") {
    return { code: plain, message: plain, akamaiFailure: undefined };
  }
  return { code: undefined, message: undefined, akamaiFailure: undefined };
}

// Seconds; below 0 counts as 0, anything else that is not a number as absent.
function parseRetryAfter(value: string | null): number | undefined {
  const text = value?.trim() ?? "";
  if (!/^-?\d+(\.\d+)?$/.test(text)) return undefined;
  return Math.max(0, Number(text));
}
