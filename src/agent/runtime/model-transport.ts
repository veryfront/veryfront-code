/**
 * Model transport resolution for the agent runtime.
 *
 * @module agent/runtime/model-transport
 */

import "#veryfront/agent/runtime/agent-code-required.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { type AgentConfig, type RuntimeReasoningOption } from "../types.ts";
import type { ModelRuntime } from "#veryfront/provider";
import {
  resolveModelWithApplicationFactoryRunner,
  resolveModelWithCredential,
} from "#veryfront/provider/model-registry.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { warmVeryfrontCloudCatalog } from "#veryfront/provider/veryfront-cloud/provider.ts";
import { isVeryfrontCloudEnabled } from "#veryfront/platform/cloud/resolver.ts";
import { resolveProviderOptionsWithDefaults } from "./default-provider-options.ts";
import { runProjectAgentCode } from "./project-console.ts";
import {
  isImplicitAgentModel,
  resolveConfiguredAgentModel,
  resolveDirectProviderRuntimeModel,
  resolveModelProviderOptionKey,
  resolveRuntimeModel,
  routesDirectWithoutCatalog,
} from "./model-resolution.ts";
import {
  isVeryfrontCloudAnthropicSurfaceModel,
  readVeryfrontCloudModelFacts,
  resolveVeryfrontCloudModelThinking,
  resolveVeryfrontCloudReasoningOption,
  resolveVeryfrontCloudThinkingProviderOptions,
  VERYFRONT_CLOUD_MODEL_PREFIX,
} from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { hasDisabledThinking } from "./model-capabilities.ts";
import {
  requestsCredential,
  routeModelBeforeHook,
  settleCredentialModel,
} from "./model-transport-credential.ts";

const IntrinsicReflectApply = Reflect.apply;
const IntrinsicObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const StringStartsWith = String.prototype.startsWith;
const NativeAbortController = AbortController;
const AbortControllerAbort = AbortController.prototype.abort;
const EventTargetAddEventListener = EventTarget.prototype.addEventListener;
const EventTargetRemoveEventListener = EventTarget.prototype.removeEventListener;

function requireAbortIntrinsic<T>(getter: (() => T) | undefined, property: string): () => T {
  if (!getter) throw new TypeError(`Abort intrinsic ${property} is unavailable`);
  return getter;
}

const AbortControllerSignalGetter = requireAbortIntrinsic<AbortSignal>(
  IntrinsicObjectGetOwnPropertyDescriptor(AbortController.prototype, "signal")?.get,
  "signal",
);
const AbortSignalAbortedGetter = requireAbortIntrinsic<boolean>(
  IntrinsicObjectGetOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get,
  "aborted",
);
const AbortSignalReasonGetter = requireAbortIntrinsic<unknown>(
  IntrinsicObjectGetOwnPropertyDescriptor(AbortSignal.prototype, "reason")?.get,
  "reason",
);

export type ResolvedModelTransport = {
  requestedModel: string;
  resolvedModelString: string;
  languageModel: ModelRuntime;
  providerOptionKey?: string;
  headers?: HeadersInit;
  providerOptions?: Record<string, unknown>;
  reasoning?: RuntimeReasoningOption;
};

/** @internal Framework-owned model resolver for private transport authority. */
export type AgentModelRuntimeResolver = (modelId: string) => ModelRuntime | undefined;

type RevokerState = {
  revoked: boolean;
  revoke: () => void;
};

const modelRuntimeResolverRevokers = createPrivateWeakStore<
  AgentModelRuntimeResolver,
  RevokerState
>();

/**
 * The served catalog a private resolver's own credential sees: `load` fetches
 * it with that credential, and `read` runs synchronous catalog reads against
 * it. A resolver drawn at call time (a project-run execution) registers one so
 * its default-model and served-model decisions come from the same credential
 * as its model call, never from the ambient one.
 */
export type ModelRuntimeResolverCatalog = {
  load(): Promise<void>;
  read<T>(fn: () => T): T;
};

const modelRuntimeResolverCatalogs = createPrivateWeakStore<
  AgentModelRuntimeResolver,
  ModelRuntimeResolverCatalog
>();

