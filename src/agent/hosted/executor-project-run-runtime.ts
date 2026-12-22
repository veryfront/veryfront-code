import { encodeProjectRunOutput } from "./project-run-output-stream.ts";
import { bindProjectRuntimeSignal } from "./project-runtime-signal.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { createHash, Hash } from "node:crypto";
import type { ExecutorOperation, ExecutorOperationContext } from "../executor/channel.ts";
import type { InstalledExecutorRuntime } from "./executor-runtime-install.ts";
import {
  type ExecutorProjectRunInstall,
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "./executor-runtime-install-schema.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { snapshotRuntimeConfigurationReference } from "../runtime/runtime-configuration-reference.ts";
import {
  type CapturedProjectConfiguration,
  snapshotCapturedProjectConfiguration,
} from "#veryfront/server/project-env/captured-configuration.ts";
import {
  chainPrivatePromise,
  createPrivateDeferred,
  observePrivatePromise,
  resolvePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";

const freeze = Object.freeze, keys = Object.keys, hasOwn = Object.hasOwn, now = Date.now.bind(Date);
const Controller = AbortController, anySignal = AbortSignal.any.bind(AbortSignal);
const apply = Reflect.apply, hashUpdate = Hash.prototype.update, hashDigest = Hash.prototype.digest;
function requestDigest(raw: string): string {
  const hash = createHash("sha256");
  apply(hashUpdate, hash, [raw, "utf8"]);
  return apply(hashDigest, hash, ["hex"]) as string;
}
const referenceFields = [
  "version",
  "projectId",
  "environmentId",
  "releaseId",
  "deploymentId",
  "configurationId",
] as const;
const requestFields = new Set([
  "executionAttemptId",
  "schema_snapshot_protocol",
  "runId",
  "canonicalRunId",
  "kind",
  "target",
  "projectId",
  "runtimeAgUiEndpoint",
  "runtimeTargetKind",
  "runtimeTargetEnvironmentId",
  "runtimeTargetBranchId",
  "deadlineAt",
  "attempt",
  "config",
  "input",
  "parentRunId",
  "rootRunId",
  "resume",
  "runtimeConfiguration",
]);

/** Executor-only, one attempt per installation. The fixed image supplies execution; invocation frames cannot supply executable code or environment values. */
export function createExecutorProjectRunRuntime(options: {
  input: ExecutorProjectRunInstall;
  configuration: CapturedProjectConfiguration;
  signal: AbortSignal;
  execute(
    request: Readonly<Record<string, JsonValue>>,
    configuration: CapturedProjectConfiguration,
    signal: AbortSignal,
    rawBody: string,
  ): Promise<JsonValue>;
}): InstalledExecutorRuntime {
  const input = parseExecutorInstallation(getExecutorProjectRunInstallSchema(), options.input);
  const reference = snapshotRuntimeConfigurationReference(input.runtimeConfiguration);
  const configuration = snapshotCapturedProjectConfiguration(options.configuration, reference);
  freeze(configuration.variables);
  const runProject = <T>(operation: () => T): T =>
    runWithTrustedProjectEnv(configuration.variables, {
      projectId: configuration.projectId,
      projectSlug: configuration.projectSlug,
      environmentId: configuration.environmentId,
    }, operation);
  const execute = options.execute.bind(options), lifetime = new Controller();
  const ownerSignal = options.signal;
  const signal = anySignal([ownerSignal, lifetime.signal]);
  const settled = createPrivateDeferred<void>();
  let consumed = false,
    closed = false,
    execution: Promise<JsonValue> | undefined,
    closing: Promise<void> | undefined;
  const unavailable = () => new Error("Captured project run execution unavailable");
  function close(): Promise<void> {
    if (closing) return closing;
    closed = true;
    closing = chainPrivatePromise(resolvePrivatePromise(), async () => {
      if (execution) {
        try {
          await observePrivatePromise(execution);
        } catch { /* Execution error is delivered to its caller. */ }
      }
    });
    lifetime.abort(unavailable());
    ownerSignal.removeEventListener("abort", abort);
    void chainPrivatePromise(closing, settled.resolve, settled.reject);
    return closing;
  }
  function abort() {
    void chainPrivatePromise(close(), () => {}, () => {});
  }
  ownerSignal.addEventListener("abort", abort, { once: true });
  if (ownerSignal.aborted) abort();
  const operations = createPrivateMap<string, ExecutorOperation>();
  operations.set("project.run.execute", {
    mode: "stream",
    handle(value, context: ExecutorOperationContext) {
      if (
        closed || consumed || signal.aborted || context.signal.aborted ||
        context.deadline <= now() ||
        context.binding.allocationId !== input.binding.allocationId ||
        context.binding.invocationId !== input.binding.invocationId ||
        context.binding.generation !== input.binding.generation
      ) throw unavailable();
      const snapshot = snapshotBoundedJsonValue(value);
      if (
        !snapshot.success || !snapshot.value || typeof snapshot.value !== "object" ||
        Array.isArray(snapshot.value)
      ) throw unavailable();
      const envelope = snapshot.value;
      if (
        keys(envelope).length !== 2 || !hasOwn(envelope, "attemptId") ||
        !hasOwn(envelope, "rawBody") || envelope.attemptId !== input.attemptId ||
        typeof envelope.rawBody !== "string" ||
        requestDigest(envelope.rawBody) !== input.requestSha256
      ) throw unavailable();
      let parsed: unknown;
      try {
        parsed = JSON.parse(envelope.rawBody as string);
      } catch {
        throw unavailable();
      }
      const body = snapshotBoundedJsonValue(parsed);
      if (
        !body.success || !body.value || typeof body.value !== "object" || Array.isArray(body.value)
      ) throw unavailable();
      const request = body.value;
      if (
        keys(request).some((key) => !requestFields.has(key)) ||
        request.executionAttemptId !== input.attemptId || request.runId !== input.runId ||
        request.canonicalRunId !== input.canonicalRunId ||
        request.projectId !== reference.projectId ||
        request.kind !== input.kind || request.target !== input.target ||
        request.runtimeTargetKind !== "environment" ||
        request.runtimeTargetEnvironmentId !== reference.environmentId ||
        request.runtimeTargetBranchId != null
      ) throw unavailable();
      const selected = snapshotRuntimeConfigurationReference(request.runtimeConfiguration);
      if (referenceFields.some((key) => selected[key] !== reference[key])) throw unavailable();
      request.runtimeConfiguration = selected as JsonValue;
      freeze(request);
      // Consume synchronously, before authored callbacks or awaits. Retries cannot repeat side effects.
      consumed = true;
      const call = bindProjectRuntimeSignal(anySignal([signal, context.signal]), runProject);
      const executionSignal = call.signal;
      execution = chainPrivatePromise(resolvePrivatePromise(), async () => {
        try {
          executionSignal.throwIfAborted();
          const result = await runProject(() =>
            execute(request, configuration, executionSignal, envelope.rawBody as string)
          );
          executionSignal.throwIfAborted();
          // The stream owns data-only validation against the supported output byte budget.
          // Request-oriented node/depth limits would reject valid task results here.
          return result;
        } finally {
          call.dispose();
        }
      });
      return encodeProjectRunOutput(execution);
    },
  });
  return { operations, close, settled: settled.promise };
}
