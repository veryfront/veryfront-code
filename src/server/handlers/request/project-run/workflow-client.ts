import { agentRegistry } from "#veryfront/agent/composition/index.ts";
import { requireHostPrivateApiHttps } from "#veryfront/config/host-api-base.ts";
import { INPUT_VALIDATION_FAILED } from "#veryfront/errors";
import type { Schema } from "#veryfront/extensions/schema/index.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import {
  createWorkflowClient,
  hasEventWaitSupport,
  RedisBackend,
  type WorkflowClientConfig,
} from "#veryfront/workflow";
import { ControlPlaneWorkflowBackend } from "#veryfront/workflow/backends/control-plane/index.ts";
import type {
  CONTROL_PLANE_DECISION,
  CONTROL_PLANE_OWNED_START,
} from "#veryfront/workflow/dsl/validation.ts";
import type { ProjectRunExecuteHandlerDeps } from "../project-run-execute.handler.ts";
import type { ProjectRunExecuteRequest } from "./contract.ts";
import { createWorkflowProgressStore } from "./workflow-progress-store.ts";
import {
  projectWorkflowRedisConfig,
  type ProjectWorkflowRedisTargetScope,
  projectWorkflowRedisUrl,
  projectWorkflowRetentionPrefix,
} from "./workflow-redis.ts";
import {
  redisWorkflowRetentionStores,
  sweepExpiredWorkflowRunsWhenDue,
  workflowRetentionSweepKey,
} from "../workflow-run-retention.ts";
import type { WorkflowEventWaitView, WorkflowRunView } from "./workflow-wait.ts";

interface WorkflowStartHandle {
  runId: string;
  settled?(): Promise<void>;
}

export interface WorkflowClientView {
  readonly statePersistence?: "durable" | "ephemeral";
  /** False when the durable backend cannot save event and delay waits. */
  readonly persistsEventWaits?: boolean;
  /**
   * No other dispatch can observe this run, so the one that executes it waits until it settles or
   * stops between two steps. The control plane ends the request, or the workflow its own timeout.
   */
  readonly staysAttached?: boolean;
  register(workflow: unknown): void;
  start(
    workflowId: string,
    input: unknown,
    options?: { runId?: string; [CONTROL_PLANE_OWNED_START]?: true },
  ): Promise<WorkflowStartHandle>;
  getRun(runId: string): Promise<WorkflowRunView | null>;
  getBackend?(): { isLocked?(runId: string): Promise<boolean> };
  /** Continue a durable run that paused at a safe boundary. */
  resume?(runId: string): Promise<void>;
  getPendingEventWaits?(runId: string): Promise<WorkflowEventWaitView[]>;
  resumeChildRuns?(
    runId: string,
    expectedBoundary: ReadonlyArray<{ nodeId: string; runIds: string[]; waitInstanceId: string }>,
  ): Promise<boolean>;
  approve?(
    runId: string,
    approvalId: string,
    approver: string,
    comment?: string,
    data?: unknown,
  ): Promise<unknown>;
  reject?(
    runId: string,
    approvalId: string,
    approver: string,
    comment?: string,
    data?: unknown,
  ): Promise<unknown>;
  /** Resolves with the workflow client's `PublishEventOutcome`. */
  publishEvent?(runId: string, eventName: string, payload?: unknown): Promise<string>;
  retryEventDelivery?(runId: string, eventName: string): Promise<boolean>;
  getApprovalManager?(): {
    [CONTROL_PLANE_DECISION]?(
      runId: string,
      approvalId: string,
      decision: { approved: boolean; approver: string; comment?: string; data?: unknown },
      targets: readonly string[],
    ): Promise<void>;
    checkExpiredApprovals(runId?: string): Promise<void>;
    /** The `responseSchema` a decision's `data` must satisfy, or undefined when none is declared. */
    getResponseSchema?(runId: string, approvalId: string): Promise<Schema<unknown> | undefined>;
  };
  getEventWaitManager?(): { checkExpiredEventWaits(runId?: string): Promise<void> };
  cancel(runId: string): Promise<void>;
  /**
   * Positive only for locally owned execution whose underlying operation has stopped.
   * Settled runs keep this evidence only with `executor.retainExecutionStopEvidence`.
   */
  waitForExecutionStopped?(runId: string): Promise<boolean>;
  destroy(): Promise<void>;
}

