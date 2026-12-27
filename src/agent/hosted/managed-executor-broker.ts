import {
  getHostedPersonActionCapability,
  lendApprovalWaitHold,
} from "./person-action-capability.ts";
import type { CapturedProjectConfiguration } from "#veryfront/server/project-env/captured-configuration.ts";
import { createExecutorConfigurationOperation } from "./executor-configuration-transport.ts";
import { holdToolApprovalWaits } from "./tool-approval-wait.ts";
import type { ToolApprovalGate } from "#veryfront/tool/approval.ts";
import {
  getHostedProjectToolApprovalCapability,
  inheritHostedToolApprovalCapability,
} from "./tool-approval-capability.ts";
import {
  type AdmitExecutorToolCall,
  getToolCallAdmissionOwner,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import {
  activateHostedAgentPauseCapability,
  inheritHostedAgentPauseCapability,
} from "./manual-pause-credential.ts";
import {
  hasTrustedPlatformSource,
  inheritTrustedPlatformSource,
} from "#veryfront/tool/platform-source-provenance.ts";
import {
  hasTrustedHostToolProvenance,
  inheritTrustedHostToolProvenance,
} from "#veryfront/tool/host-tool-provenance.ts";
import {
  intersectSourceIntegrationPolicies,
  parseSourceIntegrationPolicyManifest,
  type SourceIntegrationPolicyManifest,
} from "#veryfront/integrations/source-policy.ts";
import { snapshotOwnDataRecords } from "#veryfront/security/own-data-record.ts";
import {
  createExecutorSkillObservation,
  type ExecutorSkillObservation,
} from "#veryfront/agent/hosted/executor-skill-observation.ts";
import { reserveExecutorToolMetadata } from "#veryfront/agent/hosted/executor-tool-schema.ts";
import type {
  TrustedManagedRuntime,
  TrustedManagedRuntimeFactory,
} from "#veryfront/agent/hosted/trusted-managed-runtime-contract.ts";
import {
  EXECUTOR_PROJECT_TOOL_SOURCE_ID,
  type ExecutorProjectToolInstall,
  type ExecutorRuntimeInstall,
  getExecutorProjectToolInstallSchema,
  getExecutorRuntimeInstallSchema,
  parseExecutorInstallation,
} from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import type { AgentRunEventSink } from "#veryfront/runtime/model-call-context.ts";
import { getRuntimeObservationWriterScope } from "#veryfront/runtime/runtime-observation-carrier.ts";
import type { RuntimeAgentMarkdownDefinition } from "../runtime/agent-definition.ts";
import type { HostedKnowledgeExecutionContext } from "#veryfront/agent/hosted/chat-runtime-tool-assembly.ts";
import type { AgentModelRuntimeResolver } from "../runtime/model-transport.ts";
import {
  createExecutorOperationGate,
  type ExecutorOperationGate,
} from "../executor/operation-gate.ts";
import type { ExecutorBinding } from "../executor/protocol.ts";
import type { HostedChatRuntimeAgent } from "#veryfront/agent/hosted/chat-runtime-contract.ts";
import {
  createHostedExecutorSessionPool,
  type HostedExecutorSessionPoolOptions,
} from "#veryfront/agent/hosted/executor-session-pool.ts";
import {
  createHostedExecutorSessionClock,
  type HostedExecutorOwnedWork,
  type HostedExecutorSession,
  type HostedExecutorSessionCloseResult,
  type HostedExecutorSessionOptions,
} from "#veryfront/agent/hosted/executor-session.ts";
import {
  getHostedExecutorAllocationRequestSchema,
  type HostedExecutorAllocationRequest,
  parseHostedExecutorData,
  sameHostedExecutorOwner,
} from "#veryfront/agent/hosted/executor-session-schema.ts";
import { verifyHostedRuntimeSourceBinding } from "#veryfront/agent/hosted/runtime-source-binding.ts";
import {
  ExecutorRuntimePreparationError,
  type ExecutorRuntimePrepareRequest,
  type ExecutorRuntimePrepareResult,
  getExecutorRuntimePrepareRequestSchema,
  getExecutorRuntimePrepareResultSchema,
  isExecutorRuntimePreparationFailureCode,
  parseRuntimePreparationData,
} from "#veryfront/agent/hosted/executor-runtime-prepare-schema.ts";
import {
  ExecutorDiscoveryError,
  executorSourcePolicyOperation,
  getExecutorAgentDescribeResultSchema,
  getExecutorSourcePolicyResultSchema,
  parseDiscoveryData,
} from "#veryfront/agent/hosted/executor-discovery-schema.ts";
import { ExecutorAgentError } from "#veryfront/agent/hosted/executor-agent-schema.ts";
import { createExecutorHostedChatRuntimeAgent } from "#veryfront/agent/hosted/executor-agent-bridge.ts";
import { getManagedToolResultFence } from "./managed-tool-result-fence.ts";
import {
  createEphemeralHostedExecutorModelBroker,
  createHostedExecutorModelBroker,
} from "#veryfront/agent/hosted/executor-model-dispatch.ts";
import type { ExecutorModelGrant } from "#veryfront/agent/hosted/executor-model-grant.ts";
import {
  createExecutorToolBroker,
  type ExecutorToolCapability,
} from "#veryfront/agent/hosted/executor-tool-bridge.ts";
import {
  type ExecutorToolLimits,
  executorToolLimits,
} from "#veryfront/agent/hosted/executor-tool-schema.ts";
import { createExecutorPersistenceBroker } from "#veryfront/agent/hosted/executor-persistence-bridge.ts";
import { executorInitialCheckpointsOperation } from "#veryfront/agent/hosted/executor-checkpoint-state.ts";
import { createExecutorStateBroker } from "#veryfront/agent/hosted/executor-state-bridge.ts";
import { executorStateOperations } from "#veryfront/agent/hosted/executor-state-schema.ts";
import type { ExecutorOperation } from "../executor/channel.ts";
import { getRunIdentity } from "#veryfront/runtime/run-identity.ts";
import { inheritTerminalRunControl } from "../runtime/terminal-run-control.ts";

type SessionInput = Omit<HostedExecutorSessionOptions, "createOperations">;
type InstallInput = Omit<ExecutorRuntimeInstall, "binding">;
type PersistenceInput = Omit<
  Parameters<typeof createExecutorPersistenceBroker>[0],
  "expectedBinding" | "capabilityIds"
>;
type StateInput = Omit<
  Parameters<typeof createExecutorStateBroker>[0],
  | "expectedBinding"
  | "capabilityIds"
  | "agentId"
  | "projectId"
  | "branchId"
  | "projectSteeringSource"
  | "allowedToolNames"
>;

/** Prepared executor handle with broker-owned execution and retirement. */
export interface ManagedExecutorRuntime {
  readonly definition: RuntimeAgentMarkdownDefinition;
  readonly modelId: string;
  readonly runtimeKind: "framework";
  readonly agent: HostedChatRuntimeAgent;
  readonly settled: Promise<void>;
  /** Session lifetime, including lease expiry and broker shutdown. */
  readonly signal: AbortSignal;
  readonly accepted: boolean;
  /** Broker-only work; must not await this runtime's close or settled promise. */
  runOwned<T>(operation: () => Promise<T>): Promise<T>;
  accept(ownership: { kind: "request" } | { kind: "execution"; signal?: AbortSignal }): void;
  close(reason?: "completed" | "canceled"): Promise<HostedExecutorSessionCloseResult>;
}

declare const preparedSourceBrand: unique symbol;
/** Broker-private single-use source-session capability. JSON copies carry no authority. */
export type ManagedExecutorPreparedSource = Readonly<{ [preparedSourceBrand]: true }>;

type PreparedSourceRecord = {
  session: HostedExecutorSession;
  request: HostedExecutorAllocationRequest;
  installation: ExecutorProjectToolInstall;
  expectedImage: string;
  expectedBrokerInstanceId: string;
  clock: NonNullable<SessionInput["clock"]>;
  definition: RuntimeAgentMarkdownDefinition;
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  owner: { revoke?: () => void };
  used: boolean;
};

/**
 * Trusted per-invocation source, model, tool, persistence, and state authority.
 * Broker model limits, provider tools, and tool capabilities must not exceed
 * the corresponding installed grant. Direct startup validates before allocation;
 * prepared sources expose no host capabilities until final validation.
 */
export interface ManagedExecutorStartInput {
  /** Consume an authenticated project-only discovery session from this broker exactly once. */
  preparedSource?: ManagedExecutorPreparedSource;
  /** Trusted ingress configuration; never selected by a project protocol message. */
  trustedRuntime?: {
    projectToolNames: readonly string[];
    /** Host-admitted API caller tools; never read from a project protocol request. */
    callerToolNames?: readonly string[];
    sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
    /** Broker-owned token for hosted framework knowledge retrieval. Never sent to the executor. */
    hostedKnowledgeAuthToken?: string;
    /** Broker-owned Veryfront API origin for hosted framework knowledge retrieval. */
    hostedKnowledgeApiUrl?: string;
  };
  /** Bind canonical persistence to the admitted session before readiness work starts. */
  bindSessionOwnedWork?: (owner: HostedExecutorOwnedWork) => void;
  session: SessionInput;
  installation: InstallInput;
  prepare: ExecutorRuntimePrepareRequest;
  model: {
    resolver: AgentModelRuntimeResolver;
    grant: ExecutorModelGrant;
    runEventSink?: AgentRunEventSink;
    /** Trusted API rollout opt-in, never selected by executor or project payloads. */
    modelCallCaptureReceipts?: true;
  };
  tools: {
    /** Complete trusted inventory, including project-local tools, before selector resolution. */
    catalog: ReadonlyMap<string, { readonly ownerAgentId?: string; readonly shortName?: string }>;
    sources: ReadonlyMap<string, ExecutorToolCapability>;
    maxCalls: number;
    maxConcurrent: number;
    limits?: Parameters<typeof createExecutorToolBroker>[0]["limits"];
    admitToolCall?: AdmitExecutorToolCall;
  };
  persistence: PersistenceInput;
  state: StateInput;
}
type ManagedExecutorOperationInput =
  & Pick<
    ManagedExecutorStartInput,
    "model" | "persistence" | "state"
  >
  & { tools: ManagedExecutorStartInput["tools"] & { limits: ExecutorToolLimits } };

/** Process admission and shutdown limits for a managed broker. */
export type ManagedExecutorBrokerOptions = Omit<
  HostedExecutorSessionPoolOptions,
  "createSession"
>;

/** Compose an executor pool with authenticated installation and operation gates. */
export function createManagedExecutorBroker(
  options: ManagedExecutorBrokerOptions,
  trustedRuntimeFactory?: TrustedManagedRuntimeFactory,
) {
  if (trustedRuntimeFactory !== undefined && typeof trustedRuntimeFactory !== "function") {
    throw new TypeError("Invalid trusted runtime composition");
  }
  const pool = createHostedExecutorSessionPool(options);
  const preparedSources = new WeakMap<ManagedExecutorPreparedSource, PreparedSourceRecord>();

  async function prepareSource(input: {
    session: SessionInput;
    configuration?: CapturedProjectConfiguration;
    installation: Omit<ExecutorProjectToolInstall, "binding" | "limits"> & {
      limits?: Partial<ExecutorToolLimits>;
    };
  }) {
    if (!trustedRuntimeFactory) throw new TypeError("Source preparation requires a trusted broker");
    const request = parseHostedExecutorData(
      getHostedExecutorAllocationRequestSchema(),
      input.session.request,
    );
    if (request.executionProfile !== "project-tools") {
      throw new TypeError("Source preparation requires the project-tools execution profile");
    }
    const expectedImage = input.session.expectedImage;
    const expectedBrokerInstanceId = input.session.expectedBrokerInstanceId;
    const validationBinding = {
      allocationId: request.allocationId,
      invocationId: request.invocationId,
      generation: 1,
    };
    const installation = parseExecutorInstallation(getExecutorProjectToolInstallSchema(), {
      ...input.installation,
      limits: executorToolLimits(input.installation.limits),
      binding: validationBinding,
    });
    if (
      !sameHostedExecutorOwner(installation.owner, request.owner) ||
      verifyHostedRuntimeSourceBinding(request.source, installation.source)
    ) throw new TypeError("Source preparation does not match its session");
    let configuration: CapturedProjectConfiguration | undefined;
    if (installation.projectExecutionConfiguration) {
      const { snapshotCapturedProjectConfiguration } = await import(
        "#veryfront/server/project-env/captured-configuration.ts"
      );
      configuration = snapshotCapturedProjectConfiguration(
        input.configuration,
        installation.projectExecutionConfiguration.reference,
      );
    } else if (input.configuration !== undefined) {
      throw new TypeError("Unbound project execution configuration");
    }
    const clock = input.session.clock ?? createHostedExecutorSessionClock(Date.now());
    const owner: PreparedSourceRecord["owner"] = {};
    const session = pool.start({
      ...input.session,
      request,
      clock,
      createOperations: (binding) => ({
        operations: configuration
          ? new Map([[
            "project.configuration",
            createExecutorConfigurationOperation(
              binding,
              configuration.configurationId,
              configuration,
            ),
          ]])
          : new Map(),
        revoke: () => owner.revoke?.(),
      }),
    });
    try {
      const channel = await session.ready;
      session.signal.throwIfAborted();
      const binding = session.binding;
      if (!binding) throw new TypeError("Source preparation is not bound");
      const installed = parseExecutorInstallation(getExecutorProjectToolInstallSchema(), {
        ...installation,
        binding: toChannelBinding(binding),
      });
      assertExecutorInstallationAcknowledgement(
        await channel.request("runtime.install", installed),
      );
      const description = parseDiscoveryData(
        getExecutorAgentDescribeResultSchema(),
        await channel.request("agent.describe", { agentId: installed.context.agentId }),
        true,
      );
      if (!description.ok) throw new ExecutorDiscoveryError(description.code);
      if (
        description.value.definition.id !== installed.context.agentId ||
        verifyHostedRuntimeSourceBinding(installed.source, description.value.source)
      ) throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_INVALID_OUTPUT");
      const sourcePolicy = parseDiscoveryData(
        getExecutorSourcePolicyResultSchema(),
        await channel.request(executorSourcePolicyOperation, {
          agentId: installed.context.agentId,
        }),
        true,
      );
      if (!sourcePolicy.ok) throw new ExecutorDiscoveryError(sourcePolicy.code);
      if (verifyHostedRuntimeSourceBinding(installed.source, sourcePolicy.value.source)) {
        throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_INVALID_OUTPUT");
      }
      session.signal.throwIfAborted();
      const capability = Object.freeze({}) as ManagedExecutorPreparedSource;
      preparedSources.set(capability, {
        session,
        request,
        installation: installed,
        expectedImage,
        expectedBrokerInstanceId,
        clock,
        definition: description.value.definition,
        sourceIntegrationPolicy: sourcePolicy.value.policy,
        owner,
        used: false,
      });
      return Object.freeze({
        capability,
        definition: structuredClone(description.value.definition),
        sourceIntegrationPolicy: structuredClone(sourcePolicy.value.policy),
        signal: session.signal,
        settled: session.settled,
        runOwned: session.runOwned.bind(session),
        close: () => {
          preparedSources.delete(capability);
          return session.close("canceled");
        },
      });
    } catch (error) {
      await session.close("canceled");
      throw error;
    }
  }

  async function start(
    input: ManagedExecutorStartInput,
    lifecycle: { onAdmitted?(settled: Promise<void>): void } = {},
  ) {
    const prepared = input.preparedSource === undefined
      ? undefined
      : preparedSources.get(input.preparedSource);
    if (input.preparedSource !== undefined && (!prepared || prepared.used)) {
      throw new TypeError("Source preparation is unavailable");
    }
    if (prepared) prepared.used = true;
    try {
      prepared?.session.signal.throwIfAborted();
      return await startPrepared(input, lifecycle, prepared);
    } catch (error) {
      if (prepared) await prepared.session.close("canceled");
      throw error;
    }
  }

  async function startPrepared(
    input: ManagedExecutorStartInput,
    lifecycle: { onAdmitted?(settled: Promise<void>): void } = {},
    preparedSource?: PreparedSourceRecord,
  ): Promise<ManagedExecutorRuntime> {
    if (Boolean(trustedRuntimeFactory) !== (input.trustedRuntime !== undefined)) {
      throw new TypeError("Trusted runtime configuration requires its dedicated broker entrypoint");
    }
    const request = parseHostedExecutorData(
      getHostedExecutorAllocationRequestSchema(),
      input.session.request,
    );
    if (
      preparedSource &&
      (JSON.stringify(request) !== JSON.stringify(preparedSource.request) ||
        input.session.expectedImage !== preparedSource.expectedImage ||
        input.session.expectedBrokerInstanceId !== preparedSource.expectedBrokerInstanceId)
    ) throw new TypeError("Source preparation ownership cannot change");
    const clock = preparedSource?.clock ?? input.session.clock ??
      createHostedExecutorSessionClock(Date.now());
    // Generation one is used only to validate local operation descriptors.
    // Actual authority is rebuilt against the allocator's authenticated binding.
    const validationBinding: ExecutorBinding = {
      allocationId: request.allocationId,
      generation: 1,
      invocationId: request.invocationId,
    };
    let installation = parseExecutorInstallation(getExecutorRuntimeInstallSchema(), {
      ...input.installation,
      binding: validationBinding,
    });
    const prepare = parseRuntimePreparationData(
      getExecutorRuntimePrepareRequestSchema(),
      input.prepare,
    );
    const selectedModelId = prepare.modelId ?? installation.grant.defaultModelId;
    assertManagedExecutorSessionInstallation(installation, request, prepare);
    const allowedModelIds = new Set(installation.grant.models.map((model) => model.id));
    const operationInput = snapshotOperationInput(input);
    constrainInstalledOperationGrants(operationInput, installation);
    installation = parseExecutorInstallation(getExecutorRuntimeInstallSchema(), installation);
    const trusted = input.trustedRuntime === undefined
      ? undefined
      : snapshotTrustedRuntime(input.trustedRuntime, installation, operationInput);
    const bindSessionOwnedWork = input.bindSessionOwnedWork;
    const runtimeObservationWriter = getRuntimeObservationWriterScope(
      operationInput.model.runEventSink,
    );
    const canonicalRunId = runtimeObservationWriter?.canonicalRunId ??
      getRunIdentity(operationInput.model.runEventSink);
    assertExecutorObservationWriter(installation, runtimeObservationWriter);
    assertExecutorToolAdmission(installation, operationInput);
    assertExecutorSessionWorkBinder(installation, operationInput, bindSessionOwnedWork);
    const skillObservation = createExecutorSkillObservation();
    // Validate every trusted capability before reserving pool admission.
    buildBrokerOperations(
      validationBinding,
      new AbortController().signal,
      operationInput,
      installation,
      allowedModelIds,
      selectedModelId,
      skillObservation,
    );

    let gate: ExecutorOperationGate | undefined;
    let localRuntime: TrustedManagedRuntime | undefined;
    const session = preparedSource?.session ?? pool.start({
      ...input.session,
      request,
      clock,
      createOperations(binding, signal) {
        if (trusted) {
          return {
            operations: new Map<string, ExecutorOperation>(),
            revoke() {
              gate?.revoke();
              void localRuntime?.close().catch(() => {});
            },
          };
        }
        const channelBinding = toChannelBinding(binding);
        const operations = buildBrokerOperations(
          channelBinding,
          signal,
          operationInput,
          installation,
          allowedModelIds,
          selectedModelId,
          skillObservation,
        );
        gate = createExecutorOperationGate({
          binding: channelBinding,
          signal,
          operations,
          preparationOperations: new Set([
            ...Object.values(executorStateOperations),
            executorInitialCheckpointsOperation,
          ].filter((name) => operations.has(name))),
        });
        return { operations: gate.operations, revoke: gate.revoke };
      },
    });
    if (preparedSource) {
      preparedSource.owner.revoke = () => {
        gate?.revoke();
        void localRuntime?.close().catch(() => {});
      };
    }
    try {
      session.signal.throwIfAborted();
      bindSessionOwnedWork?.(session.runOwned.bind(session));
      lifecycle.onAdmitted?.(session.settled);
      const channel = await session.ready;
      const binding = session.binding;
      if (!binding || (!trusted && !gate)) throw new Error("Managed executor session is not bound");
      const channelBinding = toChannelBinding(binding);
      const installRequest = parseExecutorInstallation(getExecutorRuntimeInstallSchema(), {
        ...installation,
        binding: channelBinding,
      });
      let definition: RuntimeAgentMarkdownDefinition;
      if (preparedSource) {
        if (!trusted) throw new TypeError("Prepared source requires a trusted runtime");
        const expected = parseExecutorInstallation(getExecutorProjectToolInstallSchema(), {
          ...trusted.projectInstallation,
          binding: channelBinding,
        });
        if (JSON.stringify(expected) !== JSON.stringify(preparedSource.installation)) {
          throw new TypeError("Prepared project-tool authority cannot change");
        }
        trusted.sourceIntegrationPolicy = intersectSourceIntegrationPolicies(
          preparedSource.sourceIntegrationPolicy,
          trusted.sourceIntegrationPolicy,
        );
        definition = structuredClone(preparedSource.definition);
      } else {
        const installed = await channel.request(
          "runtime.install",
          trusted
            ? {
              ...trusted.projectInstallation,
              binding: channelBinding,
            }
            : installRequest,
        );
        assertExecutorInstallationAcknowledgement(installed);
        const description = parseDiscoveryData(
          getExecutorAgentDescribeResultSchema(),
          await channel.request("agent.describe", { agentId: prepare.agentId }),
          true,
        );
        if (!description.ok) throw new ExecutorDiscoveryError(description.code);
        if (
          description.value.definition.id !== prepare.agentId ||
          verifyHostedRuntimeSourceBinding(installation.source, description.value.source) !==
            undefined
        ) throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_INVALID_OUTPUT");
        definition = description.value.definition;
      }
      /** Every route to the run's approval gate waits on this session's budget hold. */
      const holdSessionApprovalWaits = (approvalGate: ToolApprovalGate) =>
        holdToolApprovalWaits(approvalGate, session, {
          now: () => clock.now(),
          setTimeout: (callback, ms) => setTimeout(callback, ms),
          clearTimeout: (handle) => clearTimeout(handle as number),
        });
      if (trusted) {
        activateHostedAgentPauseCapability(input, session.signal);
        // Opened by the broker only for a bound publication run; keyed by its admission writer.
        // A wait on the person's approval card pauses this session's run budget, within its
        // hard deadline, so an approval the person gives in time is not lost to the budget; a
        // wait the session cannot outlast ends before it stops, so the run can report it.
        const personActions = lendApprovalWaitHold(
          getHostedPersonActionCapability(operationInput.tools.admitToolCall),
          session,
        );
        const runtimeOptions: Parameters<TrustedManagedRuntimeFactory>[0] = {
          binding: channelBinding,
          defaultTimeoutMs: Math.max(1, request.hardDeadlineAt - clock.now()),
          installation: installRequest,
          projectChannel: channel,
          projectToolNames: trusted.projectInstallation.allowedToolNames,
          callerToolNames: trusted.callerToolNames,
          toolLimits: operationInput.tools.limits,
          sourceIntegrationPolicy: trusted.sourceIntegrationPolicy,
          hostedKnowledgeContext: trusted.hostedKnowledgeContext,
          ...(personActions ? { personActions } : {}),
          createGate(projectTools) {
            const grantedApprovalGate = installation.grant.execution.kind === "canonical"
              ? getHostedProjectToolApprovalCapability(input, installation.grant.execution.runId)
              : undefined;
            // A project tool's own approval wait pauses the run budget as a person's card does,
            // and ends before the session stops.
            const approvalGate = grantedApprovalGate &&
              holdSessionApprovalWaits(grantedApprovalGate);
            const localOperations = buildBrokerOperations(
              channelBinding,
              session.signal,
              {
                ...operationInput,
                tools: {
                  ...operationInput.tools,
                  limits: reserveExecutorToolMetadata(
                    operationInput.tools.limits,
                    projectTools.aliasMetadataBytes,
                  ),
                  sources: new Map([...operationInput.tools.sources, [projectTools.id, {
                    source: projectTools,
                    retired: session.settled,
                    allowedToolNames: new Set(trusted.projectInstallation.allowedToolNames),
                    projectContext: "skill",
                    ...(approvalGate ? { toolApproval: true as const } : {}),
                    context: Object.freeze({
                      ...trusted.projectInstallation.context,
                      projectId: trusted.projectInstallation.context.projectId ?? undefined,
                      runIdBindsToolAuthorization: true,
                      ...(approvalGate ? { requestToolApproval: approvalGate } : {}),
                    }),
                  }]]),
                },
              },
              installation,
              allowedModelIds,
              selectedModelId,
              skillObservation,
            );
            return createExecutorOperationGate({
              binding: channelBinding,
              signal: session.signal,
              operations: localOperations,
              preparationOperations: new Set([
                ...Object.values(executorStateOperations),
                executorInitialCheckpointsOperation,
              ].filter((name) => localOperations.has(name))),
            });
          },
          signal: session.signal,
          runOwned: session.runOwned.bind(session),
          requestSessionClose: () => {
            void session.close("canceled");
          },
        };
        inheritHostedAgentPauseCapability(runtimeOptions, input);
        // Approvals the runtime asks itself (agent `toolApproval` rules, registered MCP servers)
        // hold the run budget the same way.
        inheritHostedToolApprovalCapability(runtimeOptions, input, holdSessionApprovalWaits);
        localRuntime = await session.runOwned(() => trustedRuntimeFactory!(runtimeOptions));
        gate = localRuntime.gate;
      }
      const executionChannel = localRuntime?.channel ?? channel;
      const prepared = parseRuntimePreparationData(
        getExecutorRuntimePrepareResultSchema(),
        await executionChannel.request("runtime.prepare", prepare),
      );
      if (!prepared.ok) throwExecutorPreparationFailure(prepared);
      if (
        !allowedModelIds.has(prepared.value.modelId) || prepared.value.modelId !== selectedModelId
      ) {
        throw new ExecutorRuntimePreparationError("EXECUTOR_RUNTIME_NOT_GRANTED");
      }
      gate!.markPrepared();
      const remoteAgent = createExecutorHostedChatRuntimeAgent({
        channel: executionChannel,
        preparedRuntimeHandle: prepared.value.preparedRuntimeHandle,
        ...(operationInput.tools.admitToolCall ? { toolCallAdmissions: true } : {}),
        ...(runtimeObservationWriter ? { runtimeObservations: true } : {}),
        ...(canonicalRunId ? { canonicalRunId } : {}),
        ...(operationInput.model.runEventSink &&
            getManagedToolResultFence(operationInput.model.runEventSink)
          ? {
            resultFence: getManagedToolResultFence(operationInput.model.runEventSink),
          }
          : {}),
      });
      const agent: HostedChatRuntimeAgent = {
        async stream(streamInput) {
          if (!session.accepted || gate!.state !== "prepared") {
            throw new Error("Managed executor runtime is not accepted");
          }
          streamInput.abortSignal.throwIfAborted();
          skillObservation.recordTrustedHistory(streamInput.messages);
          gate!.beginExecution();
          return await remoteAgent.stream(streamInput);
        },
      };
      const settled = Promise.all([session.settled, gate!.settled, localRuntime?.settled]).then(
        () => undefined,
      );
      const runtime = {
        definition,
        modelId: prepared.value.modelId,
        runtimeKind: prepared.value.runtimeKind,
        agent,
        settled,
        signal: session.signal,
        runOwned: session.runOwned.bind(session),
        get accepted() {
          return session.accepted;
        },
        accept(ownership) {
          session.accept(ownership);
        },
        close(reason = "canceled") {
          gate!.revoke();
          return session.close(reason);
        },
      } as ManagedExecutorRuntime;
      inheritHostedAgentPauseCapability(runtime, input);
      inheritHostedToolApprovalCapability(runtime, input, holdSessionApprovalWaits);
      return runtime;
    } catch (error) {
      gate?.revoke();
      await session.close("canceled").catch(() => {});
      // The pool retains admission until raw session/gate work settles. Startup
      // failure returns after bounded close notification, even for noncooperative work.
      void Promise.allSettled([session.settled, gate?.settled]);
      throw error;
    }
  }

  return {
    get active() {
      return pool.active;
    },
    signal: pool.signal,
    closed: pool.closed,
    settled: pool.settled,
    start,
    prepareSource,
    shutdown: pool.shutdown.bind(pool),
  };
}

function snapshotHostedKnowledgeContext(
  input: NonNullable<ManagedExecutorStartInput["trustedRuntime"]>,
  installation: ExecutorRuntimeInstall,
  execution: Extract<ExecutorRuntimeInstall["grant"]["execution"], { kind: "canonical" }>,
): HostedKnowledgeExecutionContext | undefined {
  const projectOwnedSource = installation.owner.scopeKind === "project";
  const sourceProjectId = installation.owner.scopeKind === "project"
    ? installation.owner.projectId
    : execution.projectId;
  const sameProject = sourceProjectId?.toLowerCase() === execution.projectId?.toLowerCase();
  const hostedKnowledgeContext = typeof input.hostedKnowledgeAuthToken === "string" &&
      input.hostedKnowledgeAuthToken
    ? {
      authToken: input.hostedKnowledgeAuthToken,
      ...(typeof input.hostedKnowledgeApiUrl === "string" && input.hostedKnowledgeApiUrl
        ? { apiUrl: input.hostedKnowledgeApiUrl }
        : {}),
      ...(sourceProjectId === null ? {} : { projectId: sourceProjectId }),
      ...(sameProject && execution.projectSlug !== undefined
        ? { projectSlug: execution.projectSlug }
        : {}),
      ...(!projectOwnedSource && execution.branchId !== undefined
        ? { branch: execution.branchId }
        : {}),
      ...(installation.source.type === "release"
        ? { productionMode: true, releaseId: installation.source.releaseId }
        : {
          productionMode: true,
          releaseId: installation.source.releaseId,
          environmentName: installation.source.environmentName,
        }),
    }
    : undefined;
  return hostedKnowledgeContext;
}

function assertExecutorInstallationAcknowledgement(value: unknown): void {
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length !== 1 || (value as Record<string, unknown>).installed !== true
  ) throw new Error("Managed executor installation acknowledgement is invalid");
}

