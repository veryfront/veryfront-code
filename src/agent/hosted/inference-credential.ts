import { loadVeryfrontCloudCatalog } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { requireVeryfrontCloudBootstrap } from "#veryfront/provider/veryfront-cloud/shared.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { createVeryfrontCloudInferenceModel } from "#veryfront/provider/veryfront-cloud/provider.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

import {
  type AgentModelRuntimeResolver,
  registerModelRuntimeResolverRevoker,
} from "../runtime/model-transport.ts";
import type { ModelStreamTimeouts } from "../types.ts";
import { hostedFirstProgressWindowMs } from "./hosted-model-stream-timeouts.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import type {
  DefaultHostedChatRuntimeCreationOptions,
  DefaultHostedChatRuntimeTaskContext,
} from "./default-chat-runtime.ts";
import type { DefaultHostedInvokeAgentContext } from "./default-invoke-agent-tool.ts";
import type { HostedChildForkInstructionsContext } from "./child-fork-instructions.ts";
import type {
  RunAgentRuntimeForkStepInput,
  StartAgentRuntimeForkInput,
  StartAgentRuntimeForkWithHostToolsInput,
} from "../streaming/fork-runtime-stream.ts";

/** @internal Host-owned execution objects across which private inference authority is inherited. */
export type HostedInferenceAuthorityOwner =
  | DefaultHostedChatRuntimeCreationOptions
  | DefaultHostedChatRuntimeTaskContext
  | DefaultHostedInvokeAgentContext
  | HostedChildForkInstructionsContext
  | RunAgentRuntimeForkStepInput
  | StartAgentRuntimeForkInput
  | StartAgentRuntimeForkWithHostToolsInput;

const inferenceCatalogLoads = createPrivateWeakStore<
  AgentModelRuntimeResolver,
  (() => Promise<void>) | undefined
>();
const inferenceCredentials = createPrivateWeakStore<object, string>();
const VERYFRONT_CLOUD_MODEL_PREFIX = "veryfront-cloud/";
const IntrinsicReflectApply = Reflect.apply;
const ObjectFreeze = Object.freeze;
const StringStartsWith = String.prototype.startsWith;
const EventTargetAddEventListener = EventTarget.prototype.addEventListener;
const EventTargetRemoveEventListener = EventTarget.prototype.removeEventListener;
const AbortSignalAbortedGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!
  .get!;

/** @internal Bind a verified control-plane inference credential without exposing it on the request. */
export function registerHostedInferenceCredential(
  request: ParsedHostedChatRequest,
  credential: string | undefined,
): void {
  if (!credential) return;
  inferenceCredentials.set(request, credential);
}

/** @internal Create a model resolver without exposing verified inference authority. */
export function createVeryfrontCloudInferenceModelResolver(
  credential: string | (() => string),
  options: { apiBaseUrl?: string; projectSlug?: string; assertParentActive?: () => void } = {},
): AgentModelRuntimeResolver {
  let active = true;
  const resolver: AgentModelRuntimeResolver = (modelId) => {
    if (!IntrinsicReflectApply(StringStartsWith, modelId, [VERYFRONT_CLOUD_MODEL_PREFIX])) {
      return undefined;
    }

    return createVeryfrontCloudInferenceModel(
      modelId.slice(VERYFRONT_CLOUD_MODEL_PREFIX.length),
      credential,
      {
        ...(options.apiBaseUrl ? { apiBaseUrl: options.apiBaseUrl } : {}),
        ...(options.projectSlug === undefined ? {} : { projectSlug: options.projectSlug }),
        assertInferenceCredentialActive() {
          options.assertParentActive?.();
          if (!active) {
            throw new TypeError("Run-scoped inference credential is no longer active");
          }
        },
      },
    );
  };
  registerModelRuntimeResolverRevoker(resolver, () => {
    active = false;
    inferenceCatalogLoads.set(resolver, undefined);
  });
  return resolver;
}

