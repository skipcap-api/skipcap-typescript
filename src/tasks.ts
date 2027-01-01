import { integer } from "./args.js";

/** Exactly one of the three image sources. */
export type ImageSource =
  | { image: Uint8Array; imagePath?: never; imageBase64?: never }
  | { imagePath: string; image?: never; imageBase64?: never }
  | { imageBase64: string; image?: never; imagePath?: never };

export interface TextHints {
  /** The answer is case-sensitive. */
  caseSensitive?: boolean;
  /**
   * 0 any characters, 1 digits only, 2 letters only, 3 only digits or only
   * letters, 4 both digits and letters.
   */
  numeric?: 0 | 1 | 2 | 3 | 4;
  /** The answer may have several words. */
  phrase?: boolean;
  /** The CAPTCHA is a math expression; the answer is its result. */
  calc?: boolean;
  /** Extra instruction, up to 140 characters. */
  instructions?: string;
  /** Language of the CAPTCHA, such as "en". */
  language?: string;
}

export type ImageParams = ImageSource & TextHints;

export interface TextParams extends TextHints {
  /** The question to answer. */
  text: string;
}

export type GridParams = ImageSource & {
  /** What to select, such as "Select all images with a bus". */
  instructions: string;
  rows?: number;
  cols?: number;
  language?: string;
};

export const PROXY_TYPES = ["http", "https", "socks4", "socks5"] as const;

/**
 * Proxy to solve the task through. Not the proxy of the SDK itself: pass a
 * custom fetch for that. Login and password come together or not at all.
 */
export type TaskProxy = {
  type: (typeof PROXY_TYPES)[number];
  host: string;
  /** 1 to 65535. */
  port: number;
} & ({ login: string; password: string } | { login?: never; password?: never });

export interface RecaptchaV2Params {
  siteKey: string;
  pageUrl: string;
  taskProxy?: TaskProxy;
}

export interface RecaptchaV3Params {
  siteKey: string;
  pageUrl: string;
  /** The action passed to grecaptcha.execute. */
  action: string;
}

export interface TurnstileParams {
  siteKey: string;
  pageUrl: string;
  action?: string;
  /** cData of the widget. */
  data?: string;
  /** chlPageData of a Cloudflare challenge page. */
  pageData?: string;
  /** Optional. Does not change the User-Agent the token is obtained with; use `solution.userAgent` from the answer if you need a matching one. */
  userAgent?: string;
  taskProxy?: TaskProxy;
}

export interface AwsWafParams {
  websiteUrl: string;
  taskProxy: TaskProxy;
  key?: string;
  iv?: string;
  context?: string;
  challengeScript?: string;
  captchaScript?: string;
  /** Optional. Applied when obtaining the token; use `solution.userAgent` for the effective User-Agent. */
  userAgent?: string;
}

export type AwsWafTask = { type: "aws_waf" } & AwsWafParams;

export interface HCaptchaEnterprisePayload {
  rqdata?: string;
}

export interface HCaptchaParams {
  /** hCaptcha widget site key (UUID). */
  siteKey: string;
  /** Public page URL; hash fragments (`#...`) are ignored by the API. */
  websiteUrl: string;
  /** Optional proxy for solving through your own IP (recommended for Enterprise `rqdata` tasks). */
  taskProxy?: TaskProxy;
  /** Set to `true` for invisible hCaptcha widgets. */
  isInvisible?: boolean;
  /** Passing an object enables Enterprise mode; `rqdata` is optional. */
  enterprisePayload?: HCaptchaEnterprisePayload;
  /** Optional custom API hostname, up to 253 bytes. */
  domain?: string;
  /** Optional. Applied when obtaining the token; use `solution.userAgent` for the effective User-Agent. */
  userAgent?: string;
  /** Whether the effective User-Agent may fall back when a custom `userAgent` cannot be applied verbatim. Defaults to `true`. */
  fallbackToActualUa?: boolean;
}

export type HCaptchaTask = { type: "hcaptcha" } & HCaptchaParams;

export type AkamaiFamily =
  | "sensor_v2"
  | "sensor_v3"
  | "sbsd"
  | "interstitial"
  | "sec_cpt"
  | (string & {});

export interface AkamaiScriptUnit {
  src: string;
  code: string;
}

export interface AkamaiXhrOverride {
  urlContains: string;
  status: number;
  body: string;
  contentType?: string;
}

export interface AkamaiSecCptChallenge {
  token: string;
  timestamp: number;
  nonce: string;
  difficulty: number;
  count: number;
  timeoutMs?: number;
  durationSec?: number;
  cpu?: boolean;
}