function throwExecutorPreparationFailure(
  prepared: Extract<ExecutorRuntimePrepareResult, { ok: false }>,
): never {
  if (isExecutorRuntimePreparationFailureCode(prepared.code)) {
    throw new ExecutorRuntimePreparationError(prepared.code);
  }
  throw new ExecutorAgentError(prepared.code);
}

function assertManagedExecutorSessionInstallation(
  installation: ExecutorRuntimeInstall,
  request: HostedExecutorAllocationRequest,
  prepare: ExecutorRuntimePrepareRequest,
): void {
  if (
    !sameHostedExecutorOwner(installation.owner, request.owner) ||
    verifyHostedRuntimeSourceBinding(request.source, installation.source) !==
      undefined ||
    prepare.agentId !== installation.grant.agentId
  ) throw new TypeError("Managed executor installation does not match its session");
}

function assertExecutorObservationWriter(
  installation: ExecutorRuntimeInstall,
  runtimeObservationWriter: ReturnType<typeof getRuntimeObservationWriterScope>,
): void {
  if (runtimeObservationWriter) {
    const execution = installation.grant.execution;
    if (
      execution.kind !== "canonical" ||
      runtimeObservationWriter.runId !== execution.runId ||
      runtimeObservationWriter.projectId !== execution.projectId?.toLowerCase()
    ) {
      throw new TypeError("Runtime observation writer does not match its execution grant");
    }
  }
}