/** @internal Create a model resolver without exposing verified inference authority. */
export function createHostedInferenceModelResolver(
  request: ParsedHostedChatRequest,
  options: { apiBaseUrl?: string } = {},
): AgentModelRuntimeResolver | undefined {
  const storedCredential = inferenceCredentials.get(request);
  if (typeof storedCredential !== "string") return undefined;
  const scope = { ...options, projectSlug: request.projectSlug ?? "" };
  const resolver = createVeryfrontCloudInferenceModelResolver(storedCredential, scope);
  // Only the root resolver owns a fixed, verified credential. Never warm a
  // rotating credential or substitute the callback catalog used for aliases.
  inferenceCatalogLoads.set(resolver, async () => {
    const bootstrap = requireVeryfrontCloudBootstrap(
      storedCredential,
      scope.apiBaseUrl,
      scope.projectSlug,
    );
    await loadVeryfrontCloudCatalog({ ...bootstrap, fresh: true });
  });
  return resolver;
}

/** @internal Let provider preparation join the same scoped load or read its fresh result. */
export function preloadHostedInferenceCatalog(resolver: AgentModelRuntimeResolver): void {
  if (!inferenceCatalogLoads.get(resolver)) return;
  // Check again inside the span in case the resolver has since been revoked.
  // Bootstrap errors still belong to model construction, never tool assembly.
  void withSpan("chat.preloadInferenceCatalog", async () => {
    await inferenceCatalogLoads.get(resolver)?.();
  }).catch(() => {});
}

const inheritedInferenceFactories = createPrivateWeakStore<
  HostedInferenceAuthorityOwner,
  (assertOwnerActive?: () => void) => AgentModelRuntimeResolver
>();

/** @internal Bind verified root inference authority to an owned runtime creation object. */
export function bindHostedChildInferenceAuthority(
  target: HostedInferenceAuthorityOwner,
  request: ParsedHostedChatRequest,
  options: { apiBaseUrl: string; signal?: AbortSignal },
): () => void {
  const credential = inferenceCredentials.get(request);
  if (!credential) return () => {};
  const signal = options.signal;
  const apiBaseUrl = options.apiBaseUrl;
  const projectSlug = request.projectSlug ?? "";
  let active = true;
  const revoke = () => {
    active = false;
  };
  if (signal) {
    IntrinsicReflectApply(EventTargetAddEventListener, signal, ["abort", revoke, { once: true }]);
  }
  inheritedInferenceFactories.set(target, (assertOwnerActive) => {
    const assertParentActive = () => {
      assertOwnerActive?.();
      if (!active || (signal && IntrinsicReflectApply(AbortSignalAbortedGetter, signal, []))) {
        throw new TypeError("Hosted parent inference authority is no longer active");
      }
    };
    assertParentActive();
    return createVeryfrontCloudInferenceModelResolver(credential, {
      apiBaseUrl,
      projectSlug,
      assertParentActive,
    });
  });
  return () => {
    revoke();
    if (signal) IntrinsicReflectApply(EventTargetRemoveEventListener, signal, ["abort", revoke]);
  };
}

const inheritedModelStreamTimeouts = createPrivateWeakStore<
  HostedInferenceAuthorityOwner,
  Readonly<ModelStreamTimeouts>
>();

const childStreamIdleTimeouts = createPrivateWeakStore<HostedInferenceAuthorityOwner, number>();

/** @internal Read the idle timeout of the watchdog that observes a child runtime's stream. */
export function readHostedChildStreamIdleTimeoutMs(
  target: HostedInferenceAuthorityOwner,
): number | undefined {
  return childStreamIdleTimeouts.get(target);
}

/** @internal Bind host-owned model stream budgets so delegated child runtimes inherit them. */
export function bindHostedChildModelStreamTimeouts(
  target: HostedInferenceAuthorityOwner,
  timeouts: ModelStreamTimeouts | undefined,
): void {
  if (!timeouts) return;
  inheritedModelStreamTimeouts.set(target, ObjectFreeze({ ...timeouts }));
}

/** @internal Read the host-owned model stream budgets inherited by a child runtime owner. */
export function readHostedChildModelStreamTimeouts(
  target: HostedInferenceAuthorityOwner,
): ModelStreamTimeouts | undefined {
  const timeouts = inheritedModelStreamTimeouts.get(target);
  return timeouts &&
      (timeouts.firstProgressTimeoutMs !== undefined ||
        timeouts.semanticIdleTimeoutMs !== undefined)
    ? { ...timeouts }
    : undefined;
}

