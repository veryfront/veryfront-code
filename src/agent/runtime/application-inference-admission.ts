import { resolveRuntimeModel, routesDirectWithoutCatalog } from "./model-resolution.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import { IntrinsicPromise } from "#veryfront/platform/compat/primordials/promise.ts";
import { chainPrivatePromise } from "#veryfront/security/private-promise.ts";
import { withResponseBodyScope } from "#veryfront/utils/response-body-scope.ts";
import { createVeryfrontCloudInferenceModel } from "#veryfront/provider/veryfront-cloud/provider.ts";
import {
  requireSecureInferenceApiBaseUrl,
  requireVeryfrontCloudBootstrap,
} from "#veryfront/provider/veryfront-cloud/shared.ts";
import {
  loadVeryfrontCloudCatalog,
  withVeryfrontCloudCatalogScope,
} from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { resolveVeryfrontInferenceApiBaseUrlFromHostEnv } from "#veryfront/platform/cloud/resolver.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import type { DurableChatBackend } from "#veryfront/chat/backend/types.ts";
import type { AgentRuntimeInternalOptions } from "./index.ts";
import {
  createApplicationInferenceRuntimeAdmission,
  getHostApplicationInferenceAdmitter,
} from "./host-application-inference-admitter.ts";
import {
  type ConversationRunChunkMirror,
  createHostedConversationRunChunkMirror,
} from "#veryfront/agent/conversation/run-chunk-mirror.ts";
import {
  type AgentModelRuntimeResolver,
  registerModelRuntimeResolverCatalog,
  registerModelRuntimeResolverRevoker,
} from "./model-transport.ts";

const VERYFRONT_CLOUD_MODEL_PREFIX = "veryfront-cloud/";
const CATALOG_LOAD_MAX_WAIT_MS = 3_000;
const IntrinsicReflectApply = Reflect.apply;
const StringStartsWith = String.prototype.startsWith;
const StringSlice = String.prototype.slice;
const DateNow = Date.now;
const DateParse = Date.parse;
const NativeSetTimeout = globalThis.setTimeout;
const NativeClearTimeout = globalThis.clearTimeout;
const AbortControllerAbort = AbortController.prototype.abort;
const AbortSignalAbortedGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!
  .get!;
const ObjectCreate = Object.create;
const NativeWeakMap = WeakMap;
const WeakMapGet = WeakMap.prototype.get;
const WeakMapSet = WeakMap.prototype.set;
const unboundedScopeSignal = new AbortController().signal;

export type ApplicationInferenceFinalizeStatus = "completed" | "failed" | "cancelled";

export interface ApplicationInferenceAdmission {
  runId: string;
  inferenceToken: string;
  /** Appends the run's events; absent when the API does not issue one. */
  runEventToken?: string;
  expiresAt: string;
  finalize: (status: ApplicationInferenceFinalizeStatus) => Promise<void> | void;
}

/** The stored message that a run answers in the saved chat of an app user. */
export interface ApplicationChatTurn {
  appUserId: string;
  conversationId: string;
  messageId: string;
}

/** The saved chats of a deployed app. */
export interface ApplicationChats {
  /** Open the chats of one user of the app. */
  createChatBackend(owner: string): DurableChatBackend;
}

export type ApplicationInferenceAdmissionCallback = (
  agentId: string,
  chat?: ApplicationChatTurn,
) => Promise<ApplicationInferenceAdmission>;

interface ApplicationInferenceScope {
  readonly admit: ApplicationInferenceAdmissionCallback;
  readonly chats?: ApplicationChats;
  readonly signal: AbortSignal;
  readonly expiresAtMs?: number;
  active: boolean;
}

export interface PrivateApplicationInferenceRuntime {
  runId: string;
  signal: AbortSignal;
  runtimeOptions: AgentRuntimeInternalOptions;
  finish: (status: ApplicationInferenceFinalizeStatus) => void;
  /** Resolves once the host was told how the run ended. Absent in a project worker. */
  finished?: Promise<void>;
  onAbandon: () => void;
  prepareAgent<T>(fn: () => T): Promise<T>;
  /**
   * Mirrors the run's chat stream to its events, as hosted chat records its
   * runs. Absent when the admission carried no run event token.
   */
  createRunChunkMirror?: () => ConversationRunChunkMirror;
}