function assertExecutorToolAdmission(
  installation: ExecutorRuntimeInstall,
  operationInput: ManagedExecutorOperationInput,
): void {
  // A trusted runtime runs its agent loop in the broker but still dispatches each
  // tool call through the broker's tool gate, so the same admission applies.
  if (
    operationInput.tools.admitToolCall &&
    (installation.grant.execution.kind !== "canonical" ||
      installation.grant.execution.projectId === null)
  ) {
    throw new TypeError("Tool-call admissions require a project-bound canonical runtime");
  }
  if (operationInput.tools.admitToolCall) {
    const owner = getToolCallAdmissionOwner(operationInput.tools.admitToolCall);
    const execution = installation.grant.execution;
    if (
      !owner || execution.kind !== "canonical" || owner.runId !== execution.runId ||
      owner.projectId.toLowerCase() !== execution.projectId?.toLowerCase()
    ) {
      throw new TypeError("Tool-call admission writer does not match its execution grant");
    }
  }
}

function assertExecutorSessionWorkBinder(
  installation: ExecutorRuntimeInstall,
  operationInput: ManagedExecutorOperationInput,
  bindSessionOwnedWork: ManagedExecutorStartInput["bindSessionOwnedWork"],
): void {
  if (
    installation.grant.execution.kind === "ephemeral" &&
    operationInput.model.runEventSink !== undefined
  ) {
    throw new TypeError("Ephemeral executor model dispatch cannot receive a run event sink");
  }
  if (
    installation.grant.execution.kind === "canonical" &&
    typeof bindSessionOwnedWork !== "function"
  ) {
    throw new TypeError("Canonical executor persistence requires session-owned work binding");
  }
  if (bindSessionOwnedWork !== undefined && typeof bindSessionOwnedWork !== "function") {
    throw new TypeError("Invalid executor session-owned work binder");
  }
}

