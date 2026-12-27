/**
 * Confirms with the Veryfront API that an approved call starts, so that no other attempt at the run runs it too.
 */
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { observePrivatePromise } from "#veryfront/security/private-promise.ts";
import { agentLogger } from "#veryfront/utils/logger/index.ts";
import {
  type ApprovalApiOptions,
  connectApprovalApi,
  isRetryableFailure,
  isTransientStatus,
  TransientApprovalFailure,
  wait,
} from "./approval-api.ts";

export interface ApprovedCallStartOptions extends ApprovalApiOptions {
  /** Canonical run that makes the call. */
  runId: string;
}

/** One approved call that is about to run. */
export interface ApprovedCallStart {
  /** Every approval the call uses. All of them are marked as started, or none is. */
  approvalIds: readonly string[];
  /** A UUID that names this attempt to run the call. The same attempt may ask again and gets the same answer. */
  attemptId: string;
}

/**
 * - `confirmed`: this attempt may run the call.
 * - `already_started`: another attempt started it, so it may already have run.
 * - `unsupported`: the platform does not confirm starts.
 */
export type ApprovedCallStartAnswer = "confirmed" | "already_started" | "unsupported";

/** How the platform answers a path it has no route for, unlike a run or request it cannot find. */
const ROUTE_NOT_FOUND = "Route not found";

// Captured before project code runs.
const apply = Reflect.apply;
const encodeSegment = encodeURIComponent;
const objectHasOwn = Object.hasOwn;
const responseStatus = Object.getOwnPropertyDescriptor(Response.prototype, "status")!.get as (
  this: Response,
) => number;
const stringStartsWith = String.prototype.startsWith;
const stringToLowerCase = String.prototype.toLowerCase;

/**
 * Create the question a runtime asks once per call, after its last approval and right before it runs. A lost answer
 * or a busy API is asked again as the same attempt until `signal` aborts. It rejects on any other answer: only
 * `confirmed` says that the call may run.
 */
export function createApprovedCallStart(
  options: ApprovedCallStartOptions,
): (start: ApprovedCallStart, signal: AbortSignal) => Promise<ApprovedCallStartAnswer> {
  const { failure, pollIntervalMs, send } = connectApprovalApi(options);
  const path = `/runs/${encodeSegment(options.runId)}/approved-calls/start`;

  const ask = async (attemptId: string, body: string, signal: AbortSignal) => {
    const { response, body: answered } = await observePrivatePromise(
      send(path, { method: "POST", signal, body }),
    );
    const status = apply(responseStatus, response, []);
    if (isTransientStatus(status)) throw new TransientApprovalFailure(response, answered);
    const answer = readAnswer(attemptId, status, answered);
    if (answer === undefined) throw failure(response, answered);
    return answer;
  };

  return async (start, signal) => {
    // The platform stores and answers UUIDs in lower case.
    const attemptId = apply(stringToLowerCase, start.attemptId, []) as string;
    const body = privateJsonStringify({
      attempt_id: attemptId,
      input_request_ids: start.approvalIds,
    })!;
    for (;;) {
      try {
        return await observePrivatePromise(ask(attemptId, body, signal));
      } catch (error) {
        if (signal.aborted || !isRetryableFailure(error)) throw error;
        agentLogger.warn("Could not confirm the start of an approved tool call; retrying", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await observePrivatePromise(wait(pollIntervalMs, signal));
    }
  };
}

/** What the platform said about the start; undefined when it said neither yes nor why another attempt has it. */
function readAnswer(
  attemptId: string,
  status: number,
  body: unknown,
): ApprovedCallStartAnswer | undefined {
  // Own fields only: a value project code put on a shared prototype is not the platform's answer.
  const field = (name: string): unknown =>
    typeof body === "object" && body !== null && objectHasOwn(body, name)
      ? (body as Record<string, unknown>)[name]
      : undefined;
  if (status === 200) return field("attempt_id") === attemptId ? "confirmed" : undefined;
  if (status === 409) {
    return field("code") === "approval_already_started" ? "already_started" : undefined;
  }
  const detail = field("detail");
  const routeMissing = status === 404 && typeof detail === "string" &&
    apply(stringStartsWith, detail, [ROUTE_NOT_FOUND]) as boolean;
  return routeMissing ? "unsupported" : undefined;
}
