/**
 * Worker side of the middleware of a project's agents.
 *
 * All middleware of an agent runs here as one chain, in its order. Where the
 * last one calls `next()`, the server goes on with the turn and sends the
 * response back.
 *
 * @module agent/hosted/worker-agent-middleware-work
 */

import { isDeepStrictEqual } from "node:util";
import { INVALID_ARGUMENT, isVeryfrontError, NOT_SUPPORTED } from "#veryfront/errors";
import { limitDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import { MiddlewareChain } from "#veryfront/agent/middleware/chain.ts";
import {
  hasTurnValidator,
  isTurnValidatingMiddleware,
  markStatefulTurn,
} from "#veryfront/agent/middleware/turn-validation.ts";
import {
  attachOutputSchemaParser,
  getOutputSchemaParser,
  type ResolvedAgentOutputSchema,
  setOutputSchemaCacheKey,
} from "#veryfront/agent/output-schema.ts";
import { markSyntheticMessage } from "#veryfront/agent/runtime/input-utils.ts";
import type {
  AgentContext,
  AgentMiddleware,
  AgentResponse,
  Message,
} from "#veryfront/agent/types.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { serializeError } from "#veryfront/security/sandbox/worker-error-serialization.ts";
import { callAgentHostService } from "./worker-agent-host-service.ts";
import { NotJsonError, toJson } from "./worker-agent-json.ts";
import {
  AGENT_MIDDLEWARE_NEXT_SERVICE,
  AGENT_MIDDLEWARE_PARSE_SERVICE,
  type WorkerMiddlewareAnswer,
  type WorkerMiddlewareHostCall,
  type WorkerMiddlewareNext,
  type WorkerMiddlewareResponse,
  type WorkerMiddlewareTurn,
} from "./worker-agent-work-protocol.ts";

// Captured before project code runs, which shares these globals.
const { defineProperty, entries, getOwnPropertyDescriptors, hasOwn, is } = Object;
const { ownKeys } = Reflect;
const { isArray } = Array;
const { parse, stringify } = JSON;

/** Which schema a response was checked with. A cached one can come from an earlier turn. */
const parserKeys = new WeakMap<object, string>();

const VALIDATING_MIDDLEWARE = "middleware (securityMiddleware with input rules)";

/** Whether the agent has middleware to run. What cannot run is added to `unsupported`. */
export function describeMiddleware(middleware: unknown, unsupported: string[]): boolean {
  if (middleware === undefined || middleware === null) return false;
  if (!isArray(middleware) || middleware.some((entry) => typeof entry !== "function")) {
    unsupported.push("middleware");
    return false;
  }
  if (middleware.some(isTurnValidatingMiddleware)) unsupported.push(VALIDATING_MIDDLEWARE);
  return middleware.length > 0;
}

function toPlainJson(value: unknown, what: string): JsonValue {
  try {
    return toJson(value);
  } catch (error) {
    if (!(error instanceof NotJsonError)) throw error;
    throw NOT_SUPPORTED.create({
      detail: `Agent middleware gave ${what} that has no JSON form. In a project worker it must`,
    });
  }
}

/** An error as the server throws it again: with its name and, if it is one of the framework's, its code. */
function describeFailure(error: unknown): unknown {
  const { problem, ...plain } = serializeError(error);
  return isVeryfrontError(error) ? { ...plain, problem } : plain;
}

/** One turn in the worker, with what the middleware may change in it. */
class WorkerTurn {
  readonly context: AgentContext;
  readonly #turn: WorkerMiddlewareTurn;
  readonly #data: Record<string, unknown> | undefined;
  readonly #given: { input: string; data: DataSnapshot };
  /** Errors of the server, by the call that gave them. */
  readonly #serverErrors = new Map<unknown, WorkerMiddlewareHostCall>();
  #continued = false;

  constructor(turn: WorkerMiddlewareTurn, signal: AbortSignal) {
    this.#turn = turn;
    this.#data = createData(turn, signal);
    const input = turn.input as string | Message[];
    if (typeof input !== "string") {
      turn.synthetic.forEach((fields, index) => markSyntheticMessage(input[index]!, fields));
    }
    this.#given = { input: stringify(input), data: snapshotData(this.#data) };
    this.context = {
      agentId: turn.agentId,
      model: turn.model,
      input,
      data: this.#data,
      platform: turn.platform,
    };
    if (turn.stateful) markStatefulTurn(this.context);
    setOutputSchemaCacheKey(this.context, turn.outputSchemaKey);
  }

  /** Let the server go on with the turn. */
  async next(): Promise<AgentResponse> {
    // First, as middleware can catch a refusal and still answer.
    const changes = this.#readChanges();
    this.#continued = true;
    const answer = await this.#callServer(
      "next",
      AGENT_MIDDLEWARE_NEXT_SERVICE,
      changes,
    ) as WorkerMiddlewareResponse;
    const response = answer.response as AgentResponse;
    if (answer.aliased && hasOwn(response, "data")) response.object = response.data;
    return answer.checked ? this.#attachParser(response) : response;
  }

  /** What the server gets when the middleware is done. */
  async finish(result: Promise<AgentResponse>): Promise<WorkerMiddlewareAnswer> {
    try {
      const answer = this.#describeResponse(await result);
      // Later changes of the input do not reach a turn that already went on.
      const changes = this.#continued ? {} : this.#readChanges();
      return { outcome: "response", answer, continued: this.#continued, ...changes };
    } catch (error) {
      const call = this.#serverErrors.get(error);
      return call
        ? { outcome: "server-error", call }
        : { outcome: "error", error: describeFailure(error) };
    }
  }

  async #callServer(
    call: WorkerMiddlewareHostCall,
    service: string,
    input: unknown,
  ): Promise<unknown> {
    try {
      return await callAgentHostService(service, input);
    } catch (error) {
      this.#serverErrors.set(error, call);
      throw error;
    }
  }

  /** The input, if the middleware changed it. Other changes that cannot reach the run are refused. */
  #readChanges(): WorkerMiddlewareNext {
    if (hasTurnValidator(this.context)) {
      throw NOT_SUPPORTED.create({
        detail: `A project worker cannot run this ${VALIDATING_MIDDLEWARE}`,
      });
    }
    if (isDataChanged(this.#data, this.#given.data)) {
      throw NOT_SUPPORTED.create({
        detail: "Agent middleware changed context.data in place. In a project worker such a " +
          "change cannot reach the run. To pass a value to later middleware, replace context.data",
      });
    }
    const input = toPlainJson(this.context.input, "an input");
    return stringify(input) === this.#given.input
      ? {}
      : { input: input as WorkerMiddlewareNext["input"] };
  }

  #describeResponse(value: unknown): WorkerMiddlewareResponse {
    if (value === null || typeof value !== "object" || isArray(value)) {
      throw INVALID_ARGUMENT.create({ detail: "Agent middleware must return a response" });
    }
    const response = value as Record<string, unknown>;
    const aliased = hasOwn(response, "data") && hasOwn(response, "object") &&
      is(response.data, response.object);
    const { object: _alias, ...withoutAlias } = response;
    const parser = getOutputSchemaParser(response);
    return {
      response: toPlainJson(
        aliased ? withoutAlias : response,
        "a response",
      ) as Record<string, JsonValue>,
      aliased,
      checked: parser !== undefined && parserKeys.get(parser) === this.#turn.outputSchemaKey,
    };
  }

  /** Middleware of the framework that rewrites an answer checks it again. */
  #attachParser(response: AgentResponse): AgentResponse {
    const parseOutput = async (text: string): Promise<unknown> => {
      const answer = await this.#callServer("parse", AGENT_MIDDLEWARE_PARSE_SERVICE, { text });
      return (answer as { value?: unknown }).value;
    };
    const attached = attachOutputSchemaParser(
      response,
      { parseOutput } as ResolvedAgentOutputSchema,
    );
    parserKeys.set(getOutputSchemaParser(attached)!, this.#turn.outputSchemaKey);
    return attached;
  }
}