export interface AkamaiMaterial {
  family: AkamaiFamily;
  profile?: string;
  scriptUrl?: string;
  clientIp?: string;
  /** Empty string explicitly signals cookie removal; undefined omits the field. */
  abck?: string;
  /** Empty string explicitly signals cookie removal; undefined omits the field. */
  bmsz?: string;
  /** Empty string explicitly signals cookie removal; undefined omits the field. */
  sbsdO?: string;
  /** Empty string explicitly signals clearing the value; undefined omits the field. */
  uuid?: string;
  script?: string;
  scriptHash?: string;
  context?: string;
  scriptUnits?: readonly AkamaiScriptUnit[];
  xhrOverrides?: readonly AkamaiXhrOverride[];
  secCptChallenge?: AkamaiSecCptChallenge;
  secCptCookie?: string;
  timerTicks?: number;
  mouseRounds?: number;
  interactionRounds?: number;
  captureAuxXhr?: boolean;
  emitJudgeProbe?: boolean;
}

export interface AkamaiWebParams {
  pageUrl?: string;
  userAgent?: string;
  acceptLanguage?: string;
  cookies?: Readonly<Record<string, string>>;
  material: AkamaiMaterial;
}

export type AkamaiWebTask = { type: "akamai_web" } & AkamaiWebParams;

export type Task =
  | ({ type: "image" } & ImageParams)
  | ({ type: "text" } & TextParams)
  | ({ type: "grid" } & GridParams)
  | ({ type: "recaptcha_v2" } & RecaptchaV2Params)
  | ({ type: "recaptcha_v3" } & RecaptchaV3Params)
  | ({ type: "turnstile" } & TurnstileParams)
  | AwsWafTask
  | HCaptchaTask
  | AkamaiWebTask;

export type TaskType = Task["type"];

export const TASK_TYPES: readonly TaskType[] = [
  "image",
  "text",
  "grid",
  "recaptcha_v2",
  "recaptcha_v3",
  "turnstile",
  "aws_waf",
  "hcaptcha",
  "akamai_web",
];

export type WireTask = Record<string, unknown>;

export async function toWire(task: Task, signal?: AbortSignal): Promise<WireTask> {
  switch (task.type) {
    case "image":
      return withOptions(
        { type: task.type, image: await imageBase64(task, signal) },
        textHints(task),
      );
    case "text":
      return withOptions({ type: task.type, text: task.text }, textHints(task));
    case "grid":
      if (typeof task.instructions !== "string" || task.instructions.trim() === "") {
        throw new TypeError("instructions must be a non-empty string");
      }
      return withOptions(
        { type: task.type, image: await imageBase64(task, signal) },
        {
          instructions: task.instructions,
          rows: task.rows,
          cols: task.cols,
          language: task.language,
        },
      );
    case "recaptcha_v2":
      return withOptions(
        { type: task.type, site_key: task.siteKey, page_url: task.pageUrl },
        { proxy: proxyWire(task.taskProxy) },
      );
    case "recaptcha_v3":
      return withOptions(
        { type: task.type, site_key: task.siteKey, page_url: task.pageUrl },
        { action: task.action },
      );
    case "turnstile":
      return withOptions(
        { type: task.type, site_key: task.siteKey, page_url: task.pageUrl },
        {
          action: task.action,
          data: task.data,
          page_data: task.pageData === "" ? undefined : task.pageData,
          user_agent: task.userAgent,
          proxy: proxyWire(task.taskProxy),
        },
      );
    case "aws_waf": {
      if (typeof task.websiteUrl !== "string" || task.websiteUrl.trim() === "") {
        throw new TypeError("websiteUrl must be a non-empty string");
      }
      if (task.taskProxy === undefined || task.taskProxy === null) {
        throw new TypeError("taskProxy is required");
      }
      const proxy = proxyWire(task.taskProxy);
      const key = trimmed("key", task.key);
      const iv = trimmed("iv", task.iv);
      const context = trimmed("context", task.context);
      const setCount = [key, iv, context].filter((v) => v !== undefined).length;
      if (setCount !== 0 && setCount !== 3) {
        throw new TypeError("key, iv and context must all be set or all be empty");
      }
      return withOptions(
        { type: task.type, website_url: task.websiteUrl.trim() },
        {
          proxy,
          key,
          iv,
          context,
          challenge_script: trimmed("challengeScript", task.challengeScript),
          captcha_script: trimmed("captchaScript", task.captchaScript),
          user_agent: trimmed("userAgent", task.userAgent),
        },
      );
    }
    case "hcaptcha": {
      if (typeof task.siteKey !== "string" || task.siteKey.trim() === "") {
        throw new TypeError("siteKey must be a non-empty string");
      }
      if (typeof task.websiteUrl !== "string" || task.websiteUrl.trim() === "") {
        throw new TypeError("websiteUrl must be a non-empty string");
      }
      const proxy = proxyWire(task.taskProxy);
      if (task.isInvisible !== undefined && typeof task.isInvisible !== "boolean") {
        throw new TypeError("isInvisible must be a boolean");
      }
      if (
        task.fallbackToActualUa !== undefined &&
        typeof task.fallbackToActualUa !== "boolean"
      ) {
        throw new TypeError("fallbackToActualUa must be a boolean");
      }
      let enterprisePayload: Record<string, string> | undefined;
      if (task.enterprisePayload !== undefined) {
        if (
          typeof task.enterprisePayload !== "object" ||
          task.enterprisePayload === null ||
          Array.isArray(task.enterprisePayload)
        ) {
          throw new TypeError("enterprisePayload must be an object");
        }
        const rqdata = trimmed(
          "enterprisePayload.rqdata",
          task.enterprisePayload.rqdata,
        );
        enterprisePayload = rqdata === undefined ? {} : { rqdata };
      }
      return withOptions(
        {
          type: task.type,
          site_key: task.siteKey.trim(),
          website_url: task.websiteUrl.trim(),
        },
        {
          proxy,
          is_invisible: task.isInvisible,
          enterprise_payload: enterprisePayload,
          domain: trimmed("domain", task.domain),
          user_agent: trimmed("userAgent", task.userAgent),
          fallback_to_actual_ua: task.fallbackToActualUa,
        },
      );
    }
    case "akamai_web":
      return akamaiWebWire(task);
    default:
      throw new TypeError(`Unknown task type: ${String(unknownType(task))}`);
  }
}

