/**
 * The project half and the host half of `context.asPerson` in the managed executor.
 *
 * Project code runs in the executor and holds no credential. A tool's request travels as a
 * notice on its own tool stream; the host reads the request over the authenticated project
 * channel, checks it, asks the Veryfront API with credentials only the host holds, and sends
 * back only the route's status and body. Mirrors the project approval handshake.
 *
 * @module
 */
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { defineSchema, getJsonValueSchema, type JsonValue } from "#veryfront/schemas/index.ts";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { slicePrivateArray } from "#veryfront/security/private-array.ts";
import {
  chainPrivatePromise,
  createPrivateDeferred,
  observePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import type { ExecutorBinding } from "#veryfront/agent/executor/protocol.ts";
import type {
  ExecutorChannel,
  ExecutorOperation,
  ExecutorOperationContext,
} from "#veryfront/agent/executor/channel.ts";
import type { ActsForPersonCapability } from "#veryfront/tool/acts-for-person.ts";
import {
  PERSON_ACTION_METHODS,
  PersonActionError,
  type PersonActionRequest,
  type PersonActionResponse,
  type PersonActions,
} from "#veryfront/tool/as-person.ts";
import type { ToolExecutionContext, ToolExecutionDataEvent } from "#veryfront/tool/types.ts";
import {
  EXECUTOR_TOOL_LIMITS,
  EXECUTOR_TOOL_MAX_PAYLOAD_BYTES,
  executorToolJson,
  getExecutorToolIdSchema,
  parseExecutorToolData,
} from "./executor-tool-schema.ts";

const personActionCalls = createPrivateWeakStore<object, true>();
/** The authenticated tool decoder marks only calls the host opened person actions for. */
export function markProjectPersonActionRequest(context: ToolExecutionContext): void {
  personActionCalls.set(context, true);
}
export function hasProjectPersonActionRequest(context: ToolExecutionContext): boolean {
  return personActionCalls.get(context) === true;
}

const REQUEST_EVENT = "veryfront.person-action.request.v1";
export const PROJECT_PERSON_ACTION_REQUEST = "project.person-action-request";
export const PROJECT_PERSON_ACTION_RESULT = "project.person-action-result";
/** Read once by a host that can act for the person; an executor without it opens nothing. */
export const PROJECT_PERSON_ACTION_DECLARATIONS = "project.person-action-declarations";
/** A refusal reason the tool sees is bounded and never carries a credential. */
export const PERSON_ACTION_MAX_REASON_LENGTH = 1024;
/** The route's answer must fit one channel frame with its envelope. */
export const PERSON_ACTION_MAX_RESULT_BYTES = EXECUTOR_TOOL_MAX_PAYLOAD_BYTES - 1024;
const randomUUID = crypto.randomUUID.bind(crypto);
const now = Date.now;
const { freeze, getOwnPropertyDescriptor, hasOwn } = Object;
const isArray = Array.isArray;
const takesBody = (method: string) => method === "POST" || method === "PATCH" || method === "PUT";

/**
 * A route path as the API route map dispatches on it: no empty, `.` or `..` segment. The path
 * pattern beside it requires the leading `/`, so the segments start after it.
 */
function canonicalPath(path: string): boolean {
  let start = 1;
  for (let index = 1; index <= path.length; index++) {
    if (index < path.length && path[index] !== "/") continue;
    const length = index - start;
    if (
      length === 0 ||
      (path[start] === "." && (length === 1 || (length === 2 && path[start + 1] === ".")))
    ) return false;
    start = index + 1;
  }
  return true;
}

const getActionSchema = defineSchema((v) =>
  v.object({
    capability: getExecutorToolIdSchema(),
    method: v.enum(PERSON_ACTION_METHODS),
    // No origin, query, fragment or whitespace, and no segment a router would normalize away.
    path: v.string().min(2).max(2048).regex(/^\/[^?#\s]*$/).refine(canonicalPath),
    query: v.string().max(2048).regex(/^(?:[^?#\s][^#\s]*)?$/).optional(),
    body: getJsonValueSchema().optional(),
  }).strict().refine(
    (action) => action.body === undefined || takesBody(action.method),
    "Only POST, PATCH and PUT take a body",
  )
);
/** The request the host sends on: the shape `POST /runs/{run_id}/delegated-actions` takes. */
export type PersonActionWireRequest = InferSchema<ReturnType<typeof getActionSchema>>;

const getRequestSchema = defineSchema((v) =>
  v.object({
    type: v.literal(REQUEST_EVENT),
    personActionRequestId: v.string().uuid(),
    toolName: getExecutorToolIdSchema(),
    toolCallId: getExecutorToolIdSchema(),
    action: getActionSchema(),
  }).strict()
);
const getRequestReferenceSchema = defineSchema((v) =>
  v.object({ personActionRequestId: v.string().uuid() }).strict()
);
const getRequestNoticeSchema = defineSchema((v) =>
  v.object({
    type: v.literal(REQUEST_EVENT),
    personActionRequestId: v.string().uuid(),
    toolName: getExecutorToolIdSchema(),
    toolCallId: getExecutorToolIdSchema(),
  }).strict()
);
const getOutcomeSchema = defineSchema((v) =>
  v.discriminatedUnion("ok", [
    v.object({
      ok: v.literal(true),
      status: v.number().int().min(100).max(599),
      body: getJsonValueSchema(),
    }).strict(),
    v.object({
      ok: v.literal(false),
      code: v.enum(["invalid", "not_declared", "refused", "unavailable"]),
      status: v.number().int().min(100).max(599).optional(),
      reason: v.string().max(PERSON_ACTION_MAX_REASON_LENGTH).optional(),
    }).strict(),
  ])
);
/** What the host answers a person action with. Never a credential or an API header. */
export type PersonActionOutcome = InferSchema<ReturnType<typeof getOutcomeSchema>>;

const getResultSchema = defineSchema((v) =>
  v.object({
    personActionRequestId: v.string().uuid(),
    outcome: getOutcomeSchema(),
  }).strict()
);
const getAcknowledgementSchema = defineSchema((v) => v.object({ ok: v.literal(true) }).strict());
const getDeclarationsSchema = defineSchema((v) =>
  v.object({
    tools: v.array(
      v.object({
        name: getExecutorToolIdSchema(),
        capabilities: v.array(getExecutorToolIdSchema()).min(1).max(64),
      }).strict(),
    ).max(EXECUTOR_TOOL_LIMITS.maxToolsPerSource),
  }).strict()
);
/** What each project tool declared in `actsForPerson`, as the executor reports it. */
export type ProjectPersonActionDeclarations = InferSchema<
  ReturnType<typeof getDeclarationsSchema>
>;

/** Check the declarations frame on either side of the channel. */
export function parseProjectPersonActionDeclarations(
  value: unknown,
): ProjectPersonActionDeclarations {
  return parseExecutorToolData(getDeclarationsSchema(), value);
}

/** Materialize protocol schemas before loading project modules. */
export function warmProjectPersonActionSchemas(): void {
  getActionSchema();
  getRequestSchema();
  getRequestReferenceSchema();
  getRequestNoticeSchema();
  getOutcomeSchema();
  getResultSchema();
  getAcknowledgementSchema();
  getDeclarationsSchema();
}

function invalid(message: string): never {
  throw new PersonActionError("PERSON_ACTION_INVALID", message);
}

/** Copy only the request's own data fields, refusing anything the API would refuse. */
function readAction(
  toolName: string,
  capabilities: ReadonlySet<string>,
  value: unknown,
  maxBodyBytes: number,
): PersonActionWireRequest {
  if (value === null || typeof value !== "object" || isArray(value)) {
    invalid("asPerson.request needs { capability, method, path }.");
  }
  const read = (key: keyof PersonActionRequest) => {
    const property = getOwnPropertyDescriptor(value, key);
    if (property && !hasOwn(property, "value")) {
      invalid(`asPerson.request "${key}" must be a data property.`);
    }
    return property?.value;
  };
  const capability = read("capability");
  if (typeof capability !== "string" || !capabilities.has(capability)) {
    throw new PersonActionError(
      "PERSON_ACTION_NOT_DECLARED",
      typeof capability === "string"
        ? `Tool "${toolName}" did not declare "${capability}" in actsForPerson.`
        : "asPerson.request needs a capability the tool declared in actsForPerson.",
    );
  }
  const body = read("body");
  let snapshot: JsonValue | undefined;
  if (body !== undefined) {
    try {
      snapshot = executorToolJson(body, maxBodyBytes);
    } catch {
      invalid("asPerson.request body must be JSON within the tool argument limit.");
    }
  }
  const query = read("query");
  const action = {
    capability,
    method: read("method"),
    path: read("path"),
    ...(query === undefined ? {} : { query }),
    ...(snapshot === undefined ? {} : { body: snapshot }),
  };
  if (!getActionSchema().safeParse(action).success) {
    invalid(
      "asPerson.request needs a method of GET, POST, PATCH, PUT or DELETE, a path that starts " +
        "with / and has no query or empty, . or .. segment, a query without its leading ?, and " +
        "a body only for POST, PATCH or PUT.",
    );
  }
  return action as PersonActionWireRequest;
}

/** Turn the host's answer into what the tool sees. */
function settleOutcome(outcome: PersonActionOutcome): PersonActionResponse {
  if (outcome.ok) return freeze({ status: outcome.status, body: outcome.body });
  if (outcome.code === "invalid") {
    invalid(outcome.reason ?? "Veryfront cannot send this request for the person.");
  }
  if (outcome.code === "not_declared") {
    throw new PersonActionError(
      "PERSON_ACTION_NOT_DECLARED",
      outcome.reason ?? "The tool did not declare this capability in actsForPerson.",
    );
  }
  if (outcome.code === "refused") {
    throw new PersonActionError(
      "PERSON_ACTION_REFUSED",
      outcome.reason ?? "Veryfront refused to act for the person.",
      outcome.status,
    );
  }
  throw new PersonActionError(
    "PERSON_ACTION_UNAVAILABLE",
    outcome.reason ?? "Acting for the person is unavailable.",
    outcome.status,
  );
}

/**
 * Project side. The tool asks through its active tool stream; only the authenticated host can
 * deliver an answer, and only for a request still pending on this call.
 */
export function createProjectPersonActionReceiver(scope: {
  binding: ExecutorBinding;
  signal: AbortSignal;
  assertActive(): void;
}, maxArgumentBytes = EXECUTOR_TOOL_LIMITS.maxArgumentBytes) {
  const binding = { ...scope.binding };
  const pending = createPrivateMap<string, {
    resolve(value: PersonActionOutcome): void;
    active(): void;
    request: unknown;
    answered: boolean;
  }>();
  const authorize = (context: ExecutorOperationContext) => {
    scope.assertActive();
    scope.signal.throwIfAborted();
    context.signal.throwIfAborted();
    if (
      context.deadline <= now() || context.binding.allocationId !== binding.allocationId ||
      context.binding.invocationId !== binding.invocationId ||
      context.binding.generation !== binding.generation
    ) {
      throw new TypeError("Project person action binding mismatch");
    }
  };
  const pendingFor = (id: string) => {
    const waiting = pending.get(id);
    if (!waiting) throw new TypeError("Project person action is no longer pending");
    waiting.active();
    return waiting;
  };
  const requestOperation: ExecutorOperation = {
    mode: "unary",
    handle(value, context) {
      authorize(context);
      const reference = parseExecutorToolData(getRequestReferenceSchema(), value);
      const waiting = pendingFor(reference.personActionRequestId);
      return parseExecutorToolData(getRequestSchema(), waiting.request);
    },
  };
  const resultOperation: ExecutorOperation = {
    mode: "unary",
    handle(value, context) {
      authorize(context);
      const result = parseExecutorToolData(getResultSchema(), value);
      const waiting = pendingFor(result.personActionRequestId);
      if (waiting.answered) throw new TypeError("Project person action is already answered");
      waiting.answered = true;
      waiting.resolve(result.outcome);
      return { ok: true };
    },
  };
  return {
    requestOperation,
    resultOperation,
    /** A client for one tool call, or undefined when the tool declared nothing. */
    forCall(
      toolName: string,
      context: ToolExecutionContext,
      declared: readonly ActsForPersonCapability[] | undefined,
    ): { client: PersonActions; close(): void } | undefined {
      if (!declared || declared.length === 0) return undefined;
      const capabilities = freeze(slicePrivateArray(declared));
      const allowed = createPrivateSet<string>(capabilities);
      let ended = false;
      const open = createPrivateSet<() => void>();
      const callSignal = context.abortSignal
        ? joinPrivateAbortSignals(context.abortSignal, scope.signal)
        : scope.signal;
      const live = () => {
        scope.assertActive();
        if (ended || callSignal.aborted) throw callEnded();
      };
      const request = async (input: PersonActionRequest): Promise<PersonActionResponse> => {
        live();
        const action = readAction(toolName, allowed, input, maxArgumentBytes);
        const publish = context.publishDataEvent;
        if (!context.toolCallId || !publish) throw callEnded();
        const event = parseExecutorToolData(getRequestSchema(), {
          type: REQUEST_EVENT,
          personActionRequestId: randomUUID(),
          toolName,
          toolCallId: context.toolCallId,
          action,
        });
        const requestId = event.personActionRequestId;
        const outcome = createPrivateDeferred<PersonActionOutcome>();
        // Observe rejection before publishing: cancellation may race the stream acknowledgement.
        void chainPrivatePromise(outcome.promise, () => {}, () => {});
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          open.delete(finish);
          pending.delete(requestId);
          callSignal.removeEventListener("abort", finish);
          outcome.reject(callEnded());
        };
        open.add(finish);
        pending.set(requestId, {
          resolve: outcome.resolve,
          active: () => {
            live();
            if (settled) throw callEnded();
          },
          request: event,
          answered: false,
        });
        callSignal.addEventListener("abort", finish, { once: true });
        try {
          // The notice stays small; the host reads the request itself through the nonce.
          await publish({
            type: event.type,
            personActionRequestId: event.personActionRequestId,
            toolName: event.toolName,
            toolCallId: event.toolCallId,
          });
          return settleOutcome(await observePrivatePromise(outcome.promise));
        } finally {
          finish();
        }
      };
      const client: PersonActions = freeze({ capabilities, request });
      return {
        client,
        close() {
          ended = true;
          // Each finish removes itself, so this ends when every request has ended.
          while (open.size > 0) open.values().next().value!();
        },
      };
    },
  };
}

/** Host side: what runs a checked request against the Veryfront API. Never throws a credential. */
export type HostedPersonAction = (
  input: { toolName: string; toolCallId: string; action: PersonActionWireRequest },
  signal: AbortSignal,
) => Promise<PersonActionOutcome>;

/**
 * Host side. Consume the private request locally; neither it nor the answer reaches model or UI
 * progress. Refuses a capability the tool did not declare before anything reaches the API.
 */
function callEnded(): PersonActionError {
  return new PersonActionError(
    "PERSON_ACTION_UNAVAILABLE",
    "The tool call has ended, so it can no longer act for the person.",
  );
}

/** Check the request against the host's record, then act at most once per change. */
function actOnce(action: PersonActionWireRequest, input: {
  toolName: string;
  toolCallId: string;
  declared: ReadonlySet<string> | undefined;
  act: HostedPersonAction;
  sentChanges: Set<string>;
  signal: AbortSignal;
}): Promise<PersonActionOutcome> {
  const { capability, method, path } = action;
  if (!input.declared?.has(capability)) {
    return Promise.resolve({
      ok: false,
      code: "not_declared",
      reason: `Tool "${input.toolName}" did not declare "${capability}" in actsForPerson.`,
    });
  }
  if (method !== "GET") {
    const change = `${method} ${path}`;
    if (input.sentChanges.has(change)) {
      return Promise.resolve({
        ok: false,
        code: "invalid",
        reason: `This tool call already sent ${change}. A tool call can send each change once.`,
      });
    }
    input.sentChanges.add(change);
  }
  return input.act(
    { toolName: input.toolName, toolCallId: input.toolCallId, action },
    input.signal,
  );
}

/** The outcome as the channel carries it, or a fixed reason when it does not fit. */
function boundedOutcome(outcome: PersonActionOutcome): PersonActionOutcome {
  try {
    return parseExecutorToolData(
      getOutcomeSchema(),
      executorToolJson(outcome, PERSON_ACTION_MAX_RESULT_BYTES),
    );
  } catch {
    return {
      ok: false,
      code: "unavailable",
      reason: "The Veryfront API answer is too large for the tool.",
    };
  }
}

export async function handleProjectPersonAction(event: ToolExecutionDataEvent, input: {
  channel: Pick<ExecutorChannel, "request">;
  toolName: string;
  toolCallId: string | undefined;
  /** The capabilities the tool declared, as the host recorded them before the call. */
  declared: ReadonlySet<string> | undefined;
  /** Absent unless the host opened person actions for this tool. */
  act?: HostedPersonAction;
  /**
   * The changes this tool call already sent. The API derives one idempotency key per tool call,
   * method and path, so a second change to the same path in one call is refused here.
   */
  sentChanges: Set<string>;
  signal: AbortSignal;
}): Promise<boolean> {
  if (event.type !== REQUEST_EVENT) return false;
  const notice = parseExecutorToolData(getRequestNoticeSchema(), event);
  if (
    notice.toolName !== input.toolName || notice.toolCallId !== input.toolCallId || !input.act
  ) {
    throw new TypeError("Project person action channel is unavailable");
  }
  input.signal.throwIfAborted();
  const request = parseExecutorToolData(
    getRequestSchema(),
    await input.channel.request(PROJECT_PERSON_ACTION_REQUEST, {
      personActionRequestId: notice.personActionRequestId,
    }, { signal: input.signal }),
  );
  if (
    request.personActionRequestId !== notice.personActionRequestId ||
    request.toolName !== input.toolName || request.toolCallId !== input.toolCallId
  ) throw new TypeError("Project person action request changed");
  input.signal.throwIfAborted();
  const outcome = boundedOutcome(
    await actOnce(request.action, {
      ...input,
      toolCallId: request.toolCallId,
      act: input.act,
    }),
  );
  input.signal.throwIfAborted();
  const acknowledgement = await input.channel.request(PROJECT_PERSON_ACTION_RESULT, {
    personActionRequestId: request.personActionRequestId,
    outcome,
  }, { signal: input.signal });
  parseExecutorToolData(getAcknowledgementSchema(), acknowledgement);
  return true;
}
