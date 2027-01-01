import { DURABLE_RUN_EVENT_PERSISTENCE_FAILED, isVeryfrontError } from "#veryfront/errors";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import type { AgentConfig } from "../types.ts";
import {
  captureProviderReplayCheckpoint,
  createProviderReplayCheckpointEmissionState,
  type ProviderReplayCheckpoint,
  type ProviderReplayCheckpointEmissionState,
} from "./provider-replay.ts";
import {
  getRuntimeProviderReplayCheckpointMessageId,
  getRuntimeProviderReplayCheckpointPersister,
  getRuntimeProviderReplayCheckpoints,
  getRuntimeProviderReplayCheckpointTurnComplete,
  getRuntimeProviderReplayCheckpointTurnFailed,
  getRuntimeProviderReplayInvokeAgentToolNames,
  isRuntimeProviderReplayCheckpointPersistenceRequired,
  type ProviderReplayInvokeAgentToolCall,
  type ProviderReplayInvokeAgentToolName,
  type ProviderReplayTurnFailure,
} from "./runtime-tool-config.ts";

const ObjectHasOwn = Object.hasOwn;

export type RuntimeProviderReplayCheckpointEmission = {
  state: ProviderReplayCheckpointEmissionState | undefined;
  persist: ((checkpoint: ProviderReplayCheckpoint) => void | Promise<void>) | undefined;
  complete:
    | ((invokeAgentToolCalls?: ProviderReplayInvokeAgentToolCall[]) => void | Promise<void>)
    | undefined;
  invokeAgentToolNames: ReadonlySet<ProviderReplayInvokeAgentToolName>;
  fail: ((failure?: ProviderReplayTurnFailure) => void | Promise<void>) | undefined;
  failed: boolean;
  required: boolean;
};

export function resolveRuntimeProviderReplayCheckpointEmission(
  config: AgentConfig,
): RuntimeProviderReplayCheckpointEmission {
  const messageId = getRuntimeProviderReplayCheckpointMessageId(config);
  const checkpoints = getRuntimeProviderReplayCheckpoints(config);
  let existingCheckpoint: ProviderReplayCheckpoint | undefined;
  if (messageId && checkpoints) {
    for (let index = 0; index < checkpoints.length; index++) {
      if (!ObjectHasOwn(checkpoints, index)) continue;
      const checkpoint = checkpoints[index];
      if (checkpoint?.messageId === messageId) {
        existingCheckpoint = checkpoint;
        break;
      }
    }
  }
  return {
    state: messageId
      ? createProviderReplayCheckpointEmissionState({ messageId, existingCheckpoint })
      : undefined,
    persist: getRuntimeProviderReplayCheckpointPersister(config),
    complete: getRuntimeProviderReplayCheckpointTurnComplete(config),
    invokeAgentToolNames: createPrivateSet(getRuntimeProviderReplayInvokeAgentToolNames(config)),
    fail: getRuntimeProviderReplayCheckpointTurnFailed(config),
    failed: false,
    required: isRuntimeProviderReplayCheckpointPersistenceRequired(config),
  };
}

export async function failProviderReplayCheckpointTurn(
  emission: RuntimeProviderReplayCheckpointEmission,
  failure?: ProviderReplayTurnFailure,
): Promise<void> {
  if (emission.failed) return;
  emission.failed = true;
  await emission.fail?.(failure);
}

export async function persistProviderReplayCheckpointAfterTurn(input: {
  emission: RuntimeProviderReplayCheckpointEmission;
  providerMetadata: Record<string, unknown> | undefined;
  invokeAgentToolCalls?: ProviderReplayInvokeAgentToolCall[];
  deferCompletion?: boolean;
}): Promise<void> {
  try {
    await persistProviderReplayCheckpointAfterTurnUnsafe(input);
  } catch (error) {
    await failProviderReplayCheckpointTurn(
      input.emission,
      resolveProviderReplayPersistenceFailure(error),
    );
    throw error;
  }
}

/**
 * Attribute a checkpoint persistence failure to Veryfront, not to the provider.
 *
 * Only the curated title and code of our own durable-run-event error cross the
 * boundary; anything else falls back to the relay's neutral default.
 */
function resolveProviderReplayPersistenceFailure(
  error: unknown,
): ProviderReplayTurnFailure | undefined {
  if (
    !isVeryfrontError(error) ||
    error.slug !== DURABLE_RUN_EVENT_PERSISTENCE_FAILED.slug
  ) {
    return undefined;
  }
  return {
    message: error.title,
    code: "DURABLE_RUN_EVENT_PERSISTENCE_FAILED",
  };
}

async function persistProviderReplayCheckpointAfterTurnUnsafe(input: {
  emission: RuntimeProviderReplayCheckpointEmission;
  providerMetadata: Record<string, unknown> | undefined;
  invokeAgentToolCalls?: ProviderReplayInvokeAgentToolCall[];
  deferCompletion?: boolean;
}): Promise<void> {
  if (!input.emission.state) {
    if (input.emission.required) {
      throw DURABLE_RUN_EVENT_PERSISTENCE_FAILED.create({
        detail: "provider replay checkpoint message identity is required",
      });
    }
    if (input.deferCompletion !== true) {
      await input.emission.complete?.(input.invokeAgentToolCalls);
    }
    return;
  }
  const checkpoint = captureProviderReplayCheckpoint(
    input.emission.state,
    input.providerMetadata,
  );
  if (!checkpoint) {
    if (input.deferCompletion !== true) {
      await input.emission.complete?.(input.invokeAgentToolCalls);
    }
    return;
  }
  if (!input.emission.persist) {
    if (input.emission.required) {
      throw DURABLE_RUN_EVENT_PERSISTENCE_FAILED.create({
        detail: "provider replay checkpoint persistence is required before continuation",
      });
    }
    return;
  }
  await input.emission.persist(checkpoint);
  if (input.deferCompletion !== true) {
    await input.emission.complete?.(input.invokeAgentToolCalls);
  }
}

export async function completeDeferredProviderReplayCheckpointTurn(
  emission: RuntimeProviderReplayCheckpointEmission,
  invokeAgentToolCalls: ProviderReplayInvokeAgentToolCall[] | undefined,
): Promise<void> {
  try {
    await emission.complete?.(invokeAgentToolCalls);
  } catch (error) {
    await failProviderReplayCheckpointTurn(
      emission,
      resolveProviderReplayPersistenceFailure(error),
    );
    throw error;
  }
}