function compactObject(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );
}

function plainObject(name: string, value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function optionalPreservedString(name: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new TypeError(`${name} must be a string`);
  }
  return value;
}

function optionalBool(name: string, value: boolean | undefined): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") {
    throw new TypeError(`${name} must be a boolean`);
  }
  return value;
}

function akamaiWebWire(task: AkamaiWebParams): WireTask {
  plainObject("material", task.material);
  const m = task.material;
  if (typeof m.family !== "string" || m.family.trim() === "") {
    throw new TypeError("material.family must be a non-empty string");
  }
  const family = m.family.trim();
  if (task.pageUrl !== undefined && typeof task.pageUrl !== "string") {
    throw new TypeError("pageUrl must be a string");
  }
  const pageUrl = task.pageUrl?.trim() ?? "";
  if (family !== "sec_cpt" && pageUrl === "") {
    throw new TypeError("pageUrl must be a non-empty string");
  }
  if (m.timerTicks !== undefined) integer("material.timerTicks", m.timerTicks, 0);
  if (m.mouseRounds !== undefined) integer("material.mouseRounds", m.mouseRounds, 0);
  if (m.interactionRounds !== undefined) {
    integer("material.interactionRounds", m.interactionRounds, 0);
  }
  let scriptUnits: Array<{ src: string; code: string }> | undefined;
  if (m.scriptUnits !== undefined) {
    if (!Array.isArray(m.scriptUnits)) {
      throw new TypeError("material.scriptUnits must be an array");
    }
    if (m.scriptUnits.length > 32) {
      throw new RangeError("material.scriptUnits allows at most 32 items");
    }
    if (m.scriptUnits.length > 0) {
      scriptUnits = m.scriptUnits.map((unit, i) => {
        plainObject(`material.scriptUnits[${i}]`, unit);
        if (typeof unit.src !== "string") {
          throw new TypeError(`material.scriptUnits[${i}].src must be a string`);
        }
        if (typeof unit.code !== "string" || unit.code.trim() === "") {
          throw new TypeError(`material.scriptUnits[${i}].code must be a non-empty string`);
        }
        return { src: unit.src.trim(), code: unit.code };
      });
    }
  }
  let xhrOverrides: Array<Record<string, unknown>> | undefined;
  if (m.xhrOverrides !== undefined) {
    if (!Array.isArray(m.xhrOverrides)) {
      throw new TypeError("material.xhrOverrides must be an array");
    }
    if (m.xhrOverrides.length > 32) {
      throw new RangeError("material.xhrOverrides allows at most 32 items");
    }
    if (m.xhrOverrides.length > 0) {
      xhrOverrides = m.xhrOverrides.map((ov, i) => {
        plainObject(`material.xhrOverrides[${i}]`, ov);
        if (typeof ov.urlContains !== "string" || ov.urlContains.trim() === "") {
          throw new TypeError(`material.xhrOverrides[${i}].urlContains must be a non-empty string`);
        }
        const status = integer(`material.xhrOverrides[${i}].status`, ov.status, 100, 599);
        if (typeof ov.body !== "string") {
          throw new TypeError(`material.xhrOverrides[${i}].body must be a string`);
        }
        return compactObject({
          url_contains: ov.urlContains.trim(),
          status,
          body: ov.body,
          content_type: trimmed(`material.xhrOverrides[${i}].contentType`, ov.contentType),
        });
      });
    }
  }
  let secCptChallenge: Record<string, unknown> | undefined;
  if (m.secCptChallenge !== undefined) {
    const ch = m.secCptChallenge;
    plainObject("material.secCptChallenge", ch);
    if (typeof ch.token !== "string" || ch.token.trim() === "") {
      throw new TypeError("material.secCptChallenge.token must be a non-empty string");
    }
    const timestamp = integer("material.secCptChallenge.timestamp", ch.timestamp, 1);
    if (typeof ch.nonce !== "string" || ch.nonce.trim() === "") {
      throw new TypeError("material.secCptChallenge.nonce must be a non-empty string");
    }
    const difficulty = integer("material.secCptChallenge.difficulty", ch.difficulty, 1, 50000);
    const count = integer("material.secCptChallenge.count", ch.count, 1, 4);
    const timeoutMs =
      ch.timeoutMs === undefined
        ? undefined
        : integer("material.secCptChallenge.timeoutMs", ch.timeoutMs, 0, 5000);
    const durationSec =
      ch.durationSec === undefined
        ? undefined
        : integer("material.secCptChallenge.durationSec", ch.durationSec, 0, 30);
    const cpu = optionalBool("material.secCptChallenge.cpu", ch.cpu);
    secCptChallenge = compactObject({
      token: ch.token.trim(),
      timestamp,
      nonce: ch.nonce.trim(),
      difficulty,
      count,
      timeout_ms: timeoutMs,
      duration_sec: durationSec,
      cpu,
    });
  }
  const secCptCookie = trimmed("material.secCptCookie", m.secCptCookie);
  if (family === "sec_cpt" && (secCptChallenge === undefined || secCptCookie === undefined)) {
    throw new TypeError("sec_cpt family requires secCptChallenge and secCptCookie");
  }
  let cookies: Record<string, string> | undefined;
  if (task.cookies !== undefined) {
    const obj = plainObject("cookies", task.cookies);
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (typeof value !== "string") {
        throw new TypeError(`cookies[${key}] must be a string`);
      }
      const k = key.trim();
      if (k !== "") clean[k] = value;
    }
    if (Object.keys(clean).length > 0) cookies = clean;
  }
  const material = compactObject({
    family,
    profile: trimmed("material.profile", m.profile),
    script_url: trimmed("material.scriptUrl", m.scriptUrl),
    client_ip: trimmed("material.clientIp", m.clientIp),
    abck: optionalPreservedString("material.abck", m.abck),
    bmsz: optionalPreservedString("material.bmsz", m.bmsz),
    sbsd_o: optionalPreservedString("material.sbsdO", m.sbsdO),
    uuid: optionalPreservedString("material.uuid", m.uuid),
    script: optionalPreservedString("material.script", m.script),
    script_hash: trimmed("material.scriptHash", m.scriptHash),
    context: trimmed("material.context", m.context),
    script_units: scriptUnits,
    xhr_overrides: xhrOverrides,
    sec_cpt_challenge: secCptChallenge,
    sec_cpt_cookie: secCptCookie,
    timer_ticks: m.timerTicks,
    mouse_rounds: m.mouseRounds,
    interaction_rounds: m.interactionRounds,
    capture_aux_xhr: optionalBool("material.captureAuxXhr", m.captureAuxXhr),
    emit_judge_probe: optionalBool("material.emitJudgeProbe", m.emitJudgeProbe),
  });
  return compactObject({
    type: "akamai_web",
    page_url: pageUrl === "" ? undefined : pageUrl,
    user_agent: trimmed("userAgent", task.userAgent),
    accept_language: trimmed("acceptLanguage", task.acceptLanguage),
    cookies,
    material,
  });
}

