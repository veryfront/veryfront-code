/**
 * Requests the delegated tools make as the person, over the run's delegated
 * API client: JSON reads, JSON changes and the plain failures the model sees.
 * Nothing here echoes an API body, a header or a credential.
 *
 * @module agent/hosted/delegated-user-http
 */

import { privateJsonParse } from "#veryfront/security/private-json.ts";
import { readResponseTextPrefix } from "#veryfront/utils/response-body.ts";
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

export type DelegatedJson = { status: number; body: unknown };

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
      "The Veryfront API refused this change (403). The person may not have permission for it. Nothing changed.",
  );
}

/**
 * A failed change, for the model. It says whether anything changed and never
 * echoes the API body, a header or a credential.
 */
export async function writeFailure(
  response: Response,
  abortSignal: AbortSignal | undefined,
): Promise<Error> {
  const status = delegatedResponseStatus(response);
  if (status === 403) {
    return forbiddenWriteFailure(await readRefusalProblem(response, abortSignal));
  }
  cancelWithoutWaiting(response);
  return statusWriteFailure(status);
}

/** A failed change other than a 403, from its status alone. */
export function statusWriteFailure(status: number): Error {
  if (status === 401) {
    return new Error(
      "The agent can no longer act for the person in this chat (401). Nothing changed.",
    );
  }
  if (status === 404) {
    return new Error("The Veryfront API found nothing for this reference (404). Nothing changed.");
  }
  if (status === 400 || status === 409 || status === 422) {
    return new Error(
      `The Veryfront API rejected this change (${status}). Check the input. Nothing changed.`,
    );
  }
  if (status === 429) {
    return new Error(
      "The Veryfront API rate limit was reached (429). Nothing changed. Try again later.",
    );
  }
  return new Error(
    `The Veryfront API request failed (${status}). The change may or may not have been applied: read it back before you try again.`,
  );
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
  const abortSignal = context?.abortSignal;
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
