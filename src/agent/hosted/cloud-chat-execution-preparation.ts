import { resolveVeryfrontCloudModelThinking } from "#veryfront/provider";
import {
  runWithVeryfrontCloudContext,
  runWithVeryfrontCloudContextAsync,
} from "#veryfront/provider/veryfront-cloud/context.ts";
import { loadVeryfrontCloudModelCatalog } from "#veryfront/provider/veryfront-cloud/shared.ts";

/** Longest preparation waits for the served catalog before resolving the model. */
const CATALOG_MAX_WAIT_MS = 3_000;
import { resolveRuntimeModel } from "../runtime/model-resolution.ts";
import type { HostedChatRuntimeCreationResult } from "./chat-runtime-contract.ts";
import {
  type HostedChatExecutionPreparationInput,
  type HostedChatExecutionPreparationResult,
  type HostedChatExecutionPreparationRootRunOptions,
  prepareHostedChatExecution,
} from "./chat-preparation.ts";
import type { RuntimeAgentThinkingConfig } from "../runtime/agent-definition.ts";

const DEFAULT_PERSIST_LATEST_USER_MESSAGE_OPERATION = "Persist durable root user message";
const DEFAULT_MISSING_USER_MESSAGE_ERROR_MESSAGE = "DURABLE_CHAT_ROOT_REQUIRES_USER_MESSAGE";
const DEFAULT_PERSIST_LATEST_USER_MESSAGE_FAILURE_MESSAGE =
  "Failed to persist user message before durable run setup";

/** Public API contract for Veryfront Cloud hosted chat execution preparation logger. */
export type VeryfrontCloudHostedChatExecutionPreparationLogger = {
  error: (message: string, metadata?: unknown) => void;
};

/** Input payload for prepare Veryfront Cloud hosted chat execution. */
export type PrepareVeryfrontCloudHostedChatExecutionInput<
  TRuntimeAgentDefinition extends {
    id: string;
    model?: string;
    thinking?: RuntimeAgentThinkingConfig;
    maxSteps?: number;
  },
  TRuntimeResult extends HostedChatRuntimeCreationResult,
> =
  & Omit<
    HostedChatExecutionPreparationInput<TRuntimeAgentDefinition, TRuntimeResult>,
    "resolveModelId" | "resolveModelThinking" | "rootRun"
  >
  & {
    rootRun?: Partial<HostedChatExecutionPreparationRootRunOptions>;
    logger?: VeryfrontCloudHostedChatExecutionPreparationLogger;
  };

/** Options accepted by create Veryfront Cloud hosted chat execution root run. */
export function createVeryfrontCloudHostedChatExecutionRootRunOptions(input: {
  rootRun?: Partial<HostedChatExecutionPreparationRootRunOptions>;
  logger?: VeryfrontCloudHostedChatExecutionPreparationLogger;
}): HostedChatExecutionPreparationRootRunOptions {
  const rootRun: HostedChatExecutionPreparationRootRunOptions = {
    persistLatestUserMessageOperation: input.rootRun?.persistLatestUserMessageOperation ??
      DEFAULT_PERSIST_LATEST_USER_MESSAGE_OPERATION,
    missingUserMessageErrorMessage: input.rootRun?.missingUserMessageErrorMessage ??
      DEFAULT_MISSING_USER_MESSAGE_ERROR_MESSAGE,
  };

  if (input.rootRun?.implementationKind !== undefined) {
    rootRun.implementationKind = input.rootRun.implementationKind;
  }

  if (input.rootRun?.instrumentation) {
    rootRun.instrumentation = input.rootRun.instrumentation;
  }

  if (input.rootRun?.onPersistLatestUserMessageFailure) {
    rootRun.onPersistLatestUserMessageFailure = input.rootRun.onPersistLatestUserMessageFailure;
  } else if (input.logger) {
    rootRun.onPersistLatestUserMessageFailure = (failure) => {
      input.logger?.error(DEFAULT_PERSIST_LATEST_USER_MESSAGE_FAILURE_MESSAGE, failure);
    };
  }

  return rootRun;
}

/** Prepare Veryfront Cloud hosted chat execution. */
export async function prepareVeryfrontCloudHostedChatExecution<
  TRuntimeAgentDefinition extends {
    id: string;
    model?: string;
    thinking?: RuntimeAgentThinkingConfig;
    maxSteps?: number;
  },
  TRuntimeResult extends HostedChatRuntimeCreationResult,
>(
  input: PrepareVeryfrontCloudHostedChatExecutionInput<
    TRuntimeAgentDefinition,
    TRuntimeResult
  >,
): Promise<
  HostedChatExecutionPreparationResult<TRuntimeAgentDefinition, TRuntimeResult>
> {
  const { logger, rootRun, ...preparationInput } = input;
  const cloudContext = {
    apiBaseUrl: String(input.apiUrl),
    apiToken: input.request.authToken,
    projectSlug: input.request.projectSlug,
    serviceLayer: "cloud" as const,
  };
  const resolveModelId = (modelId: string | undefined): string | undefined =>
    runWithVeryfrontCloudContext(
      cloudContext,
      () => modelId === undefined ? undefined : resolveRuntimeModel(modelId),
    );
  const resolveModelThinking: typeof resolveVeryfrontCloudModelThinking = (modelId) =>
    runWithVeryfrontCloudContext(cloudContext, () => resolveVeryfrontCloudModelThinking(modelId));

  return await prepareHostedChatExecution({
    ...preparationInput,
    fetchSteering: async (steeringInput) => {
      // Neither read depends on the other. Resolve model facts only after both
      // settle, using the same credentials and project for the load and reads.
      const loadCatalog = () =>
        runWithVeryfrontCloudContextAsync(
          cloudContext,
          () => loadVeryfrontCloudModelCatalog({ maxWaitMs: CATALOG_MAX_WAIT_MS }),
        );
      const [, steering] = await Promise.all([
        rootRun?.instrumentation?.trace
          ? rootRun.instrumentation.trace("chat.loadModelCatalog", loadCatalog)
          : loadCatalog(),
        preparationInput.fetchSteering(steeringInput),
      ]);
      return steering;
    },
    // A current registry cannot establish ownership of an old legacy tool name.
    // Restore legacy history through its authenticated per-result sidecar instead.
    legacyLoadSkillReplayAllowed: false,
    rootRun: createVeryfrontCloudHostedChatExecutionRootRunOptions({
      rootRun,
      logger,
    }),
    resolveModelId,
    resolveModelThinking,
  });
}
