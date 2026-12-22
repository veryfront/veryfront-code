/**
 * `context.asPerson`: what a tool calls to act for the person its run acts for (preview).
 *
 * Only the managed executor supplies it, and only to a tool that declares `actsForPerson`, in a
 * published agent's chat. Everywhere else `context.asPerson` is absent. The tool never holds a
 * credential: the executor's host checks the request and asks the Veryfront API, which checks it
 * again against the account's allowance and the person's consent.
 *
 * @module
 */
import type { ActsForPersonCapability } from "./acts-for-person.ts";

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

/** What the Veryfront API route answered for the person. */
export interface PersonActionResponse {
  /** The route's HTTP status. A route can refuse the person, for example with 403. */
  status: number;
  /** The route's JSON body, or `null` when it sent none. */
  body: unknown;
}

/** The client a tool receives as `context.asPerson` (preview). */
export interface PersonActions {
  /** The capabilities the tool declared in `actsForPerson`. */
  readonly capabilities: readonly ActsForPersonCapability[];
  /**
   * Run one Veryfront API request for the person. Resolves with the route's own status and body.
   * A sensitive capability waits for the person to approve the exact request on their approval
   * card, then resolves with the approved request's answer. Rejects with a
   * {@link PersonActionError} when the request is not sent, Veryfront refuses to act for the
   * person, or the person denies the request or lets its card expire.
   */
  request(request: PersonActionRequest): Promise<PersonActionResponse>;
}

/** Why a person action did not reach its route. */
export type PersonActionErrorCode =
  /** The request is malformed, or repeats a change this tool call already sent. */
  | "PERSON_ACTION_INVALID"
  /** The tool did not declare the capability in `actsForPerson`. */
  | "PERSON_ACTION_NOT_DECLARED"
  /**
   * Veryfront refused to act for the person, for example without the person's consent, or the
   * person denied a sensitive request or let its approval card expire.
   */
  | "PERSON_ACTION_REFUSED"
  /** Veryfront is busy or unreachable, or the tool call has ended. Worth trying again later. */
  | "PERSON_ACTION_UNAVAILABLE";

/** A person action that did not reach its route. */
export class PersonActionError extends Error {
  /** Why the request did not reach its route. */
  readonly code: PersonActionErrorCode;
  /** The Veryfront API status of a refusal, or of a busy (429) or failing (5xx) API. */
  readonly status?: number;

  constructor(code: PersonActionErrorCode, message: string, status?: number) {
    super(message);
    this.name = "PersonActionError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}