export type RuntimeWorkflowClientOptions = {
  projectId: string;
  /** Set when the control plane keeps this run's progress. */
  openProgressBackend?: () => Promise<ControlPlaneWorkflowBackend>;
} & ProjectWorkflowRedisTargetScope;

/** The backend of a run whose progress the control plane keeps. */
export function createProgressBackendOpener(input: {
  request: ProjectRunExecuteRequest;
  apiUrl: string;
  authToken: string;
  eventToken: string | undefined;
  deps: Pick<ProjectRunExecuteHandlerDeps, "sleep">;
}): () => Promise<ControlPlaneWorkflowBackend> {
  const { request, authToken, eventToken, deps } = input;
  return async () => {
    const { canonicalRunId } = request;
    if (!eventToken || !canonicalRunId) {
      throw INPUT_VALIDATION_FAILED.create({
        detail:
          "Workflow progress in the control plane requires a run identity and its event token",
      });
    }
    const apiUrl = requireHostPrivateApiHttps(input.apiUrl);
    return await ControlPlaneWorkflowBackend.open({
      runId: request.runId,
      token: authToken,
      store: createWorkflowProgressStore({
        apiUrl,
        runId: canonicalRunId,
        eventToken,
        fetch: createVeryfrontApiOriginBoundOutboundFetch(apiUrl),
        sleep: deps.sleep,
      }),
    });
  };
}

/** Exported for tests that run a workflow through its real store. */
export async function createRuntimeWorkflowClient(
  config: WorkflowClientConfig | undefined,
  options: RuntimeWorkflowClientOptions,
): Promise<WorkflowClientView> {
  const clientConfig = withRuntimeStepRegistries(config);
  // The control plane chose where this run keeps its progress. Never fall back to another store:
  // a run that is already there would start from nothing.
  if (options.openProgressBackend) {
    const backend = await options.openProgressBackend();
    return Object.assign(createWorkflowClient({ ...clientConfig, backend, debug: config?.debug }), {
      statePersistence: "durable" as const,
      persistsEventWaits: hasEventWaitSupport(backend),
      staysAttached: true,
    });
  }
  const redisUrl = projectWorkflowRedisUrl(options.projectId, options);
  if (!redisUrl) {
    return Object.assign(createWorkflowClient(clientConfig), {
      statePersistence: "ephemeral" as const,
    });
  }

  const backend = new RedisBackend({
    url: redisUrl,
    ...projectWorkflowRedisConfig(options.projectId, options),
    debug: config?.debug,
  });
  if (backend.initialize) {
    await backend.initialize();
  }
  // Run state has no TTL; at most one sweep an hour per Redis server and scope deletes finished
  // runs. The sweep runs in the background and never throws.
  const retentionScope = projectWorkflowRetentionPrefix(options.projectId, options);
  void sweepExpiredWorkflowRunsWhenDue(
    workflowRetentionSweepKey(redisUrl, retentionScope),
    redisWorkflowRetentionStores(redisUrl, retentionScope),
    Date.now(),
  );

  return Object.assign(createWorkflowClient({ ...clientConfig, backend, debug: config?.debug }), {
    statePersistence: "durable" as const,
    persistsEventWaits: hasEventWaitSupport(backend),
  });
}

export function withRuntimeStepRegistries(config?: WorkflowClientConfig): WorkflowClientConfig {
  return {
    ...config,
    executor: {
      ...config?.executor,
      stepExecutor: {
        ...config?.executor?.stepExecutor,
        agentRegistry: config?.executor?.stepExecutor?.agentRegistry ?? agentRegistry,
        toolRegistry: config?.executor?.stepExecutor?.toolRegistry ?? toolRegistry,
      },
    },
  };
}
