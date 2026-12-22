import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { isAbsolute, join, relative, sep } from "node:path";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { filterPrivateArray } from "#veryfront/security/private-array.ts";
import {
  chainPrivatePromise as chain,
  createPrivateDeferred,
  observePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import type {
  ProjectAgentRuntimeAgentSource,
  ProjectAgentRuntimeDiscovery,
} from "#veryfront/agent/project/agent-runtime.ts";
import type { RuntimeAgentMarkdownDefinition } from "#veryfront/agent/runtime/agent-definition.ts";
import { getRuntimeAgentEntrypointSchema } from "#veryfront/agent/runtime/agent-invocation-contract.ts";
import type { ExecutorOperation, ExecutorOperationContext } from "../executor/channel.ts";
import { type ExecutorBinding, getExecutorBindingSchema } from "../executor/protocol.ts";
import { warmExecutorProjectToolSchemas } from "#veryfront/agent/hosted/executor-project-tools.ts";
import { warmExecutorToolSchemas } from "#veryfront/agent/hosted/executor-tool-schema.ts";
import {
  discoveryFailureCode,
  discoverySuccess,
  EXECUTOR_DISCOVERY_MAX_AGENTS,
  ExecutorDiscoveryError,
  type ExecutorDiscoverySource,
  executorSourcePolicyOperation,
  getExecutorAgentDefinitionSchema,
  getExecutorAgentDescribeRequestSchema,
  getExecutorAgentDescribeResultSchema,
  getExecutorAgentDescriptionSchema,
  getExecutorDiscoveryAgentSourceSchema,
  getExecutorDiscoveryCandidatesSchema,
  getExecutorDiscoveryDescriptionSchema,
  getExecutorDiscoveryIdSchema,
  getExecutorDiscoveryRequestSchema,
  getExecutorDiscoverySourceSchema,
  getExecutorSourcePolicyResultSchema,
  parseDiscoveryData,
} from "#veryfront/agent/hosted/executor-discovery-schema.ts";

const apply = Reflect.apply;
const MapConstructor = Map;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapClear = Map.prototype.clear;
const mapSize = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
const abortController = AbortController.prototype.abort;
const addEventListener = EventTarget.prototype.addEventListener;
const removeEventListener = EventTarget.prototype.removeEventListener;

export interface ExecutorDiscoveryBackend {
  load(signal: AbortSignal): Promise<ProjectAgentRuntimeDiscovery>;
  /** Own partial setup even when load throws before returning a runtime. */
  cleanup(runtime: ProjectAgentRuntimeDiscovery | undefined): Promise<void>;
}

export interface ExecutorDiscoveryOptions {
  binding: ExecutorBinding;
  source: ExecutorDiscoverySource;
  projectDir: string;
  agentSource?: ProjectAgentRuntimeAgentSource;
  defaultAgentId?: string;
  /** Trusted exact source selection, not a discovery request parameter. */
  agentEntrypoint?: { path: string };
  signal: AbortSignal;
  /** Local dependency injection; never populated from the protocol. */
  backend?: ExecutorDiscoveryBackend;
  /** Trusted image-owned scope for authored cleanup, including abort-triggered retirement. */
  runWithProjectEnvironment?: <T>(fn: () => T) => T;
}

export interface ExecutorDiscovery {
  readonly operations: ReadonlyMap<string, ExecutorOperation>;
  readonly signal: AbortSignal;
  /** Local-only access for the next runtime.prepare stage. */
  getRuntime(): ProjectAgentRuntimeDiscovery;
  /**
   * Retain original runtime work before cleanup starts, including work spawned
   * by retained startup after cancellation. Tasks must not await discovery
   * operations, close(), or settled; those can themselves await cleanup.
   */
  retainRuntimeTask(task: Promise<unknown>): void;
  /** Resolves after discovery, retained runtime work, and partial-resource cleanup settle. */
  readonly settled: Promise<void>;
  close(): Promise<void>;
}

function assertDiscoveryLocalPath(localPath: string): void {
  if (localPath === ".." || localPath.startsWith(`..${sep}`) || isAbsolute(localPath)) {
    throw new ExecutorDiscoveryError("AGENT_NOT_FOUND");
  }
}

/**
 * One allocation's executor-local metadata owner. Construction does not load
 * project configuration. Cleanup is not a process-reuse guarantee: the owning
 * session must destroy the executor after this allocation.
 */
export function createExecutorDiscovery(input: ExecutorDiscoveryOptions): ExecutorDiscovery {
  const binding = Object.freeze(parseDiscoveryData(getExecutorBindingSchema(), input.binding));
  const source = Object.freeze(
    parseDiscoveryData(getExecutorDiscoverySourceSchema(), input.source),
  );
  const agentSource = parseDiscoveryData(
    getExecutorDiscoveryAgentSourceSchema(),
    input.agentSource ?? "auto",
  );
  const defaultId = input.defaultAgentId === undefined
    ? undefined
    : parseDiscoveryData(getExecutorDiscoveryIdSchema(), input.defaultAgentId);
  const agentEntrypoint = input.agentEntrypoint === undefined
    ? undefined
    : Object.freeze(parseDiscoveryData(getRuntimeAgentEntrypointSchema(), input.agentEntrypoint));
  if (agentEntrypoint && !defaultId) {
    throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_INVALID_INPUT");
  }
  if (
    typeof input.projectDir !== "string" || !isAbsolute(input.projectDir) ||
    !(input.signal instanceof AbortSignal)
  ) throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_INVALID_INPUT");
  // Materialize every schema that can be reached after project code runs before
  // project modules can replace the process intrinsics. Project agents execute in
  // this dedicated executor and may patch collection prototypes; lazy schema
  // construction after that point would let those patches alter validation.
  const agentDefinitionSchema = getExecutorAgentDefinitionSchema();
  const discoveryRequestSchema = getExecutorDiscoveryRequestSchema();
  const agentDescribeRequestSchema = getExecutorAgentDescribeRequestSchema();
  const agentDescriptionSchema = getExecutorAgentDescriptionSchema();
  const sourcePolicyResultSchema = getExecutorSourcePolicyResultSchema();
  getExecutorAgentDescribeResultSchema();
  const discoveryDescriptionSchema = getExecutorDiscoveryDescriptionSchema();
  warmExecutorToolSchemas();
  warmExecutorProjectToolSchemas();
  const projectDir = input.projectDir;
  const runProject = input.runWithProjectEnvironment ?? (<T>(fn: () => T): T => fn());
  const lifetime = new AbortController();
  const settled = createPrivateDeferred<void>();
  void chain(settled.promise, () => {}, () => {});
  let tail: Promise<void> = Promise.resolve();
  let backend = input.backend;
  let loadStarted = false;
  let discovered = false;
  let setupFailed = false;
  let runtime: ProjectAgentRuntimeDiscovery | undefined;
  let closing: Promise<void> | undefined;
  let cleanupStarted = false;
  const runtimeTasks = createPrivateSet<Promise<void>>();
  const definitions = new MapConstructor<string, RuntimeAgentMarkdownDefinition>();
  const helpers = () => import("#veryfront/agent/project/agent-runtime.ts");

  function assertActive() {
    if (lifetime.signal.aborted) throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_CLOSED");
  }
  function close(): Promise<void> {
    if (closing !== undefined) return closing;
    // Memoize before synchronous abort listeners can reenter close().
    closing = chain(tail, async () => {
      try {
        // Re-read after each batch: retained startup may reserve producer work
        // after cancellation, before its own promise settles.
        while (runtimeTasks.size > 0) {
          for (const task of runtimeTasks) await task;
        }
        cleanupStarted = true;
        if (loadStarted && backend) {
          const cleanupBackend = backend;
          await observePrivatePromise(runProject(() => cleanupBackend.cleanup(runtime)));
        }
      } catch {
        throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_CLEANUP_FAILED");
      } finally {
        runtime = undefined;
        apply(mapClear, definitions, []);
      }
    });
    void chain(closing, settled.resolve, settled.reject);
    apply(removeEventListener, input.signal, ["abort", onAbort]);
    apply(abortController, lifetime, []);
    return closing;
  }
  const onAbort = () => {
    void chain(close(), () => {}, () => {});
  };
  apply(addEventListener, input.signal, ["abort", onAbort, { once: true }]);
  if (input.signal.aborted) onAbort();

  async function discover() {
    assertActive();
    if (runtime && discovered) return runtime;
    if (!backend) {
      const { createNodeExecutorDiscoveryBackend } = await import("./executor-discovery-node.ts");
      assertActive();
      backend = createNodeExecutorDiscoveryBackend({
        projectDir,
        cacheKey: privateJsonStringify(binding),
        agentEntrypoint,
      });
    }
    loadStarted = true;
    try {
      runtime = await observePrivatePromise(backend.load(lifetime.signal));
      assertActive();
      if (agentEntrypoint && (runtime.agentEntrypointErrors ?? runtime.errors).length > 0) {
        throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_FAILED");
      }
      // Validate the whole catalog before publishing local or wire access.
      const module = await observePrivatePromise(helpers());
      parseDiscoveryData(
        getExecutorDiscoveryCandidatesSchema(),
        module.getProjectAgentRuntimeAgentIdCandidates(runtime),
        true,
      );
      discovered = true;
    } catch (error) {
      setupFailed = true;
      throw error;
    }
    return runtime;
  }

  async function describeAgent(discovery: ProjectAgentRuntimeDiscovery, agentId: string) {
    if (agentEntrypoint && agentId !== defaultId) {
      throw new ExecutorDiscoveryError("AGENT_NOT_FOUND");
    }
    const module = await observePrivatePromise(helpers());
    const checkSelector = () => {
      if (agentEntrypoint && module.hasDiscoverySelectorDrift(discovery, agentId)) {
        throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_INVALID_OUTPUT");
      }
    };
    checkSelector();
    const cached = apply(mapGet, definitions, [agentId]) as
      | RuntimeAgentMarkdownDefinition
      | undefined;
    if (cached) return cached;
    if ((apply(mapSize, definitions, []) as number) >= EXECUTOR_DISCOVERY_MAX_AGENTS) {
      throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_BUSY");
    }
    const found = apply(mapGet, discovery.agents, [agentId]) as ReturnType<
      ProjectAgentRuntimeDiscovery["agents"]["get"]
    >;
    let definition: RuntimeAgentMarkdownDefinition;
    if (found && module.doesProjectAgentRuntimeAgentMatchSource(found, agentSource)) {
      const projected = await observePrivatePromise(module.runWithProjectAgentRuntime(
        discovery,
        () => module.createRuntimeAgentDefinitionFromAgent(found),
      ));
      definition = { ...projected, id: agentId };
    } else {
      if (agentEntrypoint || agentSource === "code") {
        throw new ExecutorDiscoveryError("AGENT_NOT_FOUND");
      }
      const files = await import("#veryfront/agent/runtime/agent-definition-files.ts");
      const lookup = { baseDir: projectDir, id: agentId };
      if (!files.resolveRuntimeAgentDefinitionsDirInputSchema.safeParse(lookup).success) {
        throw new ExecutorDiscoveryError("AGENT_NOT_FOUND");
      }
      try {
        // The standalone service helper searches ancestors for source-layout
        // compatibility. An executor must attribute only its bound source.
        const { realpath, readFile } = await import("node:fs/promises");
        const root = await realpath(projectDir);
        const file = await realpath(join(root, "agents", `${agentId}.md`));
        const localPath = relative(root, file);
        assertDiscoveryLocalPath(localPath);
        const { parseRuntimeAgentMarkdownDefinition } = await import(
          "#veryfront/agent/runtime/agent-definition.ts"
        );
        definition = parseRuntimeAgentMarkdownDefinition({
          id: agentId,
          content: await readFile(file, "utf8"),
        });
      } catch (error) {
        if (
          error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT"
        ) throw new ExecutorDiscoveryError("AGENT_NOT_FOUND");
        throw error;
      }
    }
    assertActive();
    const parseDefinition = () => {
      const parsed = parseDiscoveryData(agentDefinitionSchema, definition, true);
      if (parsed.id !== agentId) {
        throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_INVALID_OUTPUT");
      }
      return parsed;
    };
    const parsed = parseDefinition();
    // Project callbacks may have changed the selector during projection.
    checkSelector();
    apply(mapSet, definitions, [agentId, parsed]);
    return parsed;
  }

  async function execute(
    context: ExecutorOperationContext,
    operation: () => Promise<JsonValue>,
  ): Promise<JsonValue> {
    if (
      context.binding.allocationId !== binding.allocationId ||
      context.binding.generation !== binding.generation ||
      context.binding.invocationId !== binding.invocationId
    ) return { ok: false, code: "EXECUTOR_DISCOVERY_BINDING_MISMATCH" };
    if (lifetime.signal.aborted) return { ok: false, code: "EXECUTOR_DISCOVERY_CLOSED" };
    const onCancel = () => {
      void chain(close(), () => {}, () => {});
    };
    apply(addEventListener, context.signal, ["abort", onCancel, { once: true }]);
    const work = chain(tail, async () => {
      if (context.signal.aborted || Date.now() >= context.deadline) {
        onCancel();
        throw new ExecutorDiscoveryError("ABORTED");
      }
      assertActive();
      const value = await observePrivatePromise(operation());
      assertActive();
      if (context.signal.aborted || Date.now() >= context.deadline) {
        onCancel();
        throw new ExecutorDiscoveryError("ABORTED");
      }
      return value;
    });
    tail = chain(work, () => {}, () => {});
    if (context.signal.aborted) onCancel();
    try {
      return await work;
    } catch (error) {
      const code = lifetime.signal.aborted ? "ABORTED" : discoveryFailureCode(error);
      if (
        setupFailed || code === "EXECUTOR_DISCOVERY_FAILED" ||
        code === "EXECUTOR_DISCOVERY_INVALID_OUTPUT" ||
        code === "ABORTED"
      ) {
        try {
          await close();
        } catch {
          return { ok: false, code: "EXECUTOR_DISCOVERY_CLEANUP_FAILED" };
        }
      }
      return { ok: false, code };
    } finally {
      apply(removeEventListener, context.signal, ["abort", onCancel]);
    }
  }

  const operations = new MapConstructor<string, ExecutorOperation>([
    ["discovery.describe", {
      mode: "unary",
      handle(value, context) {
        return execute(context, async () => {
          parseDiscoveryData(discoveryRequestSchema, value);
          const discovery = await observePrivatePromise(discover());
          const module = await observePrivatePromise(helpers());
          const allCandidates = module.getProjectAgentRuntimeAgentIdCandidates(discovery);
          const candidates = agentEntrypoint
            ? {
              codeAgentIds: filterPrivateArray(
                allCandidates.codeAgentIds,
                (id) => id === defaultId,
              ),
              markdownAgentIds: filterPrivateArray(
                allCandidates.markdownAgentIds,
                (id) => id === defaultId,
              ),
            }
            : allCandidates;
          const defaultAgentId = defaultId ??
            module.resolveSingleProjectAgentRuntimeAgentId({ candidates, source: agentSource });
          if (!defaultAgentId) throw new ExecutorDiscoveryError("CONFIG_INVALID");
          const definition = await observePrivatePromise(describeAgent(discovery, defaultAgentId));
          return discoverySuccess(
            parseDiscoveryData(discoveryDescriptionSchema, {
              source,
              candidates,
              defaultAgentId,
              definition,
              errorCount: discovery.errors.length,
            }, true),
          );
        });
      },
    }],
    [executorSourcePolicyOperation, {
      mode: "unary",
      handle(value, context) {
        return execute(context, async () => {
          const request = parseDiscoveryData(agentDescribeRequestSchema, value);
          if (agentEntrypoint && request.agentId !== defaultId) {
            throw new ExecutorDiscoveryError("AGENT_NOT_FOUND");
          }
          const runtime = await observePrivatePromise(discover());
          await observePrivatePromise(describeAgent(runtime, request.agentId));
          const result = parseDiscoveryData(sourcePolicyResultSchema, {
            ok: true,
            value: { source, policy: runtime.sourceIntegrationPolicy },
          }, true);
          if (!result.ok) throw new ExecutorDiscoveryError(result.code);
          return discoverySuccess(result.value);
        });
      },
    }],
    ["agent.describe", {
      mode: "unary",
      handle(value, context) {
        return execute(context, async () => {
          const request = parseDiscoveryData(agentDescribeRequestSchema, value);
          if (agentEntrypoint && request.agentId !== defaultId) {
            throw new ExecutorDiscoveryError("AGENT_NOT_FOUND");
          }
          const discovery = await observePrivatePromise(discover());
          const definition = await observePrivatePromise(describeAgent(discovery, request.agentId));
          return discoverySuccess(
            parseDiscoveryData(agentDescriptionSchema, { source, definition }, true),
          );
        });
      },
    }],
  ]);
  return {
    operations,
    signal: lifetime.signal,
    settled: settled.promise,
    close,
    retainRuntimeTask(task) {
      if (cleanupStarted) throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_CLOSED");
      const retained = chain(task, () => {}, () => {});
      runtimeTasks.add(retained);
      void chain(retained, () => runtimeTasks.delete(retained));
    },
    getRuntime() {
      assertActive();
      if (!runtime || !discovered) throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_NOT_READY");
      return runtime;
    },
  };
}
