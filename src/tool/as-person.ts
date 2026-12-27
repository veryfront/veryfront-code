/**
 * `context.asPerson`: what a tool calls to act for the person its run acts for (preview).
 *
 * Only the managed executor supplies it, and only to a tool that declares `actsForPerson`, in a
 * published agent's chat. Everywhere else `context.asPerson` is absent. The tool never holds a
 * credential: the executor's host checks the request and asks the Veryfront API, which checks it
 * again against the account's allowance and the person's consent. For a delegated audience (the
 * customer's own API), Veryfront also gets the person's token for the audience and attaches it
 * itself; the tool never sees it.
 *
 * @module
 */
import type { ActsForPersonCapability, ActsForPersonName } from "./acts-for-person.ts";

/** HTTP methods a person action can use. Only `POST`, `PATCH` and `PUT` take a body. */
export const PERSON_ACTION_METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE"] as const;

/** An HTTP method a person action can use. */
export type PersonActionMethod = (typeof PERSON_ACTION_METHODS)[number];

/** One Veryfront API request a tool makes for the person (preview). */
export interface PersonActionRequest {
  /** The delegated capability the request runs under. The tool must declare it in `actsForPerson`. */
  capability: ActsForPersonCapability;
  /** The HTTP method of the Veryfront API route. */
  method: PersonActionMethod;
  /** The Veryfront API route path, such as `/projects`. No origin, query or fragment. */
  path: string;
  /** The query string, without its leading `?`. */
  query?: string;
  /** The JSON body. Only `POST`, `PATCH` and `PUT` take one. */
  body?: unknown;
}

/** HTTP methods a delegated request can use. Only `POST`, `PUT` and `PATCH` take a body. */
export const DELEGATED_REQUEST_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** An HTTP method a delegated request can use. */
export type DelegatedRequestMethod = (typeof DELEGATED_REQUEST_METHODS)[number];

/**
 * The request headers a delegated request can send, in lower case. Veryfront sets `Authorization`
 * itself and refuses every other header.
 */
export const DELEGATED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "if-match",
  "if-none-match",
  "idempotency-key",
  "x-request-id",
] as const;

/** A request header a delegated request can send. */
export type DelegatedRequestHeaderName = (typeof DELEGATED_REQUEST_HEADERS)[number];

/** One request a tool makes to a delegated audience for the person (preview). */
export interface DelegatedRequest {
  /** The audience URI, as the agent declares it under `actsForPeople.audiences`. */
  audience: string;
  /**
   * One scope of the audience. The tool must declare `<audience>#<scope>` in `actsForPerson`.
   */
  scope: string;
  /** The HTTP method. */
  method: DelegatedRequestMethod;
  /** The absolute `https` URL to call. It must be under the audience's base URL. */
  url: string;
  /** Request headers from {@link DELEGATED_REQUEST_HEADERS} only. */
  headers?: Partial<Record<DelegatedRequestHeaderName, string>>;
  /**
   * The body. Only `POST`, `PUT` and `PATCH` take one. A string is sent as text; any other JSON
   * value is sent as JSON. `null`, like no body, sends none, as the API does. At most 1 MiB once encoded.
   */
  body?: unknown;
}

/** What the delegated audience answered for the person. */
export interface DelegatedRequestResponse {
  /** The audience's HTTP status. The audience can refuse the person, for example with 403. */
  status: number;
  /** The `content-type`, `retry-after` and `etag` answer headers, when the audience sent them. */
  headers: { "content-type"?: string; "retry-after"?: string; etag?: string };
  /** The body: parsed JSON for a JSON answer, otherwise its text, or `null` when it sent none. */
  body: unknown;
}

/** What the Veryfront API route answered for the person. */
export interface PersonActionResponse {
  /** The route's HTTP status. A route can refuse the person, for example with 403. */
  status: number;
  /** The route's JSON body, or `null` when it sent none. */
  body: unknown;
}

/** The client a tool receives as `context.asPerson` (preview). */
export interface PersonActions {
  /** The capabilities and audience scopes the tool declared in `actsForPerson`. */
  readonly capabilities: readonly ActsForPersonName[];
  /**
   * Run one Veryfront API request for the person. Resolves with the route's own status and body.
   * A sensitive capability waits for the person to approve the exact request on their approval
   * card, then resolves with the approved request's answer. Rejects with a
   * {@link PersonActionError} when the request is not sent, Veryfront refuses to act for the
   * person, or the person denies the request or lets its card expire.
   */
  request(request: PersonActionRequest): Promise<PersonActionResponse>;
  /**
   * Call one of the account's delegated audiences (the customer's own API) for the person.
   * Veryfront checks the request against the agent's declaration, the account's allowance and
   * the person's consent, gets the person's token for the audience and attaches it. Resolves with
   * the audience's own status, allowed headers and body. A sensitive scope waits for the person,
   * a member of the account, to approve the exact request on their approval card, then sends it
   * once and resolves with the audience's answer. Rejects with a {@link PersonActionError} when
   * the request is not sent, Veryfront refuses it, the person denies it or lets its card expire,
   * or delegated requests are not enabled.
   */
  delegatedRequest(request: DelegatedRequest): Promise<DelegatedRequestResponse>;
}

/** Why a person action did not reach its route. */
export type PersonActionErrorCode =
  /** The request is malformed, or repeats a change this tool call already sent. */
  | "PERSON_ACTION_INVALID"
  /** The tool did not declare the capability or audience scope in `actsForPerson`. */
  | "PERSON_ACTION_NOT_DECLARED"
  /**
   * Veryfront refused to act for the person, for example without the person's consent, or the
   * person denied a sensitive request or let its approval card expire.
   */
  | "PERSON_ACTION_REFUSED"
  /**
   * Veryfront or the delegated audience is busy or unreachable, or the tool call has ended. Worth
   * trying again later.
   */
  | "PERSON_ACTION_UNAVAILABLE"
  /** Veryfront does not serve delegated requests for this account yet. */
  | "PERSON_ACTION_NOT_ENABLED";

/** A person action that did not reach its route. */
export class PersonActionError extends Error {
  /** Why the request did not reach its route. */
  readonly code: PersonActionErrorCode;
  /**
   * The Veryfront API status of a refusal, or of a busy (429) or failing (5xx) API or audience.
   */
  readonly status?: number;

  constructor(code: PersonActionErrorCode, message: string, status?: number) {
    super(message);
    this.name = "PersonActionError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}
