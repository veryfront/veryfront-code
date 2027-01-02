import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import { getCurrentToolCallInvocation } from "#veryfront/runtime/tool-call-occurrence.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { createToolDispatchAttempt } from "#veryfront/tool/dispatch-attempt.ts";
import type { AgentResponse } from "#veryfront/agent/types.ts";
import { hasToolExecutionErrorMarker } from "#veryfront/tool/result.ts";
import { filterPrivateArray, mapPrivateArray } from "#veryfront/security/private-array.ts";
import type { JsonSchema } from "#veryfront/extensions/schema/index.ts";
import type { ToolDefinition, ToolExecutionContext } from "#veryfront/tool/types.ts";

// Host-only associations of a tool execution context. They are never own
// properties of the context, so application code handed the context (a tool's
// `execute`) cannot read, copy or strip them. Host code that copies a context
// carries them over with `inheritTerminalRunControl`.
const controls = new WeakMap<object, TerminalRunControl>();
// Host context copies keep the writer's async identity even without an occurrence scope.
const currentWriter = createPrivateAsyncLocalStorage<object>();
const credentialOwners = new WeakMap<object, TerminalRunControl | null>();
const terminalErrors = new WeakSet<object>();
const dispatches = new WeakMap<object, AdmittedDispatch>();
const outcomes = new WeakMap<object, AdmittedDispatch>();
const canonicalResponseIds = new WeakMap<object, string>();
const weakMapGet = WeakMap.prototype.get;
const weakMapHas = WeakMap.prototype.has;
const weakMapSet = WeakMap.prototype.set;
const freeze = Object.freeze;
const defineProperties = Object.defineProperties;

interface AdmittedDispatch {
  readonly invocation: object;
  readonly turn: object;
  readonly owner: AgentResponse["messages"];
  readonly callId: string;
  readonly callName: string;
  readonly prepare: () => Promise<void>;
}

/** Internal dispatch boundary; this association is never copied with application context. */
export function admitTerminalDispatch(
  context: ToolExecutionContext,
  identity: {
    callId: string;
    callName: string;
    agentId: string;
    turn: object;
    owner: AgentResponse["messages"];
  },
  prepare: () => Promise<void>,
): void {
  const invocation = controlOf(context);
  if (!invocation) return;
  const record = freeze({
    invocation,
    turn: identity.turn,
    owner: identity.owner,
    callId: identity.callId,
    callName: identity.callName,
    prepare,
  });
  defineProperties(context, {
    toolCallId: { value: record.callId, enumerable: true, writable: false, configurable: false },
    agentId: { value: identity.agentId, enumerable: true, writable: false, configurable: false },
  });
  apply(weakMapSet, dispatches, [context, record]);
}

/** Reconciliation accepts only the private outcome of this admitted invocation and turn. */
export function terminalDispatchRecord(
  error: unknown,
  owner: AgentResponse["messages"],
): AdmittedDispatch | undefined {
  if (!isTerminalRunControlError(error)) return undefined;
  const record = apply(weakMapGet, outcomes, [error]) as AdmittedDispatch | undefined;
  return record?.owner === owner ? record : undefined;
}

function terminalOutcome(
  record: AdmittedDispatch,
  code: string,
  message: string,
  status: string,
  output?: unknown,
  acknowledgedResult?: unknown,
): TerminalRunControlError {
  const error = new TerminalRunControlError(
    code,
    message,
    status,
    output,
    acknowledgedResult,
    record.callId,
  );
  defineProperties(error, {
    terminalToolCallId: { value: record.callId, writable: false, configurable: false },
    status: { value: error.status, writable: false, configurable: false },
    output: { value: error.output, writable: false, configurable: false },
    acknowledgedResult: { value: error.acknowledgedResult, writable: false, configurable: false },
  });
  apply(weakSetAdd, terminalErrors, [error]);
  apply(weakMapSet, outcomes, [error, record]);
  return error;
}
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const apply = Reflect.apply;

/** Recognize owned control errors without invoking application Proxy hooks. */
export function isTerminalRunControlError(error: unknown): error is TerminalRunControlError {
  return typeof error === "object" && error !== null &&
    apply(weakSetHas, terminalErrors, [error]) === true;
}

// WeakMap lookups of a primitive find nothing, so these take any value.
function controlOf(context: unknown): TerminalRunControl | undefined {
  return apply(weakMapGet, controls, [context]) as TerminalRunControl | undefined;
}

function hasCredentialOwner(context: unknown): boolean {
  return apply(weakMapHas, credentialOwners, [context]) === true;
}

