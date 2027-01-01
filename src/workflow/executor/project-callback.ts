/**
 * The one place that calls functions a project defines.
 *
 * A workflow definition holds functions, schemas, tools and agents that belong to the project.
 * Everything that runs a workflow calls them through this module, so a definition can hold a
 * reference to a function that runs in another process without its callers knowing.
 *
 * An ordinary function is called directly: same receiver, same arguments, same returned value or
 * thrown error, and no extra asynchronous step. A remote function always answers later, so a caller
 * that needs a value at once receives a {@link PendingProjectCall} and awaits it.
 *
 * @module
 */
import { runProjectAgentCode } from "#veryfront/agent/runtime/project-console.ts";
import { isVeryfrontError, ORCHESTRATION_ERROR } from "#veryfront/errors";
import type { JsonSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import { declareRemoteSchema } from "#veryfront/schemas/schema-identity.ts";

// Captured before any project module runs, because project code can replace these in a shared realm.
const reflectApply = Reflect.apply;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;

type AnyFunction = (...args: never[]) => unknown;

/** What project code answered: the value it returned or the error it threw. */
export type ProjectFunctionReply =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown };

export interface ProjectCallOptions {
  /** Aborted when the caller no longer needs the answer. */
  signal?: AbortSignal;
  /** Tool attribution for a workflow tool step. */
  toolName?: string;
}

/**
 * Run a project function somewhere else.
 *
 * Resolve only with what the project code answered, including an error it threw. Reject when there
 * is no answer, for example because the process stopped; the caller then sees an interrupted call
 * and never mistakes it for an answer. Stop the work and settle once `signal` aborts: callers wait
 * for that, as they do for an ordinary asynchronous function.
 * Calls outside an execution, such as the check of a run's input or of an approval answer, have no
 * signal. Limit the time of every call, because nothing else ends those.
 *
 * `args` are the caller's own objects. Apply what the function wrote to a context argument to it
 * before resolving.
 */
export type InvokeProjectFunction = (
  args: readonly unknown[],
  options: ProjectCallOptions,
) => Promise<ProjectFunctionReply>;

const remoteFunctions = new WeakMap<AnyFunction, InvokeProjectFunction>();
const interruptions = new WeakSet<object>();
const interruptedResults = new WeakMap<object, Error>();

/** The answer of a remote function that a caller expected at once. */
export class PendingProjectCall<T> {
  constructor(readonly answer: Promise<T>) {}
}

function remoteInvoker(fn: unknown): InvokeProjectFunction | undefined {
  return typeof fn === "function"
    ? reflectApply(weakMapGet, remoteFunctions, [fn]) as InvokeProjectFunction | undefined
    : undefined;
}

function interruptedCall(detail: string, cause: unknown): Error {
  const error = ORCHESTRATION_ERROR.create({ detail, status: 503, cause });
  reflectApply(weakSetAdd, interruptions, [error]);
  return error;
}

/**
 * Whether `error` reports a project call that ended without an answer. The function may or may not
 * have run, so such a call is never repeated automatically and never counts as an answer.
 *
 * A call the caller aborted, such as a step that reached its timeout, is not interrupted. It ends
 * with the abort reason and follows the same retry rules as an ordinary function.
 */
export function isInterruptedProjectCall(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    reflectApply(weakSetHas, interruptions, [error]) as boolean;
}

type FailedResult = { readonly success: boolean };

/** Remember that a failed result reports an interrupted call. Only its message is part of it. */
export function markInterruptedResult(result: FailedResult, interruption: Error): void {
  reflectApply(weakMapSet, interruptedResults, [result, interruption]);
}

/** The interruption that made `result` fail, so an enclosing node does not repeat it. */
export function interruptionOfResult(result: FailedResult): Error | undefined {
  return reflectApply(weakMapGet, interruptedResults, [result]) as Error | undefined;
}

/** Report an interrupted call with the message of the node or run that made it. */
export function describeInterruptedProjectCall<E extends Error>(
  interruption: E,
  detail: string,
): E {
  return interruptedCall(detail, interruption) as E;
}

async function awaitReply(
  invoke: InvokeProjectFunction,
  args: readonly unknown[],
  options: ProjectCallOptions,
): Promise<unknown> {
  const { signal } = options;
  signal?.throwIfAborted();
  let reply: ProjectFunctionReply;
  try {
    reply = await invoke(args, options);
  } catch (cause) {
    signal?.throwIfAborted();
    // An error of the framework says why, such as a value that is too large to send.
    const reason = isVeryfrontError(cause) ? `Project code gave no answer: ${cause.message}` : "";
    throw interruptedCall(reason || "Project code stopped before it answered", cause);
  }
  // An error that arrives after the abort still says what happened, as it does for a local call.
  if (!reply.ok) throw reply.error;
  signal?.throwIfAborted();
  return reply.value;
}

