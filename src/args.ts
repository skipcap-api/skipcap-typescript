// Checks of arguments, before any request.

// A request that waits on the API holds it up to `wait` seconds; below this
// timeout the wait would be too short to be of use.
export const MIN_WAIT_TIMEOUT = 10;

export function integer(name: string, value: number, min: number, max = Infinity): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    const range = max === Infinity ? `, ${min} or more` : ` from ${min} to ${max}`;
    throw new RangeError(`${name} must be a whole number${range}`);
  }
  return value;
}

export function seconds(name: string, value: number, min = 0): number {
  if (!Number.isFinite(value) || value < min) {
    throw new RangeError(`${name} must be a finite number of seconds, ${min} or more`);
  }
  return value;
}

export function waitTimeout(name: string, value: number): number {
  return seconds(name, value, MIN_WAIT_TIMEOUT);
}

export function interval(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError("interval must be a finite number of seconds above 0");
  }
  return value;
}