interface RetainedCredentialScope {
  readonly credential: string;
  readonly apiBaseUrl: string;
  readonly signal: AbortSignal;
  active: boolean;
}

interface RetainedAdmissionScope {
  readonly admit: ApplicationInferenceAdmissionCallback;
  readonly chats?: ApplicationChats;
  readonly signal: AbortSignal;
  readonly expiresAtMs?: number;
}

const scopes = new AsyncLocalStorage<ApplicationInferenceScope>();
const runtimeAdmissions = new NativeWeakMap<
  PrivateApplicationInferenceRuntime,
  RetainedAdmissionScope
>();
const AsyncLocalStorageRun = AsyncLocalStorage.prototype.run;
const AsyncLocalStorageGetStore = AsyncLocalStorage.prototype.getStore;

function isAbortSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal ? IntrinsicReflectApply(AbortSignalAbortedGetter, signal, []) as boolean : false;
}

function resolveTrustedInferenceApiBaseUrl(): string {
  const apiBaseUrl = resolveVeryfrontInferenceApiBaseUrlFromHostEnv();
  requireSecureInferenceApiBaseUrl(apiBaseUrl);
  return apiBaseUrl;
}

function createRetainedResolver(input: {
  credential: string;
  expiresAt: string;
  signal: AbortSignal;
  expire: () => void;
}): {
  resolver: AgentModelRuntimeResolver;
  prepareAgent<T>(fn: () => T): Promise<T>;
} {
  const expiresAtMs = IntrinsicReflectApply(DateParse, Date, [input.expiresAt]) as number;
  const scope: RetainedCredentialScope = {
    credential: input.credential,
    apiBaseUrl: resolveTrustedInferenceApiBaseUrl(),
    signal: input.signal,
    active: true,
  };
  const readActiveCredential = (): string => {
    const aborted = isAbortSignalAborted(scope.signal);
    if (!scope.active || aborted || Number.isNaN(expiresAtMs) || expiresAtMs <= DateNow()) {
      input.expire();
      throw new TypeError("Application inference credential is no longer active");
    }
    return scope.credential;
  };
  const resolver: AgentModelRuntimeResolver = (modelId) => {
    if (!IntrinsicReflectApply(StringStartsWith, modelId, [VERYFRONT_CLOUD_MODEL_PREFIX])) {
      return undefined;
    }
    return createVeryfrontCloudInferenceModel(
      IntrinsicReflectApply(StringSlice, modelId, [VERYFRONT_CLOUD_MODEL_PREFIX.length]) as string,
      readActiveCredential(),
      {
        apiBaseUrl: scope.apiBaseUrl,
        assertInferenceCredentialActive() {
          readActiveCredential();
        },
      },
    );
  };
  const catalogScope = () => {
    const bootstrap = requireVeryfrontCloudBootstrap(readActiveCredential(), scope.apiBaseUrl);
    return {
      apiBaseUrl: bootstrap.apiBaseUrl,
      apiToken: bootstrap.apiToken,
      ...(bootstrap.projectSlug ? { projectSlug: bootstrap.projectSlug } : {}),
    };
  };
  const catalog = {
    async load() {
      await loadVeryfrontCloudCatalog({
        ...catalogScope(),
        fresh: true,
        maxWaitMs: CATALOG_LOAD_MAX_WAIT_MS,
        assertCredentialActive: () => {
          readActiveCredential();
        },
      });
    },
    read: <T>(fn: () => T): T => withVeryfrontCloudCatalogScope(catalogScope(), fn),
  };
  registerModelRuntimeResolverCatalog(resolver, catalog);
  registerModelRuntimeResolverRevoker(resolver, () => {
    scope.active = false;
  });
  return {
    resolver,
    async prepareAgent(fn) {
      await catalog.load();
      return catalog.read(fn);
    },
  };
}

