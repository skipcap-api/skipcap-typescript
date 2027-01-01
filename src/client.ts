import { type Solution, optionalTaskId, solutionOf, taskIdOf } from "./answers.js";
import { integer, interval as checkInterval, seconds, waitTimeout } from "./args.js";
import { type Balance, balanceOf } from "./balance.js";
import { RESEND_CODES } from "./codes.js";
import {
  APIError,
  DeadlineExceededError,
  SkipCapError,
  TaskFailedError,
} from "./errors.js";
import {
  type Deadline,
  type Fetch,
  type Transport,
  fits,
  makeDeadline,
  send,
  signalOf,
  sleep,
  stopped,
} from "./http.js";
import {
  type CallOptions,
  type ClientOptions,
  DEFAULTS,
  type Deadlines,
  type ResultOptions,
  type SolveOptions,
  type SubmitOptions,
  type Verdict,
  type WaitOptions,
} from "./options.js";
import {
  type AkamaiWebParams,
  type AwsWafParams,
  type GridParams,
  type HCaptchaParams,
  type ImageParams,
  type RecaptchaV2Params,
  type RecaptchaV3Params,
  type Task,
  type TaskType,
  type TextParams,
  type TurnstileParams,
  type WireTask,
  isChallengePage,
  secretsOf,
  toWire,
} from "./tasks.js";
import { VERSION } from "./version.js";
import { MAX_WAIT, type Read, poll, waitOnAPI } from "./wait.js";

const QUICK_TYPES: ReadonlySet<TaskType> = new Set(["image", "text", "grid"]);
const MAX_TRACKED_TASK_SECRETS = 1024;
const MAX_TRACKED_TASK_SECRET_BYTES = 4 * 1024 * 1024;

const UTF8 = new TextEncoder();

function secretListBytes(secrets: readonly string[]): number {
  let total = 0;
  for (const secret of secrets) {
    total += UTF8.encode(secret).byteLength;
  }
  return total;
}

// One client may serve any number of calls at once: its fields never change
// after the constructor, and every call keeps its own state.
export class SkipCap {
  readonly #transport: Transport;
  readonly #timeout: number;
  readonly #waitTimeout: number;
  readonly #deadlines: Required<Deadlines>;
  readonly #attempts: number;
  readonly #idempotency: boolean;
  readonly #taskSecrets = new Map<string, readonly string[]>();
  #taskSecretBytes = 0;

