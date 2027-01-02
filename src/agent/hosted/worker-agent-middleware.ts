/**
 * Server side of the middleware of agents whose code runs in the project worker.
 *
 * One function stands in for all middleware of an agent. The worker runs the
 * middleware and asks the server to go on with the turn where the middleware
 * calls `next()`. The model, the tools and the memory stay in the server.
 *
 * @module agent/hosted/worker-agent-middleware
 */

import { AGENT_ERROR, INVALID_ARGUMENT, isVeryfrontError, TIMEOUT_ERROR } from "#veryfront/errors";
import { limitDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import {
  getTurnControl,
  isStatefulTurn,
  type TurnControl,
  TurnStoppedError,
} from "#veryfront/agent/middleware/turn-validation.ts";
import {
  attachOutputSchemaParser,
  getOutputSchemaParser,
  outputSchemaCacheKey,
} from "#veryfront/agent/output-schema.ts";
import {
  hasUnchangedSyntheticMessageId,
  hasUnchangedSyntheticMessageTimestamp,
} from "#veryfront/agent/runtime/input-utils.ts";
import { getAgentResponseSchema, getMessageSchema } from "#veryfront/agent/schemas/index.ts";
import type {
  AgentContext,
  AgentMiddleware,
  AgentResponse,
  Message,
} from "#veryfront/agent/types.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { deserializeWorkerError } from "#veryfront/security/sandbox/worker-error-boundary.ts";
import type { HostWaitClock } from "#veryfront/security/sandbox/host-wait-guard.ts";
import {
  MAX_PROJECT_WORK_JSON_BYTES,
  type WorkerHostServices,
} from "#veryfront/security/sandbox/worker-types.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { agentLogger } from "#veryfront/utils";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { definedSignals, readSignal } from "#veryfront/utils/legacy-signal.ts";
import { createAgentHostService } from "./worker-agent-host-service.ts";
import { createRunApiServices, type HookOptions, isServerField } from "./worker-agent-hooks.ts";
import {
  AGENT_MIDDLEWARE_NEXT_SERVICE,
  AGENT_MIDDLEWARE_PARSE_SERVICE,
  getWorkerMiddlewareAnswerSchema,
  getWorkerMiddlewareNextSchema,
  getWorkerMiddlewareParseSchema,
  type WorkerMiddlewareHostCall,
  type WorkerMiddlewareNext,
  type WorkerMiddlewareResponse,
  type WorkerMiddlewareTurn,
} from "./worker-agent-work-protocol.ts";

/** The time all middleware of one turn has for itself, without the time `next()` takes. */
export const AGENT_MIDDLEWARE_TIMEOUT_MS = 60_000;
/** How long a turn that lost its middleware waits for its model call and tools to stop. */
const STOP_TIMEOUT_MS = 10_000;
/** Most names of fields that one turn sends without their values, and the longest one. */
const MAX_WITHHELD_FIELDS = 1024;
const MAX_FIELD_NAME_LENGTH = 1024;
const encoder = new TextEncoder();

/** Stands in for the unchanged parts of a response where only the other parts are checked. */
const UNCHANGED_RESPONSE = { text: "", messages: [], toolCalls: [], status: "completed" };

function invalid(what: string): Error {
  return INVALID_ARGUMENT.create({ detail: `Agent middleware gave ${what}` });
}

/** The JSON form of what goes to the worker. Too much of it fails the turn, not the worker. */
function assertSendable<T>(value: T): T {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    throw INVALID_ARGUMENT.create({
      detail: "This turn has a value without a JSON form, so its middleware cannot run",
    });
  }
  if (encoder.encode(text).byteLength > MAX_PROJECT_WORK_JSON_BYTES) {
    throw INVALID_ARGUMENT.create({
      detail: "The messages of this turn are too large for middleware in a project worker",
    });
  }
  return value;
}

/**
 * Bounds what the server has to check. One call covers all that middleware changed in one answer,
 * so that many values within the limits cannot keep the server busy together.
 */
function assertBounded(value: unknown[], what: string): void {
  const limit = MAX_PROJECT_WORK_JSON_BYTES;
  if (!snapshotBoundedJsonValue(value, limit, limit).success) {
    throw invalid(`${what} over the size limit`);
  }
}

/**
 * The messages middleware returned, and which of them it changed. A message it left as it was
 * stays the server's own object, with what the server knows about it. Any other one counts as a
 * message of the project.
 */
