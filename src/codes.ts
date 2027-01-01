/**
 * The public error codes of the SkipCap API. A code the API sends that is not
 * listed here still reaches you as a plain string in `code`.
 */
export const ERROR_CODES = [
  "missing_auth",
  "invalid_auth_format",
  "invalid_api_key",
  "ip_not_allowed",
  "insufficient_scope",

  "invalid_json",
  "missing_type",
  "invalid_type",
  "unsupported_type",
  "empty_image",
  "empty_text",
  "invalid_image",
  "image_too_large",
  "missing_recaptcha_params",
  "invalid_recaptcha_action",
  "invalid_recaptcha_params",
  "invalid_page_url",
  "unsupported_recaptcha_option",
  "missing_turnstile_params",
  "invalid_turnstile_params",
  "forbidden_turnstile_destination",
  "invalid_params",
  "invalid_proxy",
  "missing_task_id",
  "invalid_wait",
  "invalid_idempotency_key",
  "idempotency_conflict",
  "invalid_report_result",
  "missing_akamai_params",
  "unsupported_flow_family",
  "ERROR_RECAPTCHA_PARAMS",
  "ERROR_TURNSTILE_PARAMS",

  "task_not_found",
  "solve_timeout",
  "ERROR_CAPTCHA_UNSOLVABLE",
  "ERROR_TURNSTILE_TIMEOUT",
  "ERROR_BAD_PROXY",
  "proxy_unreachable",
  "ERROR_TURNSTILE_CHALLENGE_PARAMS_REQUIRED",
  "task_not_completed",
  "report_window_expired",
  "akamai_error",
  "akamai_context_expired",
  "akamai_context_invalid",
  "akamai_script_unavailable",
  "runtime_failed",
  "solver_deadline_exceeded",

  "quota_exceeded",
  "insufficient_balance",
  "ERROR_RATE_LIMIT",
  "quota_unavailable",

  "no_slot_available",
  "internal_error",
  "unknown_status",
  "solver_not_configured",
  "recaptcha_not_configured",
  "turnstile_not_configured",
  "aws_waf_not_configured",
  "hcaptcha_not_configured",
  "akamai_not_configured",
  "ERROR_NO_SLOT_AVAILABLE",
  "ERROR_INTERNAL_ERROR",
  "idempotency_unavailable",
  "balance_unavailable",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** A known code, or any other string the API may add later. */
export type Code = ErrorCode | (string & {});

const codes = (...list: ErrorCode[]): ReadonlySet<string> => new Set(list);

/** Answers of GET /api/result after which the same task is asked again. */
export const POLL_AGAIN_CODES = codes(
  "ERROR_RATE_LIMIT",
  "internal_error",
  "unknown_status",
);

/** Reasons of a failed task after which a new task may help. */
export const RESEND_CODES = codes(
  "ERROR_CAPTCHA_UNSOLVABLE",
  "ERROR_TURNSTILE_TIMEOUT",
  "ERROR_INTERNAL_ERROR",
  "ERROR_NO_SLOT_AVAILABLE",
  "runtime_failed",
  "solver_deadline_exceeded",
);

/**
 * HTTP 503 answers sent before a task is created, so a POST without an
 * idempotency key may be sent again.
 */
export const NOT_CREATED_CODES = codes(
  "no_slot_available",
  "quota_unavailable",
  "idempotency_unavailable",
);
