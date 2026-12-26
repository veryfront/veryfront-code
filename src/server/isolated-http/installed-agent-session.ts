import type { CapturedProjectConfiguration } from "../project-env/captured-configuration.ts";
import type { RuntimeConfigurationReference } from "#veryfront/agent/runtime/runtime-configuration-reference.ts";
import { createInstalledConfigurationRegistry } from "./installed-configuration-registry.ts";
import { EXECUTOR_MAX_TIMEOUT_MS } from "#veryfront/agent/executor/protocol.ts";
import { executorNodeClock } from "#veryfront/agent/hosted/executor-node-deadline.ts";
import type { HostedExecutorSessionOptions } from "#veryfront/agent/hosted/executor-session.ts";
import { APPROVAL_WAIT_ALLOWANCE_MS } from "#veryfront/agent/hosted/approval-wait-budget.ts";
import {
  getHostedExecutorAllocationRequestSchema,
  getHostedExecutorIdentifierSchema,
  getHostedExecutorImageSchema,
  parseHostedExecutorData,
} from "#veryfront/agent/hosted/executor-session-schema.ts";
import {
  BrokerIngressError,
  type BrokerRuntimeAgentExecutorInput,
} from "#veryfront/agent/service/broker-ingress.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { getExecutorHttpApplicationConfigurationSchema } from "./application-configuration.ts";
import type { InstalledHttpBrokerOptions } from "./installed-http-broker.ts";

type Session = Omit<HostedExecutorSessionOptions, "createOperations"> & {
  readonly runtimeConfiguration?: RuntimeConfigurationReference;
};

/** Trusted native deployment registry and transport for captured project releases. */
export type InstalledProjectAgentSessionOptions =
  & Pick<
    InstalledHttpBrokerOptions,
    | "installations"
    | "configurationReferences"
    | "expectedBrokerInstanceId"
    | "allocator"
    | "connectTransport"
    | "observeAttachment"
  >
  & Pick<Session, "ownerSignal" | "clock" | "requestTimeoutMs" | "cleanupTimeoutMs">
  & {
    /**
     * Whole allocation budget, including preparation; default five minutes. A run that may wait
     * on a person's approval card does not spend it while it waits (see `approvalWaits`).
     */
    lifetimeMs?: number;
    /** Default thirty seconds, clamped to the whole allocation and signed run deadline. */
    preparationMs?: number;
    /** Distinct opt-in for captured authored-execution env delivery, never ambient HTTP inheritance. */
    projectExecutionConfigurationVersion?: 1;
  };

/**
 * Resolve registered source metadata after signature verification, then select
 * a digest-pinned session after live dispatch admission. This selects session
 * data, not execution authority.
 * HTTP-app variables stay in the broker and are never part of the result.
 *
 * @param options Host-owned registry, scoped allocator and authenticated transport.
 * @returns A session resolver with a signature-gated `resolveBoundSource` metadata lookup.
 * See the self-hosting guide for canonical authorization, budgets and shutdown.
 */
