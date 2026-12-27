/**
 * Approval channel backed by Veryfront input requests: each gated call becomes a decision form
 * on its run that someone other than the run's starter must answer, and the call waits for it.
 */
import { rememberRegisteredToolApproval } from "./registered-mcp-server.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import {
  chainPrivatePromise,
  observePrivatePromise,
  resolvePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { isWellFormedString } from "#veryfront/utils/is-well-formed-string.ts";
import {
  getCurrentToolCallOccurrenceIdentity,
  isResumedToolCallDispatch,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { agentLogger } from "#veryfront/utils/logger/index.ts";
import {
  buildInputRequestLifecycleDataEvent,
  parseCanonicalInputRequest,
} from "#veryfront/agent/input/request-lifecycle.ts";
import {
  type ApproverTarget,
  setToolApprovalTitle,
  type ToolApprovalDecision,
  type ToolApprovalGate,
  toolApprovalTitle,
} from "./approval.ts";
import {
  bindAccountApprovalRules,
  cacheAccountApprovalRules,
  notThenable,
  parseAccountApprovalRules,
  type ReadAccountApprovalRules,
} from "./account-approval-rules.ts";
import { fillToolApprovalSummary } from "./approval-summary.ts";
import { sensitiveArgumentsOf } from "./sensitive-arguments.ts";

export interface InputRequestApprovalGateOptions {
  /** Veryfront API base URL. */
  apiUrl: string;
  /** Credential of the run's initiator; it may ask for approval but never grant it. */
  authToken: string;
  /** Canonical run the gated calls belong to. */
  runId: string;
  fetch?: typeof fetch;
  pollIntervalMs?: number;
  /** Longest wait for any one API response before it counts as failed. */
  requestTimeoutMs?: number;
}

/** One approver a tool's code named, as the Runs API takes it. */
type WireApprover =
  | { type: "user"; user_id: string }
  | { type: "role"; role: string }
  | { type: "list"; name: string };

interface ResponderRules {
  exclude_run_starters?: boolean;
  required_capability?: string;
  step_up_seconds?: number;
  approvers?: WireApprover[];
  /** How many different approvers must approve; sent only above 1. */
  quorum?: number;
  /** Who else is asked once `after_seconds` pass with nobody having decided; sent only beside `approvers`. */
  escalation?: { after_seconds: number; approvers: WireApprover[] };
}

/**
 * API refusals that mean nobody the tool names may be asked: the call is denied, never retried. Keyed by the
 * error slug the Runs contract documents; the API's problem body also carries it as `code` in snake case.
 */
const APPROVER_REFUSALS: Record<string, string> = {
  "approval-no-eligible-approvers": "nobody the tool names may approve it.",
  "approval-too-many-approvers": "the approvers the tool names are too many people to ask.",
  "approval-groups-unsupported": "approver lists are not supported yet.",
};
/** The `code` each refusal slug is sent with. */
const APPROVER_REFUSAL_CODES: Record<string, string> = {
  approval_no_eligible_approvers: "approval-no-eligible-approvers",
  approval_too_many_approvers: "approval-too-many-approvers",
  approval_groups_unsupported: "approval-groups-unsupported",
};

interface InputRequestResource {
  input_request_id: string;
  tool_call_id?: string | null;
  tool_call?: { name: string; arguments: unknown } | null;
  responder_rules?: ResponderRules | null;
  status: "open" | "submitted" | "cancelled" | "expired";
  created_at?: string | null;
  expires_at?: string | null;
  resolved_at?: string | null;
  metadata?: { tool_call_occurrence?: unknown; mcp_server_id?: unknown } | null;
  response?: {
    values?: Record<string, unknown>;
    // A historical response may carry no authenticated actor, only `type: "unavailable"`.
    actor?: { type: string; id?: string };
  } | null;
}

/** What recovery compares of a gated call, besides its call id, rules, window and occurrence. */
interface GatedCall {
  toolName: string;
  input: unknown;
  mcpServerId?: string;
}

interface InputRequestPage {
  data?: InputRequestResource[];
  page_info?: { next?: string | null };
}

const DEFAULT_POLL_INTERVAL_MS = 1000;
/** Tries to read the account's rules before the call that needs them is refused. */
const RULES_READ_ATTEMPTS = 3;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** How long a status check asks the API to hold it while the request stays open (RFC 7240 `Prefer: wait`). */
const HELD_POLL_SECONDS = 20;
/** Room a held check leaves under the request timeout for the API's answer to arrive. */
const HELD_POLL_MARGIN_MS = 5_000;
/** Polls that keep failing past the request's expiry give up after this long, as expired. */
const EXPIRY_GRACE_MS = 60_000;
/** How long an approved call waits for the platform to confirm its start before it is given up. */
const START_GRACE_MS = 60_000;
/** How the platform answers a path it has no route for, unlike a request it cannot find. */
const ROUTE_NOT_FOUND = "Route not found";
/** The Runs API's limit on a tool call id and a tool name. */
const MAX_RUNS_IDENTIFIER_LENGTH = 128;
/** How long a gated call waits for a decision when its policy names no expiry. */
const DEFAULT_EXPIRES_IN_SECONDS = 30 * 60;
/** The namespace of the tool call ids the gate makes up. */
const ANCHOR_PREFIX = "approval-";
/** Clock rounding the API may apply to a stored expiry. */
const EXPIRY_TOLERANCE_MS = 1000;

/** Whether a stored request stays open no longer than `windowMs` after it was asked. */
function withinWindow(item: InputRequestResource, windowMs: number): boolean {
  if (!item.created_at || !item.expires_at) return false;
  return dateParse(item.expires_at) - dateParse(item.created_at) <=
    windowMs + EXPIRY_TOLERANCE_MS;
}

// Captured before project code runs: what the checker sees, what recovery compares and where the gate
// sends its requests must not depend on globals project code can replace.
const nativeFetch = fetch;
const encodeSegment = encodeURIComponent;
const responseText = Response.prototype.text;
const responseHeaders = Object.getOwnPropertyDescriptor(Response.prototype, "headers")?.get as (
  this: Response,
) => Headers;
const headersGet = Headers.prototype.get;
const mathFloor = Math.floor;
const mathCeil = Math.ceil;
const mathMin = Math.min;
const mathMax = Math.max;
const apply = Reflect.apply;
const isArray = Array.isArray;
const objectKeys = Object.keys;
const arrayMap = Array.prototype.map;
const arraySort = Array.prototype.sort;
const arrayJoin = Array.prototype.join;
const dateParse = Date.parse;
const dateNow = Date.now;
const IntrinsicDate = Date;
const dateToISOString = Date.prototype.toISOString;
const signalTimeout = AbortSignal.timeout;
const signalAny = AbortSignal.any;
const nativeSetTimeout = setTimeout;
const nativeClearTimeout = clearTimeout;
const numberIsFinite = Number.isFinite;
const stringStartsWith = String.prototype.startsWith;
const stringEndsWith = String.prototype.endsWith;
const stringSlice = String.prototype.slice;
const stringToLowerCase = String.prototype.toLowerCase;
const objectHasOwn = Object.hasOwn;
const NativeSet = Set;
const NativeMap = Map;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const randomUUID = crypto.randomUUID.bind(crypto);

const DECISION_FIELDS = [
  {
    name: "decision",
    type: "radio",
    label: "Decision",
    required: true,
    options: [
      { value: "approve", label: "Approve" },
      { value: "deny", label: "Deny" },
    ],
  },
  { name: "comment", type: "textarea", label: "Comment", required: false },
];

/** The longest MCP server id the default title names; a longer one leaves it out. */
const MAX_TITLE_SERVER_ID_LENGTH = 64;

/** `Approve <tool>`, or `Approve <tool> on <server>` for a call to an agent's MCP server. */
function defaultApprovalTitle(toolName: string, mcpServerId: string | undefined): string {
  return typeof mcpServerId === "string" && mcpServerId.length > 0 &&
      mcpServerId.length <= MAX_TITLE_SERVER_ID_LENGTH
    ? `Approve ${toolName} on ${mcpServerId}`
    : `Approve ${toolName}`;
}

/** The argument titles the Runs API takes: readable titles of arguments the call has; undefined when none is. */
function wireArgumentTitles(
  titles: unknown,
  input: Record<string, unknown>,
): Record<string, string> | undefined {
  if (titles === null || typeof titles !== "object" || isArray(titles)) return undefined;
  const wire: Record<string, string> = {};
  let count = 0;
  const names = objectKeys(titles);
  for (let index = 0; index < names.length; index++) {
    const name = names[index]!;
    const title = toolApprovalTitle((titles as Record<string, unknown>)[name]);
    if (title === undefined || !objectHasOwn(input, name)) continue;
    setToolApprovalTitle(wire, name, title);
    count++;
  }
  return count > 0 ? wire : undefined;
}

/** Who reads each argument its tool marks as sensitive, for the arguments the call has; undefined when none is. */
function wireArgumentVisibility(
  names: readonly string[] | undefined,
  input: Record<string, unknown>,
): Record<string, "deciders"> | undefined {
  const marked = sensitiveArgumentsOf(names, input);
  if (marked === undefined) return undefined;
  const wire: Record<string, "deciders"> = {};
  for (let index = 0; index < marked.length; index++) {
    setToolApprovalTitle(wire, marked[index]!, "deciders");
  }
  return wire;
}

/** Create an approval channel that asks a checker through the run's input requests. */
export function createInputRequestApprovalGate(
  options: InputRequestApprovalGateOptions,
): ToolApprovalGate {
  let read: ReadAccountApprovalRules | undefined;
  const gate = createGate(options, (reader) => {
    read = reader;
  });
  if (read) bindAccountApprovalRules(gate, cacheAccountApprovalRules(read));
  return gate;
}

/** The gate itself; `serveRules` receives how its run's account rules are read. */
function createGate(
  options: InputRequestApprovalGateOptions,
  serveRules: (read: ReadAccountApprovalRules) => void,
): ToolApprovalGate {
  const doFetch = options.fetch ?? nativeFetch;
  let base = options.apiUrl;
  while (apply(stringEndsWith, base, ["/"])) base = apply(stringSlice, base, [0, -1]) as string;
  const pollIntervalMs = positiveMs(
    "pollIntervalMs",
    options.pollIntervalMs,
    DEFAULT_POLL_INTERVAL_MS,
  );
  const requestTimeoutMs = positiveMs(
    "requestTimeoutMs",
    options.requestTimeoutMs,
    DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const send = async (path: string, init: RequestInit = {}) => {
    // A response that never completes fails after the timeout instead of holding the call forever.
    const timeout = apply(signalTimeout, AbortSignal, [requestTimeoutMs]) as AbortSignal;
    const response = await chainPrivatePromise(
      resolvePrivatePromise(),
      () =>
        doFetch(`${base}${path}`, {
          ...init,
          signal: init.signal
            ? apply(signalAny, AbortSignal, [[init.signal, timeout]]) as AbortSignal
            : timeout,
          headers: {
            Authorization: `Bearer ${options.authToken}`,
            "Content-Type": "application/json",
            ...init.headers,
          },
        }),
    );
    // A body that fails to arrive is a transport failure, never an empty answer.
    const text = await observePrivatePromise(apply(responseText, response, []) as Promise<string>);
    let body: unknown = {};
    try {
      const parsed = privateJsonParse(text);
      body = typeof parsed === "object" && parsed !== null ? notThenable(parsed) : parsed;
    } catch (error) {
      // Only an error response may carry a body that is not JSON.
      if (response.ok) throw error;
    }
    return notThenable({ response, body });
  };
  const failure = (response: Response, body: unknown) =>
    INVALID_ARGUMENT.create({
      detail: `Approval request failed: HTTP ${response.status} ${
        (body as { detail?: string }).detail ?? ""
      }`.trim(),
    });
  const call = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    const { response, body } = await observePrivatePromise(send(path, init));
    if (isTransientStatus(response.status)) throw new TransientApprovalFailure(response, body);
    if (!response.ok) throw failure(response, body);
    return body;
  };
  /**
   * Longest wait a status check may ask the API to hold it, in whole seconds: under the request timeout,
   * so a held answer is never cut off, and 0 when the timeout leaves no room.
   */
  const heldPollSeconds = mathMax(
    0,
    mathMin(HELD_POLL_SECONDS, mathFloor((requestTimeoutMs - HELD_POLL_MARGIN_MS) / 1000)),
  );
  /**
   * The request's latest state, or undefined when this poll failed in a way a later one may not. `held` says the
   * API honoured `Prefer: wait`, so the check already waited and the next one need not sleep first. An API that
   * does not know the header answers at once without `Preference-Applied`, and the gate keeps its polling interval.
   */
  const poll = async (
    path: string,
    signal: AbortSignal | undefined,
    waitSeconds: number,
  ): Promise<{ latest: InputRequestResource | undefined; held: boolean }> => {
    try {
      const { response, body } = await observePrivatePromise(send(
        path,
        waitSeconds > 0 ? { signal, headers: { Prefer: `wait=${waitSeconds}` } } : { signal },
      ));
      if (response.ok) {
        const applied = apply(headersGet, apply(responseHeaders, response, []), [
          "Preference-Applied",
        ]) as string | null;
        return {
          latest: body as InputRequestResource,
          held: waitSeconds > 0 && applied !== null &&
            apply(stringStartsWith, applied, ["wait="]) as boolean,
        };
      }
      if (response.status !== 429 && response.status < 500) throw failure(response, body);
      agentLogger.warn("Tool approval poll failed; retrying", { status: response.status });
    } catch (error) {
      if (signal?.aborted || !isTransportFailure(error)) throw error;
      agentLogger.warn("Tool approval poll failed; retrying", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return { latest: undefined, held: false };
  };
  /**
   * One status check of an open request. Unless the last check was held, it first sleeps the polling interval,
   * never past the request's expiry or the grace after it, so an expiry shorter than the interval, or one
   * already past, still ends the wait on time. It asks the API to hold it no longer than the request has left.
   */
  const checkOnce = async (
    id: string,
    expiry: number,
    deadline: number,
    held: boolean,
    signal?: AbortSignal,
  ) => {
    if (!held) {
      const now = dateNow();
      const untilDue = now < expiry ? expiry - now : deadline - now;
      await wait(mathMax(0, mathMin(pollIntervalMs, untilDue)), signal);
    }
    const left = mathCeil((deadline - dateNow()) / 1000);
    return await poll(`/input-requests/${id}`, signal, mathMax(0, mathMin(heldPollSeconds, left)));
  };
  /**
   * Withdraws a dead call's pending approval and returns the cancelled request. Best effort:
   * finalizing the run also cancels it.
   */
  const withdraw = (inputRequestId: string) =>
    call(`/input-requests/${encodeSegment(inputRequestId)}/cancel`, {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
    }).then(
      (body) => body as InputRequestResource,
      (cancelError) => {
        agentLogger.warn("Could not withdraw the pending tool approval", {
          inputRequestId,
          error: cancelError instanceof Error ? cancelError.message : String(cancelError),
        });
        return undefined;
      },
    );
  // One attempt per request for as long as this gate lives: a call that asks twice here is still one attempt.
  const attempts = new NativeMap<string, string>();
  /**
   * Tells the platform that this attempt runs the approved call, and returns once it agrees. When another attempt
   * already started the call, or no answer arrives, it throws and the call does not run. A lost answer is asked
   * for again as the same attempt, which gets the same answer. A platform without this step runs the call as before.
   */
  const start = async (toolName: string, inputRequestId: string, signal?: AbortSignal) => {
    let attemptId = apply(mapGet, attempts, [inputRequestId]) as string | undefined;
    if (attemptId === undefined) {
      attemptId = randomUUID() as string;
      apply(mapSet, attempts, [inputRequestId, attemptId]);
    }
    const deadline = dateNow() + START_GRACE_MS;
    for (;;) {
      try {
        const { response, body } = await observePrivatePromise(
          send(`/input-requests/${encodeSegment(inputRequestId)}/start`, {
            method: "POST",
            signal,
            body: privateJsonStringify({ attempt_id: attemptId }),
          }),
        );
        const refusal = startRefusal(toolName, attemptId, response, body);
        if (refusal === undefined) return;
        throw refusal === "failed" ? failure(response, body) : refusal;
      } catch (error) {
        if (signal?.aborted || !isRetryableFailure(error) || dateNow() > deadline) throw error;
        agentLogger.warn("Could not confirm the start of an approved tool call; retrying", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await wait(pollIntervalMs, signal);
    }
  };
  /**
   * Every request on the run about this exact call: the same tool call id, tool, MCP server, arguments and rules,
   * open no longer than this call's expiry allows. `occurrence` narrows it to one occurrence of the call; null takes
   * any, as only an explicit resume may. An approval never carries over to other arguments.
   */
  const matching = async (
    runRequests: string,
    toolCallId: string,
    request: GatedCall,
    rules: ResponderRules,
    windowMs: number,
    occurrence: string | undefined | null,
    signal?: AbortSignal,
  ) => {
    const exact: InputRequestResource[] = [];
    const stricter: InputRequestResource[] = [];
    const seen = new NativeSet<string>();
    let cursor: string | undefined;
    // The whole run is read: the list has no tool call filter, and an older request still counts.
    do {
      const cursorParam = cursor ? `&cursor=${encodeSegment(cursor)}` : "";
      const listed = await call(`${runRequests}?limit=100${cursorParam}`, {
        signal,
      }) as InputRequestPage;
      const items = listed.data ?? [];
      for (let index = 0; index < items.length; index++) {
        const item = items[index]!;
        const matchesCall = item.tool_call_id === toolCallId &&
          item.tool_call?.name === request.toolName &&
          // An approval for one MCP server never authorizes the same call on another, nor a local
          // tool's call on a server (a request without a server id was asked for no server).
          item.metadata?.mcp_server_id === request.mcpServerId &&
          canonicalJson(item.tool_call.arguments) === canonicalJson(request.input) &&
          // A request asked under a looser policy (a longer step-up, say) never stands in for this one.
          sameRules(item.responder_rules, rules) &&
          // Nor does one that stayed open longer than this call's expiry allows.
          withinWindow(item, windowMs) &&
          // Nor one another occurrence of a reused provider call id opened.
          (occurrence === null || item.metadata?.tool_call_occurrence === occurrence);
        if (!matchesCall) continue;
        const matches = sameRules(rules, item.responder_rules ?? {}) ? exact : stricter;
        matches[matches.length] = item;
      }
      cursor = listed.page_info?.next ?? undefined;
      if (cursor && apply(setHas, seen, [cursor])) {
        throw INVALID_ARGUMENT.create({ detail: "Approval recovery read a repeating page cursor" });
      }
      if (cursor) apply(setAdd, seen, [cursor]);
    } while (cursor);
    // A request asked under exactly these rules counts before one the platform tightened.
    return exact.length > 0 ? exact : stricter;
  };
  /**
   * The request an earlier attempt at this call opened, in whatever state it is now (its response
   * was lost, or it asked with another expiry, so the key no longer replays).
   */
  const recover = async (
    runRequests: string,
    toolCallId: string,
    request: GatedCall,
    rules: ResponderRules,
    windowMs: number,
    occurrence: string | undefined,
    signal?: AbortSignal,
  ) => {
    const matches = await matching(
      runRequests,
      toolCallId,
      request,
      rules,
      windowMs,
      occurrence,
      signal,
    );
    let open: InputRequestResource | undefined;
    for (let index = 0; index < matches.length; index++) {
      if (matches[index]!.status === "open") {
        open = matches[index];
        break;
      }
    }
    return open ?? matches[0];
  };
  /**
   * On the runtime's explicit resume of a parked call, the one request an earlier runtime opened for this exact
   * call, so its decision stands and nobody is asked twice. Its occurrence was the earlier runtime's, so it cannot
   * be compared; everything else must match. No match, or more than one, adopts nothing and the call asks anew.
   */
  const adopt = async (
    runRequests: string,
    toolCallId: string,
    request: GatedCall,
    rules: ResponderRules,
    windowMs: number,
    signal?: AbortSignal,
  ): Promise<InputRequestResource | undefined> => {
    try {
      const matches = await matching(
        runRequests,
        toolCallId,
        request,
        rules,
        windowMs,
        null,
        signal,
      );
      return matches.length === 1 ? matches[0] : undefined;
    } catch (error) {
      if (signal?.aborted) throw error;
      // Asking again is safe; running the call on a decision nobody could read is not.
      agentLogger.warn("Could not read the resumed call's approval; asking again", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  };

  // The account's rules in force for this run, read before its calls (see account-approval-rules.ts).
  serveRules(async () => {
    for (let attempt = 1;; attempt++) {
      try {
        return parseAccountApprovalRules(
          await observePrivatePromise(
            call(`/runs/${encodeSegment(options.runId)}/approval-requirements`),
          ),
        );
      } catch (error) {
        if (attempt >= RULES_READ_ATTEMPTS || !isRetryableFailure(error)) throw error;
        await wait(pollIntervalMs);
      }
    }
  });

  return async (request, signal) => {
    if (request.toolName.length > MAX_RUNS_IDENTIFIER_LENGTH) {
      throw INVALID_ARGUMENT.create({
        detail: `Tool "${
          request.toolName.slice(0, 32)
        }…" cannot ask for approval: its name exceeds ${MAX_RUNS_IDENTIFIER_LENGTH} characters`,
      });
    }
    // Hashing replaces a lone surrogate, so ids that differ only there would share one anchor.
    if (request.toolCallId !== undefined && !isWellFormedString(request.toolCallId)) {
      throw INVALID_ARGUMENT.create({
        detail:
          `Tool "${request.toolName}" cannot ask for approval: its call id is not valid Unicode`,
      });
    }
    // Hosts that do not track tool call ids still need one durable anchor per gated call, and a
    // host id longer than the Runs API accepts is anchored by its hash, which a retry repeats. A
    // host id in the anchors' own namespace is hashed too, so no host id can take another's anchor.
    const toolCallId = request.toolCallId === undefined
      ? `${ANCHOR_PREFIX}${randomUUID()}`
      : request.toolCallId.length > MAX_RUNS_IDENTIFIER_LENGTH ||
          apply(stringStartsWith, request.toolCallId, [ANCHOR_PREFIX])
      ? `${ANCHOR_PREFIX}${await computeHash(request.toolCallId)}`
      : request.toolCallId;
    const windowMs = (request.policy.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS) * 1000;
    const expiresAt = dateNow() + windowMs;
    const runRequests = `/runs/${encodeSegment(options.runId)}/input-requests`;
    // A provider may reuse a call id in a later turn: the runtime's occurrence of this call tells
    // the two apart, so a later call never replays or recovers an earlier one's approval.
    const dispatched = getCurrentToolCallOccurrenceIdentity();
    const occurrence = dispatched && dispatched.toolCallId === request.toolCallId
      ? dispatched.occurrenceId
      : undefined;
    const approvers = request.policy.approvers;
    const escalation = request.policy.escalation;
    const rules: ResponderRules = {
      exclude_run_starters: true,
      // Approvers named in code decide alone; without them, the project's approvers do.
      ...(approvers
        ? { approvers: wireApprovers(approvers) }
        : { required_capability: "project.approvals.decide" }),
      ...(request.policy.stepUpSeconds ? { step_up_seconds: request.policy.stepUpSeconds } : {}),
      // Several approvers must approve; the API settles the request once they have, or on any denial.
      ...(approvers && request.policy.quorum && request.policy.quorum > 1
        ? { quorum: request.policy.quorum }
        : {}),
      // More approvers join if nobody decided in time; the API takes it only beside approvers named in code.
      ...(approvers && escalation
        ? {
          escalation: {
            after_seconds: escalation.afterSeconds,
            approvers: wireApprovers(escalation.approvers),
          },
        }
        : {}),
    };
    // Keyed by tool name as well: a host that runs a second tool under the same call id (a create
    // falling back to an update, say) asks for that tool's own approval. The canonical arguments are
    // part of the key, so a call with other arguments never replays this call's request. So are the
    // rules recovery compares: a wrapper whose inner gate names other approvers asks them anew.
    const argumentsHash = await computeHash(canonicalJson(request.input));
    // The MCP server is part of the key only when there is one, so a call without one keeps the
    // key it always had and an earlier attempt's request still replays.
    const callIdentity: unknown[] = [
      options.runId,
      toolCallId,
      request.toolName,
      occurrence ?? null,
      argumentsHash,
      canonicalJson(rules),
    ];
    if (request.mcpServerId !== undefined) callIdentity[callIdentity.length] = request.mcpServerId;
    const callHash = await computeHash(privateJsonStringify(callIdentity)!);
    const summary = fillToolApprovalSummary(request.policy.summary, request.input);
    if (request.policy.summary !== undefined && summary === undefined) {
      // Never log the arguments: they can be private.
      agentLogger.warn(
        "Tool approval summary names an argument the call lacks or cannot show; using the default title",
        { toolName: request.toolName },
      );
    }
    const title = summary ?? defaultApprovalTitle(request.toolName, request.mcpServerId);
    // The tool's own titles, which the checker's card shows for the tool and each argument.
    // Own fields only: a title inherited from a replaced prototype is not one the tool declared.
    const toolTitle = objectHasOwn(request, "toolTitle")
      ? toolApprovalTitle(request.toolTitle)
      : undefined;
    const argumentTitles = objectHasOwn(request, "argumentTitles")
      ? wireArgumentTitles(request.argumentTitles, request.input)
      : undefined;
    // Only the people who may decide the call read the arguments its tool marks as sensitive.
    const argumentVisibility = objectHasOwn(request, "sensitiveArguments")
      ? wireArgumentVisibility(request.sensitiveArguments, request.input)
      : undefined;
    const publish = request.publishDataEvent;
    /**
     * Tells the asking call's stream about the request, as the form tool does for its forms, so the
     * chat shows the call waiting for approval and then its outcome. The chat learns the declared summary and decision
     * (`metadata.approval_summary` and `metadata.decision`): the response, with who decided and their comment, stays in the
     * approval record. Best effort: a stream that cannot take the event never changes the decision.
     */
    const announce = async (
      action: "created" | "updated",
      resource: InputRequestResource | undefined,
    ) => {
      if (!publish || !resource) return;
      try {
        const decision = resource.status === "submitted" ? toDecision(resource).outcome : undefined;
        await publish(buildInputRequestLifecycleDataEvent({
          action,
          inputRequest: {
            ...parseCanonicalInputRequest(resource),
            latestResponse: null,
            metadata: summary !== undefined || decision
              ? {
                ...(summary !== undefined ? { approval_summary: summary } : {}),
                ...(decision ? { decision } : {}),
              }
              : null,
          },
        }));
      } catch (error) {
        agentLogger.warn("Could not announce the tool approval request on the call's stream", {
          toolName: request.toolName,
          action,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    const open = async (): Promise<InputRequestResource> => {
      const { response, body } = await send(runRequests, {
        method: "POST",
        // Keyed by run, tool call, tool, MCP server, occurrence and arguments, so a retry after a lost response
        // gets the committed request back instead of a conflict with it.
        headers: {
          "Idempotency-Key": `tool-approval:${callHash}`,
        },
        signal,
        body: privateJsonStringify({
          title,
          requested_responder_type: "human",
          tool_call_id: toolCallId,
          fields: DECISION_FIELDS,
          responder_rules: rules,
          tool_call: {
            name: request.toolName,
            arguments: request.input,
            ...(toolTitle === undefined ? {} : { title: toolTitle }),
            ...(argumentTitles === undefined ? {} : { argument_titles: argumentTitles }),
            ...(argumentVisibility === undefined
              ? {}
              : { argument_visibility: argumentVisibility }),
          },
          // This gate reads the decision itself; the gated call never parks for a tool result.
          delivery: "none",
          ...(summary !== undefined || occurrence || request.mcpServerId !== undefined
            ? {
              metadata: {
                ...(summary !== undefined ? { approval_summary: summary } : {}),
                ...(occurrence ? { tool_call_occurrence: occurrence } : {}),
                ...(request.mcpServerId !== undefined
                  ? { mcp_server_id: request.mcpServerId }
                  : {}),
              },
            }
            : {}),
          expires_at: apply(dateToISOString, new IntrinsicDate(expiresAt), []) as string,
        }),
      });
      if (response.ok) return body as InputRequestResource;
      if (isTransientStatus(response.status)) throw new TransientApprovalFailure(response, body);
      const refusal = approverRefusal(body);
      if (refusal !== undefined) throw new ApproversRefused(refusal);
      if (response.status !== 409 && response.status !== 422) throw failure(response, body);
      const existing = await recover(
        runRequests,
        toolCallId,
        request,
        rules,
        windowMs,
        occurrence,
        signal,
      );
      if (!existing) throw failure(response, body);
      return existing;
    };
    // Only the hosted call id names the parked call: an anchor the gate made up is new on every attempt.
    let created: InputRequestResource | undefined =
      request.toolCallId !== undefined && isResumedToolCallDispatch(request.toolCallId)
        ? await adopt(runRequests, toolCallId, request, rules, windowMs, signal)
        : undefined;
    const adopted = created !== undefined;
    const createDeadline = expiresAt + EXPIRY_GRACE_MS;
    for (let attempt = 0; !created; attempt++) {
      try {
        if (attempt > 0) await wait(pollIntervalMs, signal);
        created = await open();
      } catch (error) {
        // Nobody may be asked, so no request was opened: the call is denied with the API's reason.
        if (error instanceof ApproversRefused) {
          return { approved: false, outcome: "denied", reason: error.reason };
        }
        if (signal?.aborted) {
          // The API may have committed the request before the run was cancelled: find it without
          // the dead signal and withdraw it, as a cancellation while polling does.
          const committed = await recover(
            runRequests,
            toolCallId,
            request,
            rules,
            windowMs,
            occurrence,
          ).catch((recoverError) => {
            agentLogger.warn("Could not find the pending tool approval to withdraw", {
              error: recoverError instanceof Error ? recoverError.message : String(recoverError),
            });
            return undefined;
          });
          if (committed?.status === "open") await withdraw(committed.input_request_id);
          throw error;
        }
        // A lost answer or a busy API: asking again with the same key returns the request the API
        // may have committed, so the call waits on it instead of leaving it open behind a failure.
        if (!isRetryableFailure(error) || dateNow() > createDeadline) throw error;
        agentLogger.warn("Tool approval request failed; retrying", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // An adopted request was announced when it was asked; the chat learns only its outcome now.
    if (!adopted || created.status === "open") await announce("created", created);
    const id = encodeSegment(created.input_request_id);
    const expiry = created.expires_at ? dateParse(created.expires_at) : expiresAt;
    const deadline = expiry + EXPIRY_GRACE_MS;
    let current = created;
    // Whether to check again at once: the first check, and any after one the API held, which already waited.
    let held = heldPollSeconds > 0;
    try {
      while (current.status === "open") {
        const polled = await checkOnce(id, expiry, deadline, held, signal);
        held = polled.held;
        if (polled.latest) current = polled.latest;
        if (current.status === "open" && dateNow() > deadline) {
          // Past the request's expiry the call does not run, whether the API stopped answering or
          // still reads the request as open. The chat learns it expired, as the call does.
          await announce("updated", {
            ...current,
            status: "expired",
            resolved_at: apply(dateToISOString, new IntrinsicDate(dateNow()), []) as string,
          });
          return { approved: false, outcome: "expired", approvalId: created.input_request_id };
        }
      }
    } catch (error) {
      // A cancelled run withdraws its pending approval so no checker can approve a dead call.
      if (signal?.aborted) await announce("updated", await withdraw(created.input_request_id));
      throw error;
    }
    await announce("updated", current);
    const decision = toDecision(current);
    if (decision.approved) {
      await observePrivatePromise(start(request.toolName, current.input_request_id, signal));
    }
    if (decision.approved && occurrence) {
      // An explicitly resumed call uses the original request's occurrence.
      const asked = adopted ? created.metadata?.tool_call_occurrence : occurrence;
      if (typeof asked === "string") {
        rememberRegisteredToolApproval(request.toolName, toolCallId, asked);
      }
    }
    return decision;
  };
}

/**
 * The hex SHA-256 of a call's canonical request, `{ name, arguments }` with object keys sorted: the hash the
 * platform stores with the call's approval and compares the call's platform requests against.
 */
export function toolCallRequestSha256(toolName: string, input: unknown): Promise<string> {
  return computeHash(canonicalJson({ name: toolName, arguments: input }));
}

function positiveMs(name: string, value: number | undefined, fallback: number): number {
  const ms = value ?? fallback;
  // Zero, negative or non-finite values would poll back to back or never wait at all.
  if (!numberIsFinite(ms) || ms <= 0) {
    throw INVALID_ARGUMENT.create({
      detail: `Approval ${name} must be a positive, finite number of milliseconds`,
    });
  }
  return ms;
}

/** A failure to reach the API at all (network or timeout), which a later poll may not hit. */
/** A 429 or 5xx answer, which a later attempt may not get. */
class TransientApprovalFailure extends Error {
  constructor(response: Response, body: unknown) {
    super(
      `Approval request failed: HTTP ${response.status} ${
        (body as { detail?: string }).detail ?? ""
      }`.trim(),
    );
    this.name = "TransientApprovalFailure";
  }
}

/** Why the platform's answer to a start keeps the approved call from running; undefined when it may run. */
function startRefusal(
  toolName: string,
  attemptId: string,
  response: Response,
  body: unknown,
): Error | "failed" | undefined {
  if (isTransientStatus(response.status)) return new TransientApprovalFailure(response, body);
  const answer = (body ?? {}) as { attempt_id?: unknown; code?: unknown; detail?: unknown };
  if (response.ok) {
    return answer.attempt_id === attemptId ? undefined : INVALID_ARGUMENT.create({
      detail: `The start of the approved ${toolName} call was not confirmed. It did not run.`,
    });
  }
  const routeMissing = response.status === 404 && typeof answer.detail === "string" &&
    apply(stringStartsWith, answer.detail, [ROUTE_NOT_FOUND]) as boolean;
  if (routeMissing) return undefined;
  if (response.status !== 409 || answer.code !== "approval_already_started") return "failed";
  return INVALID_ARGUMENT.create({
    detail:
      `Another attempt already started the approved ${toolName} call, so it may already have run. ` +
      "It was not run again. Check its effect before asking for it again.",
  });
}

/** The API refused to open a request because of the approvers the tool named. */
class ApproversRefused extends Error {
  constructor(readonly reason: string) {
    super(`Approval request refused: ${reason}`);
    this.name = "ApproversRefused";
  }
}

/** The reason the model sees when the API refused the approvers a tool named, or undefined. */
function approverRefusal(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const { slug, code, detail } = body as { slug?: unknown; code?: unknown; detail?: unknown };
  let key: string | undefined;
  if (typeof slug === "string" && objectHasOwn(APPROVER_REFUSALS, slug)) key = slug;
  else if (typeof code === "string" && objectHasOwn(APPROVER_REFUSAL_CODES, code)) {
    key = APPROVER_REFUSAL_CODES[code];
  }
  if (key === undefined) return undefined;
  return typeof detail === "string" && detail.trim() ? detail.trim() : APPROVER_REFUSALS[key];
}

/** The approvers a tool named, as the Runs API takes them. */
function wireApprovers(approvers: readonly ApproverTarget[]): WireApprover[] {
  const wire: WireApprover[] = [];
  for (let index = 0; index < approvers.length; index++) {
    wire[wire.length] = wireApprover(approvers[index]!);
  }
  return wire;
}

function wireApprover(target: ApproverTarget): WireApprover {
  if (target.kind === "user") return { type: "user", user_id: target.userId };
  if (target.kind === "role") return { type: "role", role: target.role };
  return { type: "list", name: target.name };
}

/** One approver's identity as the API stores it: each once, user IDs in lowercase. */
function wireApproverKey(approver: WireApprover): string {
  if (approver.type === "user") {
    return `user:${apply(stringToLowerCase, approver.user_id, []) as string}`;
  }
  return approver.type === "role" ? `role:${approver.role}` : `list:${approver.name}`;
}

function approversKey(approvers: readonly WireApprover[] | undefined): string | null {
  if (!isArray(approvers)) return null;
  return apply(arrayJoin, apply(arrayMap, approvers, [wireApproverKey]), ["|"]) as string;
}

function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function isRetryableFailure(error: unknown): boolean {
  return isTransportFailure(error) || error instanceof TransientApprovalFailure;
}

function isTransportFailure(error: unknown): boolean {
  return error instanceof TypeError ||
    (error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError"));
}

function toDecision(request: InputRequestResource): ToolApprovalDecision {
  const approvalId = request.input_request_id;
  if (request.status === "expired") return { approved: false, outcome: "expired", approvalId };
  if (request.status === "cancelled") return { approved: false, outcome: "withdrawn", approvalId };
  const values = request.response?.values ?? {};
  const actor = request.response?.actor;
  // A response without an authenticated actor names no checker rather than an empty one.
  const checker = actor?.id ? { type: actor.type, id: actor.id } : undefined;
  const comment = typeof values.comment === "string" && values.comment.trim()
    ? values.comment.trim()
    : undefined;
  const decided = values.decision === "approve" ? "approved" : "denied";
  return {
    approved: decided === "approved",
    outcome: decided,
    approvalId,
    ...(checker ? { checker } : {}),
    ...(comment ? { comment } : {}),
  };
}

/**
 * Whether a stored request was asked under these rules. The platform may have tightened them when it opened the
 * request (an account rule can raise the quorum), so a larger quorum or a shorter step-up still matches.
 */
function sameRules(stored: ResponderRules | null | undefined, wanted: ResponderRules): boolean {
  return (stored?.exclude_run_starters ?? false) === (wanted.exclude_run_starters ?? false) &&
    sameDeciders(stored, wanted) &&
    ((wanted.step_up_seconds ?? null) === null ||
      (stored?.step_up_seconds ?? Infinity) <= wanted.step_up_seconds!) &&
    (stored?.quorum ?? 1) >= (wanted.quorum ?? 1) &&
    escalationKey(stored?.escalation) === escalationKey(wanted.escalation);
}

/** An escalation's identity: when it comes and whom it asks, in order; null when there is none. */
function escalationKey(escalation: ResponderRules["escalation"] | null | undefined): string | null {
  if (escalation === null || escalation === undefined) return null;
  return `${privateJsonStringify(escalation.after_seconds)}:${approversKey(escalation.approvers)}`;
}

/**
 * Whether a stored request is decided by the same people: the same approvers named in code, in
 * order, or (when the tool named none) the same required capability. The API stores its default
 * capability beside named approvers, where it decides nothing.
 */
function sameDeciders(stored: ResponderRules | null | undefined, wanted: ResponderRules): boolean {
  if (approversKey(stored?.approvers) !== approversKey(wanted.approvers)) return false;
  if (wanted.approvers !== undefined) return true;
  return (stored?.required_capability ?? null) === (wanted.required_capability ?? null);
}

/** JSON with object keys sorted, so arguments compare equal whatever order storage returns them in. */
function canonicalJson(value: unknown): string {
  if (isArray(value)) {
    return `[${
      apply(arrayJoin, apply(arrayMap, value, [(item: unknown) => canonicalJson(item)]), [","])
    }]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = apply(arraySort, objectKeys(record), []) as string[];
    const entries = apply(arrayMap, keys, [
      (key: string) => `${privateJsonStringify(key)}:${canonicalJson(record[key])}`,
    ]);
    return `{${apply(arrayJoin, entries, [","])}}`;
  }
  return privateJsonStringify(value) ?? "undefined";
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = nativeSetTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      nativeClearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}