/** @internal Attach the credential-scoped served catalog to a private resolver. */
export function registerModelRuntimeResolverCatalog(
  resolver: AgentModelRuntimeResolver,
  catalog: ModelRuntimeResolverCatalog,
): void {
  modelRuntimeResolverCatalogs.set(resolver, catalog);
}

/** @internal Run `fn` with the served catalog as the resolver's credential sees it now. */
export async function withModelRuntimeResolverCatalog<T>(
  resolver: AgentModelRuntimeResolver,
  fn: () => T,
): Promise<T> {
  const catalog = modelRuntimeResolverCatalogs.get(resolver);
  if (!catalog) return fn();
  await catalog.load();
  return catalog.read(fn);
}

/** Routes a configured model for a private resolver; `undefined` keeps the caller's model. */
export type ModelRuntimeResolverRoute = (model: string | undefined) => Promise<string | undefined>;

const modelRuntimeResolverRoutes = createPrivateWeakStore<
  AgentModelRuntimeResolver,
  ModelRuntimeResolverRoute
>();

/**
 * @internal Let a private resolver route the configured model before the
 * transport resolves. A resolver whose models another process builds registers
 * one: only that process can say which runtime model the configuration means.
 */
export function registerModelRuntimeResolverRoute(
  resolver: AgentModelRuntimeResolver,
  route: ModelRuntimeResolverRoute,
): void {
  modelRuntimeResolverRoutes.set(resolver, route);
}

/** @internal The runtime model a private resolver routes `model` to, if it routes at all. */
export async function routeModelRuntimeResolver(
  resolver: AgentModelRuntimeResolver | undefined,
  model: string | undefined,
): Promise<string | undefined> {
  const route = resolver ? modelRuntimeResolverRoutes.get(resolver) : undefined;
  return route ? await route(model) : undefined;
}

/** @internal Attach invocation-scoped cleanup to a privately resolved model runtime. */
export function registerModelRuntimeResolverRevoker(
  resolver: AgentModelRuntimeResolver,
  revoke: () => void,
): void {
  modelRuntimeResolverRevokers.set(resolver, { revoked: false, revoke });
}

/** @internal Revoke invocation-scoped authority attached to a private resolver, if any. */
export function revokeModelRuntimeResolver(resolver: AgentModelRuntimeResolver | undefined): void {
  if (!resolver) return;
  const state = modelRuntimeResolverRevokers.get(resolver);
  if (!state || state.revoked) return;
  state.revoked = true;
  state.revoke();
}

/** @internal Revoke private model authority before caller abort listeners run. */
export function createModelRuntimeResolverAbortGuard(
  resolver: AgentModelRuntimeResolver | undefined,
  signal?: AbortSignal,
): {
  revoke: () => void;
  dispose: () => void;
} {
  const revoke = () => revokeModelRuntimeResolver(resolver);
  if (signal) {
    const aborted: boolean = IntrinsicReflectApply(AbortSignalAbortedGetter, signal, []);
    if (aborted) revoke();
    else {
      IntrinsicReflectApply(EventTargetAddEventListener, signal, ["abort", revoke, { once: true }]);
    }
  }

  return {
    revoke,
    dispose: () => {
      if (signal) {
        IntrinsicReflectApply(EventTargetRemoveEventListener, signal, ["abort", revoke]);
      }
      revoke();
    },
  };
}

