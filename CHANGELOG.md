# Changelog

## 0.4.0

Akamai Web support.

- Add `AkamaiFamily`, `AkamaiMaterial`, `AkamaiScriptUnit`,
  `AkamaiSecCptChallenge`, `AkamaiXhrOverride`, `AkamaiWebParams`,
  `AkamaiWebTask`, and `client.akamaiWeb()` for Akamai Web tasks
  (`type: "akamai_web"`), supporting `sensor_v2`, `sensor_v3`, `sbsd`,
  `interstitial`, and `sec_cpt` flows.
- Add `AkamaiFailure` and `akamaiFailure` on `TaskFailedError` and `APIError`,
  plus Akamai error codes (`missing_akamai_params`, `unsupported_flow_family`,
  `akamai_not_configured`, `akamai_error`, `akamai_context_expired`,
  `akamai_context_invalid`, `akamai_script_unavailable`, `runtime_failed`,
  `solver_deadline_exceeded`).
- Redact sensitive Akamai session cookies, `xhrOverrides`, `context`, and
  `sec_cpt` inputs in errors.

## 0.3.1

Release pipeline and provenance.

- Publish npm releases via GitHub Actions OIDC Trusted Publishing with npm
  provenance attestations.

## 0.3.0

hCaptcha support.

- Add `HCaptchaEnterprisePayload`, `HCaptchaParams`, `HCaptchaTask`, and
  `client.hcaptcha()` for hCaptcha token tasks (`type: "hcaptcha"`), with
  required `siteKey` (UUID) and `websiteUrl`, optional `taskProxy` (no proxy
  needed by default), `isInvisible`, `enterprisePayload` (`rqdata`), `domain`,
  `userAgent`, and `fallbackToActualUa`.
- Add `Solution.respKey` for the optional hCaptcha Enterprise response key
  (`metadata.resp_key`).
- Add `hcaptcha_not_configured` to `ERROR_CODES`.

## 0.2.0

AWS WAF support and security hardening.

- Add `AwsWafParams`, `AwsWafTask`, and `client.awsWaf()` for AWS WAF
  (`type: "aws_waf"`), with required `websiteUrl` and `taskProxy`, optional
  `key`/`iv`/`context` (all-or-nothing, single-attempt when set),
  `challengeScript`, `captchaScript`, and `userAgent` (applied when obtaining
  the token).
- Add `aws_waf_not_configured` and `invalid_params` to `ERROR_CODES`.
- Redact structured JSON credential fields (`password`, `proxy_password`,
  `login`, etc.) in error messages regardless of secret length.

## 0.1.1

Contract alignment and bug fixes.

- Require a non-empty `instructions` string on `GridParams` / `grid()` to match
  the API requirement.
- Chunk timers exceeding 32-bit signed milliseconds (`> 2_147_483_647 ms`) to
  prevent Node.js `TimeoutOverflowWarning` collapsing long deadlines to 1 ms.
- Validate `baseURL` synchronously in `new SkipCap(...)` and throw
  `SkipCapError` on empty or malformed URLs.
- Respect an aborted caller `AbortSignal` when reading HTTP 402 or 429 bodies.
- Align `pageData: ""` handling, `client_page_failure*` billing reasons, and
  HTTP 504 handling without `task_id`.

## 0.1.0

First release.

- `taskProxy` is an object `{ type, host, port, login?, password? }`. It is
  taken by `recaptchaV2` and `turnstile`; `recaptchaV3` has no proxy. A wrong
  type, a port outside 1–65535 or a login without a password throws before any
  request. The login and password are kept out of errors.
- Error code `proxy_unreachable`: the task proxy did not work. The task is not
  sent again.
- `Solution.billing` and `TaskFailedError.billing`: `{ charged, reason }`, or
  undefined when the API did not say.
- `balance()` reads the balance of the account (`GET /api/balance`): a
  `Balance` with `limited`, `real`, `bonus`, `frozen`, `available`,
  `bonusExpiresAt` and `bonusExpiring`; sums are decimal strings as sent, so no
  digit is lost, and `undefined` when absent. A balance too low for a task
  throws `InsufficientBalanceError` (HTTP 402 `insufficient_balance`), never
  repeated. Codes `insufficient_balance`, `balance_unavailable` (a balance read
  is repeated after it), `insufficient_scope` and `ip_not_allowed`.
- `balance()` throws too many balance reads (`RateLimitError`) at once, with no
  repeat, unless the answer has `Retry-After`. An HTTP 402 is final even when
  its body breaks off: never repeated, code `insufficient_balance`.

- `image`, `text`, `grid`, `recaptchaV2`, `recaptchaV3`, `turnstile` and `solve`:
  one call per CAPTCHA, waiting for the same task until the deadline.
- `submit`, `result` and `wait` for polling on request; `report`.
- Waiting for an existing task goes on through transient failures until the
  deadline; `DeadlineExceededError.cause` keeps the last error.
- Idempotency codes `invalid_idempotency_key`, `idempotency_conflict`,
  `idempotency_unavailable`; 409 `idempotency_conflict` is an
  `InvalidRequestError`, other 409s stay an `APIError`.
- `wait` with `interval` asks at once, then after each pause, and goes on
  through transient failures until its deadline.
- Client deadlines `deadlines: { image, token, poll }` (70, 300, 180 s).
- A `failed` answer without an error code is an unexpected answer (`APIError`).
- A pause that would end after the deadline ends the call at once with
  `DeadlineExceededError`. Invalid `wait`, `attempts` or `interval` throws a
  `RangeError` before any request.
- One client serves any number of concurrent calls, with no limit in the SDK.
- Review fixes: error classes by status and code; `idempotency_unavailable`
  repeated only with a key; every long-wait request gets a fresh `wait`;
  polling pauses as long as the API asked; secrets, answers and raw bodies
  stay out of errors and logs (`ConnectionError` has no `cause`); no redirects
  with the built-in fetch; `attempts` on the client; workers count as a
  browser; durations and the waiting timeout are checked before any request.
- Defaults: request timeout 30 s, waiting request 75 s, deadline 70 s for image,
  text and grid and 300 s for reCAPTCHA and Turnstile, polling every 5 s for up
  to 180 s, at most 2 repeats per request, 2 attempts after a failed task.
