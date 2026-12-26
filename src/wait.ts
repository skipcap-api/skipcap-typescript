import type { Solution } from "./answers.js";
import { DeadlineExceededError, type SkipCapError } from "./errors.js";
import {
  type Deadline,
  MAX_RETRY_AFTER,
  askedPause,
  backoff,
  fits,
  sleep,
  transient,
} from "./http.js";

export const MAX_WAIT = 60;

/** One GET /api/result: `wait` seconds on the API, `retries` repeats. */
export type Read = (wait: number, retries?: number) => Promise<Solution | null>;

// GET /api/result with `wait` until the deadline. Transient failures do not
// end it: the task goes on. Each request gets a wait that ends before the
// deadline and before the request timeout.
export async function waitOnAPI(
  read: Read,
  taskId: string,
  deadline: Deadline,
  timeout: number,
  signal: AbortSignal | undefined,
): Promise<Solution> {
  let last: SkipCapError | undefined;
  const expired = (cause = last) => new DeadlineExceededError(taskId, cause && { cause });
  for (let failures = 0; ; ) {
    const left = Math.floor((deadline.at - Date.now()) / 1000);
    if (left < 1) throw expired();
    const wait = Math.min(MAX_WAIT, left, Math.floor(timeout - 5));
    try {
      const solution = await read(wait, 0);
      if (solution !== null) return solution;
      failures = 0;
    } catch (error) {
      if (error instanceof DeadlineExceededError && !error.cause) throw expired();
      if (!transient(error)) throw error;
      last = error;
      const pause = Math.min(askedPause(error) ?? backoff(failures), MAX_RETRY_AFTER);
      failures += 1;
      if (!fits(pause, deadline)) throw expired();
      await pauseOrExpire(pause, signal, deadline, expired);
    }
  }
}

// GET /api/result at once, then every `interval` seconds until the deadline.
// After a failure the pause is at least the one the API asked for.
export async function poll(
  read: Read,
  taskId: string,
  interval: number,
  deadline: Deadline,
  signal: AbortSignal | undefined,
): Promise<Solution> {
  let last: SkipCapError | undefined;
  const expired = (cause = last) => new DeadlineExceededError(taskId, cause && { cause });
  for (;;) {
    if (Date.now() >= deadline.at) throw expired();
    let pause = interval;
    try {
      const solution = await read(0);
      if (solution !== null) return solution;
    } catch (error) {
      if (error instanceof DeadlineExceededError) throw error.cause ? error : expired();
      if (!transient(error)) throw error;
      last = error;
      pause = Math.max(interval, Math.min(askedPause(error) ?? 0, MAX_RETRY_AFTER));
    }
    if (!fits(pause, deadline)) throw expired();
    await pauseOrExpire(pause, signal, deadline, expired);
  }
}

async function pauseOrExpire(
  seconds: number,
  signal: AbortSignal | undefined,
  deadline: Deadline,
  expired: () => DeadlineExceededError,
): Promise<void> {
  await sleep(seconds, signal, deadline).catch((stop: unknown) => {
    throw stop instanceof DeadlineExceededError ? expired() : stop;
  });
}