/** @internal Couple private model authority to a child cancellation signal. */
export function createModelRuntimeResolverAbortScope(
  resolver: AgentModelRuntimeResolver | undefined,
  upstreamSignal?: AbortSignal,
): {
  signal: AbortSignal;
  abort: (reason?: unknown) => void;
  revoke: () => void;
  dispose: () => void;
} {
  const controller = new NativeAbortController();
  const signal: AbortSignal = IntrinsicReflectApply(AbortControllerSignalGetter, controller, []);
  const revoke = () => revokeModelRuntimeResolver(resolver);
  const abort = (reason?: unknown) => {
    revoke();
    const aborted: boolean = IntrinsicReflectApply(AbortSignalAbortedGetter, signal, []);
    if (!aborted) {
      IntrinsicReflectApply(AbortControllerAbort, controller, [reason]);
    }
  };
  const abortFromUpstream = () => {
    const reason = upstreamSignal
      ? IntrinsicReflectApply(AbortSignalReasonGetter, upstreamSignal, [])
      : undefined;
    abort(reason);
  };

  if (upstreamSignal) {
    const upstreamAborted: boolean = IntrinsicReflectApply(
      AbortSignalAbortedGetter,
      upstreamSignal,
      [],
    );
    if (upstreamAborted) abortFromUpstream();
    else {
      IntrinsicReflectApply(EventTargetAddEventListener, upstreamSignal, [
        "abort",
        abortFromUpstream,
        { once: true },
      ]);
    }
  }

  return {
    signal,
    abort,
    revoke,
    dispose: () => {
      if (upstreamSignal) {
        IntrinsicReflectApply(EventTargetRemoveEventListener, upstreamSignal, [
          "abort",
          abortFromUpstream,
        ]);
      }
      revoke();
    },
  };
}

export interface ResolveAgentModelTransportInput {
  agentId: string;
  /** Only the model and its transport hook decide the transport; the rest is not read. */
  config: Partial<AgentConfig>;
  context: Record<string, unknown> | undefined;
  modelOverride: string | undefined;
  mode: "generate" | "stream";
  resolveModelRuntime?: AgentModelRuntimeResolver;
  modelCallThinking?: RuntimeReasoningOption & { enabled: boolean };
}

function resolveReasoningWithDefaults(
  modelString: string,
  existing: RuntimeReasoningOption | undefined,
  providerOptions: Record<string, unknown> | undefined,
): RuntimeReasoningOption | undefined {
  if (existing) {
    return existing;
  }

  if (hasDisabledThinking(providerOptions)) {
    return { enabled: false };
  }

  // A direct-provider model takes no catalog defaults, so it resolves the same
  // whatever another run loaded first.
  if (
    !(IntrinsicReflectApply(StringStartsWith, modelString, [
      VERYFRONT_CLOUD_MODEL_PREFIX,
    ]) as boolean) ||
    isVeryfrontCloudAnthropicSurfaceModel(modelString)
  ) {
    return undefined;
  }

  const thinking = resolveVeryfrontCloudModelThinking(modelString);
  return resolveVeryfrontCloudReasoningOption(modelString, thinking);
}