function credentialOwnerOf(context: unknown): TerminalRunControl | null | undefined {
  return apply(weakMapGet, credentialOwners, [context]) as TerminalRunControl | null | undefined;
}

/**
 * Carry the host-only terminal associations of `source` over to `target`, a
 * host-made copy of it. Returns `target`. A copy made any other way, such as
 * an object spread by application code, has no terminal authority.
 */
export function inheritTerminalRunControl<T extends object>(source: unknown, target: T): T {
  if (source === target) return target;
  const control = controlOf(source);
  if (control) apply(weakMapSet, controls, [target, control]);
  if (hasCredentialOwner(source)) {
    apply(weakMapSet, credentialOwners, [target, credentialOwnerOf(source)]);
  }
  return target;
}

/** Preserve the original invocation owner when remote credentials cross delegation boundaries. */
export function bindTerminalRunCredentialOwner(
  context: ToolExecutionContext,
  owner: ToolExecutionContext,
): ToolExecutionContext {
  const ownerHasCredentialOwner = hasCredentialOwner(owner);
  if (!controlOf(owner) && !ownerHasCredentialOwner && !controlOf(context)) return context;
  const bound = inheritTerminalRunControl(context, { ...context });
  apply(weakMapSet, credentialOwners, [
    bound,
    ownerHasCredentialOwner ? credentialOwnerOf(owner) : controlOf(owner) ?? null,
  ]);
  return bound;
}

/** A delegate's independent terminal control cannot exercise its ancestor's credential. */
export function hasCurrentTerminalRunCredentialAuthority(
  context: ToolExecutionContext | undefined,
): boolean {
  const control = controlOf(context);
  return !!control && (!hasCredentialOwner(context) || credentialOwnerOf(context) === control);
}

/** An authoritative terminal action stops this execution, including sibling tools. */
export class TerminalRunControlError extends Error {
  executionState?: Pick<AgentResponse, "messages" | "toolCalls" | "usage">;
  constructor(
    readonly code: string,
    message: string,
    readonly status: string,
    readonly output?: unknown,
    readonly acknowledgedResult?: unknown,
    readonly terminalToolCallId?: string,
  ) {
    super(message);
    this.name = "TerminalRunControlError";
  }
}

class TerminalRunControl {
  constructor(private readonly validateOutput?: (output: unknown) => Promise<unknown>) {}
  readonly controller = new AbortController();
  pending?: Promise<void>;
  private writer?: { context: ToolExecutionContext; invocation: string | undefined; token: object };

  isWriter(context: ToolExecutionContext | undefined): boolean {
    const writer = this.writer;
    if (!writer || !context || writer.context.toolCallId !== context.toolCallId) return false;
    const invocation = getCurrentToolCallInvocation(context.toolCallId);
    return currentWriter.getStore() === writer.token && invocation === writer.invocation;
  }

  async ready(): Promise<void> {
    if (this.pending) {
      await this.pending;
      return this.ready();
    }
    this.controller.signal.throwIfAborted();
  }

  async dispatch(
    execute: () => Promise<unknown>,
    context?: ToolExecutionContext,
  ): Promise<unknown> {
    if (this.pending) {
      await this.pending;
      return this.dispatch(execute, context);
    }
    this.controller.signal.throwIfAborted();
    readSignal(context)?.throwIfAborted();
    return execute();
  }

  async fail(
    input: Record<string, unknown>,
    context: ToolExecutionContext,
    execute: () => Promise<unknown>,
  ): Promise<unknown> {
    const dispatch = apply(weakMapGet, dispatches, [context]) as AdmittedDispatch | undefined;
    if (dispatch?.invocation !== this) {
      throw new Error("finalize requires an admitted runtime tool dispatch");
    }
    const validation = this.validateInput(input);
    if (validation) await validation;
    if (!context.runId || context.runIdBindsToolAuthorization === false) {
      throw new Error("finalize requires authenticated current-run authority");
    }
    return this.commit(context, execute, dispatch);
  }

  private validateInput(input: Record<string, unknown>): Promise<void> | undefined {
    if (input.status === "completed") {
      return this.validateCompletedInput(input);
    } else {
      this.validateFailureInput(input);
    }
  }

  private validateCompletedInput(input: Record<string, unknown>): Promise<void> | undefined {
    if (
      !Object.hasOwn(input, "output") || input.output === undefined ||
      Object.keys(input).some((key) => key !== "status" && key !== "output")
    ) {
      throw new Error("finalize completed requires output, without a run ID");
    }
    if (this.validateOutput) {
      return this.applyOutputSchema(input, this.validateOutput);
    }
    this.snapshotCompletedOutput(input, input.output);
  }

