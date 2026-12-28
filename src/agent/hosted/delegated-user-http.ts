/**
 * Requests the delegated tools make as the person, over the run's delegated
 * API client: JSON reads, JSON changes and the plain failures the model sees.
 * A 4xx failure carries the API's own short reason (its problem `detail` or
 * `title`, and its `code`, `reason` or `slug`), cleaned and capped by
 * `problemSummary`. Nothing here echoes the rest of an API body, a header or a
 * credential.
 *
 * @module agent/hosted/delegated-user-http
 */

import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { privateJsonParse } from "#veryfront/security/private-json.ts";
import { readResponseTextPrefix } from "#veryfront/utils/response-body.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import type { ToolExecutionContext } from "#veryfront/tool";

import {
  delegatedPrivateResponseBody,
  delegatedResponseStatus,
  type HostedDelegatedUserApiClient,
} from "./delegated-user-credential.ts";

// Captured at load: an API body (a created key's secret among it) is parsed and
// read without a method that code loaded later could replace.
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ArrayIsArray = Array.isArray;

/** The part of the delegated API client the tools use. */
export type HostedDelegatedUserApi = Pick<
  HostedDelegatedUserApiClient,
  "request" | "sendJson" | "capabilities" | "runId"
>;

/** A JSON body larger than this is refused instead of truncated into invalid JSON. */
const MAX_RESPONSE_BYTES = 512 * 1024;
/** A refusal body is read only for its `detail`. */
const MAX_REFUSAL_BYTES = 16 * 1024;

/** Read up to `maxBytes` of an API body through the intrinsics captured at load. */
function readPrivateText(
  response: Response,
  maxBytes: number,
  abortSignal: AbortSignal | undefined,
) {
  return readResponseTextPrefix(delegatedPrivateResponseBody(response), maxBytes, abortSignal);
}

/** Drop a body nobody reads without waiting on the stream. */
function cancelWithoutWaiting(response: Response): void {
  let cancellation: Promise<void> | undefined;
  try {
    cancellation = response.body?.cancel();
  } catch {
    // The body is locked or already closed.
  }
  void cancellation?.catch(() => undefined);
}

/**
 * The answer to a delegated read. `problem` is the parsed problem body of a 4xx
 * answer, read only for `problemSummary`.
 */
export type DelegatedJson = { status: number; body: unknown; problem?: unknown };

/** The API's own words for a refusal are cut to this many characters. */
const MAX_PROBLEM_TEXT_CHARS = 300;
/** A problem code is a short machine word, never prose. */
const PROBLEM_CODE_PATTERN = /^[\w.:-]{1,64}$/;
/** A word this long with a digit in it reads as a token, unless it is a UUID. */
const MIN_TOKEN_CHARS = 24;
const UUID_WORD_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Authorization schemes whose next word is a credential. */
const AUTH_SCHEMES: ReadonlySet<string> = new Set(["bearer", "dpop", "basic"]);

/** A word without the punctuation around it. */
function wordCore(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && !isWordChar(word.charCodeAt(start))) start++;
  while (end > start && !isWordChar(word.charCodeAt(end - 1))) end--;
  return word.slice(start, end);
}

function isWordChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Whether one word looks like a credential: a JWT, a Veryfront key, or a long
 * run with a digit in it. UUIDs do not, since they name what a refusal is about.
 */
function looksLikeSecret(core: string): boolean {
  if (core.startsWith("eyJ")) return true;
  if (/^vf[a-z]*_/i.test(core)) return true;
  return core.length >= MIN_TOKEN_CHARS && /\d/.test(core) && !UUID_WORD_PATTERN.test(core);
}

/** The text with control and line-separator characters turned into spaces. */
function withoutControlCharacters(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 ||
      code === 0x2029;
    out += control ? " " : value[i];
  }
  return out;
}

/**
 * One line of the API's text, capped, with each credential-shaped word
 * replaced: the value after an authorization scheme, a JWT, a Veryfront key,
 * or a long run with a digit in it.
 */
function cleanProblemText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const words = withoutControlCharacters(value).split(/\s+/).filter((word) => word !== "");
  let afterScheme = false;
  const kept = words.map((word) => {
    const core = wordCore(word);
    const secret = afterScheme || looksLikeSecret(core);
    afterScheme = AUTH_SCHEMES.has(core.toLowerCase());
    return secret ? "[redacted]" : word;
  });
  let text = kept.join(" ");
  if (text.length === 0) return undefined;
  if (text.length > MAX_PROBLEM_TEXT_CHARS) {
    text = `${text.slice(0, MAX_PROBLEM_TEXT_CHARS - 1).trimEnd()}…`;
  }
  return text;
}