function createPrivateRuntime(
  admission: ApplicationInferenceAdmission,
): PrivateApplicationInferenceRuntime {
  const controller = new AbortController();
  let finalized = false;
  let closed = false;
  const expiresAtMs = IntrinsicReflectApply(DateParse, Date, [admission.expiresAt]) as number;
  const close = (reason = "The run has ended") => {
    if (closed) return;
    closed = true;
    IntrinsicReflectApply(AbortControllerAbort, controller, [
      new DOMException(reason, "AbortError"),
    ]);
  };
  const timer = NativeSetTimeout(
    () => {
      close("Application inference credential expired");
      finish("cancelled");
    },
    Number.isFinite(expiresAtMs) ? Math.max(0, expiresAtMs - DateNow()) : 0,
  );
  let reportFinished = () => {};
  const finished = new IntrinsicPromise<void>((resolve) => {
    reportFinished = resolve;
  });
  const finish = (status: ApplicationInferenceFinalizeStatus) => {
    if (finalized) return;
    finalized = true;
    NativeClearTimeout(timer);
    close();
    try {
      const completion = admission.finalize(status);
      if (completion) void chainPrivatePromise(completion, reportFinished, reportFinished);
      else reportFinished();
    } catch {
      // Reconciliation owns cleanup if the host finalizer cannot be reached.
      reportFinished();
    }
  };
  const transport = createRetainedResolver({
    credential: admission.inferenceToken,
    expiresAt: admission.expiresAt,
    signal: controller.signal,
    expire: close,
  });
  const runtimeOptions: AgentRuntimeInternalOptions = {
    resolveModelRuntime: transport.resolver,
    onStreamCompletion(completion) {
      // Producer settlement also occurs after an in-band error. The AG-UI
      // relay observes the terminal event and selects the durable status.
      void chainPrivatePromise(completion, () => {}, () => finish("failed"));
    },
  };
  const runtime = ObjectCreate(null) as PrivateApplicationInferenceRuntime & {
    readonly then?: undefined;
  };
  defineOwnDataProperty(runtime, "runId", admission.runId, { enumerable: true });
  defineOwnDataProperty(runtime, "signal", controller.signal, { enumerable: true });
  defineOwnDataProperty(runtime, "runtimeOptions", runtimeOptions, { enumerable: true });
  defineOwnDataProperty(runtime, "finish", finish, { enumerable: true });
  defineOwnDataProperty(runtime, "finished", finished, { enumerable: true });
  defineOwnDataProperty(runtime, "onAbandon", () => finish("failed"), { enumerable: true });
  defineOwnDataProperty(runtime, "prepareAgent", transport.prepareAgent, { enumerable: true });
  const runEventToken = admission.runEventToken;
  if (typeof runEventToken === "string" && runEventToken.length > 0) {
    const apiUrl = resolveTrustedInferenceApiBaseUrl();
    defineOwnDataProperty(
      runtime,
      "createRunChunkMirror",
      () =>
        createHostedConversationRunChunkMirror({
          authToken: runEventToken,
          apiUrl,
          // A deployed page's run belongs to no conversation. Appends address
          // the run; the mirror keeps this id only in its local receipts.
          conversationId: admission.runId,
          runId: admission.runId,
          latestEventId: 0,
          latestExternalEventSequence: 0,
          // The host's captured transport: tenant code that replaces
          // `globalThis.fetch` must never receive the run event token.
          fetch: createVeryfrontApiOriginBoundOutboundFetch(apiUrl),
        }),
      { enumerable: true },
    );
  }
  defineOwnDataProperty(runtime, "then", undefined);
  return runtime;
}

function createApplicationInferenceScope(
  admissionScope: RetainedAdmissionScope,
  active = true,
): ApplicationInferenceScope & { readonly then?: undefined } {
  const scope = ObjectCreate(null) as ApplicationInferenceScope & { readonly then?: undefined };
  defineOwnDataProperty(scope, "admit", admissionScope.admit, { enumerable: true });
  defineOwnDataProperty(scope, "signal", admissionScope.signal, { enumerable: true });
  if (admissionScope.chats) {
    defineOwnDataProperty(scope, "chats", admissionScope.chats, { enumerable: true });
  }
  if (admissionScope.expiresAtMs !== undefined) {
    defineOwnDataProperty(scope, "expiresAtMs", admissionScope.expiresAtMs, { enumerable: true });
  }
  defineOwnDataProperty(scope, "active", active, { enumerable: true, writable: true });
  defineOwnDataProperty(scope, "then", undefined);
  return scope;
}

