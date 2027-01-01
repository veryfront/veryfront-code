import {
  getHostedChatRuntimeOverridesSchema,
  getStudioRuntimeEnvironmentContext,
} from "../hosted/chat-request.ts";
import { executorNodeClock } from "../hosted/executor-node-deadline.ts";
import type { HostedExecutorSessionClock } from "../hosted/executor-session.ts";
import type { ReadBrokerCredential } from "./runtime-admission-transport.ts";
import { claimManagedBrokerAdmission } from "./managed-broker-admission.ts";
import { registerHostedPersonActionCapability } from "./person-action-broker.ts";
import { getCanonicalRunStatus } from "../conversation/durable.ts";
import {
  createManagedBrokerPersistence,
  type ManagedBrokerRunSnapshot,
} from "../hosted/managed-broker-persistence.ts";
import { createManagedBrokerProjectState } from "../hosted/managed-broker-project-state.ts";
import { sameHostedExecutorOwner } from "../hosted/executor-session-schema.ts";
import { verifyHostedRuntimeSourceBinding } from "../hosted/runtime-source-binding.ts";
import type { ManagedExecutorStartInput } from "../hosted/managed-executor-broker.ts";
import type { ExecutorInitialCheckpointState } from "../hosted/executor-checkpoint-state.ts";
import {
  getExecutorRuntimePrepareRequestSchema,
  parseRuntimePreparationData,
} from "../hosted/executor-runtime-prepare-schema.ts";
import { BrokerIngressError, type BrokerRuntimeAgentIngress } from "./broker-ingress.ts";
import { createCanonicalAdmissionManagedBrokerHandler } from "./managed-broker-handler.ts";
import {
  type ManagedBrokerRunScope,
  resolveManagedBrokerRunScope,
} from "./publication-run-scope.ts";

type Start = Omit<
  ManagedExecutorStartInput,
  "state" | "persistence" | "bindSessionOwnedWork"
>;
type HandlerOptions<T> = Parameters<typeof createCanonicalAdmissionManagedBrokerHandler<T>>[0];

/**
 * Signed canonical admission with API-owned lifecycle, append cursors and persistence.
 * The API consumes the live dispatch once before deployment preparation or allocation.
 * The deployment supplies executor/image/model/tool policy, never application callbacks.
 * This does not advertise a protocol. Publication runs need `accountAgentPublications`
 * and the API's signed binding to their execution home, release, agent and person.
 */