  private async applyOutputSchema(
    input: Record<string, unknown>,
    validateOutput: (output: unknown) => Promise<unknown>,
  ): Promise<void> {
    this.snapshotCompletedOutput(input, await validateOutput(input.output));
  }

  private snapshotCompletedOutput(input: Record<string, unknown>, output: unknown): void {
    const snapshot = snapshotBoundedJsonValue(output);
    if (!snapshot.success) {
      throw new Error("finalize completed requires JSON-compatible output after schema validation");
    }
    input.output = snapshot.value;
  }

  private validateFailureInput(input: Record<string, unknown>): void {
    const error = input.error;
    if (
      input.status !== "failed" || !error || typeof error !== "object" || Array.isArray(error) ||
      Object.keys(input).some((key) => key !== "status" && key !== "error")
    ) {
      throw new Error("finalize requires completed/output or failed/error, without a run ID");
    }
    const failure = error as Record<string, unknown>;
    if (
      typeof failure.code !== "string" || failure.code.length < 1 || failure.code.length > 128 ||
      typeof failure.message !== "string" || failure.message.length < 1 ||
      failure.message.length > 4000 ||
      Object.keys(failure).some((key) =>
        key !== "code" && key !== "message" && key !== "details"
      ) ||
      (failure.details !== undefined &&
        (!failure.details || typeof failure.details !== "object" || Array.isArray(failure.details)))
    ) {
      throw new Error("finalize requires a valid failure code, message and optional JSON details");
    }
    const snapshot = snapshotBoundedJsonValue(failure);
    if (!snapshot.success) throw new Error("finalize failure must be JSON-compatible");
    input.error = snapshot.value;
  }

  private async commit(
    context: ToolExecutionContext,
    execute: () => Promise<unknown>,
    dispatch: AdmittedDispatch,
  ): Promise<unknown> {
    if (this.pending) {
      await this.pending;
      return this.commit(context, execute, dispatch);
    }
    this.controller.signal.throwIfAborted();
    let release!: () => void;
    this.pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const token = {};
    this.writer = { context, invocation: getCurrentToolCallInvocation(context.toolCallId), token };
    const write = () => currentWriter.run(token, execute);
    try {
      await dispatch.prepare();
      let result: unknown;
      const attempt = createToolDispatchAttempt(context);
      try {
        result = await attempt.run(write);
        if (attempt.didNotStart(result)) return result;
      } catch (error) {
        if (attempt.didNotStart(error)) throw error;
        // The first write may have committed before its reply was lost. The
        // same authenticated call reconciles through the idempotent API kernel.
        try {
          const reconciliation = createToolDispatchAttempt(context);
          result = await reconciliation.run(write);
        } catch {
          const error = terminalOutcome(
            dispatch,
            "RUN_OUTCOME_UNKNOWN",
            "Run outcome could not be confirmed",
            "unknown",
          );
          this.controller.abort(error);
          throw error;
        }
      }
      type TerminalResource = {
        id?: string;
        run_id?: string;
        status?: string;
        output?: unknown;
        error?: { code?: string; message?: string };
      };
      const response = result as
        | (TerminalResource & {
          run?: TerminalResource;
        })
        | null;
      const run = response?.run ?? response;
      const canonicalResponseId = apply(weakMapGet, canonicalResponseIds, [this]) as
        | string
        | undefined;
      const matchesRun = response?.run
        ? run?.run_id === context.runId
        : canonicalResponseId !== undefined && run?.id === canonicalResponseId;
      if (
        run && matchesRun &&
        (run.status === "failed" || run.status === "cancelled" ||
          (run.status === "completed" && Object.hasOwn(run, "output")))
      ) {
        const error = terminalOutcome(
          dispatch,
          run.error?.code ?? "RUN_TERMINAL",
          run.error?.message ?? `Run is ${run.status}`,
          run.status,
          run.output,
          result,
        );
        this.controller.abort(error);
        throw error;
      }
      if (hasToolExecutionErrorMarker(result)) return result;
      // A successful but unrecognized reply may follow a committed write.
      // Do not let another model turn turn an uncertain outcome into success.
      const error = terminalOutcome(
        dispatch,
        "RUN_OUTCOME_UNKNOWN",
        "Run outcome could not be confirmed",
        "unknown",
      );
      this.controller.abort(error);
      throw error;
    } finally {
      release();
      this.pending = undefined;
      this.writer = undefined;
    }
  }
}

