import type { Billing } from "./answers.js";
import type { Code } from "./codes.js";

const inspect = Symbol.for("nodejs.util.inspect.custom");

export class SkipCapError extends Error {
  override name = "SkipCapError";
}

/** The request did not reach the API, or its answer did not come back. */
export class ConnectionError extends SkipCapError {
  override name = "ConnectionError";
}

export class TimeoutError extends ConnectionError {
  override name = "TimeoutError";
}

/** Structured failure details for Akamai Web tasks. */
export interface AkamaiFailure {
  code: string;
  disposition: string;
  retryable: boolean;
}

export interface APIErrorInit {
  status: number;
  code: Code | undefined;
  message: string;
  requestId: string | undefined;
  body: unknown;
  akamaiFailure?: AkamaiFailure | undefined;
}

/** The API answered with an error. */
export class APIError extends SkipCapError {
  override name = "APIError";
  readonly status: number;
  readonly code: Code | undefined;
  /** The X-Request-ID of the answer; quote it when you contact support. */
  readonly requestId: string | undefined;
  /** Structured Akamai failure details when present. */
  readonly akamaiFailure: AkamaiFailure | undefined;
  /**
   * The parsed JSON of the answer, or its raw text when it is not JSON. Not
   * enumerable, so logging the error does not print it.
   */
  declare readonly body: unknown;

  constructor(init: APIErrorInit) {
    const code = init.code === undefined ? "" : ` ${init.code}`;
    super(`HTTP ${init.status}${code}: ${init.message}`);
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId;
    this.akamaiFailure = init.akamaiFailure;
    Object.defineProperty(this, "body", { value: init.body, enumerable: false });
  }

  [inspect](): string {
    const fields = { status: this.status, code: this.code, requestId: this.requestId };
    return `${this.stack ?? this.message} ${JSON.stringify(fields)}`;
  }
}

export class AuthenticationError extends APIError {
  override name = "AuthenticationError";
}

/** HTTP 429 ERROR_RATE_LIMIT: too many requests. */
export class RateLimitError extends APIError {
  override name = "RateLimitError";
}

/** HTTP 429 quota_exceeded: the request limit of the account is used up. */
export class QuotaExceededError extends APIError {
  override name = "QuotaExceededError";
}

/**
 * HTTP 402 insufficient_balance: the balance is too low for this task. Top up
 * the balance in the dashboard.
 */
export class InsufficientBalanceError extends APIError {
  override name = "InsufficientBalanceError";
}

/** HTTP 400 or 422, or 409 idempotency_conflict: fix the request. */
export class InvalidRequestError extends APIError {
  override name = "InvalidRequestError";
}

export class NotFoundError extends APIError {
  override name = "NotFoundError";
}

/** HTTP 5xx, whatever its code. */
export class ServerError extends APIError {
  override name = "ServerError";
}

/** The task finished without an answer. */
export class TaskFailedError extends SkipCapError {
  override name = "TaskFailedError";
  readonly taskId: string;
  readonly code: Code;
  /** Whether the task was charged; undefined when the API did not say. */
  readonly billing?: Billing;
  /** Structured Akamai failure details when present. */
  readonly akamaiFailure?: AkamaiFailure;

  constructor(
    taskId: string,
    code: Code,
    billing?: Billing,
    akamaiFailure?: AkamaiFailure,
  ) {
    super(`Task ${taskId} failed: ${code}`);
    this.taskId = taskId;
    this.code = code;
    this.billing = billing;
    this.akamaiFailure = akamaiFailure;
  }
}

/**
 * The deadline of the call passed before the task finished. The task may
 * still finish later. `cause` is the last error while waiting, if any.
 */
export class DeadlineExceededError extends SkipCapError {
  override name = "DeadlineExceededError";
  /** Undefined when the deadline passed before the API returned a task ID. */
  readonly taskId: string | undefined;

  constructor(taskId: string | undefined, options?: ErrorOptions) {
    super(
      taskId === undefined
        ? "The deadline passed before the API returned a task ID"
        : `Task ${taskId} did not finish before the deadline`,
      options,
    );
    this.taskId = taskId;
  }
}

export function apiError(init: APIErrorInit): APIError {
  const { status, code } = init;
  if (status >= 500) return new ServerError(init);
  if (status === 401) return new AuthenticationError(init);
  if (status === 429 && code === "ERROR_RATE_LIMIT") return new RateLimitError(init);
  if (status === 429 && code === "quota_exceeded") return new QuotaExceededError(init);
  if (status === 402 && code === "insufficient_balance") {
    return new InsufficientBalanceError(init);
  }
  if (status === 400 || status === 422) return new InvalidRequestError(init);
  if (status === 409 && code === "idempotency_conflict") {
    return new InvalidRequestError(init);
  }
  if (status === 404) return new NotFoundError(init);
  return new APIError(init);
}