/** A problem code, kept only when it is a short machine word that is no credential. */
function problemCode(value: unknown): string | undefined {
  return typeof value === "string" && PROBLEM_CODE_PATTERN.test(value) &&
      !looksLikeSecret(wordCore(value))
    ? value
    : undefined;
}

/**
 * The API's own short reason for a refusal, for the model: its problem
 * `detail` (or `title`) and its `code`, `reason` or `slug`, as one sentence
 * that starts with a space, or "" when the body names neither. Only those
 * fields are read; each is cleaned and capped.
 */
export function problemSummary(problem: unknown): string {
  const text = cleanProblemText(ownValue(problem, "detail")) ??
    cleanProblemText(ownValue(problem, "title"));
  const code = problemCode(ownValue(problem, "code")) ??
    problemCode(ownValue(problem, "reason")) ?? problemCode(ownValue(problem, "slug"));
  if (text === undefined) return code === undefined ? "" : ` Veryfront named the reason: ${code}.`;
  if (code !== undefined) return ` Veryfront said: "${text}" (${code}).`;
  const stop = text.endsWith(".") || text.endsWith("!") || text.endsWith("?") ? "" : ".";
  return ` Veryfront said: "${text}"${stop}`;
}

/**
 * `problemSummary` for a refusal with this status: a 4xx other than 401 (the
 * agent lost its grant) and 429 (rate limited), whose plain messages say all
 * the model needs. Every other status gives "".
 */
export function refusalSummary(status: number, problem: unknown): string {
  if (status < 400 || status > 499 || status === 401 || status === 429) return "";
  return problemSummary(problem);
}

/** GET one API path as the person and parse its JSON body. Non-2xx statuses are returned. */
export async function getJson(
  api: HostedDelegatedUserApi,
  path: string,
  abortSignal: AbortSignal | undefined,
): Promise<DelegatedJson> {
  const response = await api.request(path, {
    method: "GET",
    headers: { Accept: "application/json" },
    ...(abortSignal ? { signal: abortSignal } : {}),
  });
  const status = delegatedResponseStatus(response);
  if (status >= 400 && status <= 499) {
    return { status, body: undefined, problem: await readRefusalProblem(response, abortSignal) };
  }
  if (status < 200 || status > 299) {
    cancelWithoutWaiting(response);
    return { status, body: undefined };
  }
  const prefix = await readPrivateText(response, MAX_RESPONSE_BYTES, abortSignal);
  if (prefix.truncated) {
    throw new Error(
      "The Veryfront API response is too large to return. Ask for fewer items with limit.",
    );
  }
  try {
    return { status, body: privateJsonParse(prefix.text) as unknown };
  } catch {
    throw new Error("The Veryfront API response was not valid JSON.");
  }
}

/**
 * The API's own words for a delegated refusal, matched to say plainly why a
 * change did not happen. The API names the refusal only in `detail`.
 */
const WRITE_REFUSALS: ReadonlyArray<[prefix: string, message: string]> = [
  [
    "This route is not available to a delegated grant",
    "Veryfront does not let the agent make this change for the person yet (403). Nothing changed. The person can make it themselves in Studio.",
  ],
  [
    "Delegated write capabilities are not enabled",
    "Changes by the agent on the person's behalf are turned off in Veryfront right now (403). Nothing changed. The person can make it themselves in Studio.",
  ],
  [
    "This delegated grant does not carry",
    "The agent was not given this action in this chat (403). Nothing changed. The person can make it themselves in Studio.",
  ],
  [
    "This request body is not one",
    "Veryfront refused the request because the agent may not send these fields (403). Nothing changed.",
  ],
];

/** A refusal's problem body, read only for its own fields, or undefined. */
export async function readRefusalProblem(
  response: Response,
  abortSignal: AbortSignal | undefined,
): Promise<unknown> {
  try {
    const prefix = await readPrivateText(response, MAX_REFUSAL_BYTES, abortSignal);
    if (prefix.truncated) return undefined;
    return privateJsonParse(prefix.text) as unknown;
  } catch {
    return undefined;
  }
}

/** A refused change (403), told plainly from the API's `detail`. */
export function forbiddenWriteFailure(problem: unknown): Error {
  const detail = ownValue(problem, "detail");
  const known = typeof detail === "string"
    ? WRITE_REFUSALS.find(([prefix]) => detail.startsWith(prefix))
    : undefined;
  return new Error(
    known?.[1] ??
      `The Veryfront API refused this change (403).${
        refusalSummary(403, problem)
      } The person may not have permission for it. Nothing changed.`,
  );
}

