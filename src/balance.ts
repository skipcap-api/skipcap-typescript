import { type HttpResponse, isRecord, unexpectedAnswer } from "./http.js";

/**
 * The balance of the account in US dollars. Sums are decimal strings with
 * four fraction digits, such as "1.2345", exactly as the API sent them: parse
 * them with a decimal library, never as a number.
 */
export interface Balance {
  /**
   * False for an account that a balance does not limit; such an account has
   * no sums, and every sum field is undefined.
   */
  limited: boolean;
  /** The money you paid in. */
  real: string | undefined;
  /** Bonus money, spent after `real`. */
  bonus: string | undefined;
  /** The part of `real` set aside for a refund you asked for. */
  frozen: string | undefined;
  /** What new tasks may cost: a task is created when its price is not above it. */
  available: string | undefined;
  /** When the bonus that expires first expires (RFC 3339, UTC); undefined without a bonus. */
  bonusExpiresAt: string | undefined;
  /** The unused remainder of the bonus with the nearest expiry (`bonusExpiresAt`); what is not spent by then expires. Undefined without a bonus. */
  bonusExpiring: string | undefined;
}

export const SUM_FORMAT = /^[0-9]+\.[0-9]{4}$/;

const isSum = (value: unknown): value is string =>
  typeof value === "string" && SUM_FORMAT.test(value);

// The shape and ranges of an RFC 3339 time, the same rule in every SDK: no
// calendar check (2027-02-30 passes) and no local time zone.
const DATE_TIME_FORMAT =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$/;

const isDateTime = (value: unknown): value is string =>
  typeof value === "string" && DATE_TIME_FORMAT.test(value);

/** Reads an answer of GET /api/balance; anything else is an unexpected response. */
export function balanceOf(response: HttpResponse, secrets: readonly string[]): Balance {
  const { body } = response;
  // Sums in another currency would be misread as dollars.
  if (!isRecord(body) || body.currency !== "USD" || typeof body.limited !== "boolean") {
    throw unexpectedAnswer(response, secrets);
  }
  if (!body.limited) {
    return {
      limited: false,
      real: undefined,
      bonus: undefined,
      frozen: undefined,
      available: undefined,
      bonusExpiresAt: undefined,
      bonusExpiring: undefined,
    };
  }
  const { real, bonus, frozen, available } = body;
  const expiresAt = body.bonus_expires_at ?? undefined;
  const expiring = body.bonus_expiring ?? undefined;
  if (
    !isSum(real) ||
    !isSum(bonus) ||
    !isSum(frozen) ||
    !isSum(available) ||
    // The expiry and its sum come together, or neither does.
    (expiresAt === undefined) !== (expiring === undefined) ||
    (expiresAt !== undefined && !isDateTime(expiresAt)) ||
    (expiring !== undefined && !isSum(expiring))
  ) {
    throw unexpectedAnswer(response, secrets);
  }
  return {
    limited: true,
    real,
    bonus,
    frozen,
    available,
    bonusExpiresAt: expiresAt,
    bonusExpiring: expiring,
  };
}