function snapshotTrustedRuntime(
  input: NonNullable<ManagedExecutorStartInput["trustedRuntime"]>,
  installation: ExecutorRuntimeInstall,
  operations: ManagedExecutorOperationInput,
): {
  projectInstallation: ExecutorProjectToolInstall;
  callerToolNames: readonly string[];
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  hostedKnowledgeContext?: HostedKnowledgeExecutionContext;
} {
  const execution = installation.grant.execution;
  if (
    execution.kind !== "canonical" ||
    (execution.projectId === null && installation.owner.scopeKind !== "global") ||
    !installation.grant.remoteToolSourceIds.includes(EXECUTOR_PROJECT_TOOL_SOURCE_ID) ||
    installation.grant.hostToolFacadeIds.includes(EXECUTOR_PROJECT_TOOL_SOURCE_ID) ||
    operations.tools.sources.has(EXECUTOR_PROJECT_TOOL_SOURCE_ID) ||
    input.sourceIntegrationPolicy === undefined
  ) {
    throw new TypeError("Trusted runtime project configuration is incomplete");
  }
  const projectInstallation = parseExecutorInstallation(getExecutorProjectToolInstallSchema(), {
    version: 1,
    mode: "project-tools",
    binding: installation.binding,
    owner: installation.owner,
    source: installation.source,
    root: installation.root,
    context: {
      agentId: installation.grant.agentId,
      projectId: execution.projectId,
      ...(execution.branchId === undefined ? {} : { branch: execution.branchId }),
      runId: execution.runId,
      ...(execution.userId === undefined ? {} : { userId: execution.userId }),
      ...(execution.projectSlug === undefined ? {} : { projectSlug: execution.projectSlug }),
    },
    allowedToolNames: input.projectToolNames,
    ...(installation.agentEntrypoint === undefined
      ? {}
      : { agentEntrypoint: installation.agentEntrypoint }),
    maxCalls: operations.tools.maxCalls,
    maxConcurrent: operations.tools.maxConcurrent,
    limits: operations.tools.limits,
  });
  const limits = operations.tools.limits;
  const totalTools = projectInstallation.allowedToolNames.length +
    [...operations.tools.sources.values()].reduce(
      (count, source) => count + source.allowedToolNames.size,
      0,
    );
  if (
    operations.tools.sources.size + 1 > limits.maxSources || totalTools > limits.maxTotalTools ||
    projectInstallation.allowedToolNames.length > limits.maxToolsPerSource
  ) {
    throw new TypeError("Combined tool catalog exceeds the invocation limits");
  }
  if (
    projectInstallation.allowedToolNames.some((name) =>
      !installation.grant.allowedToolNames.includes(name)
    )
  ) {
    throw new TypeError("Project tool authority exceeds the normalized invocation grant");
  }
  const callerToolNames = snapshotOwnDataRecords(input.callerToolNames ?? []);
  if (
    !Array.isArray(callerToolNames) || callerToolNames.length > limits.maxTotalTools ||
    callerToolNames.some((name) =>
      typeof name !== "string" || !operations.tools.catalog.has(name) ||
      ![...operations.tools.sources.values()].some((capability) =>
        capability.allowedToolNames.has(name)
      )
    )
  ) throw new TypeError("Caller tools exceed admitted remote authority");
  const hostedKnowledgeContext = snapshotHostedKnowledgeContext(input, installation, execution);
  return {
    projectInstallation,
    callerToolNames: Object.freeze([...new Set(callerToolNames)]),
    sourceIntegrationPolicy: parseSourceIntegrationPolicyManifest(
      snapshotOwnDataRecords(input.sourceIntegrationPolicy),
    ),
    ...(hostedKnowledgeContext === undefined ? {} : { hostedKnowledgeContext }),
  };
}

