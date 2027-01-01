import { type AkamaiFailure, TaskFailedError } from "./errors.js";
import { type HttpResponse, REDACTED, isRecord, redact, unexpectedAnswer } from "./http.js";

/** Whether a finished task was charged. */
export interface Billing {
  charged: boolean;
  /**
   * Set only when a special rule applied: `client_proxy_failure` means the
   * proxy you passed did not work, so the task is free;
   * `client_proxy_failure_limit` means it did not work, but its free failures
   * are used up, so the task is charged.
   * `client_page_failure` and `client_page_failure_limit` mean the same for
   * the page you passed when it turned out wrong once opened (its site key
   * was not found or did not match, or it led to another host).
   */
  reason?: string;
}

export interface Solution {
  taskId: string;
  answer: string;
  solveTimeMs: number | undefined;
  /** Turnstile, AWS WAF and hCaptcha: use this User-Agent when you apply the token. */
  userAgent: string | undefined;
  /** hCaptcha Enterprise: optional response key returned alongside the token. */
  respKey: string | undefined;
  /** X-Request-ID of the answer; quote it when you contact support. */
  requestId: string | undefined;
  /** Every metadata field of the answer, as sent. */
  metadata: Record<string, unknown>;
  /** Whether the task was charged; undefined when the API did not say. */
  billing?: Billing;
}

const inspect = Symbol.for("nodejs.util.inspect.custom");

/**
 * The Solution of a completed task, null while it is processing; a failed
 * task throws TaskFailedError. `requested` is the task ID the SDK asked
 * about, used when a processing answer does not repeat it.
 */
export function solutionOf(
  response: HttpResponse,
  secrets: readonly string[],
  requested?: string,
): Solution | null {
  const { body, requestId } = response;
  const status = isRecord(body) ? body.status : undefined;
  const taskId = optionalTaskId(body);
  if (status === "processing" && (taskId ?? requested) !== undefined) return null;
  if (!isRecord(body) || taskId === undefined) {
    throw unexpectedAnswer(response, secrets);
  }
  if (status === "failed") {
    const code = failureCode(body.error);
    if (code === undefined) throw unexpectedAnswer(response, secrets);
    throw new TaskFailedError(
      taskId,
      redact(code, secrets),
      billingOf(body.billing, secrets),
      akamaiFailureOf(isRecord(body.error) ? body.error.akamai_failure : undefined, secrets),
    );
  }
  if (status !== "completed" || typeof body.answer !== "string") {
    throw unexpectedAnswer(response, secrets);
  }
  const metadata = isRecord(body.metadata) ? body.metadata : {};
  const solution: Solution = {
    taskId,
    answer: body.answer,
    solveTimeMs:
      typeof metadata.solve_time_ms === "number" ? metadata.solve_time_ms : undefined,
    userAgent:
      typeof metadata.user_agent === "string" ? metadata.user_agent : undefined,
    respKey:
      typeof metadata.resp_key === "string" ? metadata.resp_key : undefined,
    requestId,
    metadata,
    billing: billingOf(body.billing, secrets),
  };
  // Logging a Solution shows neither the answer, respKey nor the metadata.
  Object.defineProperty(solution, inspect, {
    enumerable: false,
    value: () =>
      `Solution ${JSON.stringify({
        ...solution,
        answer: REDACTED,
        respKey: solution.respKey === undefined ? undefined : REDACTED,
        metadata: undefined,
      })}`,
  });
  return solution;
}

function billingOf(value: unknown, secrets: readonly string[]): Billing | undefined {
  if (!isRecord(value) || typeof value.charged !== "boolean") return undefined;
  return typeof value.reason === "string"
    ? { charged: value.charged, reason: redact(value.reason, secrets) }
    : { charged: value.charged };
}

export function akamaiFailureOf(
  value: unknown,
  secrets: readonly string[] = [],
): AkamaiFailure | undefined {
  if (
    !isRecord(value) ||
    typeof value.code !== "string" ||
    typeof value.disposition !== "string" ||
    typeof value.retryable !== "boolean"
  ) {
    return undefined;
  }
  return {
    code: redact(value.code, secrets),
    disposition: redact(value.disposition, secrets),
    retryable: value.retryable,
  };
}

// For CAPTCHA tasks error.code is solver_error and error.message the reason.
function failureCode(error: unknown): string | undefined {
  if (!isRecord(error) || typeof error.code !== "string" || error.code === "") {
    return undefined;
  }
  if (error.code !== "solver_error") return error.code;
  return typeof error.message === "string" && error.message !== ""
    ? error.message
    : error.code;
}

export function taskIdOf(response: HttpResponse, secrets: readonly string[]): string {
  const taskId = optionalTaskId(response.body);
  if (taskId === undefined) throw unexpectedAnswer(response, secrets);
  return taskId;
}

export function optionalTaskId(body: unknown): string | undefined {
  return isRecord(body) && typeof body.task_id === "string" && body.task_id !== ""
    ? body.task_id
    : undefined;
}