function matchMessages(
  originals: readonly Message[],
  returned: readonly unknown[],
): { messages: Message[]; changed: unknown[] } {
  const unchanged = new Map<string, Message[]>();
  for (const message of originals) {
    const text = JSON.stringify(message);
    const same = unchanged.get(text);
    if (same) same.push(message);
    else unchanged.set(text, [message]);
  }
  const changed: unknown[] = [];
  const messages = returned.map((message) => {
    const original = unchanged.get(JSON.stringify(message))?.shift();
    if (!original) changed.push(message);
    return original ?? message as Message;
  });
  return { messages, changed };
}

/** Check messages that {@link assertBounded} let through. */
function assertMessages(messages: readonly unknown[]): void {
  for (const message of messages) {
    // As elsewhere, the runtime gives a message without an id one.
    const checked = typeof message === "object" && !Array.isArray(message)
      ? { id: "new", ...message }
      : message;
    if (!getMessageSchema().safeParse(checked).success) throw invalid("an invalid message");
  }
}

function describeResponse(response: AgentResponse): WorkerMiddlewareResponse {
  const { object, ...withoutAlias } = response;
  const aliased = Object.hasOwn(response, "data") && Object.hasOwn(response, "object") &&
    Object.is(response.data, object);
  return assertSendable({
    response: aliased ? withoutAlias : response,
    aliased,
    checked: getOutputSchemaParser(response) !== undefined,
  });
}

/** The response middleware returned, with the server's own values where it changed nothing. */
function restoreResponse(
  original: AgentResponse | undefined,
  { response: returned, aliased, checked }: WorkerMiddlewareResponse,
  outputSchema: TurnControl["outputSchema"],
): AgentResponse {
  const own: Record<string, unknown> = { ...original };
  const restored: Partial<AgentResponse> & Record<string, unknown> = {};
  const changed: Record<string, unknown> = {};
  let changedMessages: unknown[] = [];
  for (const [key, value] of Object.entries(returned)) {
    if (key === "__proto__") throw invalid("an invalid response");
    if (Object.hasOwn(own, key) && JSON.stringify(own[key]) === JSON.stringify(value)) {
      restored[key] = own[key];
    } else if (key === "messages" && Array.isArray(value)) {
      const matched = matchMessages(original?.messages ?? [], value);
      restored[key] = matched.messages;
      changedMessages = matched.changed;
    } else {
      changed[key] = restored[key] = value;
    }
  }
  assertBounded([changed, changedMessages], "a response");
  assertMessages(changedMessages);
  const required = Object.entries(UNCHANGED_RESPONSE)
    .filter(([key]) => Object.hasOwn(restored, key));
  const checkable = { ...Object.fromEntries(required), ...changed };
  if (!getAgentResponseSchema().safeParse(checkable).success) throw invalid("an invalid response");
  if (aliased && Object.hasOwn(restored, "data")) restored.object = restored.data;
  return attachOutputSchemaParser(
    restored as AgentResponse,
    checked ? outputSchema : undefined,
  );
}

/** Aborts once the middleware itself has run for `limitMs`. */
class OwnTime {
  readonly #abort = new AbortController();
  readonly #limitMs: number;
  #leftMs: number;
  #startedAt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(limitMs: number) {
    this.#limitMs = limitMs;
    this.#leftMs = limitMs;
    this.start();
  }

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  get usedMs(): number {
    const running = this.#timer === undefined ? 0 : performance.now() - this.#startedAt;
    return this.#limitMs - this.#leftMs + running;
  }

  start(): void {
    this.#startedAt = performance.now();
    this.#timer = runOutsideRequests(() =>
      setTimeout(() => this.#abort.abort(), Math.max(0, this.#leftMs))
    );
  }

  stop(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#leftMs -= performance.now() - this.#startedAt;
  }
}

async function settleWithin(work: Promise<unknown>, limitMs: number): Promise<void> {
  const limit = Promise.withResolvers<void>();
  const timer = runOutsideRequests(() => setTimeout(limit.resolve, limitMs));
  const settled = work.then(() => {}, () => {});
  await Promise.race([settled, limit.promise]);
  clearTimeout(timer);
}