function constrainInstalledModelGrants(
  input: ManagedExecutorOperationInput,
  installation: ExecutorRuntimeInstall,
): void {
  for (const installed of installation.grant.models) {
    const policy = input.model.grant.models.get(installed.id);
    // The model broker validates missing policies, IDs, and malformed limits.
    if (!policy) continue;
    if (policy.maxOutputTokens > installed.maxOutputTokens) {
      throw new TypeError("Broker model output allowance exceeds the installed model grant");
    }
    const allowedProviderTools = new Set(installed.providerToolNames);
    if (policy.providerTools.some((tool) => !allowedProviderTools.has(tool.name))) {
      throw new TypeError("Broker provider tool policy exceeds the installed model grant");
    }
    // Preparation must produce requests that fit the broker's effective policy.
    installed.maxOutputTokens = policy.maxOutputTokens;
    installed.providerToolNames = policy.providerTools.map((tool) => tool.name);
  }
}

function collectInstalledHostToolAliases(
  input: ManagedExecutorOperationInput,
  installation: ExecutorRuntimeInstall,
): NonNullable<ExecutorRuntimeInstall["hostToolAliases"]> {
  const hostToolAliases: NonNullable<ExecutorRuntimeInstall["hostToolAliases"]> = [];
  for (const sourceId of installation.grant.hostToolFacadeIds) {
    for (const toolName of input.tools.sources.get(sourceId)?.allowedToolNames ?? []) {
      const metadata = input.tools.catalog.get(toolName);
      if (
        metadata?.ownerAgentId === installation.grant.agentId && metadata.shortName !== undefined
      ) {
        hostToolAliases.push({
          sourceId,
          toolName,
          ownerAgentId: metadata.ownerAgentId,
          shortName: metadata.shortName,
        });
      }
    }
  }
  return hostToolAliases;
}