function isApplicationInferenceScopeActive(
  scope: ApplicationInferenceScope | undefined,
): scope is ApplicationInferenceScope {
  if (!scope?.active || isAbortSignalAborted(scope.signal)) return false;
  const expiresAtMs = scope.expiresAtMs;
  return expiresAtMs === undefined || (Number.isFinite(expiresAtMs) && expiresAtMs > DateNow());
}

export async function runWithApplicationInferenceAdmission<T>(
  admit: ApplicationInferenceAdmissionCallback,
  fn: () => Promise<T> | T,
  signal: AbortSignal = unboundedScopeSignal,
  chats?: ApplicationChats,
): Promise<T> {
  const scope = createApplicationInferenceScope({ admit, signal, chats });
  // The scope stays active while a response body that `fn` returned streams:
  // the work producing it may still ask for admission.
  return await withResponseBodyScope(
    () => IntrinsicReflectApply(AsyncLocalStorageRun, scopes, [scope, fn]) as Promise<T>,
    () => {
      scope.active = false;
    },
  );
}

function createInactiveApplicationInferenceScope(): ApplicationInferenceScope {
  return createApplicationInferenceScope(
    {
      admit: () => Promise.reject(new TypeError("Application inference admission is inactive")),
      signal: unboundedScopeSignal,
    },
    false,
  );
}

export function runWithRetainedApplicationInferenceAdmission<T>(
  runtime: PrivateApplicationInferenceRuntime,
  fn: () => Promise<T> | T,
): Promise<T> | T {
  const admissionScope = IntrinsicReflectApply(WeakMapGet, runtimeAdmissions, [runtime]) as
    | RetainedAdmissionScope
    | undefined;
  let scope = createInactiveApplicationInferenceScope();
  if (admissionScope) {
    const candidate = createApplicationInferenceScope(admissionScope);
    if (isApplicationInferenceScopeActive(candidate)) scope = candidate;
  }
  return IntrinsicReflectApply(AsyncLocalStorageRun, scopes, [scope, fn]) as Promise<T> | T;
}

export function hasApplicationInferenceAdmission(): boolean {
  const scope = IntrinsicReflectApply(AsyncLocalStorageGetStore, scopes, []) as
    | ApplicationInferenceScope
    | undefined;
  return isApplicationInferenceScopeActive(scope);
}

function retainAdmissionForRuntime(
  runtime: PrivateApplicationInferenceRuntime,
  admit: ApplicationInferenceAdmissionCallback,
  expiresAtMs: number,
): void {
  IntrinsicReflectApply(WeakMapSet, runtimeAdmissions, [
    runtime,
    { admit, signal: runtime.signal, expiresAtMs },
  ]);
}

function closeLateAdmission(admission: ApplicationInferenceAdmission): void {
  try {
    const completion = admission.finalize("cancelled");
    if (completion) void chainPrivatePromise(completion, () => {}, () => {});
  } catch {
    // Reconciliation owns cleanup if the host finalizer cannot be reached.
  }
}

async function admitPrivateApplicationInferenceRuntime(
  admissionScope: ApplicationInferenceScope,
  agentId: string,
  signal: AbortSignal | undefined,
  chat?: ApplicationChatTurn,
): Promise<PrivateApplicationInferenceRuntime | undefined> {
  if (
    !isApplicationInferenceScopeActive(admissionScope) || isAbortSignalAborted(signal)
  ) {
    return undefined;
  }
  return await chainPrivatePromise(admissionScope.admit(agentId, chat), (admission) => {
    if (
      !isApplicationInferenceScopeActive(admissionScope) || isAbortSignalAborted(signal)
    ) {
      closeLateAdmission(admission);
      return undefined;
    }
    const runtime = createPrivateRuntime(admission);
    const runtimeExpiresAtMs = IntrinsicReflectApply(DateParse, Date, [
      admission.expiresAt,
    ]) as number;
    retainAdmissionForRuntime(runtime, admissionScope.admit, runtimeExpiresAtMs);
    if (signal) {
      const cancel = () => runtime.finish("cancelled");
      if (isAbortSignalAborted(signal)) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
    }
    return runtime;
  });
}

export async function getPrivateApplicationInferenceRuntimeOptions(
  agentId: string,
  signal?: AbortSignal,
): Promise<PrivateApplicationInferenceRuntime | undefined> {
  const scope = IntrinsicReflectApply(AsyncLocalStorageGetStore, scopes, []) as
    | ApplicationInferenceScope
    | undefined;
  if (!isApplicationInferenceScopeActive(scope)) return undefined;
  return await admitPrivateApplicationInferenceRuntime(scope, agentId, signal);
}