/** Preserve the canonical winner when its separate transcript write fails. */
export function terminalReceiptPersistenceFailure(error: unknown, signal?: AbortSignal): unknown {
  const terminalOutcome = signal?.reason;
  if (!isTerminalRunControlError(terminalOutcome) || error === terminalOutcome) return error;
  return new Error(error instanceof Error ? error.message : "Terminal receipt persistence failed", {
    cause: freeze({ persistenceError: error, terminalOutcome }),
  });
}

/** Bind canonical response identity from the private platform credential, never from a tool argument. */
export function bindTerminalRunResponseIdentity(
  context: ToolExecutionContext | undefined,
  canonicalRunId: string,
): void {
  if (!hasCurrentTerminalRunCredentialAuthority(context)) return;
  const control = controlOf(context);
  if (!control) return;
  const existing = apply(weakMapGet, canonicalResponseIds, [control]);
  if (existing && existing !== canonicalRunId) {
    throw new Error("Terminal response identity cannot change during execution");
  }
  apply(weakMapSet, canonicalResponseIds, [control, canonicalRunId]);
}

/** Create a gate for one runtime invocation; child invocations receive their own gate. */
export function createTerminalRunControl(
  context: Record<string, unknown> | undefined,
  signal?: AbortSignal,
  validateOutput?: (output: unknown) => Promise<unknown>,
): {
  /** A copy of `context` bound to this gate. */
  context: Record<string, unknown>;
  /** Bind `target`, a host-made tool execution context, to this gate. Returns `target`. */
  bind<T extends object>(target: T): T;
  signal: AbortSignal;
  /** Ends this run, without the run that called it. */
  controller: AbortController;
} {
  const control = new TerminalRunControl(validateOutput);
  const bind = <T extends object>(target: T): T => {
    apply(weakMapSet, controls, [target, control]);
    return target;
  };
  return {
    context: bind(inheritTerminalRunControl(context, { ...context })),
    bind,
    signal: signal
      ? AbortSignal.any([signal, control.controller.signal])
      : control.controller.signal,
    controller: control.controller,
  };
}

/** @internal Whether this call owns the pending terminal write, rather than only sharing its name. */
export function isTerminalRunWriter(context: ToolExecutionContext | undefined): boolean {
  return controlOf(context)?.isWriter(context) ?? false;
}

/** Pause dispatch while an authenticated terminal write is being reconciled. */
export async function awaitTerminalRunControl(context?: ToolExecutionContext): Promise<void> {
  await controlOf(context)?.ready();
  readSignal(context)?.throwIfAborted();
}

/** Check the gate immediately before dispatch, after asynchronous policy/source resolution. */
export async function dispatchWithTerminalRunControl(
  context: ToolExecutionContext | undefined,
  execute: () => Promise<unknown>,
): Promise<unknown> {
  const control = controlOf(context);
  if (control) return control.dispatch(execute, context);
  readSignal(context)?.throwIfAborted();
  return execute();
}

/** Names the finalize call so the API can close it before the run's terminal event. */
export const RUN_TERMINAL_TOOL_CALL_ID_HEADER = "X-Veryfront-Run-Terminal-Tool-Call-Id";
const regExpTest = RegExp.prototype.test;
/** Printable ASCII, bounded: always a valid header value, and what the API accepts. */
const TOOL_CALL_ID_PATTERN = /^[\x21-\x7e]{1,200}$/;

/** The finalize call's id as a header value, or undefined when it is absent or not sendable. */
export function terminalToolCallIdHeaderValue(context?: ToolExecutionContext): string | undefined {
  const toolCallId = context?.toolCallId;
  return typeof toolCallId === "string" &&
      apply(regExpTest, TOOL_CALL_ID_PATTERN, [toolCallId]) === true
    ? toolCallId
    : undefined;
}

export function isTerminalRunToolName(name: string): boolean {
  return [
    "finalize",
    "veryfront__finalize",
    // The current name of `finalize`; both names stay terminal while the API lists either.
    "finalize_run",
    "veryfront__finalize_run",
    "succeed_run",
    "veryfront__succeed_run",
    "fail_run",
    "veryfront__fail_run",
  ].includes(name);
}