function constrainInstalledOperationGrants(
  input: ManagedExecutorOperationInput,
  installation: ExecutorRuntimeInstall,
): void {
  constrainInstalledModelGrants(input, installation);
  const allowedTools = installedToolNames(installation, input.tools.catalog);
  const allowedSources = new Set([
    ...installation.grant.hostToolFacadeIds,
    ...installation.grant.remoteToolSourceIds,
  ]);
  for (const [sourceId, capability] of input.tools.sources) {
    if (!allowedSources.has(sourceId)) {
      throw new TypeError("Broker tool source exceeds the installed source grant");
    }
    for (const name of capability.allowedToolNames) {
      if (!allowedTools.has(name)) {
        throw new TypeError("Broker tool capability exceeds the installed tool grant");
      }
    }
  }
  installation.grant.allowedToolNames = [...allowedTools];
  installation.platformToolSourceIds = installation.grant.remoteToolSourceIds.filter((id) => {
    const capability = input.tools.sources.get(id);
    return capability !== undefined && hasTrustedPlatformSource(capability.source);
  });
  installation.platformHostTools = installation.grant.hostToolFacadeIds.flatMap((sourceId) => {
    const capability = input.tools.sources.get(sourceId);
    if (!capability) return [];
    return [...capability.allowedToolNames].filter((toolName) =>
      hasTrustedPlatformSource(capability.source) ||
      hasTrustedHostToolProvenance(input.tools.catalog.get(toolName))
    ).map((toolName) => ({ sourceId, toolName }));
  });
  // Source listings describe callable tools; only trusted ingress supplies ownership.
  const hostToolAliases = collectInstalledHostToolAliases(input, installation);
  if (hostToolAliases.length) installation.hostToolAliases = hostToolAliases;
  else delete installation.hostToolAliases;
}