function pushTrimmedSecret(secrets: string[], value: unknown): void {
  if (typeof value !== "string" || value === "") return;
  secrets.push(value);
  const trimmedValue = value.trim();
  if (trimmedValue !== "" && trimmedValue !== value) {
    secrets.push(trimmedValue);
  }
}

/** Values of the task that must never appear in an error. */
export function secretsOf(task: Task): string[] {
  if (task.type === "akamai_web") {
    const secrets: string[] = [];
    if (task.cookies !== undefined) {
      for (const value of Object.values(task.cookies)) {
        if (typeof value === "string" && value !== "") secrets.push(value);
      }
    }
    const m = task.material;
    if (typeof m === "object" && m !== null) {
      for (const value of [m.abck, m.bmsz, m.sbsdO, m.uuid]) {
        if (typeof value === "string" && value !== "") secrets.push(value);
      }
      pushTrimmedSecret(secrets, m.context);
      pushTrimmedSecret(secrets, m.secCptCookie);
      if (m.secCptChallenge !== undefined && m.secCptChallenge !== null) {
        pushTrimmedSecret(secrets, m.secCptChallenge.token);
        pushTrimmedSecret(secrets, m.secCptChallenge.nonce);
      }
      if (Array.isArray(m.xhrOverrides)) {
        for (const ov of m.xhrOverrides) {
          pushTrimmedSecret(secrets, ov?.urlContains);
        }
      }
    }
    return secrets;
  }
  if (
    task.type !== "recaptcha_v2" &&
    task.type !== "turnstile" &&
    task.type !== "aws_waf" &&
    task.type !== "hcaptcha"
  ) {
    return [];
  }
  const credentials = credentialsOf(task.taskProxy);
  if (credentials === undefined) return [];
  const { login, password } = credentials;
  return [`${login}:${password}`, password, login];
}