type DataSnapshot = { properties: Record<PropertyKey, PropertyDescriptor>; values: unknown };

/** The values that came as JSON. The others are the signal and the fields that refuse a read. */
function jsonValues(properties: Record<PropertyKey, PropertyDescriptor>): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [name, property] of entries(properties)) {
    if (property.enumerable && hasOwn(property, "value")) {
      defineProperty(values, name, { value: property.value, enumerable: true });
    }
  }
  return values;
}

function snapshotData(data: Record<string, unknown> | undefined): DataSnapshot {
  const properties = getOwnPropertyDescriptors(data ?? {});
  return { properties, values: parse(stringify(jsonValues(properties))) };
}

/** Whether the middleware set, removed or edited anything, including what JSON leaves out. */
function isDataChanged(
  data: Record<string, unknown> | undefined,
  given: DataSnapshot,
): boolean {
  const properties = getOwnPropertyDescriptors(data ?? {});
  const names = ownKeys(properties);
  return names.length !== ownKeys(given.properties).length ||
    names.some((name) => {
      const before = given.properties[name as string];
      const now = properties[name as string]!;
      return before === undefined || !is(now.value, before.value) || now.get !== before.get;
    }) ||
    !isDeepStrictEqual(jsonValues(properties), given.values);
}

/** The run's context as plain data. Reading a field that stays in the server gives an error. */
function createData(
  { context, withheld, serverFields }: WorkerMiddlewareTurn,
  signal: AbortSignal,
): Record<string, unknown> | undefined {
  if (!context) return undefined;
  const { skill, state, ...named } = context;
  const data: Record<string, unknown> = { ...state, ...named, ...skill };
  for (const name of ["signal", "abortSignal"]) {
    defineProperty(data, name, { value: signal, configurable: true, writable: true });
  }
  for (const name of [...withheld, ...serverFields]) {
    if (hasOwn(data, name)) continue;
    const refuse = (): never => {
      throw NOT_SUPPORTED.create({
        detail: `Agent middleware cannot use context.data.${
          limitDiagnosticText(name)
        } in a project worker`,
      });
    };
    defineProperty(data, name, {
      get: refuse,
      set: refuse,
      configurable: true,
      // A copy without a field of the caller would look complete, so copying is refused as well.
      enumerable: withheld.includes(name),
    });
  }
  return data;
}

/** Run the middleware of an agent around one turn. */
export async function runWorkerAgentMiddleware(
  middleware: AgentMiddleware[] | undefined,
  input: WorkerMiddlewareTurn,
  signal: AbortSignal,
): Promise<WorkerMiddlewareAnswer> {
  if (!middleware?.length) {
    throw INVALID_ARGUMENT.create({ detail: "The agent has no middleware" });
  }
  const turn = new WorkerTurn(input, signal);
  const chain = new MiddlewareChain(middleware);
  return await turn.finish(chain.execute(turn.context, () => turn.next()));
}
