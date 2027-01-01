# SkipCap for Node.js

The official TypeScript client of the [SkipCap](https://skipcap.io) API: image
and text CAPTCHAs, image grids, reCAPTCHA v2 and v3, Cloudflare Turnstile,
the Cloudflare challenge page, AWS WAF, hCaptcha and Akamai Web.

- One call per CAPTCHA, no polling loop to write.
- Typed results and errors with stable codes.
- No runtime dependencies: the built-in `fetch` of Node.js.

## Install

```sh
npm install skipcap
```

Node.js 22.12 or newer. The package is ESM-only and ships its type
definitions.

## Quick start

Get an API key in your [dashboard](https://skipcap.io) and put it in the
`SKIPCAP_API_KEY` environment variable.

```ts
import { SkipCap } from "skipcap";

const client = new SkipCap(); // reads SKIPCAP_API_KEY

const solution = await client.image({ imagePath: "captcha.png" });
console.log(solution.answer);
```

The examples below use the `client` from the quick start.

## CAPTCHA kinds

Each method sends one task and returns a `Solution` once the answer is ready.

### Image

Pass the image in exactly one way: `image` (bytes), `imagePath` (a file) or
`imageBase64` (a Base64 string).

```ts
import { readFile } from "node:fs/promises";

const fromBytes = await client.image({ image: await readFile("captcha.png") });
const fromFile = await client.image({ imagePath: "captcha.png", caseSensitive: true });

// A math CAPTCHA such as "7 + 3 = ?": the answer is the result.
const math = await client.image({ imageBase64: "iVBORw0KGgoAAAANSUhEUgAA...", calc: true });
console.log(fromBytes.answer, fromFile.answer, math.answer);
```

Hints for `image` and `text`: `caseSensitive`, `numeric` (`0` any characters,
`1` digits only, `2` letters only, `3` only digits or only letters, `4` both),
`phrase` (several words), `calc` (a math expression), `instructions` (up to 140
characters) and `language` (such as `"en"`).

### Text

```ts
const solution = await client.text({ text: "How many legs does a cat have?", language: "en" });
console.log(solution.answer); // "4"
```

### Image grid

The answer lists the tiles to select, such as `click:1/4/7`, or is
`click:none`. `instructions` is required (a non-empty string, up to 140
characters); `rows`, `cols` and `language` are optional.

```ts
const solution = await client.grid({
  imagePath: "grid.png",
  instructions: "Select all images with a bus",
  rows: 4,
  cols: 4,
});
console.log(solution.answer);
```

### reCAPTCHA v2

reCAPTCHA Enterprise checkbox keys work the same way.

```ts
const solution = await client.recaptchaV2({
  siteKey: "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI",
  pageUrl: "https://example.com/login",
});
// Put the token in the g-recaptcha-response field of the form.
console.log(solution.answer);
```

Some sites do not show the check to every address or country. If the task does
not find the widget on a page that opens for you, pass your own proxy:

```ts
const solution = await client.recaptchaV2({
  siteKey: "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI",
  pageUrl: "https://example.com/login",
  taskProxy: { type: "http", host: "203.0.113.7", port: 8080, login: "user", password: "pass" },
});
```

`taskProxy` takes `type` (`"http"`, `"https"`, `"socks4"` or `"socks5"`),
`host`, `port` (1 to 65535) and, if the proxy needs them, `login` and
`password` together. A wrong type, port or a login without a password throws
before any request. The API refuses a proxy it cannot use with
`InvalidRequestError` code `invalid_proxy`; if the proxy does not work for
the task, the task fails with `TaskFailedError` code `proxy_unreachable`
and the SDK does not resubmit it. Check `error.billing` (`charged` and `reason`) to see whether
it was charged. `taskProxy` is a parameter of the task;
the connection of the SDK itself is set with a custom `fetch` (see
[Configuration](#configuration)).

### reCAPTCHA v3

reCAPTCHA Enterprise score keys work the same way. `action` is the action the
page passes to `grecaptcha.execute`. The token does not guarantee a minimum
score.

```ts
const solution = await client.recaptchaV3({
  siteKey: "YOUR_V3_SITE_KEY",
  pageUrl: "https://example.com/login",
  action: "login",
});
console.log(solution.answer);
```

### Cloudflare Turnstile

```ts
const solution = await client.turnstile({
  siteKey: "1x00000000000000000000AA",
  pageUrl: "https://example.com/signup",
});
// Put the token in the cf-turnstile-response field of the form.
console.log(solution.answer);
```

Optional: `action` and `data` (the `cData` of the widget), `userAgent` (does
not change the User-Agent the token is obtained with; use
`solution.userAgent` if you need a matching one) and `taskProxy`: your proxy,
the same object as for [reCAPTCHA v2](#recaptcha-v2).

### Cloudflare challenge page

Capture `chlPageData`, `action` and `cData` of the challenge in your own browser
(for example with Playwright). `userAgent` is optional and does not change the
User-Agent the token is obtained with; use `solution.userAgent` if you need a
matching one.

```ts
const solution = await client.turnstile({
  siteKey: "1x00000000000000000000AA",
  pageUrl: "https://example.com/",
  pageData: "8b6e4a71c2d94f03a5e6b7c8d9e0f1a2",
  action: "managed",
  data: "3f1c9d2a5b7e4c10",
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
});
// Apply the token in the same browser, with this User-Agent.
console.log(solution.answer, solution.userAgent);
```

The parameters of a challenge page are good for one try: the SDK never sends
such a task twice.

### AWS WAF

`websiteUrl` and `taskProxy` are required. Optional challenge parameters
(`key`, `iv` and `context`) must all be provided together or all omitted; when
set, a failed task is never retried as a new task (transport retries for the
initial request reuse the same `Idempotency-Key` so at most one task is
created). `challengeScript`, `captchaScript` and `userAgent` are optional.
Unlike Turnstile, `userAgent` is applied when obtaining the token; use
`solution.userAgent` for the effective User-Agent.

```ts
const solution = await client.awsWaf({
  websiteUrl: "https://example.com/",
  taskProxy: { type: "http", host: "203.0.113.7", port: 8080, login: "user", password: "pass" },
});
console.log(solution.answer, solution.userAgent);
```

### hCaptcha

`siteKey` (a UUID) and `websiteUrl` are required; hash fragments in
`websiteUrl` are ignored by the API. `taskProxy` is optional: without it the
token is obtained directly; passing one is recommended for Enterprise `rqdata`
tasks. Set `isInvisible` to `true` for invisible widgets. Pass an
`enterprisePayload` object (`rqdata` is optional) to enable Enterprise mode.
`domain`, `userAgent` (applied when obtaining the token) and
`fallbackToActualUa` (defaults to `true` on the API) are optional. Use
`solution.userAgent` for the effective User-Agent and `solution.respKey` for
the optional Enterprise response key.

```ts
const solution = await client.hcaptcha({
  siteKey: "10000000-ffff-ffff-ffff-000000000001",
  websiteUrl: "https://example.com/register",
  isInvisible: true,
  enterprisePayload: { rqdata: "rqdata-value" },
  domain: "hcaptcha.com",
  userAgent: "Mozilla/5.0",
  fallbackToActualUa: false,
  taskProxy: { type: "http", host: "203.0.113.7", port: 8080, login: "user", password: "pass" },
});
console.log(solution.answer, solution.userAgent, solution.respKey);
```

### Akamai Web

Pass `pageUrl`, `userAgent`, `acceptLanguage`, `cookies` and `material`
(`family`, `scriptUrl`, `script`, `scriptUnits`, `xhrOverrides`, or
`secCptChallenge` and `secCptCookie` for `sec_cpt`). When `material.context`
or `material.secCptChallenge` is set, a failed task is not sent again
automatically.

```ts
const solution = await client.akamaiWeb({
  pageUrl: "https://example.com/",
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36",
  acceptLanguage: "en-US,en;q=0.9",
  material: {
    family: "sensor_v3",
    profile: "mac154",
    scriptUrl: "https://example.com/sensor.js",
    script: "window._example = 1;",
  },
});
console.log(solution.answer);
```

### Any kind

`solve` takes a task of any kind; the methods above call it.

```ts
const solution = await client.solve({ type: "text", text: "What is 5 + 3?" });
console.log(solution.answer);
```

## The result

```ts
const solution = await client.text({ text: "What is 5 + 3?" });

solution.taskId; // the task ID, for report()
solution.answer; // the text, the tiles or the token
solution.solveTimeMs; // how long solving took, when known
solution.userAgent; // Turnstile, AWS WAF and hCaptcha: the User-Agent to use with the token
solution.respKey; // hCaptcha Enterprise: optional response key returned with the token
solution.requestId; // the X-Request-ID; quote it when you contact support
solution.metadata; // every metadata field of the answer, as sent
solution.billing; // { charged, reason } or undefined when the API did not say
```

`billing.charged` says whether the task was charged. `billing.reason` is
undefined for an ordinary task; `"client_proxy_failure"` means the proxy you
passed did not work, so the task is free; `"client_proxy_failure_limit"` means
it did not work, but its free failures are used up, so the task is charged.
`"client_page_failure"` and `"client_page_failure_limit"` mean the same for
the page you passed when it turned out wrong once opened (its site key
was not found or did not match, or it led to another host). A
reason this version does not know yet still comes through as a plain string.

## How waiting works

`solve` and the methods of each kind send one request that returns the answer
as soon as it is ready. If the answer is not ready within that request, the
SDK keeps waiting for the same task until the deadline of the call: it never
creates a second task for it.

An image, text or grid task that is not ready in time fails with the code
`solve_timeout`.

## Polling, if you want it

To send a task now and collect the answer later, use `submit`, then `wait` or
`result`.

```ts
const taskId = await client.submit({
  type: "recaptcha_v2",
  siteKey: "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI",
  pageUrl: "https://example.com/login",
});

// Ask at once, then every 5 seconds, for up to 180 seconds.
const solution = await client.wait(taskId, { interval: 5 });
console.log(solution.answer);
```

Without `interval`, `wait` waits on the API, like `solve`. `result` looks once:

```ts
const taskId = await client.submit({ type: "text", text: "What is 5 + 3?" });

// The Solution, or null while the task is still being solved. With wait,
// the API holds the request for up to that many seconds (0–60).
const solution = await client.result(taskId, { wait: 10 });
console.log(solution?.answer ?? "not ready yet");
```

`wait` and `result` throw the same errors as `solve`. A dropped connection, a
timeout or a temporary API error does not end `wait`: it goes on until its
deadline.

## Report whether the answer worked

Tell us whether the target site accepted the answer, within 5 minutes after
the task is solved. The SDK never sends a report by itself.

```ts
const solution = await client.recaptchaV2({
  siteKey: "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI",
  pageUrl: "https://example.com/login",
});
const page = await fetch("https://example.com/login", {
  method: "POST",
  body: new URLSearchParams({ username: "demo", "g-recaptcha-response": solution.answer }),
});
await client.report(solution.taskId, page.ok ? "good" : "bad");
```

A new report for the same task replaces the previous one.

## Balance

`balance()` reads the balance of your account in US dollars. It is free and
creates no task.

```ts
const balance = await client.balance();
if (!balance.limited) {
  console.log("the account is not limited by a balance");
} else {
  console.log(
    balance.available, // what new tasks may cost, such as "10.0700"
    balance.real, // the money you paid in
    balance.bonus, // bonus money, spent after real
    balance.frozen, // the part of real set aside for a refund you asked for
    balance.bonusExpiresAt, // when the bonus that expires first expires (RFC 3339), undefined without a bonus
    balance.bonusExpiring, // the unused remainder of the bonus with the nearest expiry, undefined without a bonus
  );
}
```

Sums are decimal strings with four fraction digits, exactly as the API sent
them. Parse them with a decimal library, never as a `number`. A task is
created when its price is not above `available`; when it is, `solve` and
`submit` throw `InsufficientBalanceError`. An account that a balance does not
limit has `limited: false` and every sum field `undefined`. A key without the
right to read the balance gets an `APIError` with HTTP 403 `insufficient_scope`.
Too many balance reads from one address in a minute are refused with
`RateLimitError`; `balance()` throws it at once, without a repeat, unless the
API names a pause in `Retry-After`.

## Errors

Every error is a `SkipCapError`:

| Error | When | Fields |
|---|---|---|
| `ConnectionError` | the request did not reach the API, or its answer did not come back; the message names the kind of failure | |
| `TimeoutError` | a `ConnectionError`: no answer within the request timeout | |
| `APIError` | the API answered with an error | `status`, `code`, `requestId`, `body` |
| `AuthenticationError` | an `APIError` with HTTP 401: a missing or wrong API key | |
| `RateLimitError` | an `APIError` with HTTP 429 `ERROR_RATE_LIMIT`: too many requests | |
| `QuotaExceededError` | an `APIError` with HTTP 429 `quota_exceeded`: the request limit of the account is used up | |
| `InsufficientBalanceError` | an `APIError` with HTTP 402 `insufficient_balance`: the balance is too low for this task; top up the balance in the dashboard | |
| `InvalidRequestError` | an `APIError` with HTTP 400 or 422, or 409 `idempotency_conflict`: fix the request | |
| `NotFoundError` | an `APIError` with HTTP 404, such as an unknown task ID | |
| `ServerError` | an `APIError` with HTTP 5xx, whatever its code | |
| `TaskFailedError` | the task finished without an answer | `taskId`, `code`, `billing` (as in the result) |
| `DeadlineExceededError` | the deadline of the call passed | `taskId`, `cause` (the last error while waiting, if any) |

A task that is still being solved is never an error.

```ts
import {
  APIError,
  ConnectionError,
  DeadlineExceededError,
  InsufficientBalanceError,
  QuotaExceededError,
  TaskFailedError,
} from "skipcap";

try {
  const solution = await client.turnstile({
    siteKey: "1x00000000000000000000AA",
    pageUrl: "https://example.com/signup",
  });
  console.log(solution.answer);
} catch (error) {
  if (error instanceof TaskFailedError) {
    // Such as ERROR_CAPTCHA_UNSOLVABLE: send a new task later, or give up.
    console.log(`task ${error.taskId} failed: ${error.code}`);
  } else if (error instanceof DeadlineExceededError) {
    console.log(`task ${error.taskId} was not ready in time`);
  } else if (error instanceof QuotaExceededError) {
    console.log("the request limit of the account is used up");
  } else if (error instanceof InsufficientBalanceError) {
    console.log("top up the balance in the dashboard");
  } else if (error instanceof APIError) {
    console.log(error.status, error.code, error.requestId);
  } else if (error instanceof ConnectionError) {
    console.log(error.message);
  } else {
    throw error;
  }
}
```

`code` is a string. The codes the SDK knows are in `ERROR_CODES` and the
`ErrorCode` type; a code the API adds later still comes as a plain string. The
meaning of each code is on the [error codes page](https://skipcap.io/en/docs/troubleshooting).

Errors never contain your API key or the login and password of `taskProxy`, and logging an error or a
`Solution` (`console.log`, `util.inspect`) shows neither the answer nor the
raw body of the API.

### What the SDK repeats by itself

- A request is sent again after a dropped connection, a timeout, a temporary
  API error or too many requests, at most twice per request, with a short
  pause. After `ERROR_RATE_LIMIT` the pause is 15 seconds, unless the API names
  another one. Every repeat of `solve` and `submit` carries the same
  `Idempotency-Key`, so it never creates a second task.
- While the SDK waits for a task that already exists (`solve`, or `wait`
  without `interval`), a dropped connection, a timeout, a temporary API error
  or too many requests do not end the wait: it keeps asking about the same
  task, with pauses, until the deadline. An unknown task, a wrong request or
  key, `quota_exceeded`, a failed task and your own `signal` end it at once.
  `wait` with `interval` goes on the same way; after a refusal it pauses at
  least as long as the API asked.
- When a task fails with a code where a new task may help
  (`ERROR_CAPTCHA_UNSOLVABLE`, `ERROR_TURNSTILE_TIMEOUT`, `ERROR_INTERNAL_ERROR`,
  `ERROR_NO_SLOT_AVAILABLE`), `solve` sends one new task after 10 seconds. Set
  `attempts: 1` to turn this off.
- A pause that would end after the deadline is not taken: the call throws
  `DeadlineExceededError` at once.
- Never repeated: `quota_exceeded`, `insufficient_balance`, invalid requests,
  a challenge page task.

If you run many tasks at once from one address, spread them out: too many
requests in a short time are refused with `ERROR_RATE_LIMIT`.

## Configuration

```ts
import { SkipCap } from "skipcap";

const client = new SkipCap({
  apiKey: process.env.MY_SKIPCAP_KEY, // default: SKIPCAP_API_KEY
  baseURL: "https://api.skipcap.io", // default: SKIPCAP_BASE_URL, then this
  timeout: 30, // seconds for a request that does not wait for an answer
  waitTimeout: 75, // seconds for a request that waits for an answer
  // seconds for a whole call: solve() of image, text and grid; solve() of
  // reCAPTCHA, Turnstile, AWS WAF, hCaptcha and Akamai Web and wait() without interval; wait() with interval
  deadlines: { image: 70, token: 300, poll: 180 },
});
```

| Option | Default | |
|---|---|---|
| `apiKey` | `SKIPCAP_API_KEY` | the API key; the client throws without one |
| `baseURL` | `SKIPCAP_BASE_URL`, then `https://api.skipcap.io` | |
| `fetch` | the global `fetch`, without following redirects | your own fetch-compatible function; it keeps its own redirect policy |
| `timeout` | 30 s | one request that does not wait for an answer |
| `waitTimeout` | 75 s | one `solve` request, or `result` with `wait`; 10 s at least, keep it at 65–75 s |
| `deadlines.image` | 70 s | a whole `solve` call of image, text or grid |
| `deadlines.token` | 300 s | a whole `solve` call of reCAPTCHA, Turnstile, AWS WAF, hCaptcha or Akamai Web, and `wait` without `interval` |
| `deadlines.poll` | 180 s | a whole `wait` call with `interval` |
| `attempts` | 2 | tasks `solve` creates at most after a failed one; 1 turns it off |
| `idempotency` | `true` | send an `Idempotency-Key` with `solve` and `submit` |
| `dangerouslyAllowBrowser` | `false` | allow the client in a browser or a web worker |

To reach the API through a proxy of your own, or to change connection
settings such as the connect timeout, pass a `fetch` that does so, for example
the `fetch` of the `undici` package with a `ProxyAgent` dispatcher.

One client may be shared by any number of concurrent calls: the SDK does not
queue or limit them.

The SDK sends `User-Agent: skipcap-typescript/<version>` and nothing else
about your machine. It has no telemetry, no logging and no global state.

### Per call

Every method takes options as its last argument. All durations are in
seconds. An invalid value throws a `RangeError` before any request: `wait`
outside 0–60, `attempts` below 1, a duration that is negative, `NaN` or
infinite, or a waiting request timeout below 10 s.

```ts
const controller = new AbortController();

const solution = await client.recaptchaV2(
  { siteKey: "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI", pageUrl: "https://example.com/login" },
  {
    deadline: 120, // the whole call
    timeout: 75, // each request of the call
    attempts: 1, // no new task after a failed one
    signal: controller.signal, // cancel the call
  },
);
console.log(solution.answer);
```

- `solve` and the kind methods: `deadline`, `timeout`, `attempts`,
  `idempotencyKey`, `signal`. Your own `idempotencyKey` is sent unchanged and
  also turns off new tasks after a failed one.
- `submit`: `timeout`, `idempotencyKey`, `signal`.
- `result`: `wait` (0–60), `timeout`, `signal`.
- `wait`: `interval`, `deadline` (default `deadlines.token`, or `deadlines.poll`
  with `interval`), `timeout`,
  `signal`.
- `report`: `timeout`, `signal`.

## Timeouts and deadlines

- A **timeout** limits one HTTP request, from start to the end of the answer.
- A **deadline** limits a whole call, including waiting for the task and a new
  task after a failed one. When it passes, or when the next pause would end
  after it, the call throws `DeadlineExceededError`.

A token task can take several minutes. If your deadline is shorter than that,
the task may still finish after the SDK has stopped waiting for it; you can
collect it later with `client.result(taskId)`.

## Browsers

The API key is secret, so the SDK is meant for your server. The constructor
throws in a browser unless you pass `dangerouslyAllowBrowser: true`.

```ts
import { SkipCap } from "skipcap";

// Only where the key is safe to expose, such as an internal tool.
const client = new SkipCap({ apiKey: "YOUR_API_KEY", dangerouslyAllowBrowser: true });
```

## License

MIT