// An empty login or password counts as none.
function credentialsOf(proxy: TaskProxy | undefined): { login: string; password: string } | undefined {
  const login = proxy?.login || undefined;
  const password = proxy?.password || undefined;
  if ((login === undefined) !== (password === undefined)) {
    throw new TypeError("taskProxy needs both login and password, or neither");
  }
  return login === undefined || password === undefined ? undefined : { login, password };
}

// Only what is cheap to check here; the API checks the rest.
function proxyWire(proxy: TaskProxy | undefined): Record<string, unknown> | undefined {
  if (proxy === undefined) return undefined;
  // Callers from plain JavaScript may still pass the old string form.
  if (typeof proxy !== "object" || proxy === null) {
    throw new TypeError("taskProxy must be an object");
  }
  if (!(PROXY_TYPES as readonly string[]).includes(proxy.type)) {
    throw new RangeError(`taskProxy.type must be one of ${PROXY_TYPES.join(", ")}`);
  }
  integer("taskProxy.port", proxy.port, 1, 65535);
  const { type, host, port } = proxy;
  return { type, host, port, ...credentialsOf(proxy) };
}

/** Its page or challenge parameters are good for one try only. */
export function isChallengePage(task: Task): boolean {
  if (task.type === "turnstile") {
    return task.pageData !== undefined && task.pageData !== "";
  }
  if (task.type === "aws_waf") {
    return (
      trimmed("key", task.key) !== undefined ||
      trimmed("iv", task.iv) !== undefined ||
      trimmed("context", task.context) !== undefined
    );
  }
  if (task.type === "akamai_web") {
    return (
      trimmed("context", task.material.context) !== undefined ||
      task.material.secCptChallenge !== undefined
    );
  }
  return false;
}

function trimmed(name: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new TypeError(`${name} must be a string`);
  }
  const result = value.trim();
  return result === "" ? undefined : result;
}

function unknownType(task: never): unknown {
  return (task as { type?: unknown }).type;
}

function textHints(hints: TextHints): Record<string, unknown> {
  return {
    case_sensitive: hints.caseSensitive,
    numeric: hints.numeric,
    phrase: hints.phrase,
    calc: hints.calc,
    instructions: hints.instructions,
    language: hints.language,
  };
}

function withOptions(
  task: WireTask,
  options: Record<string, unknown>,
): WireTask {
  const set = Object.entries(options).filter(([, v]) => v !== undefined);
  return set.length === 0 ? task : { ...task, options: Object.fromEntries(set) };
}

async function imageBase64(source: ImageSource, signal?: AbortSignal): Promise<string> {
  const given = [source.image, source.imagePath, source.imageBase64].filter(
    (value) => value !== undefined,
  );
  if (given.length !== 1) {
    throw new TypeError("Pass exactly one of image, imagePath or imageBase64");
  }
  if (source.imageBase64 !== undefined) return source.imageBase64;
  if (source.image !== undefined) return encodeBase64(source.image);
  // Loaded only here, so the SDK also loads where node:fs does not exist.
  const { readFile } = await import("node:fs/promises");
  return encodeBase64(await readFile(String(source.imagePath), { signal }));
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