/** One turn in the server, while its middleware runs in the worker. */
class MiddlewareTurn implements HostWaitClock {
  readonly #context: AgentContext;
  readonly #next: () => Promise<AgentResponse>;
  readonly #ownTime: OwnTime;
  readonly #control: TurnControl | undefined;
  readonly #failures = new Map<WorkerMiddlewareHostCall, unknown>();
  #running: Promise<AgentResponse> | undefined;
  #response: AgentResponse | undefined;
  /** Whether `next()` still runs the model and the tools. */
  #pending = false;
  #ended = false;

  constructor(context: AgentContext, next: () => Promise<AgentResponse>, ownTime: OwnTime) {
    this.#context = context;
    this.#next = next;
    this.#ownTime = ownTime;
    this.#control = getTurnControl(context);
  }

  describe(toContext: HookOptions["toContext"]): WorkerMiddlewareTurn {
    const { agentId, model, input, data, platform } = this.#context;
    const context = data && toContext(data as ToolExecutionContext);
    const { skill, state, ...named } = context ?? {};
    const sent: Record<string, unknown> = { ...named, ...skill, ...state };
    const messages = typeof input === "string" ? [] : input;
    const withheld = Object.entries(data ?? {})
      .filter(([name, value]) =>
        value !== undefined && sent[name] === undefined && name.length > 0 &&
        name !== "signal" && name !== "abortSignal" && name !== "__proto__" &&
        // The runtime's private fields, which no middleware knows.
        !(name.startsWith("__") && isServerField(name))
      )
      .map(([name]) => name);
    if (
      withheld.length > MAX_WITHHELD_FIELDS ||
      withheld.some((name) => name.length > MAX_FIELD_NAME_LENGTH)
    ) {
      throw INVALID_ARGUMENT.create({
        detail: "The context of this turn has too many fields, or one with too long a name, " +
          "for middleware in a project worker",
      });
    }
    return assertSendable({
      agentId,
      model,
      platform: String(platform),
      input,
      synthetic: messages.map((message) => ({
        id: hasUnchangedSyntheticMessageId(message, message.id),
        timestamp: hasUnchangedSyntheticMessageTimestamp(message, message.timestamp),
      })),
      stateful: isStatefulTurn(this.#context),
      outputSchemaKey: outputSchemaCacheKey(this.#context),
      context,
      withheld: withheld.filter((name) => !isServerField(name)),
      serverFields: withheld.filter(isServerField),
    });
  }

  createServices(): WorkerHostServices {
    return {
      ...createRunApiServices(this.#context.data),
      [AGENT_MIDDLEWARE_NEXT_SERVICE]: createAgentHostService(
        (input) => this.#record("next", () => this.#goOn(input)),
      ),
      [AGENT_MIDDLEWARE_PARSE_SERVICE]: createAgentHostService(
        (input) => this.#record("parse", () => this.#parse(input)),
      ),
    };
  }

  /** Whether the middleware has nothing to do until the server answers its `next()`. */
  get waits(): boolean {
    return this.#pending && !this.#ended;
  }

  /** The time the middleware had for itself so far. */
  get workedMs(): number {
    return this.#ownTime.usedMs;
  }

  async finish(output: unknown): Promise<AgentResponse> {
    this.#ended = true;
    const parsed = getWorkerMiddlewareAnswerSchema().safeParse(output);
    await this.#stop(parsed.success && parsed.data.outcome === "response");
    if (!parsed.success) throw invalid("an invalid answer");
    const answer = parsed.data;
    if (answer.outcome === "error") throw deserializeWorkerError(answer.error);
    if (answer.outcome === "server-error") {
      if (!this.#failures.has(answer.call)) throw invalid("an invalid answer");
      throw this.#failures.get(answer.call);
    }
    if (!this.#running) {
      // The middleware caught that the server did not take its input. Without that input,
      // the turn would go on with the one the middleware changed.
      if (this.#failures.has("next")) throw this.#failures.get("next");
      if (answer.continued) throw invalid("an input that did not reach the server");
      this.#applyInput(answer);
    }
    return restoreResponse(this.#response, answer.answer, this.#control?.outputSchema);
  }

  /** The worker gave no answer. Stops what the turn still does, and returns the error to report. */
  async abandon(error: unknown, cancelled: AbortSignal | undefined): Promise<unknown> {
    const wasCancelled = cancelled?.aborted;
    this.#ended = true;
    await this.#stop(false);
    // The runtime knows a cancel by its reason.
    if (wasCancelled) return cancelled.reason;
    const agent = `agent "${limitDiagnosticText(this.#context.agentId)}"`;
    const tookTooLong = this.#ownTime.signal.aborted;
    if (!this.#running) {
      return tookTooLong
        ? TIMEOUT_ERROR.create({
          detail: `The middleware of ${agent} ran for too long in the project worker`,
        })
        : error;
    }
    const slug = isVeryfrontError(error) ? error.slug : "error";
    // The pool wrote this text itself.
    const why = slug === "project-worker-restarted" && error instanceof Error
      ? ` (${error.message})`
      : "";
    agentLogger.warn("The worker that ran the middleware of an agent gave no answer", {
      agentId: this.#context.agentId,
      reason: tookTooLong ? "timeout" : slug,
    });
    // Not an error that asks for another try: tools of the turn may have run.
    return AGENT_ERROR.create({
      detail: `The project worker stopped while it ran the middleware of ${agent}${why}` +
        `${tookTooLong ? ", which took too long" : ""}. ` +
        "The turn may already have had an effect, so it was not repeated",
    });
  }

  /** Stops the model and the tools if nothing waits for them any more. */
  async #stop(turnGoesOn: boolean): Promise<void> {
    const control = this.#control;
    if (!this.#pending || !this.#running || !control) return;
    if (turnGoesOn) {
      // The turn still needs its input in the memory, which can wait for an earlier turn.
      // The runtime reports a failure of it.
      await awaitAbortable(control.storeInput(), control.signal).catch(() => {});
    }
    control.controller.abort(new TurnStoppedError("The middleware of the agent ended"));
    await settleWithin(this.#running, STOP_TIMEOUT_MS);
  }

  async #record<T>(call: WorkerMiddlewareHostCall, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      this.#failures.set(call, error);
      throw error;
    }
  }

  async #goOn(input: unknown): Promise<WorkerMiddlewareResponse> {
    if (this.#running || this.#ended) {
      throw INVALID_ARGUMENT.create({ detail: "Agent middleware can call next() once" });
    }
    const changes = getWorkerMiddlewareNextSchema().safeParse(input);
    if (!changes.success) throw invalid("an invalid input");
    this.#applyInput(changes.data);
    this.#ownTime.stop();
    this.#pending = true;
    try {
      this.#running = this.#next();
      this.#response = await this.#running;
      return describeResponse(this.#response);
    } finally {
      this.#pending = false;
      if (!this.#ended) this.#ownTime.start();
    }
  }

  async #parse(input: unknown): Promise<{ value: unknown }> {
    const parsed = getWorkerMiddlewareParseSchema().safeParse(input);
    const outputSchema = this.#control?.outputSchema;
    if (!parsed.success || !outputSchema) throw invalid("an invalid answer");
    return { value: await outputSchema.parseOutput(parsed.data.text) };
  }

  /** The runtime checks a changed input again before it stores or sends it. */
  #applyInput({ input }: WorkerMiddlewareNext): void {
    if (input === undefined) return;
    if (typeof input === "string") {
      this.#context.input = input;
      return;
    }
    const given = this.#context.input;
    const { messages, changed } = matchMessages(typeof given === "string" ? [] : given, input);
    assertBounded(changed, "messages");
    assertMessages(changed);
    this.#context.input = messages;
  }
}

/** The middleware of an agent, as one function that runs all of it in the project worker. */
export function createWorkerAgentMiddleware(
  { exportName, run, toContext }: HookOptions,
  timeoutMs = AGENT_MIDDLEWARE_TIMEOUT_MS,
): AgentMiddleware {
  return async (context, next) => {
    const control = getTurnControl(context);
    const cancelled = control ? control.signal : readSignal(context.data);
    const ownTime = new OwnTime(timeoutMs);
    const turn = new MiddlewareTurn(context, next, ownTime);
    try {
      let output: unknown;
      try {
        output = await run({
          op: "run-middleware",
          exportName,
          turn: turn.describe(toContext),
        }, {
          signal: AbortSignal.any([...definedSignals(cancelled), ownTime.signal]),
          hostServices: turn.createServices(),
          hostWait: turn,
        });
      } catch (error) {
        throw await turn.abandon(error, cancelled);
      }
      return await turn.finish(output);
    } finally {
      ownTime.stop();
    }
  };
}