// These branches constrain the same argument object. Never descend into
// property values: user output can legitimately contain a run_id.
function currentRunArguments(schema: JsonSchema): JsonSchema {
  const result = { ...schema };
  if (schema.properties) {
    const { run_id: _run, idempotency_key: _key, ...properties } = schema.properties;
    result.properties = properties;
  }
  if (Array.isArray(schema.required)) {
    result.required = filterPrivateArray(
      schema.required,
      (key) => key !== "run_id" && key !== "idempotency_key",
    );
  }
  for (const key of ["if", "then", "else"]) {
    const branch = schema[key];
    if (branch && typeof branch === "object" && !Array.isArray(branch)) {
      result[key] = currentRunArguments(branch as JsonSchema);
    }
  }
  for (const key of ["oneOf", "allOf", "anyOf"]) {
    const branches = schema[key];
    if (Array.isArray(branches)) {
      result[key] = mapPrivateArray(
        branches,
        (branch) => branch && typeof branch === "object" ? currentRunArguments(branch) : branch,
      );
    }
  }
  return result;
}

/** The host selects the run and derives the key. Keep shared discovery intact. */
export function currentRunToolDefinitions(tools: ToolDefinition[]): ToolDefinition[] {
  return mapPrivateArray(tools, (tool) => {
    if (!isTerminalRunToolName(tool.name)) return tool;
    const parameters = currentRunArguments(tool.parameters);
    if (parameters.properties) parameters.additionalProperties = false;
    return { ...tool, parameters };
  });
}

/** Called only after selecting a trusted platform source and enforcing tool policy. */
export async function executeTerminalRunTool(
  name: string,
  input: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  execute: (args: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  if (!isTerminalRunToolName(name)) {
    return dispatchWithTerminalRunControl(context, () => execute(input));
  }
  const control = controlOf(context);
  if (!control || !context) throw new Error("finalize requires an active runtime execution");
  const bareName = name.replace(/^veryfront__/, "");
  const action = bareName === "finalize_run" ? "finalize" : bareName;
  // Accept both caller shapes while older clients still wrap the outcome in input.
  const envelope = Object.hasOwn(input, "input");
  if (envelope) validateTerminalEnvelope(action, input);
  validateIdempotencyKey(action, input.idempotency_key);
  // The key travels beside the outcome, never inside it, in either shape.
  const { idempotency_key: _key, ...flat } = input;
  const request = (envelope ? input.input : flat) as Record<string, unknown>;
  // The caller sees the validated outcome in the arguments it passed.
  const callerOutcome = (envelope ? request : input) as Record<string, unknown>;
  if (action === "succeed_run" || action === "fail_run") {
    const field = action === "succeed_run" ? "output" : "error";
    if (Object.keys(request).some((key) => key !== field)) {
      throw new Error(`${action} accepts only ${field}, without a run ID or status`);
    }
    const terminalInput: Record<string, unknown> = {
      [field]: request[field],
      status: action === "succeed_run" ? "completed" : "failed",
    };
    return control.fail(terminalInput, context, () => {
      // Output schema validation and JSON snapshotting happen before transport.
      callerOutcome[field] = terminalInput[field];
      return execute(terminalArguments(input, { [field]: terminalInput[field] }));
    });
  }
  return control.fail(request, context, () => {
    // Only the old finalize alias needs the envelope. Send just the validated outcome
    // fields so caller properties cannot become top-level run selectors.
    const outcome = request.status === "completed"
      ? { status: request.status, output: request.output }
      : { status: request.status, error: request.error };
    Object.assign(callerOutcome, outcome);
    return execute(
      terminalArguments(input, bareName === "finalize" ? { input: outcome } : outcome),
    );
  });
}

function validateTerminalEnvelope(action: string, input: Record<string, unknown>): void {
  if (Object.keys(input).some((key) => key !== "input" && key !== "idempotency_key")) {
    throw new Error(`${action} accepts only input and idempotency_key, without a run ID`);
  }
  const value = input.input;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${action} requires an input object`);
  }
}

function validateIdempotencyKey(action: string, key: unknown): void {
  if (
    key !== undefined &&
    (typeof key !== "string" || key.length < 1 || key.length > 128)
  ) {
    throw new Error(`${action} requires an idempotency key of 1 to 128 characters`);
  }
}

/** Keep the optional idempotency key beside the outcome fields. */
function terminalArguments(
  args: Record<string, unknown>,
  request: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...(args.idempotency_key === undefined ? {} : { idempotency_key: args.idempotency_key }),
    ...request,
  };
}

/** The API already committed this output; returning it must not start another model turn. */
export function terminalCompletionResponse(
  error: unknown,
  jsonOutput = false,
): AgentResponse | undefined {
  if (!(isTerminalRunControlError(error)) || error.status !== "completed") return undefined;
  return {
    text: typeof error.output === "string" && !jsonOutput
      ? error.output
      : JSON.stringify(error.output) ?? "",
    data: error.output,
    object: error.output,
    messages: [],
    toolCalls: [],
    ...error.executionState,
    status: "completed",
  };
}