function installedToolNames(
  installation: ExecutorRuntimeInstall,
  catalog: ManagedExecutorStartInput["tools"]["catalog"],
): Set<string> {
  const allowed = new Set<string>();
  const agentId = installation.grant.agentId;
  for (const selector of installation.grant.allowedToolNames) {
    let owned: string | undefined;
    for (const [id, tool] of catalog) {
      if (tool.ownerAgentId !== agentId || tool.shortName !== selector) continue;
      if (owned !== undefined && owned !== id) {
        throw new TypeError("Managed executor tool catalog has an ambiguous owned selector");
      }
      owned = id;
    }
    const resolved = owned ?? selector;
    const tool = catalog.get(resolved);
    if (tool && (tool.ownerAgentId === undefined || tool.ownerAgentId === agentId)) {
      allowed.add(resolved);
    }
  }
  return allowed;
}

function buildBrokerOperations(
  binding: ExecutorBinding,
  signal: AbortSignal,
  input: ManagedExecutorOperationInput,
  installation: ExecutorRuntimeInstall,
  allowedModelIds: ReadonlySet<string>,
  selectedModelId: string,
  skillObservation: ExecutorSkillObservation,
): ReadonlyMap<string, ExecutorOperation> {
  const scope = { binding, signal, assertActive: () => signal.throwIfAborted() };
  const model = installation.grant.execution.kind === "canonical"
    ? createHostedExecutorModelBroker({
      skillObservation,
      projectId: installation.grant.execution.projectId,
      resolveModelRuntime: input.model.resolver,
      allowedModelIds,
      scope,
      grant: input.model.grant,
      runEventSink: input.model.runEventSink,
      ...(input.model.modelCallCaptureReceipts ? { modelCallCaptureReceipts: true } : {}),
    })
    : createEphemeralHostedExecutorModelBroker({
      skillObservation,
      resolveModelRuntime: input.model.resolver,
      allowedModelIds,
      scope,
      grant: input.model.grant,
      prepared: { conversationId: null, canonicalRootRun: null },
    });
  const tools = createExecutorToolBroker({ scope, ...input.tools, skillObservation });
  const persistence = createExecutorPersistenceBroker({
    expectedBinding: binding,
    capabilityIds: installation.capabilities.persistence,
    ...input.persistence,
  });
  const execution = installation.grant.execution;
  const state = createExecutorStateBroker({
    expectedBinding: binding,
    capabilityIds: {
      projectSteering: installation.capabilities.projectSteering,
      conversationUserText: installation.capabilities.conversationUserText,
    },
    agentId: installation.grant.agentId,
    projectId: execution.projectId,
    branchId: execution.branchId,
    ...input.state,
    projectSteeringSource: installation.owner.scopeKind === "project"
      ? { projectId: installation.owner.projectId, releaseId: installation.source.releaseId }
      : {
        projectId: execution.projectId,
        ...(execution.branchId === undefined ? {} : { branchId: execution.branchId }),
      },
    allowedToolNames: [
      ...installation.grant.allowedToolNames,
      ...(installation.grant.models.find((model) => model.id === selectedModelId)
        ?.providerToolNames ??
        []),
    ],
  });
  const combined = new Map<string, ExecutorOperation>();
  for (const operations of [model, tools, persistence, state]) {
    for (const [name, operation] of operations) {
      if (combined.has(name)) throw new TypeError("Managed executor operation collision");
      combined.set(name, operation);
    }
  }
  return combined;
}