/**
 * @internal Keep only inherited budgets that expire before a child's own stream
 * watchdog, counting the replay of a first-progress timeout. A longer budget
 * would never surface there, so the child keeps its framework default instead.
 * The watchdog timeout itself is bound too, so the child can keep its provider
 * retry wait inside it.
 */
export function restrictHostedChildModelStreamTimeouts(
  target: HostedInferenceAuthorityOwner,
  watchdogIdleTimeoutMs: number,
): void {
  childStreamIdleTimeouts.set(target, watchdogIdleTimeoutMs);
  const timeouts = inheritedModelStreamTimeouts.get(target);
  if (!timeouts) return;
  const first = timeouts.firstProgressTimeoutMs;
  const idle = timeouts.semanticIdleTimeoutMs;
  inheritedModelStreamTimeouts.set(
    target,
    ObjectFreeze({
      ...(first !== undefined && hostedFirstProgressWindowMs(first) < watchdogIdleTimeoutMs
        ? { firstProgressTimeoutMs: first }
        : {}),
      ...(idle !== undefined && idle < watchdogIdleTimeoutMs
        ? { semanticIdleTimeoutMs: idle }
        : {}),
    }),
  );
}

function inheritHostedChildModelStreamTimeouts(
  target: HostedInferenceAuthorityOwner,
  source: HostedInferenceAuthorityOwner,
): void {
  const timeouts = inheritedModelStreamTimeouts.get(source);
  if (timeouts) inheritedModelStreamTimeouts.set(target, timeouts);
  const streamIdleTimeoutMs = childStreamIdleTimeouts.get(source);
  if (streamIdleTimeoutMs !== undefined) childStreamIdleTimeouts.set(target, streamIdleTimeoutMs);
}

/** @internal Preserve private inference authority across owned context copies. */
export function inheritHostedChildInferenceAuthority(
  target: HostedInferenceAuthorityOwner,
  source: HostedInferenceAuthorityOwner,
): void {
  inheritHostedChildModelStreamTimeouts(target, source);
  const factory = inheritedInferenceFactories.get(source);
  if (factory) inheritedInferenceFactories.set(target, factory);
}

/** @internal Create independent, single-call inference authority for a default child step. */
export function createHostedChildInferenceModelResolver(
  target: HostedInferenceAuthorityOwner,
): AgentModelRuntimeResolver | undefined {
  return inheritedInferenceFactories.get(target)?.();
}

/** @internal Restrict inherited authority to an immediate child's execution lifetime. */
export function scopeHostedChildInferenceAuthority(
  target: HostedInferenceAuthorityOwner,
  source: HostedInferenceAuthorityOwner,
  signal?: AbortSignal,
): () => void {
  inheritHostedChildModelStreamTimeouts(target, source);
  const factory = inheritedInferenceFactories.get(source);
  if (!factory) return () => {};
  let active = true;
  const revoke = () => {
    active = false;
  };
  if (signal) {
    IntrinsicReflectApply(EventTargetAddEventListener, signal, ["abort", revoke, { once: true }]);
  }
  inheritedInferenceFactories.set(target, (assertDescendantActive) =>
    factory(() => {
      assertDescendantActive?.();
      if (!active || (signal && IntrinsicReflectApply(AbortSignalAbortedGetter, signal, []))) {
        throw new TypeError("Hosted child inference authority is no longer active");
      }
    }));
  return () => {
    revoke();
    if (signal) IntrinsicReflectApply(EventTargetRemoveEventListener, signal, ["abort", revoke]);
  };
}

/** @internal Own verified child authority from runtime construction through final cleanup. */
export async function createHostedRuntimeWithChildInferenceAuthority<
  T extends { cleanup: () => Promise<void> },
>(
  target: HostedInferenceAuthorityOwner,
  request: ParsedHostedChatRequest | undefined,
  options: { apiBaseUrl: string; signal?: AbortSignal },
  create: () => Promise<T>,
): Promise<T> {
  const revoke = request ? bindHostedChildInferenceAuthority(target, request, options) : () => {};
  try {
    const runtime = await create();
    let cleanupPromise: Promise<void> | undefined;
    return {
      ...runtime,
      cleanup: () => {
        revoke();
        if (!cleanupPromise) cleanupPromise = runtime.cleanup();
        return cleanupPromise;
      },
    };
  } catch (error) {
    revoke();
    throw error;
  }
}