  constructor(options: ClientOptions = {}) {
    if (inBrowser() && options.dangerouslyAllowBrowser !== true) {
      throw new SkipCapError(
        "The API key is secret: use the SDK on your server. To create the client in a browser anyway, pass dangerouslyAllowBrowser: true",
      );
    }
    const apiKey = options.apiKey ?? env("SKIPCAP_API_KEY");
    if (apiKey === undefined || apiKey === "") {
      throw new SkipCapError(
        "No API key: pass apiKey or set the SKIPCAP_API_KEY environment variable",
      );
    }
    const baseURL = validateBaseURL(
      options.baseURL ?? env("SKIPCAP_BASE_URL") ?? DEFAULTS.baseURL,
    );
    // The built-in fetch does not follow redirects; your own fetch keeps its
    // policy.
    const fetch: Fetch =
      options.fetch ??
      ((input, init) => globalThis.fetch(input, { ...init, redirect: "manual" }));
    this.#transport = {
      fetch,
      apiKey,
      baseURL,
      userAgent: `skipcap-typescript/${VERSION}`,
    };
    this.#timeout = seconds("timeout", options.timeout ?? DEFAULTS.timeout);
    this.#waitTimeout = waitTimeout(
      "waitTimeout",
      options.waitTimeout ?? DEFAULTS.waitTimeout,
    );
    const deadlines = options.deadlines ?? {};
    this.#deadlines = {
      image: seconds("deadlines.image", deadlines.image ?? DEFAULTS.quickDeadline),
      token: seconds("deadlines.token", deadlines.token ?? DEFAULTS.tokenDeadline),
      poll: seconds("deadlines.poll", deadlines.poll ?? DEFAULTS.pollDeadline),
    };
    this.#attempts = integer("attempts", options.attempts ?? DEFAULTS.attempts, 1);
    this.#idempotency = options.idempotency ?? true;
  }

  image(params: ImageParams, options?: SolveOptions): Promise<Solution> {
    return this.solve({ type: "image", ...params }, options);
  }

  text(params: TextParams, options?: SolveOptions): Promise<Solution> {
    return this.solve({ type: "text", ...params }, options);
  }

  grid(params: GridParams, options?: SolveOptions): Promise<Solution> {
    return this.solve({ type: "grid", ...params }, options);
  }

  recaptchaV2(
    params: RecaptchaV2Params,
    options?: SolveOptions,
  ): Promise<Solution> {
    return this.solve({ type: "recaptcha_v2", ...params }, options);
  }

  recaptchaV3(
    params: RecaptchaV3Params,
    options?: SolveOptions,
  ): Promise<Solution> {
    return this.solve({ type: "recaptcha_v3", ...params }, options);
  }

  turnstile(
    params: TurnstileParams,
    options?: SolveOptions,
  ): Promise<Solution> {
    return this.solve({ type: "turnstile", ...params }, options);
  }

  awsWaf(
    params: AwsWafParams,
    options?: SolveOptions,
  ): Promise<Solution> {
    return this.solve({ type: "aws_waf", ...params }, options);
  }

  hcaptcha(
    params: HCaptchaParams,
    options?: SolveOptions,
  ): Promise<Solution> {
    return this.solve({ type: "hcaptcha", ...params }, options);
  }

  akamaiWeb(
    params: AkamaiWebParams,
    options?: SolveOptions,
  ): Promise<Solution> {
    return this.solve({ type: "akamai_web", ...params }, options);
  }

  // Solves a task of any kind and returns its answer.
  async solve(task: Task, options: SolveOptions = {}): Promise<Solution> {
    const timeout = waitTimeout("timeout", options.timeout ?? this.#waitTimeout);
    const requested = integer("attempts", options.attempts ?? this.#attempts, 1);
    const deadline = makeDeadline(
      seconds(
        "deadline",
        options.deadline ??
          (QUICK_TYPES.has(task.type) ? this.#deadlines.image : this.#deadlines.token),
      ),
    );
    const { signal } = options;
    const secrets = secretsOf(task);
    const body = await prepare(task, signal, deadline);
    const ownKey = options.idempotencyKey;
    const attempts = ownKey !== undefined || isChallengePage(task) ? 1 : requested;

    for (let attempt = 1; ; attempt += 1) {
      const key = ownKey ?? this.#newKey();
      try {
        return await this.#solveOnce(body, key, deadline, timeout, secrets, signal);
      } catch (error) {
        const resend =
          error instanceof TaskFailedError &&
          RESEND_CODES.has(error.code) &&
          attempt < attempts;
        if (!resend) throw error;
        // A new task would help, but its pause does not fit in the deadline.
        const late = new DeadlineExceededError(error.taskId, { cause: error });
        if (!fits(DEFAULTS.resendPause, deadline)) throw late;
        await sleep(DEFAULTS.resendPause, signal, deadline).catch((stop: unknown) => {
          throw stop instanceof DeadlineExceededError ? late : stop;
        });
        deadline.taskId = undefined;
      }
    }
  }

  /**
   * Creates a task and returns its ID at once.
   *
   * Remembers task-bound secrets in memory for up to 1,024 recent task IDs on
   * this client so subsequent `result`, `wait`, and `report` calls continue to
   * redact them on error.
   */
  async submit(task: Task, options: SubmitOptions = {}): Promise<string> {
    const timeout = seconds("timeout", options.timeout ?? this.#timeout);
    const secrets = secretsOf(task);
    const body = await prepare(task, options.signal, undefined);
    const key = options.idempotencyKey ?? this.#newKey();
    const response = await send(this.#transport, {
      method: "POST",
      path: "/api/submit",
      body,
      idempotencyKey: key,
      retry: key === undefined ? "post" : "safe",
      timeout,
      signal: options.signal,
      secrets,
    });
    const taskId = taskIdOf(response, [this.#transport.apiKey, ...secrets]);
    this.#rememberTaskSecrets(taskId, secrets);
    return taskId;
  }

  /**
   * One look at the task: its Solution, or null while it is still being
   * solved. Throws TaskFailedError when the task failed.
   *
   * Redacts the API key and secrets from up to 1,024 recent task IDs tracked
   * by this client.
   */
  async result(
    taskId: string,
    options: ResultOptions = {},
  ): Promise<Solution | null> {
    const wait = integer("wait", options.wait ?? 0, 0, MAX_WAIT);
    const timeout =
      wait > 0
        ? waitTimeout("timeout", options.timeout ?? this.#waitTimeout)
        : seconds("timeout", options.timeout ?? this.#timeout);
    const tracked = this.#secretsForTask(taskId);
    return this.#reader(taskId, timeout, options.signal, undefined, tracked)(wait);
  }

  /**
   * Waits for the task to finish and returns its Solution.
   *
   * Redacts the API key and secrets from up to 1,024 recent task IDs tracked
   * by this client.
   */
  async wait(taskId: string, options: WaitOptions = {}): Promise<Solution> {
    const { signal } = options;
    const tracked = this.#secretsForTask(taskId);
    if (options.interval === undefined) {
      const timeout = waitTimeout("timeout", options.timeout ?? this.#waitTimeout);
      const deadline = makeDeadline(
        seconds("deadline", options.deadline ?? this.#deadlines.token),
      );
      deadline.taskId = taskId;
      const read = this.#reader(taskId, timeout, signal, deadline, tracked);
      return waitOnAPI(read, taskId, deadline, timeout, signal);
    }
    const interval = checkInterval(options.interval);
    const timeout = seconds("timeout", options.timeout ?? this.#timeout);
    const deadline = makeDeadline(
      seconds("deadline", options.deadline ?? this.#deadlines.poll),
    );
    deadline.taskId = taskId;
    const read = this.#reader(taskId, timeout, signal, deadline, tracked);
    return poll(read, taskId, interval, deadline, signal);
  }

  /**
   * Tells whether the answer worked on the target site. Send it within
   * 5 minutes after the task is solved. The SDK never sends it by itself.
   *
   * Redacts the API key and secrets from up to 1,024 recent task IDs tracked
   * by this client.
   */
  async report(
    taskId: string,
    verdict: Verdict,
    options: CallOptions = {},
  ): Promise<void> {
    await send(this.#transport, {
      method: "POST",
      path: "/api/report",
      body: { task_id: taskId, result: verdict },
      retry: "safe",
      timeout: seconds("timeout", options.timeout ?? this.#timeout),
      signal: options.signal,
      secrets: this.#secretsForTask(taskId),
    });
  }

  // Reads the balance of the account. Free, it creates no task. When the
  // balance is too low for a task, solve and submit throw
  // InsufficientBalanceError.
  async balance(options: CallOptions = {}): Promise<Balance> {
    const response = await send(this.#transport, {
      method: "GET",
      path: "/api/balance",
      retry: "safe",
      timeout: seconds("timeout", options.timeout ?? this.#timeout),
      signal: options.signal,
    });
    return balanceOf(response, [this.#transport.apiKey]);
  }

  #newKey(): string | undefined {
    return this.#idempotency ? crypto.randomUUID() : undefined;
  }

  async #solveOnce(
    body: WireTask,
    key: string | undefined,
    deadline: Deadline,
    timeout: number,
    secrets: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<Solution> {
    const hidden = [this.#transport.apiKey, ...secrets];
    let taskId: string;
    try {
      const response = await send(this.#transport, {
        method: "POST",
        path: "/api/solve",
        body,
        idempotencyKey: key,
        retry: key === undefined ? "post" : "safe",
        timeout,
        signal,
        deadline,
        secrets,
      });
      const solution = solutionOf(response, hidden);
      if (solution !== null) {
        this.#rememberTaskSecrets(solution.taskId, secrets);
        return solution;
      }
      taskId = taskIdOf(response, hidden);
      this.#rememberTaskSecrets(taskId, secrets);
    } catch (error) {
      if (error instanceof TaskFailedError && error.taskId !== undefined) {
        this.#rememberTaskSecrets(error.taskId, secrets);
      }
      // The API stopped waiting, but the task goes on: wait for the same task.
      const failure = error instanceof DeadlineExceededError ? error.cause : error;
      const timedOut =
        failure instanceof APIError &&
        failure.status === 504 &&
        failure.code === "solve_timeout"
          ? optionalTaskId(failure.body)
          : undefined;
      if (timedOut === undefined) throw error;
      this.#rememberTaskSecrets(timedOut, secrets);
      if (error instanceof DeadlineExceededError) {
        throw new DeadlineExceededError(timedOut, { cause: failure });
      }
      taskId = timedOut;
    }
    deadline.taskId = taskId;
    const read = this.#reader(taskId, timeout, signal, deadline, secrets);
    return waitOnAPI(read, taskId, deadline, timeout, signal);
  }

  // One GET /api/result for the task, `wait` seconds on the API.
  #reader(
    taskId: string,
    timeout: number,
    signal: AbortSignal | undefined,
    deadline: Deadline | undefined,
    secrets: readonly string[],
  ): Read {
    return async (wait, retries) => {
      const query: Record<string, string> = { task_id: taskId };
      if (wait > 0) query.wait = String(wait);
      const response = await send(this.#transport, {
        method: "GET",
        path: "/api/result",
        query,
        retry: "safe",
        retries,
        timeout,
        signal,
        deadline,
        secrets,
      });
      return solutionOf(response, [this.#transport.apiKey, ...secrets], taskId);
    };
  }

  #rememberTaskSecrets(taskId: string, secrets: readonly string[]): void {
    if (taskId === "" || secrets.length === 0) return;
    const copied = [...secrets];
    const entryBytes = secretListBytes(copied);
    if (entryBytes > MAX_TRACKED_TASK_SECRET_BYTES) return;
    const existing = this.#taskSecrets.get(taskId);
    if (existing !== undefined) {
      this.#taskSecretBytes -= secretListBytes(existing);
      this.#taskSecrets.delete(taskId);
    }
    while (
      this.#taskSecrets.size > 0 &&
      (this.#taskSecrets.size >= MAX_TRACKED_TASK_SECRETS ||
        this.#taskSecretBytes + entryBytes > MAX_TRACKED_TASK_SECRET_BYTES)
    ) {
      const oldest = this.#taskSecrets.keys().next().value;
      if (oldest === undefined) break;
      const oldEntry = this.#taskSecrets.get(oldest);
      if (oldEntry !== undefined) {
        this.#taskSecretBytes -= secretListBytes(oldEntry);
      }
      this.#taskSecrets.delete(oldest);
    }
    this.#taskSecrets.set(taskId, copied);
    this.#taskSecretBytes += entryBytes;
  }

  #secretsForTask(taskId: string): readonly string[] {
    const found = this.#taskSecrets.get(taskId);
    if (found === undefined) return [];
    this.#taskSecrets.delete(taskId);
    this.#taskSecrets.set(taskId, found);
    return found;
  }
}

// The deadline and the caller's signal also bound reading the image file.
async function prepare(
  task: Task,
  signal: AbortSignal | undefined,
  deadline: Deadline | undefined,
): Promise<WireTask> {
  try {
    return await toWire(task, signalOf(signal, deadline));
  } catch (error) {
    throw stopped(signal, deadline) ?? error;
  }
}

function validateBaseURL(raw: string): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new SkipCapError("Invalid baseURL: must be a valid http or https URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SkipCapError("Invalid baseURL: must be a valid http or https URL");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.host === "") {
    throw new SkipCapError("Invalid baseURL: must use http or https with a host");
  }
  return raw;
}

function env(name: string): string | undefined {
  const process = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process;
  const value = process?.env?.[name];
  return value === "" ? undefined : value;
}

// A page, or a web, shared or service worker.
function inBrowser(): boolean {
  const scope = globalThis as {
    document?: unknown;
    navigator?: unknown;
    self?: unknown;
    WorkerGlobalScope?: unknown;
    process?: { versions?: { node?: unknown } };
  };
  if (scope.document !== undefined && scope.navigator !== undefined) return true;
  if (scope.WorkerGlobalScope !== undefined) return true;
  return scope.self !== undefined && scope.process?.versions?.node === undefined;
}