function snapshotOperationPersistence(
  input: ManagedExecutorStartInput,
): ManagedExecutorOperationInput["persistence"] {
  return {
    ...(input.persistence.initialToolExposureCheckpoint
      ? {
        initialToolExposureCheckpoint: structuredClone(
          input.persistence.initialToolExposureCheckpoint,
        ),
      }
      : {}),
    ...(input.persistence.initialProviderReplayCheckpoints
      ? {
        initialProviderReplayCheckpoints: structuredClone(
          input.persistence.initialProviderReplayCheckpoints,
        ),
      }
      : {}),
    ...(input.persistence.publishParentRunEvents
      ? { publishParentRunEvents: input.persistence.publishParentRunEvents }
      : {}),
    ...(input.persistence.persistToolExposureCheckpoint
      ? { persistToolExposureCheckpoint: input.persistence.persistToolExposureCheckpoint }
      : {}),
    ...(input.persistence.persistProviderReplayCheckpoint
      ? { persistProviderReplayCheckpoint: input.persistence.persistProviderReplayCheckpoint }
      : {}),
  };
}

function snapshotOperationState(
  input: ManagedExecutorStartInput,
): ManagedExecutorOperationInput["state"] {
  return {
    ...(input.state.prepareProjectSteering
      ? { prepareProjectSteering: input.state.prepareProjectSteering }
      : {}),
    ...(input.state.refreshProjectSteering
      ? { refreshProjectSteering: input.state.refreshProjectSteering }
      : {}),
    ...(input.state.latestConversationUserText
      ? { latestConversationUserText: input.state.latestConversationUserText }
      : {}),
  };
}

function snapshotOperationInput(input: ManagedExecutorStartInput): ManagedExecutorOperationInput {
  const modelCallCaptureReceipts = input.model.modelCallCaptureReceipts;
  if (modelCallCaptureReceipts !== undefined && modelCallCaptureReceipts !== true) {
    throw new TypeError("Hosted model capture activation must be explicit");
  }
  if (input.tools.catalog === undefined) {
    throw new TypeError("Managed executor tool catalog is required");
  }
  const catalog = new Map([...input.tools.catalog].map(([id, tool]) => [
    id,
    inheritTrustedHostToolProvenance(
      tool,
      Object.freeze({
        ownerAgentId: tool.ownerAgentId,
        shortName: tool.shortName,
      }),
    ),
  ]));
  const sources = new Map<string, ExecutorToolCapability>();
  for (const [id, capability] of input.tools.sources) {
    const source = capability.source;
    const context = capability.context;
    sources.set(id, {
      source: inheritTrustedPlatformSource(
        source,
        Object.freeze({
          id: source.id,
          listTools: source.listTools.bind(source),
          executeTool: source.executeTool.bind(source),
        }),
      ),
      allowedToolNames: new Set(capability.allowedToolNames),
      ...(capability.toolApproval === true ? { toolApproval: true as const } : {}),
      retired: capability.retired,
      context: Object.freeze(inheritTerminalRunControl(context, {
        ...context,
        ...(context.publishDataEvent
          ? { publishDataEvent: context.publishDataEvent.bind(context) }
          : {}),
      })),
    });
  }
  return {
    model: {
      resolver: input.model.resolver,
      grant: {
        maxCalls: input.model.grant.maxCalls,
        maxConcurrentCalls: input.model.grant.maxConcurrentCalls,
        models: new Map([...input.model.grant.models].map(([id, policy]) => [id, {
          maxOutputTokens: policy.maxOutputTokens,
          providerTools: structuredClone(policy.providerTools),
        }])),
      },
      ...(input.model.runEventSink ? { runEventSink: input.model.runEventSink } : {}),
      ...(modelCallCaptureReceipts ? { modelCallCaptureReceipts: true } : {}),
    },
    tools: {
      catalog,
      sources,
      maxCalls: input.tools.maxCalls,
      maxConcurrent: input.tools.maxConcurrent,
      limits: executorToolLimits(input.tools.limits),
      ...(input.tools.admitToolCall ? { admitToolCall: input.tools.admitToolCall } : {}),
    },
    persistence: snapshotOperationPersistence(input),
    state: snapshotOperationState(input),
  };
}

function toChannelBinding(binding: {
  allocationId: string;
  generation: number;
  invocationId: string;
}): ExecutorBinding {
  return {
    allocationId: binding.allocationId,
    generation: binding.generation,
    invocationId: binding.invocationId,
  };
}