/**
 * A failed change, for the model. It says whether anything changed and, for a
 * 4xx, carries the API's short reason (`problemSummary`), never the rest of
 * the API body, a header or a credential.
 */
export async function writeFailure(
  response: Response,
  abortSignal: AbortSignal | undefined,
): Promise<Error> {
  const status = delegatedResponseStatus(response);
  if (status === 403) {
    return forbiddenWriteFailure(await readRefusalProblem(response, abortSignal));
  }
  if (status >= 400 && status <= 499) {
    return statusWriteFailure(status, await readRefusalProblem(response, abortSignal));
  }
  cancelWithoutWaiting(response);
  return statusWriteFailure(status);
}

/**
 * A failed change other than a 403, from its status and, for a 4xx, the API's
 * problem body when it was read.
 */
export function statusWriteFailure(status: number, problem?: unknown): Error {
  const said = refusalSummary(status, problem);
  if (status === 401) {
    return new Error(
      "The agent can no longer act for the person in this chat (401). Nothing changed.",
    );
  }
  if (status === 404) {
    return new Error(
      `The Veryfront API found nothing for this reference (404).${said} Nothing changed.`,
    );
  }
  if (status === 400 || status === 409 || status === 422) {
    return new Error(
      said === ""
        ? `The Veryfront API rejected this change (${status}). Check the input. Nothing changed.`
        : `The Veryfront API rejected this change (${status}).${said} Nothing changed.`,
    );
  }
  if (status === 429) {
    return new Error(
      "The Veryfront API rate limit was reached (429). Nothing changed. Try again later.",
    );
  }
  return new Error(
    `The Veryfront API request failed (${status}).${said} The change may or may not have been applied: read it back before you try again.`,
  );
}

/**
 * The `Idempotency-Key` of one change a tool call makes. It is derived from the
 * grant's run, the tool call and the change's method and path, so a tool call
 * that runs again (a retry after a lost answer, or a resumed durable run) sends
 * the key it sent before and the API replays the change instead of making it
 * twice; another tool call gets another key. Without a tool call id there is no
 * call to replay, so the key is random: the 401 retry still reuses it.
 */
export async function toolCallIdempotencyKey(
  runId: string,
  context: ToolExecutionContext | undefined,
  operation: string,
): Promise<string> {
  const toolCallId = context?.toolCallId;
  if (typeof toolCallId !== "string" || toolCallId.length === 0 || runId.length === 0) {
    return crypto.randomUUID();
  }
  // Length-prefixed, so no two different triples encode alike.
  const parts = [runId, toolCallId, operation].map((part) => `${part.length}:${part}`);
  return `vf-tool-call-${await computeHash(parts.join("|"))}`;
}

/**
 * Send one JSON change, or a body-less `DELETE`, as the person and return the
 * API's answer, whatever its status.
 */
export async function sendWrite(
  api: HostedDelegatedUserApi,
  path: string,
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  body: Record<string, unknown> | undefined,
  context: ToolExecutionContext | undefined,
  idempotencyKey?: string,
  toolCallId?: string,
): Promise<Response> {
  const abortSignal = readSignal(context);
  try {
    return await api.sendJson(path, {
      method,
      body,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(toolCallId === undefined ? {} : { toolCallId }),
      ...(abortSignal ? { signal: abortSignal } : {}),
    });
  } catch (error) {
    // A cancelled call keeps its own reason.
    if (abortSignal?.aborted) throw error;
    // The request may have reached the API before the connection failed, so
    // the model must not assume nothing changed. The raw error is not echoed.
    throw new Error(
      "The Veryfront API did not answer this change. The change may or may not have been applied: read it back before you try again.",
    );
  }
}

/** The JSON body of an applied change. A body that cannot be returned does not undo it. */
export async function readAppliedBody(
  response: Response,
  abortSignal: AbortSignal | undefined,
): Promise<unknown> {
  try {
    const prefix = await readPrivateText(response, MAX_RESPONSE_BYTES, abortSignal);
    if (prefix.truncated || prefix.text.length === 0) return undefined;
    return privateJsonParse(prefix.text) as unknown;
  } catch {
    return undefined;
  }
}

/** A property the object itself holds, never one it inherits. */
export function ownValue(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null || ArrayIsArray(source)) return undefined;
  const descriptor = ObjectGetOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}