/** The saved chats of the deployed app that answers the current request. */
export interface CurrentApplicationChats extends ApplicationChats {
  /** Admit the run that answers a stored message. It outlives the request. */
  admitReply(
    agentId: string,
    chat: ApplicationChatTurn,
  ): Promise<PrivateApplicationInferenceRuntime>;
}

/** Saved chats of the current request, or `undefined` when its host cannot save chats. */
export function getApplicationChats(): CurrentApplicationChats | undefined {
  const scope = IntrinsicReflectApply(AsyncLocalStorageGetStore, scopes, []) as
    | ApplicationInferenceScope
    | undefined;
  const chats = scope?.chats;
  if (!chats || !isApplicationInferenceScopeActive(scope)) return undefined;
  const replyScope = createApplicationInferenceScope({
    admit: scope.admit,
    signal: unboundedScopeSignal,
  });
  return {
    createChatBackend: (owner) => chats.createChatBackend(owner),
    async admitReply(agentId, chat) {
      const runtime = await admitPrivateApplicationInferenceRuntime(
        replyScope,
        agentId,
        undefined,
        chat,
      );
      if (!runtime) throw new Error("Application inference admission was cancelled");
      return runtime;
    },
  };
}

/** Whether a run needs an admitted runtime, and the runtime when it was admitted. */
export interface ApplicationInferenceRuntimeAdmission {
  required: boolean;
  runtime?: PrivateApplicationInferenceRuntime;
}

/** Admits a run on behalf of code that has no admission scope of its own. */
export type HostApplicationInferenceAdmitter = (
  agentId: string,
  model: string | undefined,
  signal: AbortSignal | undefined,
) => Promise<ApplicationInferenceRuntimeAdmission>;

export {
  __resetHostApplicationInferenceAdmissionForTests,
  createApplicationInferenceRuntimeAdmission,
  enableHostApplicationInferenceAdmission,
} from "./host-application-inference-admitter.ts";

/**
 * A model this realm reaches itself is never admitted by the host, which
 * cannot see it: a local model, a provider the application registered its own
 * runtime for, or one it holds a key for.
 */
function resolvesInThisRealm(model: string | undefined): boolean {
  return model?.startsWith("local/") === true || routesDirectWithoutCatalog(model);
}

/**
 * Whether {@link admitApplicationInferenceRuntime} can require an admitted
 * runtime for `model`. Synchronous, so a caller that needs none adds no async
 * step before it starts the run.
 */
export function mayRequireApplicationInferenceRuntime(model: string | undefined): boolean {
  if (getHostApplicationInferenceAdmitter() && !hasApplicationInferenceAdmission()) {
    return !resolvesInThisRealm(model);
  }
  return shouldUseApplicationInferenceRuntime(model);
}

/**
 * Decide whether `model` runs on an admitted runtime and admit it. Inside a
 * project worker the host decides and admits; elsewhere the scope in the
 * current async context does. `runtime` is absent when a required admission
 * was cancelled.
 */
export async function admitApplicationInferenceRuntime(
  agentId: string,
  model: string | undefined,
  signal?: AbortSignal,
): Promise<ApplicationInferenceRuntimeAdmission> {
  const hostAdmitter = getHostApplicationInferenceAdmitter();
  if (hostAdmitter && !hasApplicationInferenceAdmission()) {
    if (resolvesInThisRealm(model)) return createApplicationInferenceRuntimeAdmission(false);
    return await hostAdmitter(agentId, model, signal);
  }
  if (!shouldUseApplicationInferenceRuntime(model)) {
    return createApplicationInferenceRuntimeAdmission(false);
  }
  const runtime = await getPrivateApplicationInferenceRuntimeOptions(agentId, signal);
  return createApplicationInferenceRuntimeAdmission(true, runtime);
}

export function shouldUseApplicationInferenceRuntime(model: string | undefined): boolean {
  if (!hasApplicationInferenceAdmission()) return false;
  if (model?.startsWith("veryfront-cloud/")) return true;
  const resolved = resolveRuntimeModel(model);
  return !resolved.includes("/") || resolved.startsWith("veryfront-cloud/");
}