/**
 * Create a function for a workflow definition that runs somewhere else.
 *
 * Only this module can call it. A direct call throws, because it could not return the answer.
 */
export function createRemoteProjectFunction<F extends AnyFunction>(
  invoke: InvokeProjectFunction,
): F {
  const remote: AnyFunction = () => {
    throw new TypeError("This project function runs in another process and cannot be called here");
  };
  reflectApply(weakMapSet, remoteFunctions, [remote, invoke]);
  return remote as F;
}

/** The JSON Schema documents of a schema whose validation runs somewhere else. */
export interface RemoteProjectSchemaOptions {
  /** What the schema returns. Absent when it has no JSON Schema form. */
  document?: JsonSchema;
  /** What the schema accepts. Absent when it has no JSON Schema form. */
  inputDocument?: JsonSchema;
  /** Whether the schema accepts an absent value. */
  optional: boolean;
  safeParse: InvokeProjectFunction;
}

/** Create a schema for a workflow definition whose validation runs somewhere else. */
export function createRemoteProjectSchema(options: RemoteProjectSchemaOptions): Schema<unknown> {
  const { document, inputDocument, optional, safeParse } = options;
  return declareRemoteSchema({ document, inputDocument, optional }, {
    safeParse: createRemoteProjectFunction(safeParse),
    parse: createRemoteProjectFunction(() =>
      Promise.reject(new TypeError("A workflow validates with safeParse"))
    ),
  });
}

/**
 * Call a project function whose value is needed at once.
 *
 * Returns exactly what an ordinary function returns, even a promise, so the caller can refuse a
 * function that must not be asynchronous. Returns a {@link PendingProjectCall} for a remote one.
 */
export function startProjectCall<Args extends unknown[], R>(
  fn: (...args: Args) => R,
  receiver: unknown,
  args: Args,
  options: ProjectCallOptions = {},
): R | PendingProjectCall<Awaited<R>> {
  const invoke = remoteInvoker(fn);
  if (!invoke) return runProjectAgentCode(() => reflectApply(fn, receiver, args), options.toolName);
  return new PendingProjectCall(
    runProjectAgentCode(() => awaitReply(invoke, args, options), options.toolName) as Promise<
      Awaited<R>
    >,
  );
}

/** Call a project function that is allowed to be asynchronous. Await the result. */
export function callProjectFunction<Args extends unknown[], R>(
  fn: (...args: Args) => R,
  receiver: unknown,
  args: Args,
  options?: ProjectCallOptions,
): R | Promise<Awaited<R>>;
/** A field typed `unknown` can hold a function whose signature the type does not say. */
export function callProjectFunction(
  // deno-lint-ignore ban-types -- `typeof value === "function"` narrows `unknown` to this type
  fn: Function,
  receiver: unknown,
  args: unknown[],
  options?: ProjectCallOptions,
): unknown;
export function callProjectFunction(
  fn: unknown,
  receiver: unknown,
  args: unknown[],
  options: ProjectCallOptions = {},
): unknown {
  const call = startProjectCall(fn as (...args: unknown[]) => unknown, receiver, args, options);
  return call instanceof PendingProjectCall ? call.answer : call;
}

/** Continue with the value of a call, at once when it is already there. */
export function mapProjectCall<T, U>(
  call: T | PendingProjectCall<Awaited<T>>,
  map: (value: T | Awaited<T>) => U,
): U | PendingProjectCall<Awaited<U>> {
  return call instanceof PendingProjectCall
    ? new PendingProjectCall(call.answer.then(map) as Promise<Awaited<U>>)
    : map(call);
}

/**
 * Wrap a project function with framework code that adapts its arguments and its result.
 *
 * The wrapper of a remote function is remote too, and an error the framework code throws is
 * reported as that error.
 */
export function wrapProjectFunction<Args extends unknown[], R>(
  fn: (...args: Args) => R,
  adapt: { args?: (...args: Args) => Args; result?: (value: R) => R },
): (...args: Args) => R {
  const adaptArgs = (args: Args): Args => adapt.args ? adapt.args(...args) : args;
  const adaptResult = (value: R): R => adapt.result ? adapt.result(value) : value;
  const invoke = remoteInvoker(fn);
  if (!invoke) {
    return (...args) => adaptResult(reflectApply(fn, undefined, adaptArgs(args)));
  }
  return createRemoteProjectFunction(async (args, options) => {
    let adapted: Args;
    try {
      adapted = adaptArgs(args as Args);
    } catch (error) {
      return { ok: false, error };
    }
    const reply = await invoke(adapted, options);
    if (!reply.ok) return reply;
    try {
      return { ok: true, value: adaptResult(reply.value as R) };
    } catch (error) {
      return { ok: false, error };
    }
  });
}
