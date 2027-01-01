import { type AdmittedSelectorEvidence, createAdmittedSelectorCheck } from "./admitted-selector.ts";
import { sealPlatformRemoteMCPToolSourceFactory } from "#veryfront/tool/platform-source-claim.ts";
import {
  createPinnedSelectorCheck,
  type InstalledSelectorPins,
} from "./selector-release-source.ts";
import {
  createInstalledSelectorCheck,
  type InstalledSelectorEvidence,
} from "./installed-agent-selector.ts";
import { isHostedDelegationToolAllowed } from "#veryfront/agent/runtime/delegation-tool-policy.ts";
import { requireSecureInferenceApiBaseUrl } from "#veryfront/provider/veryfront-cloud/shared.ts";
import { validateRemoteMcpEndpoint } from "#veryfront/tool/remote-mcp.ts";
import { createCanonicalCapabilitiesHandler } from "#veryfront/agent/service/canonical-capabilities.ts";
import {
  isHostedToolSelectionClosed,
  resolveHostedRuntimeRequestConfig,
} from "#veryfront/agent/hosted/runtime-request-config.ts";
import { extractLatestUserText } from "#veryfront/agent/artifacts/default-research-artifact-support.ts";
import {
  convertProviderMessagesToAgentRuntimeMessages,
} from "#veryfront/agent/runtime/message-adapter.ts";
import { convertRuntimeMessagesToProviderMessagesWithSource } from "#veryfront/agent/runtime/provider-history-source.ts";
import {
  createInstalledProjectAgentSessionResolver,
  type InstalledProjectAgentSessionOptions,
} from "./installed-agent-session.ts";
import { createCanonicalManagedBrokerService } from "#veryfront/agent/service/canonical-managed-service.ts";
import { hasBrokerOwnedToolApproval } from "#veryfront/agent/service/managed-broker-handler.ts";
import { createCanonicalBrokerAuthorizer } from "#veryfront/agent/service/canonical-broker-authorization.ts";
import { createTrustedManagedExecutorBroker } from "#veryfront/agent/service/trusted-managed-broker.ts";
import { prepareCanonicalBrokerModel } from "#veryfront/agent/service/canonical-model-policy.ts";
import { prepareCanonicalBrokerTools } from "#veryfront/agent/service/canonical-tool-policy.ts";
import type { HostedServiceAuth } from "#veryfront/agent/service/auth.ts";
import type { BrokerRuntimeAgentIngressOptions } from "#veryfront/agent/service/broker-ingress.ts";
import { getServerResolvedProjectToolNames } from "#veryfront/agent/runtime/server-resolved-project-tools.ts";
import { normalizeAgUiRuntimeMessages } from "#veryfront/agent/ag-ui/runtime-support.ts";
import { restoreTrustedHostedRuntimeHistory } from "#veryfront/agent/runtime/trusted-hosted-history.ts";
import { parseServerResolvedProviderReplayCheckpoints } from "#veryfront/agent/runtime/provider-replay.ts";
import { getServerResolvedToolExposureCheckpoint } from "#veryfront/agent/hosted/tool-exposure-checkpoint.ts";
import type { ManagedExecutorStartInput } from "#veryfront/agent/hosted/managed-executor-broker.ts";

type Authorization = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createCanonicalBrokerAuthorizer>>>
>;
type ServiceOptions = Parameters<typeof createCanonicalManagedBrokerService<Authorization>>[0];