export async function resolveAgentModelTransport(
  input: ResolveAgentModelTransportInput,
): Promise<ResolvedModelTransport> {
  const configuredModel = input.modelOverride || input.config.model;
  const startsWithCloudPrefix = (model: string): boolean =>
    IntrinsicReflectApply(StringStartsWith, model, [VERYFRONT_CLOUD_MODEL_PREFIX]) as boolean;
  // Every decision below reads the served catalog: which model an omitted or
  // `auto` model means, whether an explicit provider model is served through
  // Veryfront Cloud, and the thinking defaults. An ambient run that can reach
  // Veryfront Cloud loads the catalog before any of them. A run with a private
  // model resolver was prepared from the catalog as it stood then, and its call
  // must keep what that preparation reserved, so it does not load it here.
  //
  // A private resolver that carries its own catalog (a project-run execution)
  // loads and reads that catalog with its own credential instead: the ambient
  // credential must not decide which model its credential pays for.
  //
  // A model that routes to a provider key never reaches Veryfront Cloud, so
  // an ambient run does not load the catalog for it: a stale login must not
  // log a catalog failure for a run that never uses it. It takes no catalog
  // thinking defaults either way.
  const privateCatalog = input.resolveModelRuntime
    ? modelRuntimeResolverCatalogs.get(input.resolveModelRuntime)
    : undefined;
  const isLocalModel = typeof configuredModel === "string" && configuredModel.startsWith("local/");
  if (privateCatalog) {
    if (!isLocalModel) await privateCatalog.load();
  } else if (
    !input.resolveModelRuntime && isVeryfrontCloudEnabled() && !isLocalModel &&
    !routesDirectWithoutCatalog(configuredModel)
  ) {
    await warmVeryfrontCloudCatalog();
  }
  const readCatalog = <T>(fn: () => T): T => privateCatalog ? privateCatalog.read(fn) : fn();
  const requestedModel = readCatalog(() => resolveConfiguredAgentModel(configuredModel));
  const directModel = (): string | undefined =>
    readCatalog(() => resolveDirectProviderRuntimeModel(configuredModel));
  const routed = routeModelBeforeHook({
    route: () => readCatalog(() => resolveRuntimeModel(configuredModel)),
    directModel,
    hasHook: input.config.resolveModelTransport !== undefined,
  });
  const routedModelString = routed.modelString;
  const usesVeryfrontCloud = startsWithCloudPrefix(routedModelString);
  const privatelyResolvedModel = input.resolveModelRuntime && usesVeryfrontCloud
    ? input.resolveModelRuntime(routedModelString)
    : undefined;
  let transport: Awaited<ReturnType<NonNullable<AgentConfig["resolveModelTransport"]>>> | undefined;
  if (!privatelyResolvedModel) {
    const hook = input.config.resolveModelTransport;
    if (hook) {
      transport = await withSpan(
        "chat.resolveModelTransportHook",
        async () =>
          runProjectAgentCode(() =>
            hook.call(input.config, {
              agentId: input.agentId,
              requestedModel,
              resolvedModel: routedModelString,
              context: input.context,
              mode: input.mode,
            })
          ),
      );
    }
  }
  // A hook credential replaces the environment key for this call only. It is
  // consumed here and never copied onto the returned transport, so it cannot
  // reach headers, traces or logs.
  const resolvedModelString = settleCredentialModel({
    agentId: input.agentId,
    transport,
    routed,
    implicitModel: isImplicitAgentModel(input.config.model) ||
      isImplicitAgentModel(configuredModel),
    directModel,
    agentDirectModel: () =>
      readCatalog(() => resolveDirectProviderRuntimeModel(input.config.model)),
  });

  const privateThinking = privatelyResolvedModel
    ? input.modelCallThinking ??
      readCatalog(() => resolveVeryfrontCloudModelThinking(resolvedModelString))
    : undefined;
  const privateReasoning = readCatalog(() =>
    resolveVeryfrontCloudReasoningOption(resolvedModelString, privateThinking)
  );
  // Private managed calls carry audited neutral controls. Only adaptive
  // Anthropic thinking needs native call data; legacy native temperature
  // overrides would replace the broker's persisted neutral input.
  function resolveTransportProviderOptions(): Record<string, unknown> | undefined {
    if (!privatelyResolvedModel) {
      return readCatalog(() =>
        resolveProviderOptionsWithDefaults(resolvedModelString, transport?.providerOptions)
      );
    }
    if (privateThinking?.enabled && privateReasoning === undefined) {
      return readCatalog(() =>
        resolveVeryfrontCloudThinkingProviderOptions(resolvedModelString, privateThinking)
      );
    }
    return undefined;
  }
  const providerOptions = resolveTransportProviderOptions();
  const languageModel = privatelyResolvedModel ?? transport?.model ??
    (requestsCredential(transport)
      ? resolveModelWithCredential(resolvedModelString, transport.credential)
      : resolveModelWithApplicationFactoryRunner(resolvedModelString, runProjectAgentCode));
  // A Veryfront Cloud model settles its protocol and capabilities on its first
  // async step. Settle it here, before anything reads them: the provider option
  // key below and the runtime's tool-calling, structured-output and replay
  // checks. A failure surfaces again when the model is called.
  if (
    readVeryfrontCloudModelFacts(languageModel) !== undefined &&
    typeof languageModel.prepare === "function"
  ) {
    await withSpan(
      "chat.prepareModel",
      () => Promise.resolve(languageModel.prepare!()).catch(() => {}),
    );
  }
  const providerOptionKey = readCatalog(() =>
    resolveModelProviderOptionKey(resolvedModelString, languageModel)
  );

  return {
    requestedModel,
    resolvedModelString,
    languageModel,
    ...(providerOptionKey ? { providerOptionKey } : {}),
    headers: transport?.headers,
    providerOptions,
    reasoning: privatelyResolvedModel
      ? privateReasoning
      : readCatalog(() =>
        resolveReasoningWithDefaults(resolvedModelString, transport?.reasoning, providerOptions)
      ),
  };
}
