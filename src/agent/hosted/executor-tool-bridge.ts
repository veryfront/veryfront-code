import { definedSignals, readSignal, signalFields } from "#veryfront/utils/legacy-signal.ts";
import { withRegisteredToolCall } from "#veryfront/tool/registered-mcp-server.ts";
import { markProjectToolApprovalRequest } from "./project-tool-approval.ts";
import { markProjectPersonActionRequest } from "./project-person-action.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { copyPrivateSet, createPrivateSet } from "#veryfront/security/private-set.ts";
import { copyPrivateMap, createPrivateMap } from "#veryfront/security/private-map.ts";
import { WORKER_CONSOLE_LIMIT } from "#veryfront/security/sandbox/worker-console.ts";
import { pushPrivateArray } from "#veryfront/security/private-array.ts";
import {
  chainPrivatePromise,
  createPrivateDeferred,
  observePrivatePromise,
  resolvePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import type { RemoteToolSource, ToolExecutionContext } from "#veryfront/tool/types.ts";
import {
  type ProviderObservedSkillBody,
  setProviderObservedSkillBodies,
} from "#veryfront/tool/provider-observed-skill-bodies.ts";
import type { ExecutorSkillObservation } from "#veryfront/agent/hosted/executor-skill-observation.ts";
import {
  type AdmitExecutorToolCall,
  runWithToolCallAdmissionReceipt,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import { getToolCallAdmissionReceiptSchema } from "#veryfront/runtime/tool-call-admission-receipt.ts";
import { DurableRunEventPersistenceError } from "../conversation/private-run-event.ts";
import type {
  ExecutorOperation,
  ExecutorOperationContext,
} from "#veryfront/agent/executor/channel.ts";
import {
  type ExecutorBinding,
  getExecutorBindingSchema,
} from "#veryfront/agent/executor/protocol.ts";
import { createExecutorModelFailure } from "#veryfront/agent/hosted/executor-model-errors.ts";
import {
  executorToolBytes,
  type ExecutorToolCall,
  executorToolDefinition,
  executorToolFailure,
  executorToolJson,
  executorToolLimit,
  type ExecutorToolLimits,
  executorToolLimits,
  executorToolProgress,
  getExecutorToolCallSchema,
  getExecutorToolEmptySchema,
  getExecutorToolIdSchema,
  getExecutorToolListSchema,
  isExecutorToolSettledFailure,
  parseExecutorToolData,
} from "#veryfront/agent/hosted/executor-tool-schema.ts";
import { inheritTerminalRunControl } from "../runtime/terminal-run-control.ts";

const apply = Reflect.apply;
const isArray = Array.isArray;
const hasOwn = Object.hasOwn;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

/** Already-scoped capabilities. The source owns exact project, run, and skill policy. */
export interface ExecutorToolCapability {
  readonly source: RemoteToolSource;
  readonly allowedToolNames: ReadonlySet<string>;
  readonly context: ToolExecutionContext;
  /** Remote failures retain admission until the allocation has retired. */
  readonly retired?: Promise<void>;

  /** Explicit permission for caller-supplied skill context; ordinary host capabilities reject it. */
  readonly projectContext?: "skill";
  /** Project-only request/decision handshake; contains no host credential or approval authority. */
  readonly toolApproval?: true;
  /** Project-only person action handshake; the host keeps every credential. */
  readonly personActions?: true;
}

/**
 * Construct once per invocation in trusted ingress. No endpoint, credential,
 * project loader, or caller-authored authority is accepted by these operations.
 * The owner must abort the lifetime and close the channel when it revokes access.
 */
export function createExecutorToolBroker(options: {
  scope: {
    binding: ExecutorBinding;
    signal: AbortSignal;
    assertActive(): void;
  };
  sources: ReadonlyMap<string, ExecutorToolCapability>;
  /** Shared by source enumeration, listing, and execution, including admitted failures. */
  maxCalls: number;
  maxConcurrent: number;
  limits?: Partial<ExecutorToolLimits>;
  /** Project tool streams can carry console lines separately from progress. */
  runWithConsole?: <T>(fn: () => T, send: (frame: JsonValue) => void) => T;
  /** Trusted private writer hook; absent preserves the released tool path. */
  admitToolCall?: AdmitExecutorToolCall;
  /** Host-owned record of skill bodies the brokered model requests delivered. */
  skillObservation?: ExecutorSkillObservation;
}): ReadonlyMap<string, ExecutorOperation> {
  const limits = executorToolLimits(options.limits);
  const runWithConsole = hasOwn(options, "runWithConsole") ? options.runWithConsole : undefined;
  const skillObservation = options.skillObservation;
  const admitToolCall = options.admitToolCall;
  if (admitToolCall !== undefined && typeof admitToolCall !== "function") {
    throw new TypeError("Invalid tool-call admission hook");
  }
  const maxCalls = executorToolLimit(options.maxCalls, 4096);
  const maxConcurrent = executorToolLimit(options.maxConcurrent, 32);
  const binding = parseExecutorToolData(getExecutorBindingSchema(), options.scope.binding);
  const lifetime = options.scope.signal;
  const scopeAssertion = options.scope.assertActive;
  const assertActive = () => apply(scopeAssertion, options.scope, []);
  const suppliedSources = copyPrivateMap(options.sources, limits.maxSources);
  if (!(lifetime instanceof AbortSignal) || suppliedSources.size > limits.maxSources) {
    throw new TypeError("Invalid executor tool authority");
  }
  const sources = createPrivateMap<string, {
    source: RemoteToolSource;
    list: RemoteToolSource["listTools"];
    execute: RemoteToolSource["executeTool"];
    allowed: Set<string>;
    context: ToolExecutionContext;
    publisher: ToolExecutionContext["publishDataEvent"];
    publisherReceiver: ToolExecutionContext;
    retired?: Promise<void>;

    projectContext: "skill" | undefined;
    toolApproval: boolean;
    personActions: boolean;
  }>();
  let allowedTools = 0;
  let sourceCount = 0;
  let metadataBytes = 0;
  let metadataTools = 0;
  const accountMetadata = (data: JsonValue) => {
    metadataBytes += executorToolBytes(data);
    if (metadataBytes > limits.maxMetadataBytes) {
      throw createExecutorModelFailure("RESOURCE_LIMIT_EXCEEDED");
    }
  };
  for (const [id, capability] of suppliedSources) {
    const allowed = copyPrivateSet(capability.allowedToolNames, limits.maxToolsPerSource);
    const contextGrant = getOwnPropertyDescriptor(capability, "projectContext");
    if (contextGrant && !hasOwn(contextGrant, "value")) {
      throw new TypeError("Invalid executor tool capability");
    }
    const projectContext = contextGrant?.value;
    const approvalGrant = getOwnPropertyDescriptor(capability, "toolApproval");
    if (
      approvalGrant && (!hasOwn(approvalGrant, "value") ||
        (approvalGrant.value !== undefined && approvalGrant.value !== true))
    ) {
      throw new TypeError("Invalid executor project approval capability");
    }
    const personActionGrant = getOwnPropertyDescriptor(capability, "personActions");
    if (
      personActionGrant && (!hasOwn(personActionGrant, "value") ||
        (personActionGrant.value !== undefined && personActionGrant.value !== true))
    ) {
      throw new TypeError("Invalid executor project person action capability");
    }
    if (
      ++sourceCount > limits.maxSources || sources.has(id) || !capability.context ||
      capability.source.id !== id || typeof capability.source.listTools !== "function" ||
      typeof capability.source.executeTool !== "function" ||
      allowed.size > limits.maxToolsPerSource ||
      (projectContext !== undefined && projectContext !== "skill")
    ) {
      throw new TypeError("Invalid executor tool capability");
    }
    parseExecutorToolData(getExecutorToolIdSchema(), id);
    for (const name of allowed) {
      if (++allowedTools > limits.maxTotalTools) {
        throw new TypeError("Executor tool allowlist exceeds its limit");
      }
      parseExecutorToolData(getExecutorToolIdSchema(), name);
    }
    sources.set(id, {
      source: capability.source,
      list: capability.source.listTools,
      execute: capability.source.executeTool,
      allowed,
      context: inheritTerminalRunControl(capability.context, { ...capability.context }),
      publisher: capability.context.publishDataEvent,
      publisherReceiver: capability.context,
      retired: capability.retired,

      projectContext,
      toolApproval: approvalGrant?.value === true,
      personActions: personActionGrant?.value === true,
    });
  }
  let calls = 0;
  let active = 0;
  const assertScope = (context: ExecutorOperationContext) => {
    if (
      context.binding.allocationId !== binding.allocationId ||
      context.binding.generation !== binding.generation ||
      context.binding.invocationId !== binding.invocationId
    ) {
      throw new TypeError("Executor tool invocation binding mismatch");
    }
    assertActive();
    lifetime.throwIfAborted();
    context.signal.throwIfAborted();
    if (Date.now() >= context.deadline) throw new TypeError("Executor tool deadline exceeded");
  };

  async function* handle(
    mode: "sources" | "list" | "execute",
    value: JsonValue,
    operation: ExecutorOperationContext,
  ): AsyncGenerator<JsonValue> {
    let admitted = false;
    let remoteRetirement: Promise<void> | undefined;
    const releaseAdmission = () => {
      if (admitted) {
        if (remoteRetirement !== undefined) {
          // A canceled or failed channel response does not prove remote work stopped.
          // Do not join retirement here: session cleanup also joins this handler.
          const release = () => {
            active--;
          };
          void chainPrivatePromise(remoteRetirement, release, release);
        } else active--;
      }
    };
    try {
      assertScope(operation);
      if (calls >= maxCalls || active >= maxConcurrent) {
        throw createExecutorModelFailure("RESOURCE_LIMIT_EXCEEDED");
      }
      calls++;
      active++;
      admitted = true;
      if (mode === "sources") {
        parseExecutorToolData(getExecutorToolEmptySchema(), value);
        for (const sourceId of sources.keys()) {
          assertScope(operation);
          const frame = { type: "source", sourceId };
          accountMetadata(frame);
          yield frame;
        }
        assertScope(operation);
        yield { type: "complete" };
        return;
      }
      const parseRequest = () => {
        const call = mode === "execute"
          ? parseExecutorToolData(getExecutorToolCallSchema(), value)
          : undefined;
        const request = call ?? parseExecutorToolData(getExecutorToolListSchema(), value);
        return { call, request };
      };
      const { call, request } = parseRequest();
      const resolveCapability = () => {
        const capability = sources.get(request.sourceId);
        if (!capability) throw new TypeError("Executor tool source is not allowed");
        if (call?.projectContext !== undefined && capability.projectContext !== "skill") {
          throw new TypeError("Executor project context is not granted");
        }
        if (call?.toolApproval !== undefined && !capability.toolApproval) {
          throw new TypeError("Executor project approval protocol is unavailable");
        }
        if (call?.personActions !== undefined && !capability.personActions) {
          throw new TypeError("Executor project person action protocol is unavailable");
        }
        return capability;
      };
      const capability = resolveCapability();
      const assertCall = () => {
        assertScope(operation);
        readSignal(capability.context)?.throwIfAborted();
      };
      const assertAllowedCall = () => {
        if (call) {
          if (!capability.allowed.has(call.toolName)) {
            throw new TypeError("Executor tool is not allowed");
          }
          executorToolJson(call.args, limits.maxArgumentBytes);
        }
      };
      assertAllowedCall();
      const result = yield* callWithProgress({
        async invoke(context, send) {
          remoteRetirement = capability.retired;
          try {
            if (call?.toolApproval === 1 && capability.toolApproval) {
              markProjectToolApprovalRequest(context);
            }
            if (call?.personActions === 1 && capability.personActions) {
              markProjectPersonActionRequest(context);
            }
            let receipt;
            if (call && admitToolCall) {
              if (!call.occurrenceId || !call.toolCallId) {
                throw new DurableRunEventPersistenceError("Tool call has no private occurrence");
              }
              const acknowledged = await admitToolCall({
                occurrenceId: call.occurrenceId,
                toolCallId: call.toolCallId,
              }, readSignal(context)!);
              const parsed = getToolCallAdmissionReceiptSchema().safeParse(acknowledged);
              if (
                !parsed.success || parsed.data.occurrenceId !== call.occurrenceId.toLowerCase() ||
                parsed.data.toolCallId !== call.toolCallId
              ) {
                throw new DurableRunEventPersistenceError("Tool-call admission receipt is invalid");
              }
              receipt = parsed.data;
              assertCall();
            }
            const dispatch = () =>
              call
                ? apply(capability.execute, capability.source, [call.toolName, call.args, context])
                : apply(capability.list, capability.source, [context]);
            const executeTool = () =>
              call?.registeredToolCall
                ? withRegisteredToolCall(call.toolName, call.registeredToolCall, dispatch)
                : dispatch();
            const execute = () =>
              call && runWithConsole ? runWithConsole(executeTool, send) : executeTool();
            const result = await observePrivatePromise(
              receipt
                ? runWithToolCallAdmissionReceipt(receipt, assertCall, execute, admitToolCall)
                : execute(),
            );
            remoteRetirement = undefined;
            return result;
          } catch (error) {
            // A live caller signal says nothing about remote work after a
            // protocol/transport error. Release only with local decoder proof
            // of a validated terminal failure followed by normal channel end.
            if (isExecutorToolSettledFailure(error)) remoteRetirement = undefined;
            throw error;
          }
        },
        context: capability.projectContext === "skill"
          ? inheritTerminalRunControl(capability.context, {
            ...capability.context,
            activeSkillId: undefined,
            activeSkillToolAvailability: undefined,
            ...call?.projectContext,
          })
          : capability.context,
        observedSkillBodies: skillObservation?.observedSkillBodies() ?? [],
        publisher: capability.publisher,
        publisherReceiver: capability.publisherReceiver,
        correlation: request,
        signal: AbortSignal.any([
          lifetime,
          operation.signal,
          ...definedSignals(readSignal(capability.context)),
        ]),
        assertActive: assertCall,
        limits,
      });
      assertCall();
      if (mode === "execute") {
        const delivered = executorToolJson(
          result === undefined ? null : result,
          limits.maxResultBytes,
        );
        yield executorToolJson({ type: "result", result: delivered });
        // Resuming after yield means the channel drained the validated result frame.
        if (call) skillObservation?.recordToolResult(call.toolName, call.toolCallId, delivered);
      } else {
        const snapshotCatalogFrames = (): JsonValue[] => {
          if (
            !isArray(result) || result.length > limits.maxToolsPerSource ||
            metadataTools + result.length > limits.maxTotalTools
          ) {
            throw createExecutorModelFailure("RESOURCE_LIMIT_EXCEEDED");
          }
          metadataTools += result.length;
          const names = createPrivateSet<string>();
          const frames: JsonValue[] = [];
          // Snapshot the bounded catalog before the first yield. A stateful
          // source may reuse or mutate its array while the consumer is paused.
          for (let index = 0; index < result.length; index++) {
            const raw = result[index];
            const definition = executorToolDefinition(raw, limits);
            if (names.has(definition.name)) {
              throw new TypeError("Duplicate executor tool definition");
            }
            names.add(definition.name);
            const frame = executorToolJson({ type: "tool", definition });
            accountMetadata(frame);
            if (capability.allowed.has(definition.name)) pushPrivateArray(frames, frame);
          }
          return frames;
        };
        const frames = snapshotCatalogFrames();
        for (let index = 0; index < frames.length; index++) {
          const frame = frames[index]!;
          assertCall();
          yield frame;
        }
        assertCall();
        yield { type: "complete" };
      }
    } catch (error) {
      // Cancellation belongs to the channel, and revocation never releases late data.
      assertScope(operation);
      yield executorToolJson(executorToolFailure(error));
    } finally {
      releaseAdmission();
    }
  }

  const operations = createPrivateMap<string, ExecutorOperation>();
  operations.set("tool.sources", {
    mode: "stream",
    handle: (value, context) => handle("sources", value, context),
  });
  operations.set("tool.list", {
    mode: "stream",
    handle: (value, context) => handle("list", value, context),
  });
  operations.set("tool.execute", {
    mode: "stream",
    handle: (value, context) => handle("execute", value, context),
  });
  return operations;
}

/** Keep original execution and publisher promises inside the channel handler lifetime. */
async function* callWithProgress(options: {
  invoke(context: ToolExecutionContext, send: (frame: JsonValue) => void): Promise<unknown>;
  context: ToolExecutionContext;
  observedSkillBodies: readonly ProviderObservedSkillBody[];
  publisher: ToolExecutionContext["publishDataEvent"];
  publisherReceiver: ToolExecutionContext;
  correlation: Pick<ExecutorToolCall, "toolCallId" | "progressToken">;
  signal: AbortSignal;
  assertActive(): void;
  limits: ExecutorToolLimits;
}): AsyncGenerator<JsonValue, unknown> {
  const abort = new AbortController();
  const signal = AbortSignal.any([options.signal, abort.signal]);
  type Acknowledgement = ReturnType<typeof createPrivateDeferred<void>>;
  const queue: {
    frame: JsonValue;
    bytes: number;
    work: Promise<void>;
    acknowledgement: Acknowledgement;
  }[] = [];
  const pending = createPrivateSet<Promise<void>>();
  const acknowledgements = createPrivateSet<Acknowledgement>();
  let queueHead = 0;
  let wake: (() => void) | undefined;
  let accepting = true;
  let settled = false;
  let failed = false;
  let failure: unknown;
  let result: unknown;
  let count = 0;
  let totalBytes = 0;
  let retainedCount = 0;
  let retainedBytes = 0;
  const fail = (error: unknown) => {
    if (!failed) {
      failed = true;
      failure = error;
    }
    accepting = false;
    abort.abort();
    wake?.();
  };
  const check = () => {
    options.assertActive();
    signal.throwIfAborted();
  };
  const rejectAcknowledgements = () => {
    const reason = failed ? failure : new TypeError("Executor tool publication cancelled");
    for (const acknowledgement of acknowledgements) acknowledgement.reject(reason);
    acknowledgements.clear();
  };
  const notifyAbort = () => {
    accepting = false;
    rejectAcknowledgements();
    wake?.();
  };
  signal.addEventListener("abort", notifyAbort, { once: true });
  const assertPublicationHealthy = () => {
    if (failed) throw failure;
  };
  const context: ToolExecutionContext = inheritTerminalRunControl(options.context, {
    ...options.context,
    toolCallId: options.correlation.toolCallId,
    progressToken: options.correlation.progressToken,
    ...signalFields(signal),
    publishDataEvent(event) {
      // Throw synchronously after closure or overflow: ignored calls cannot
      // allocate an unbounded collection of rejected publisher promises.
      try {
        if (!accepting) throw new TypeError("Executor tool publisher is closed");
        check();
        const snapshot = executorToolProgress(event, options.limits);
        const frame = executorToolJson({ type: "progress", event: snapshot });
        const bytes = executorToolBytes(frame);
        if (
          ++count > options.limits.maxProgressEvents ||
          (totalBytes += bytes) > options.limits.maxProgressBytes ||
          retainedCount >= options.limits.maxQueuedProgress ||
          retainedBytes + bytes > options.limits.maxQueuedProgressBytes
        ) {
          throw createExecutorModelFailure("RESOURCE_LIMIT_EXCEEDED");
        }
        retainedCount++;
        retainedBytes += bytes;
        const publication = createPrivateDeferred<void>();
        const work = publication.promise;
        const acknowledgement = createPrivateDeferred<void>();
        acknowledgements.add(acknowledgement);
        // Ignored publications still have an observed, bounded acknowledgement.
        void chainPrivatePromise(acknowledgement.promise, () => {}, () => {});
        pending.add(work);
        void chainPrivatePromise(work, () => {
          pending.delete(work);
        }, (error) => {
          pending.delete(work);
          fail(error);
        });
        pushPrivateArray(queue, { frame, bytes, work, acknowledgement });
        try {
          // Start the original callback synchronously, after reserving space.
          // Keep its promise joined even if the next publication overflows.
          // A separate snapshot prevents it from changing queued wire data.
          const original = options.publisher === undefined
            ? undefined
            : apply(options.publisher, options.publisherReceiver, [snapshot]);
          const observed = chainPrivatePromise(resolvePrivatePromise(), () => original);
          void chainPrivatePromise(observed, () => {
            try {
              check();
              publication.resolve();
            } catch (error) {
              publication.reject(error);
            }
          }, publication.reject);
        } catch (error) {
          fail(error);
          publication.reject(error);
        }
        wake?.();
        return acknowledgement.promise;
      } catch (error) {
        fail(error);
        throw error;
      }
    },
  });
  // Only host-verified observations count; executor-side state never crosses the channel.
  setProviderObservedSkillBodies(context, options.observedSkillBodies);
  const lines: JsonValue[] = [];
  const send = (frame: JsonValue) => {
    if (!accepting || lines.length >= WORKER_CONSOLE_LIMIT + 1) return;
    pushPrivateArray(lines, frame);
    wake?.();
  };
  const started = chainPrivatePromise(resolvePrivatePromise(), () => {
    check();
    return options.invoke(context, send);
  });
  const completed = chainPrivatePromise(started, (value) => {
    result = value;
  }, fail);
  const finish = () => {
    accepting = false;
    settled = true;
    wake?.();
  };
  const execution = chainPrivatePromise(completed, finish, (error) => {
    finish();
    throw error;
  });
  try {
    while (true) {
      // Deliver even the last line of a throwing tool before its failure frame.
      for (let index = 0; index < lines.length; index++) {
        options.assertActive();
        options.signal.throwIfAborted();
        yield lines[index]!;
      }
      lines.length = 0;
      assertPublicationHealthy();
      check();
      const next = hasOwn(queue, queueHead) ? queue[queueHead] : undefined;
      if (next) {
        delete queue[queueHead++];
        await next.work;
        assertPublicationHealthy();
        check();
        yield next.frame;
        check();
        retainedCount--;
        retainedBytes -= next.bytes;
        // Resuming after yield means the channel drained this frame. Release
        // its slot before waking a cooperative producer for the next event.
        acknowledgements.delete(next.acknowledgement);
        next.acknowledgement.resolve();
      } else if (settled) break;
      else {
        const notification = createPrivateDeferred<void>();
        wake = notification.resolve;
        await notification.promise;
      }
    }
    return result;
  } catch (error) {
    // A publisher finishing after overflow observes abort too. Preserve the
    // first failure rather than replacing it with that secondary rejection.
    throw failed ? failure : error;
  } finally {
    accepting = false;
    abort.abort();
    // A source can be awaiting publication when the iterator returns. Release
    // those waits before joining it, while keeping original publisher work owned.
    rejectAcknowledgements();
    signal.removeEventListener("abort", notifyAbort);
    await execution;
    for (const work of pending) {
      try {
        await observePrivatePromise(work);
      } catch { /* The first failure is retained above. */ }
    }
    queue.length = 0;
  }
}