export function createInstalledProjectAgentSessionResolver(
  options: InstalledProjectAgentSessionOptions,
) {
  const brokerId = getHostedExecutorIdentifierSchema().parse(options.expectedBrokerInstanceId);
  const lifetimeMs = options.lifetimeMs ?? 300_000;
  const preparationMs = options.preparationMs ?? 30_000;
  for (const limit of [lifetimeMs, preparationMs]) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > EXECUTOR_MAX_TIMEOUT_MS) {
      throw new TypeError("Invalid installed agent session budget");
    }
  }
  const snapshot = snapshotBoundedJsonValue(options.installations);
  if (
    !snapshot.success || !Array.isArray(snapshot.value) || snapshot.value.length < 1 ||
    snapshot.value.length > 64
  ) {
    throw new TypeError("Invalid installed project release registry");
  }
  const configured = options.projectExecutionConfigurationVersion;
  if (
    (configured !== undefined && configured !== 1) ||
    (options.configurationReferences !== undefined) !== (configured === 1)
  ) {
    throw new TypeError("Mixed project execution configuration capability");
  }
  const configurations = new WeakMap<object, CapturedProjectConfiguration>();
  const captured = options.configurationReferences === undefined
    ? undefined
    : createInstalledConfigurationRegistry(snapshot.value, options.configurationReferences);
  const registry = new Map<string, string>();
  const key = (projectId: string, environmentId: string, releaseId: string) =>
    JSON.stringify([projectId, environmentId, releaseId]);
  for (const entry of snapshot.value) {
    if (
      !entry || typeof entry !== "object" || Array.isArray(entry) ||
      Object.keys(entry).length !== 2 ||
      !("image" in entry) || !("configuration" in entry)
    ) throw new TypeError("Invalid installed project release");
    const parsedImage = getHostedExecutorImageSchema().safeParse(entry.image);
    if (!parsedImage.success) throw new TypeError("Installed agent image must be digest pinned");
    const parsedConfig = getExecutorHttpApplicationConfigurationSchema().safeParse(
      entry.configuration,
    );
    if (!parsedConfig.success) throw new TypeError("Invalid installed project release identity");
    const image = parsedImage.data;
    const config = parsedConfig.data;
    const identity = key(config.projectId, config.environmentId, config.releaseId);
    if (registry.has(identity) && registry.get(identity) !== image) {
      throw new TypeError("Ambiguous installed project release");
    }
    registry.set(identity, image);
  }
  const clock = options.clock ?? executorNodeClock;
  const ownerSignal = options.ownerSignal;
  const allocator = options.allocator;
  const connectTransport = options.connectTransport.bind(options);
  const observeAttachment = options.observeAttachment?.bind(options);
  const requestTimeoutMs = options.requestTimeoutMs;
  const cleanupTimeoutMs = options.cleanupTimeoutMs;
  const select = (input: {
    sourceProject: BrokerRuntimeAgentExecutorInput["run"]["project"];
    requestedSource: BrokerRuntimeAgentExecutorInput["agentSource"];
    runtimeConfiguration?: BrokerRuntimeAgentExecutorInput["runtimeConfiguration"];
  }) => {
    const project = input.sourceProject, source = input.requestedSource;
    if (
      source.type !== "release" || project.runtimeTargetKind !== "environment" ||
      !project.runtimeTargetEnvironmentId ||
      (project.sourceTargetEnvironmentId &&
        project.sourceTargetEnvironmentId !== project.runtimeTargetEnvironmentId)
    ) return undefined;
    let reference: BrokerRuntimeAgentExecutorInput["runtimeConfiguration"];
    let image: string | undefined;
    let configuration: CapturedProjectConfiguration | undefined;
    if (captured) {
      try {
        const selected = captured.select(input.runtimeConfiguration);
        reference = selected.reference;
        if (
          reference.projectId !== project.projectId ||
          reference.environmentId !== project.runtimeTargetEnvironmentId ||
          reference.releaseId !== source.releaseId
        ) return undefined;
        image = selected.image;
        configuration = selected.configuration;
      } catch {
        return undefined;
      }
    } else {
      if (input.runtimeConfiguration !== undefined) return undefined;
      image = registry.get(
        key(project.projectId, project.runtimeTargetEnvironmentId, source.releaseId),
      );
    }
    return image === undefined ? undefined : {
      image,
      ...(configuration ? { configuration } : {}),
      ...(reference ? { runtimeConfiguration: reference } : {}),
      source: { type: "release" as const, releaseId: source.releaseId },
    };
  };
  const resolveBoundSource = (input: Parameters<typeof select>[0]) => select(input)?.source;
  const resolve = (
    executor: BrokerRuntimeAgentExecutorInput,
    signal: AbortSignal,
    /**
     * The run may wait on a person's approval card (a published agent acting for its person):
     * its allocation reaches up to one card wait past the budget, never past the run's own
     * deadline, and the budget pauses while a wait is held.
     */
    sessionOptions?: { approvalWaits?: true },
  ): Session => {
    signal.throwIfAborted();
    ownerSignal?.throwIfAborted();
    const project = executor.sourceProject ?? executor.run.project;
    if (executor.owner.scopeKind !== "project" || executor.owner.projectId !== project.projectId) {
      throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
    }
    const selection = select({
      sourceProject: project,
      requestedSource: executor.agentSource,
      runtimeConfiguration: executor.runtimeConfiguration,
    });
    if (!selection) throw new BrokerIngressError(503, "BROKER_UNAVAILABLE");
    const { image, source } = selection;
    const now = Math.floor(clock.now());
    // A run without its own deadline is bounded by the host's budget alone.
    const deadline = executor.run.effectiveDeadlineAt === undefined
      ? now + EXECUTOR_MAX_TIMEOUT_MS
      : Date.parse(executor.run.effectiveDeadlineAt);
    const budgetDeadlineAt = Math.min(now + lifetimeMs, deadline);
    if (!Number.isFinite(budgetDeadlineAt) || budgetDeadlineAt <= clock.now()) {
      throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
    }
    const hardDeadlineAt = sessionOptions?.approvalWaits
      ? Math.min(
        budgetDeadlineAt + APPROVAL_WAIT_ALLOWANCE_MS,
        deadline,
        // The session's own ceiling, which a budget near it would otherwise pass.
        now + EXECUTOR_MAX_TIMEOUT_MS,
      )
      : budgetDeadlineAt;
    const request = parseHostedExecutorData(getHostedExecutorAllocationRequestSchema(), {
      allocationId: crypto.randomUUID(),
      invocationId: crypto.randomUUID(),
      owner: { scopeKind: "project", projectId: project.projectId },
      source: { type: "release", releaseId: source.releaseId },
      executionProfile: "project-tools",
      requestedAt: now,
      prepareDeadlineAt: Math.min(now + preparationMs, budgetDeadlineAt),
      hardDeadlineAt,
    });
    const session = {
      request,
      expectedBrokerInstanceId: brokerId,
      expectedImage: image,
      ...(selection.runtimeConfiguration
        ? { runtimeConfiguration: selection.runtimeConfiguration }
        : {}),
      allocator,
      connectTransport,
      clock,
      ...(hardDeadlineAt > budgetDeadlineAt ? { budgetDeadlineAt } : {}),
      preparationSignal: signal,
      ...(ownerSignal === undefined ? {} : { ownerSignal }),
      ...(observeAttachment === undefined ? {} : { observeAttachment }),
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
      ...(cleanupTimeoutMs === undefined ? {} : { cleanupTimeoutMs }),
    };
    if (selection.configuration) configurations.set(session, selection.configuration);
    return selection.runtimeConfiguration ? Object.freeze(session) : session;
  };
  return Object.freeze(
    Object.assign(resolve, {
      resolveBoundSource,
      getProjectExecutionConfiguration(session: Session) {
        return configurations.get(session);
      },
      confirmProjectExecutionConfiguration(reference: RuntimeConfigurationReference) {
        if (configured !== 1 || !captured) {
          throw new TypeError("Project execution configuration unavailable");
        }
        return captured.select(reference).reference;
      },
    }),
  );
}