export function createCanonicalManagedBrokerHandler<T>(
  options: Omit<HandlerOptions<T>, "prepare"> & {
    apiUrl: string;
    /** Host UTC clock used before consuming the signed dispatch. */
    clock?: Pick<HostedExecutorSessionClock, "now">;
    resolveProvider(modelId: string): string;
    fetch?: typeof globalThis.fetch;
    /** Read the broker workload token for each admission. Never pass this reader to project code. */
    readBrokerCredential?: ReadBrokerCredential;
    toolCallAdmissions?: true;
    runtimeObservations?: true;
    /**
     * Serve account-agent publication runs in the consuming account's execution
     * home. Off by default: a broker without it serves only runs whose agent
     * comes from their own project, plus non-publication connected runs.
     */
    accountAgentPublications?: true;
    prepareExecutor(input: {
      ingress: BrokerRuntimeAgentIngress<T>;
      /** Broker-held owner of this run; never executor data. */
      runScope: ManagedBrokerRunScope;
      signal: AbortSignal;
    }): Promise<{
      start: Start;
      messages: Awaited<ReturnType<HandlerOptions<T>["prepare"]>>["messages"];
      executionSignal: AbortSignal;
      /** Synchronously cancel pending host work before waiting for executor retirement. */
      cancelExecution?: () => void;
      /** Register an owned API result key before its input events can reach the control plane. */
      beforeApiToolInput?(input: { toolCallId: string; toolName: string }): void;
      initialCheckpoints?: ExecutorInitialCheckpointState;
      latestConversationUserText?: (signal: AbortSignal) => Promise<string | null>;
      cleanup?: () => Promise<void>;
    }>;
  },
) {
  // Capture host policy and transport before accepting requests.
  const { apiUrl, fetch: transport, prepareExecutor, resolveProvider } = options;
  const readBrokerCredential = options.readBrokerCredential;
  const clock = options.clock ?? executorNodeClock;
  const now = clock.now.bind(clock);
  const onExecutionError = options.onExecutionError?.bind(options);
  const toolCallAdmissions = options.toolCallAdmissions === true;
  const runtimeObservations = options.runtimeObservations === true;
  const accountAgentPublications = options.accountAgentPublications === true;
  const resolveIngressOptions = options.resolveIngressOptions;
  return createCanonicalAdmissionManagedBrokerHandler({
    broker: options.broker,
    responseMode: options.responseMode,
    maxActiveRuns: options.maxActiveRuns,
    signal: options.signal,
    inferenceApiBaseUrl: options.inferenceApiBaseUrl,
    knowledgeApiBaseUrl: apiUrl,
    approvalApiBaseUrl: options.approvalApiBaseUrl ?? apiUrl,
    approvalFetch: options.approvalFetch ?? transport,
    resolveIngressOptions: (input) => ({
      ...resolveIngressOptions(input),
      pauseApiBaseUrl: apiUrl,
      pauseFetch: transport,
    }),
    onExecutionError,
    async prepare({ ingress, signal }) {
      const run = ingress.executor.run;
      const assertLiveDeadline = () => {
        if (run.effectiveDeadlineAt === undefined) return;
        const deadline = Date.parse(run.effectiveDeadlineAt);
        if (!Number.isFinite(deadline) || deadline <= now()) {
          throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
        }
      };
      assertLiveDeadline();
      // Decide the run's owner before any API read, so a refused publication
      // never consumes its single-use admission.
      const runScope = resolveManagedBrokerRunScope(ingress, accountAgentPublications);
      const authority = ingress.privateAuthority;
      const negotiated = authority.projectEventPersistence;
      const cursor = negotiated ?? run.eventCursor;
      if (negotiated && options.responseMode !== "sse") {
        throw new BrokerIngressError(503, "BROKER_UNAVAILABLE");
      }
      const sourceProject = ingress.executor.sourceProject ?? run.project;
      const source = ingress.executor.agentSource;
      // Old admissions cannot supply guessed zero cursors or borrow a legacy projection.
      if (!cursor || !authority.terminalAuthToken || source.type === "branch") {
        throw new BrokerIngressError(503, "BROKER_UNAVAILABLE");
      }
      const sourceToken = authority.sourceAuthToken ??
        (sourceProject.projectId === run.project.projectId ? authority.apiAuthToken : undefined);
      if (!sourceToken) throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
      // A shared source cannot borrow ambient model authority from its host.
      // The API supplies a separate inference credential for the consuming run.
      if (sourceProject.projectId !== run.project.projectId && !authority.inferenceAuthToken) {
        throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
      }
      const lifecycle = await getCanonicalRunStatus({
        apiUrl,
        authToken: authority.apiAuthToken,
        runId: run.runId,
        canonicalRunId: cursor.canonicalRunId,
        abortSignal: signal,
        fetch: transport,
      });
      signal.throwIfAborted();
      // The API claims and transitions a resumed run before signing its dispatch.
      // A durable wait therefore belongs to an already-paused segment, even if
      // an old signed request still carries its previous resume decision.
      if (!["pending", "running"].includes(lifecycle.status)) {
        throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
      }
      assertLiveDeadline();
      try {
        await claimManagedBrokerAdmission({
          readBrokerCredential,
          apiUrl,
          authToken: authority.apiAuthToken,
          terminalAuthToken: authority.terminalAuthToken,
          projectId: run.project.projectId,
          runId: run.runId,
          canonicalRunId: cursor.canonicalRunId,
          latestEventId: cursor.latestEventId,
          latestExternalEventSequence: cursor.latestExternalEventSequence,
          timeoutMs: run.effectiveDeadlineAt === undefined
            ? undefined
            : Math.max(0, Date.parse(run.effectiveDeadlineAt) - now()),
          signal,
          fetch: transport,
        });
        assertLiveDeadline();
      } catch (error) {
        assertLiveDeadline();
        try {
          onExecutionError?.(error, run.runId);
        } catch { /* Diagnostics cannot own admission. */ }
        throw error;
      }
      const snapshot: ManagedBrokerRunSnapshot = {
        ...cursor,
        runId: run.runId,
        conversationId: run.conversationId,
        messageId: run.messageId,
        status: lifecycle.status,
        ...(ingress.executor.runtimeConfiguration
          ? { runtimeConfiguration: ingress.executor.runtimeConfiguration }
          : {}),
      };
      const prepared = await prepareExecutor({ ingress, runScope, signal });
      let persistence: ReturnType<typeof createManagedBrokerPersistence> | undefined;
      let cleanupPromise: Promise<void> | undefined;
      const cleanup = () =>
        cleanupPromise ??= (async () => {
          const errors: unknown[] = [];
          try {
            await persistence?.cleanup();
          } catch (error) {
            errors.push(error);
          }
          try {
            await prepared.cleanup?.();
          } catch (error) {
            errors.push(error);
          }
          if (errors.length) throw new AggregateError(errors, "Managed preparation cleanup failed");
        })();
      try {
        signal.throwIfAborted();
        prepared.executionSignal.throwIfAborted();
        const { start } = prepared;
        const execution = start.installation.grant.execution;
        if (
          !sameHostedExecutorOwner(start.installation.owner, ingress.executor.owner) ||
          verifyHostedRuntimeSourceBinding(
            start.installation.source,
            ingress.executor.agentSource,
          ) ||
          start.installation.owner.scopeKind !== "project" ||
          start.installation.owner.projectId !== sourceProject.projectId ||
          start.installation.grant.agentId !== run.agentId ||
          start.prepare.agentId !== run.agentId ||
          (ingress.executor.agentEntrypoint &&
            start.installation.agentEntrypoint?.path !== ingress.executor.agentEntrypoint.path) ||
          execution.kind !== "canonical" || execution.projectId !== run.project.projectId ||
          execution.runId !== run.runId || execution.conversationId !== run.conversationId ||
          execution.messageId !== run.messageId ||
          (execution.userId !== undefined && execution.userId !== run.requestedByUserId) ||
          (execution.projectSlug !== undefined && execution.projectSlug !== run.project.projectSlug)
        ) throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
        persistence = createManagedBrokerPersistence({
          apiUrl,
          runEventToken: authority.runEventToken,
          completionAuthToken: authority.apiAuthToken,
          terminalAuthToken: authority.terminalAuthToken,
          terminalOwner: negotiated ? "api" : "runtime",
          run: snapshot,
          modelId: start.prepare.modelId ?? start.installation.grant.defaultModelId,
          resolveProvider,
          fetch: transport,
          ...(toolCallAdmissions
            ? { toolCallAdmissions: { projectId: run.project.projectId } }
            : {}),
          ...(runtimeObservations
            ? { runtimeObservations: { projectId: run.project.projectId } }
            : {}),
        });
        // A published agent's tools may act for the bound person, only through this broker:
        // the writer token and workload credential stay here, never in executor data.
        if (
          runScope.scopeKind === "account-agent-publication" && readBrokerCredential &&
          persistence.admitToolCall
        ) {
          registerHostedPersonActionCapability(persistence.admitToolCall, {
            apiUrl,
            writerToken: authority.runEventToken,
            readBrokerCredential,
            signal: prepared.executionSignal,
            ...(transport ? { fetch: transport } : {}),
          });
        }
        const state = createManagedBrokerProjectState({
          apiUrl,
          authToken: sourceToken,
          projectId: sourceProject.projectId,
          releaseId: source.releaseId,
          agentId: run.agentId,
          fetch: transport,
          latestConversationUserText: prepared.latestConversationUserText,
          environmentContext: getStudioRuntimeEnvironmentContext(ingress.executor.input),
        });
        const { serverResolvedResumeToolCall: _adapterResume, ...prepare } = start.prepare;
        const resume = ingress.executor.input.resumeToolCall;
        const overrides = getHostedChatRuntimeOverridesSchema().safeParse(
          ingress.executor.input.forwardedProps?.runtimeOverrides,
        );

        return {
          messages: prepared.messages,
          executionSignal: prepared.executionSignal,
          cancelExecution: prepared.cancelExecution?.bind(prepared),
          start: {
            ...start,
            prepare: parseRuntimePreparationData(getExecutorRuntimePrepareRequestSchema(), {
              ...prepare,
              ...(overrides.success && overrides.data.filterStreamedPII === true
                ? { filterStreamedPII: true }
                : {}),
              ...(resume ? { serverResolvedResumeToolCall: resume } : {}),
            }),
            installation: {
              ...start.installation,
              grant: {
                ...start.installation.grant,
                execution: {
                  ...execution,
                  userId: run.requestedByUserId ?? undefined,
                  projectSlug: run.project.projectSlug,
                },
              },
            },
            state,
            persistence: { ...prepared.initialCheckpoints, ...persistence },
            bindSessionOwnedWork: persistence.bindSessionOwnedWork,
            model: { ...start.model, runEventSink: persistence.modelRunEventSink },
            tools: { ...start.tools, admitToolCall: persistence.admitToolCall },
          },
          output: {
            write(chunk) {
              if (chunk.type === "tool-input-start" || chunk.type === "tool-input-available") {
                prepared.beforeApiToolInput?.({
                  toolCallId: chunk.toolCallId,
                  toolName: chunk.toolName,
                });
              }
              return persistence!.output.write(chunk);
            },
            finish: persistence.output.finish.bind(persistence.output),
          },
          ...(negotiated ? { eventPersistence: negotiated.mode } : {}),
          cleanup,
        };
      } catch (error) {
        try {
          await cleanup();
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            "Managed preparation failed during cleanup",
          );
        }
        throw error;
      }
    },
  });
}