function normalizeFixedApiBaseUrl(endpoint: string): string {
  requireSecureInferenceApiBaseUrl(endpoint);
  const url = new URL(endpoint);
  if (url.href.includes("?") || url.href.includes("#")) {
    throw new TypeError("Fixed API base URL cannot contain a query or fragment");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function validateFixedMcpEndpoint(endpoint: string): string {
  const normalized = validateRemoteMcpEndpoint(endpoint);
  // Fixed host destinations carry private authority and use the host egress policy.
  requireSecureInferenceApiBaseUrl(new URL(normalized).origin);
  return normalized;
}

/** Deployment composition for signed canonical runs over immutable installed project sources. */
export function createInstalledCanonicalAgentService(options: {
  source: InstalledProjectAgentSessionOptions;
  /** Provided only by the separately installed task/workflow broker. */
  confirmProjectRunExecution?: Parameters<
    typeof createCanonicalCapabilitiesHandler
  >[0]["confirmProjectRunExecution"];
  ingress: Pick<
    BrokerRuntimeAgentIngressOptions<Authorization>,
    "publicKeyPem" | "audience" | "projectId" | "expectedSurface" | "readTimeoutMs"
  >;
  auth: HostedServiceAuth;
  /**
   * Serve account-agent publication chats from this broker. Off by default:
   * the service then neither advertises the publication protocol nor runs a
   * publication dispatch. When on, each publication run must carry the API's
   * signed binding to its execution home, publication access, release, agent
   * and person. It also records each tool call's admission with the API, so
   * the call has a receipt for actions it takes for the person.
   */
  accountAgentPublications?: true;
  apiUrl: string;
  inferenceApiBaseUrl: string;
  apiMcpUrl: string;
  studioMcpUrl?: string;
  modelLimits: Parameters<typeof prepareCanonicalBrokerModel>[0]["limits"];
  toolLimits: Parameters<typeof prepareCanonicalBrokerTools>[0]["limits"];
  maxActive: number;
  signal?: AbortSignal;
  fetch?: ServiceOptions["fetch"];
  /** Deployment opt-in for per-call input receipts on canonical project runs. */
  modelCallCaptureReceipts?: true;
  /** Deployment-only reader for the managed broker's projected service account token. */
  readBrokerCredential?: ServiceOptions["readBrokerCredential"];
  /** Require an independently observed source before any executor policy preparation. */
  selectorEvidence?: InstalledSelectorEvidence | InstalledSelectorPins | {
    admitted: AdmittedSelectorEvidence;
  };
  resolveProvider: ServiceOptions["resolveProvider"];
  createRemoteToolSource?: Parameters<
    typeof prepareCanonicalBrokerTools
  >[0]["createRemoteToolSource"];
  onExecutionError?: ServiceOptions["onExecutionError"];
}) {
  // Close the platform MCP source claim before any project code can load.
  sealPlatformRemoteMCPToolSourceFactory();
  for (
    const key of [
      "authenticateRequest",
      "verifyRunCancellationToken",
      "verifyRunResumeToken",
      "verifyJwt",
      "verifyRunEventAppendToken",
    ] as const
  ) {
    if (typeof options.auth[key] !== "function") {
      throw new TypeError("Installed agent authentication is incomplete");
    }
  }
  const verifyTerminal = options.auth.verifyRunTerminalToken;
  if (!verifyTerminal) throw new TypeError("Canonical terminal verification is required");
  if (
    !Number.isSafeInteger(options.maxActive) || options.maxActive < 1 || options.maxActive > 256
  ) throw new TypeError("Invalid installed agent capacity");
  const modelCallCaptureReceipts = Object.hasOwn(options, "modelCallCaptureReceipts")
    ? options.modelCallCaptureReceipts
    : undefined;
  if (modelCallCaptureReceipts !== undefined && modelCallCaptureReceipts !== true) {
    throw new TypeError("Invalid installed model receipt option");
  }
  const modelLimits = Object.freeze({ ...options.modelLimits });
  const toolLimits = Object.freeze({ ...options.toolLimits });
  if (
    Object.keys(modelLimits).length !== 4 ||
    (["maxCalls", "maxConcurrentCalls", "maxOutputTokens", "maxSteps"] as const).some((key) =>
      !Number.isSafeInteger(modelLimits[key]) || modelLimits[key] < 1
    ) ||
    modelLimits.maxConcurrentCalls > modelLimits.maxCalls ||
    !Number.isSafeInteger(toolLimits.maxCalls) || toolLimits.maxCalls < 1 ||
    toolLimits.maxCalls > 4096 || !Number.isSafeInteger(toolLimits.maxConcurrent) ||
    toolLimits.maxConcurrent < 1 || toolLimits.maxConcurrent > 32 ||
    toolLimits.maxConcurrent > toolLimits.maxCalls
  ) throw new TypeError("Invalid installed agent execution limits");
  const evidence = options.selectorEvidence;
  if (
    evidence !== undefined && (options.source.projectExecutionConfigurationVersion !== 1 ||
      typeof options.readBrokerCredential !== "function" || !evidence)
  ) {
    throw new TypeError(
      "Installed selector evidence requires broker admission and captured configuration",
    );
  }

  const ingressOptions = Object.freeze({ ...options.ingress });
  const accountAgentPublications = options.accountAgentPublications === true;
  const apiUrl = normalizeFixedApiBaseUrl(options.apiUrl);
  const admittedSelector = evidence && "admitted" in evidence
    ? createAdmittedSelectorCheck(apiUrl, evidence.admitted, options.fetch)
    : undefined;
  const pinnedSelector = evidence && !("admitted" in evidence) && "resolvePins" in evidence
    ? createPinnedSelectorCheck(apiUrl, evidence, options.fetch)
    : undefined;
  const installedSelector = evidence && !("admitted" in evidence) && !("resolvePins" in evidence)
    ? createInstalledSelectorCheck(evidence)
    : undefined;
  const inferenceApiBaseUrl = options.inferenceApiBaseUrl;
  requireSecureInferenceApiBaseUrl(inferenceApiBaseUrl);
  const apiMcpUrl = validateFixedMcpEndpoint(options.apiMcpUrl);
  const studioMcpUrl = options.studioMcpUrl === undefined
    ? undefined
    : validateFixedMcpEndpoint(options.studioMcpUrl);
  const createRemoteToolSource = options.createRemoteToolSource;
  const authorizeScope = createCanonicalBrokerAuthorizer({
    verifyJwt: options.auth.verifyJwt.bind(options.auth),
    verifyRunEventAppendToken: options.auth.verifyRunEventAppendToken.bind(options.auth),
    verifyRunTerminalToken: verifyTerminal.bind(options.auth),
  });
  const lifetime = new AbortController();
  const signal = AbortSignal.any([
    lifetime.signal,
    ...(options.signal ? [options.signal] : []),
    ...(options.source.ownerSignal ? [options.source.ownerSignal] : []),
  ]);
  const resolveSession = createInstalledProjectAgentSessionResolver({
    ...options.source,
    ownerSignal: signal,
  });
  const broker = createTrustedManagedExecutorBroker({ maxActive: options.maxActive, signal });
  const readBrokerCredential = options.readBrokerCredential;
  type Preparation = Parameters<ServiceOptions["prepareExecutor"]>[0];
  function prepareHistory(ingress: Preparation["ingress"]) {
    const checkpoint = getServerResolvedToolExposureCheckpoint(
      ingress.executor.input.forwardedProps,
      true,
    );
    if (
      Object.hasOwn(
        ingress.executor.input.forwardedProps ?? {},
        "serverResolvedToolExposureCheckpoint",
      ) && checkpoint === undefined
    ) throw new TypeError("Invalid canonical tool exposure checkpoint");
    const replay = ingress.executor.input.serverResolvedProviderReplayCheckpoints === undefined
      ? undefined
      : parseServerResolvedProviderReplayCheckpoints(
        ingress.executor.input.serverResolvedProviderReplayCheckpoints,
      );
    const normalized = normalizeAgUiRuntimeMessages(ingress.executor.input.messages);
    const runtimeMessages = convertProviderMessagesToAgentRuntimeMessages(
      convertRuntimeMessagesToProviderMessagesWithSource(normalized),
    );
    const messages = restoreTrustedHostedRuntimeHistory(
      runtimeMessages,
      ingress.executor.input.messages,
      ingress.executor.input.serverResolvedTrustedHostedHistoryMessageIds,
    );
    return { checkpoint, replay, messages };
  }

  async function prepareSelector(
    ingress: Preparation["ingress"],
    runScope: Preparation["runScope"],
    preparationSignal: AbortSignal,
    session: ReturnType<typeof resolveSession>,
  ) {
    const run = ingress.executor.run;
    const configuration = resolveSession.getProjectExecutionConfiguration(session);
    const projectExecutionConfiguration = session.runtimeConfiguration && configuration
      ? { version: 1 as const, reference: session.runtimeConfiguration }
      : undefined;
    if (session.runtimeConfiguration && !projectExecutionConfiguration) {
      throw new TypeError("Project execution configuration unavailable");
    }
    const checkSelector = pinnedSelector
      ? pinnedSelector(ingress.privateAuthority.sourceAuthToken)
      : installedSelector;
    const selection = {
      reference: session.runtimeConfiguration,
      configuration,
      clock: session.clock,
      prepareDeadlineAt: session.request.prepareDeadlineAt,
      image: session.expectedImage,
      agentEntrypoint: ingress.executor.agentEntrypoint,
      agentId: run.agentId,
      runId: run.runId,
      signal: preparationSignal,
    };
    let verifySelector;
    if (admittedSelector) {
      const { apiAuthToken, terminalAuthToken, sourceAuthToken, projectEventPersistence } =
        ingress.privateAuthority;
      if (
        runScope.scopeKind !== "project" || !readBrokerCredential || !sourceAuthToken ||
        !terminalAuthToken || !projectEventPersistence
      ) throw new TypeError("Selector admission unavailable");
      verifySelector = await admittedSelector({
        authToken: apiAuthToken,
        terminalAuthToken,
        sourceAuthToken,
        canonicalRunId: projectEventPersistence.canonicalRunId,
        readBrokerCredential,
      }, selection);
    } else {
      verifySelector = await checkSelector?.(selection);
    }
    return { configuration, projectExecutionConfiguration, verifySelector };
  }

  function selectTools(
    ingress: Preparation["ingress"],
    apiTools: Preparation["apiTools"],
    source: Awaited<ReturnType<typeof broker.prepareSource>>,
  ) {
    const invocationConfig = resolveHostedRuntimeRequestConfig({
      request: { forwardedProps: ingress.executor.input.forwardedProps },
      agentConfig: source.definition,
      resolveModelId: (modelId) => modelId,
    });
    const requestedToolNames = invocationConfig.effectiveRuntimeOverrides?.allowedTools;
    const deniedToolNames = new Set(source.definition.deniedTools ?? []);
    const callerToolNames = [...apiTools.allowedToolNames];
    const selectedCallerTools = isHostedToolSelectionClosed(
        source.definition.tools,
        requestedToolNames,
        source.definition.deniedTools,
      )
      ? []
      : callerToolNames.filter((name) =>
        !deniedToolNames.has(name) &&
        (requestedToolNames === undefined || requestedToolNames.includes(name))
      );
    const invocationToolNames = requestedToolNames === undefined ? undefined : [
      ...new Set([...(invocationConfig.requestedAllowedTools ?? []), ...selectedCallerTools]),
    ];
    return { callerToolNames, invocationToolNames };
  }

  const service = createCanonicalManagedBrokerService({
    auth: options.auth,
    readBrokerCredential,
    broker,
    apiUrl,
    inferenceApiBaseUrl,
    fetch: options.fetch,
    signal,
    maxActiveRuns: options.maxActive,
    clock: options.source.clock,
    resolveProvider: options.resolveProvider,
    onExecutionError: options.onExecutionError,
    // Publication brokers admit each tool call with the API: `context.asPerson`
    // needs its receipt. Single-project brokers keep their append shape.
    ...(accountAgentPublications
      ? { accountAgentPublications: true as const, toolCallAdmissions: true as const }
      : {}),
    resolveIngressOptions: () => ({
      ...ingressOptions,
      expectedOwner: { scopeKind: "project", projectId: ingressOptions.projectId },
      boundSource: undefined,
      resolveBoundSource: resolveSession.resolveBoundSource,
      authorizeScope,
    }),
    async prepareExecutor({ ingress, runScope, signal: preparationSignal, apiTools }) {
      const run = ingress.executor.run;
      const { checkpoint, replay, messages } = prepareHistory(ingress);
      const agentSource = ingress.executor.agentSource;
      if (agentSource.type !== "release") {
        throw new TypeError("Installed canonical agents require release sources");
      }
      // A published agent acting for its person may wait on the person's approval card; the
      // canonical broker opens person actions for exactly these runs. A run the broker opens a
      // tool approval channel for may wait on a checker for a project tool's own `approval`.
      const approvalWaits = (accountAgentPublications &&
        runScope.scopeKind === "account-agent-publication" && readBrokerCredential !== undefined) ||
        hasBrokerOwnedToolApproval(ingress, run.runId);
      const session = resolveSession(
        ingress.executor,
        preparationSignal,
        approvalWaits ? { approvalWaits: true } : undefined,
      );
      const projectToolNames = [
        ...getServerResolvedProjectToolNames(ingress.executor.input.forwardedProps),
      ].filter((name) =>
        isHostedDelegationToolAllowed(name, ingress.executor.input.allowDelegation)
      );
      const { configuration, projectExecutionConfiguration, verifySelector } =
        await prepareSelector(ingress, runScope, preparationSignal, session);
      const source = await broker.prepareSource({
        session: {
          ...session,
          // Source preparation constructs the session before the handler starts it.
          readMetricsProjectToken: () =>
            ingress.privateAuthority.sourceAuthToken ??
              ((ingress.executor.sourceProject ?? run.project).projectId === run.project.projectId
                ? ingress.privateAuthority.apiAuthToken
                : undefined),
        },
        ...(configuration ? { configuration } : {}),
        installation: {
          version: 1,
          mode: "project-tools",
          ...(projectExecutionConfiguration ? { projectExecutionConfiguration } : {}),
          owner: ingress.executor.owner,
          source: agentSource,
          root: "project",
          ...(ingress.executor.agentEntrypoint === undefined
            ? {}
            : { agentEntrypoint: ingress.executor.agentEntrypoint }),
          context: {
            agentId: run.agentId,
            projectId: run.project.projectId,
            projectSlug: run.project.projectSlug,
            ...(run.project.runtimeTargetBranchId
              ? { branch: run.project.runtimeTargetBranchId }
              : {}),
            userId: run.requestedByUserId ?? undefined,
            runId: run.runId,
          },
          allowedToolNames: projectToolNames,
          maxCalls: toolLimits.maxCalls,
          maxConcurrent: toolLimits.maxConcurrent,
        },
      });
      const policyOwner = new AbortController();
      const executionSignal = AbortSignal.any([
        preparationSignal,
        source.signal,
        policyOwner.signal,
      ]);
      let model: Awaited<ReturnType<typeof prepareCanonicalBrokerModel>> | undefined;
      let tools: Awaited<ReturnType<typeof prepareCanonicalBrokerTools>> | undefined;
      let closing: Promise<void> | undefined;
      const cleanup = () =>
        closing ??= (async () => {
          policyOwner.abort();
          const results = await Promise.allSettled([
            Promise.resolve().then(() => model?.cleanup()),
            Promise.resolve().then(() => source.close()),
            source.settled,
            Promise.resolve().then(() => tools?.cleanup()),
          ]);
          const errors = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : []
          );
          if (
            results[1]?.status === "fulfilled" && results[1].value.release === "reaper-required"
          ) errors.push(new Error("Installed agent source requires reaping"));
          if (errors.length) {
            throw new AggregateError(errors, "Installed agent preparation cleanup failed");
          }
        })();
      try {
        const prepared = await source.runOwned(async () => {
          if (verifySelector) await verifySelector(source.definition, executionSignal);
          model = await prepareCanonicalBrokerModel({
            ingress,
            sourceDefinition: source.definition,
            apiBaseUrl: inferenceApiBaseUrl,
            signal: executionSignal,
            limits: modelLimits,
          });
          tools = await prepareCanonicalBrokerTools({
            ingress,
            sourceDefinition: source.definition,
            apiTools,
            apiMcpUrl,
            studioMcpUrl,
            signal: executionSignal,
            limits: toolLimits,
            createRemoteToolSource,
          });
          executionSignal.throwIfAborted();
          return { model, tools };
        });
        const { callerToolNames, invocationToolNames } = selectTools(ingress, apiTools, source);
        const start: Omit<
          ManagedExecutorStartInput,
          "state" | "persistence" | "bindSessionOwnedWork"
        > = {
          preparedSource: source.capability,
          session,
          installation: {
            version: 1,
            owner: ingress.executor.owner,
            source: agentSource,
            root: "project",
            ...(ingress.executor.agentEntrypoint === undefined
              ? {}
              : { agentEntrypoint: ingress.executor.agentEntrypoint }),
            grant: {
              agentId: run.agentId,
              defaultModelId: prepared.model.modelId,
              maxSteps: prepared.model.maxSteps,
              models: [...prepared.model.model.grant.models].map(([id, policy]) => ({
                id,
                maxOutputTokens: policy.maxOutputTokens,
                providerToolNames: policy.providerTools.map((tool) => tool.name),
              })),
              allowedToolNames: [...prepared.tools.tools.catalog.keys()],
              hostToolFacadeIds: [],
              remoteToolSourceIds: ["project", ...prepared.tools.tools.sources.keys()],
              requiredCapabilities: ["project-steering", "conversation-user-text"],
              execution: {
                kind: "canonical",
                projectId: run.project.projectId,
                projectSlug: run.project.projectSlug,
                ...(run.project.runtimeTargetBranchId
                  ? { branchId: run.project.runtimeTargetBranchId }
                  : {}),
                userId: run.requestedByUserId ?? undefined,
                conversationId: run.conversationId,
                runId: run.runId,
                messageId: run.messageId,
                providerReplay: "required",
              },
            },
            capabilities: {
              persistence: {
                publishParentRunEvents: "canonical-parent-events",
                toolExposureCheckpoint: "canonical-tool-checkpoint",
                providerReplayCheckpoint: "canonical-provider-replay",
              },
              projectSteering: "canonical-project-steering",
              conversationUserText: "canonical-conversation-text",
            },
          },
          trustedRuntime: {
            projectToolNames,
            callerToolNames,
            sourceIntegrationPolicy: source.sourceIntegrationPolicy,
            // Keep source knowledge authority in the host, separate from run billing/persistence.
            hostedKnowledgeAuthToken: ingress.privateAuthority.sourceAuthToken ??
              ((ingress.executor.sourceProject ?? run.project).projectId === run.project.projectId
                ? ingress.privateAuthority.apiAuthToken
                : undefined),
            hostedKnowledgeApiUrl: apiUrl,
          },
          model: {
            ...prepared.model.model,
            ...(modelCallCaptureReceipts ? { modelCallCaptureReceipts } : {}),
          },
          tools: prepared.tools.tools,
          prepare: {
            agentId: run.agentId,
            modelId: prepared.model.modelId,
            maxSteps: prepared.model.maxSteps,
            ...(prepared.model.maxOutputTokens === undefined
              ? {}
              : { maxOutputTokens: prepared.model.maxOutputTokens }),
            ...(prepared.model.thinking === undefined ? {} : { thinking: prepared.model.thinking }),
            providerToolNames: prepared.model.providerToolNames,
            ...(invocationToolNames === undefined ? {} : { allowedToolNames: invocationToolNames }),
          },
        };
        const latestUserText = extractLatestUserText(ingress.executor.input.messages);
        return {
          start,
          messages,
          executionSignal,
          cleanup,
          latestConversationUserText: async (readSignal: AbortSignal) => {
            readSignal.throwIfAborted();
            return latestUserText;
          },
          initialCheckpoints: {
            initialToolExposureCheckpoint: checkpoint,
            initialProviderReplayCheckpoints: replay,
          },
        };
      } catch (error) {
        try {
          await cleanup();
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "Installed agent preparation failed");
        }
        throw error;
      }
    },
  });
  const capabilitySignal = AbortSignal.any([signal, broker.signal]);
  const capabilities = createCanonicalCapabilitiesHandler({
    projectExecutionConfigurationVersion: options.source.projectExecutionConfigurationVersion,
    confirmProjectExecutionConfiguration: resolveSession.confirmProjectExecutionConfiguration,
    confirmProjectRunExecution: options.confirmProjectRunExecution,
    accountAgentExecution: accountAgentPublications ? "bound-publications" : false,
    ...ingressOptions,
    signal: capabilitySignal,
  });
  let closing: Promise<void> | undefined;
  return {
    capabilities,
    // Hosts that require broker identity must detect an SDK that ignored their reader.
    modelCallCaptureReceiptsConfigured: modelCallCaptureReceipts === true,
    selectorReceiptConfigured: admittedSelector !== undefined,
    brokerCredentialConfigured: typeof readBrokerCredential === "function",
    get ready() {
      return !capabilitySignal.aborted;
    },
    handle: service.handle,
    // Admission drain deliberately keeps transport readiness and existing controls alive.
    beginDrain: service.beginDrain,
    drain: service.drain,
    cancel: service.cancel,
    resume: service.resume,
    get active() {
      return service.active;
    },
    settled: broker.settled,
    close: () =>
      closing ??= (async () => {
        lifetime.abort();
        const results = await Promise.allSettled([
          service.close(),
          broker.shutdown(),
          broker.settled,
        ]);
        const errors = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : []
        );
        if (
          results[1]?.status === "fulfilled" && results[1].value && "release" in results[1].value &&
          results[1].value.release === "reaper-required"
        ) errors.push(new Error("Installed agent service requires reaping"));
        if (errors.length) {
          throw new AggregateError(
            errors,
            "Installed agent service shutdown failed",
          );
        }
      })(),
  };
}
