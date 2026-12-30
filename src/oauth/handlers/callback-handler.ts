import { getBaseLogger, logger as baseLogger } from "#veryfront/utils";
import { getRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { getEnv } from "#veryfront/platform/compat/process.ts";
import {
  type EnvironmentConfig,
  getEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { type EnvReader, OAuthService } from "../providers/base.ts";
import type { OAuthServiceConfig, OAuthTokens, TokenStore } from "../types.ts";
import {
  MAX_OAUTH_STATE_KEY_LENGTH,
  type NormalizedStoredOAuthState,
  normalizeStoredOAuthStateForStorage,
} from "../state-utils.ts";
import {
  MAX_OAUTH_AUTHORIZATION_CODE_LENGTH,
  MAX_OAUTH_CALLBACK_SERVICE_COUNT,
  MAX_OAUTH_ERROR_DESCRIPTION_LENGTH,
  MAX_OAUTH_ERROR_LENGTH,
  MAX_OAUTH_URL_LENGTH,
} from "../limits.ts";
import {
  buildOAuthCallbackUrl,
  createOAuthJsonResponse,
  createOAuthRedirect,
  resolveOAuthApplicationUrl,
  resolveOAuthCompletionRedirect,
} from "../url-utils.ts";
import { resolveOAuthHandlerTokenStore } from "./token-store-policy.ts";
import { readOAuthBrowserTransaction } from "./browser-transaction.ts";
import type { GetUserIdFn } from "./init-handler.ts";

const logger = baseLogger.component("o-auth");
// Request loggers can include the callback URL and current user.
const transactionLogger = getBaseLogger("VERYFRONT").component("o-auth");

/** Take only the project from the request, so an operator can tell whose callback it is. */
function transactionLogContext(serviceId: string | undefined): Record<string, string> {
  const { projectSlug, projectId } = getRequestContext() ?? {};
  return {
    ...(serviceId === undefined ? {} : { serviceId }),
    ...(projectSlug === undefined ? {} : { project_slug: projectSlug }),
    ...(projectId === undefined ? {} : { project_id: projectId }),
  };
}

/** Options accepted by oauth callback handler. */
export interface OAuthCallbackHandlerOptions {
  /** Shared token store. Optional only in explicit development/test environments. */
  tokenStore?: TokenStore;

  /** Base URL for redirects (defaults to APP_URL or localhost) */
  baseUrl?: string;

  /** Optional authenticated user resolver. If supplied, the user must match the initiating user. */
  getUserId?: GetUserIdFn;

  /** Success redirect path */
  successRedirect?: string;

  /** Error redirect path */
  errorRedirect?: string;

  /**
   * Post-commit success notification. Failures are logged without changing the
   * completed OAuth result. Receives a detached token snapshot.
   */
  onSuccess?: (serviceId: string, tokens: OAuthTokens, userId: string) => void | Promise<void>;

  /** Custom error callback */
  onError?: (serviceId: string, error: string) => void | Promise<void>;

  /** EnvironmentConfig for test isolation (defaults to getEnvironmentConfig()) */
  env?: EnvironmentConfig;

  /** EnvReader for dynamic env vars (defaults to getEnv) */
  envReader?: EnvReader;
}

/** Options accepted by a shared OAuth callback dispatcher. */
export interface OAuthCallbackDispatcherOptions extends OAuthCallbackHandlerOptions {
  /**
   * Physical callback route shared by every allowlisted service.
   *
   * Init handlers for these services must receive the same `callbackRouteId`.
   */
  callbackRouteId: string;
}

interface OAuthCallbackParameters {
  code: string | null;
  state: string | null;
  providerError: string | null;
}

interface OAuthCallbackParameterResult {
  parameters: OAuthCallbackParameters | null;
  reason?: "ambiguous" | "oversized";
}

interface OAuthCallbackRuntimeOptions {
  tokenStore: TokenStore;
  expectedRedirectUri: string;
  appUrl: URL;
  getUserId?: GetUserIdFn;
  successUrl: URL;
  errorUrl: URL;
  onSuccess?: OAuthCallbackHandlerOptions["onSuccess"];
  onError?: OAuthCallbackHandlerOptions["onError"];
  defaultErrorServiceId?: string;
  selectService: (state: NormalizedStoredOAuthState) => OAuthService | null;
}

function snapshotDispatcherConfigs(value: unknown): OAuthServiceConfig[] {
  try {
    if (!Array.isArray(value)) {
      throw new Error("OAuth callback dispatcher requires a service config array");
    }
    const lengthDescriptor = Reflect.getOwnPropertyDescriptor(value, "length");
    const length = lengthDescriptor && "value" in lengthDescriptor
      ? lengthDescriptor.value
      : undefined;
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 1) {
      throw new Error("OAuth callback dispatcher requires at least one service config");
    }
    if (length > MAX_OAUTH_CALLBACK_SERVICE_COUNT) {
      throw new Error(
        `OAuth callback dispatcher supports at most ${MAX_OAUTH_CALLBACK_SERVICE_COUNT} services`,
      );
    }

    const configs: OAuthServiceConfig[] = [];
    for (let index = 0; index < length; index++) {
      const descriptor = Reflect.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) {
        throw new Error("OAuth callback dispatcher configs must use dense data properties");
      }
      configs.push(descriptor.value as OAuthServiceConfig);
    }
    return configs;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("OAuth callback dispatcher")) {
      throw error;
    }
    throw new Error("OAuth callback dispatcher requires a valid service config array");
  }
}

const CALLBACK_PARAMETER_LIMITS = {
  code: MAX_OAUTH_AUTHORIZATION_CODE_LENGTH,
  state: MAX_OAUTH_STATE_KEY_LENGTH,
  error: MAX_OAUTH_ERROR_LENGTH,
  error_description: MAX_OAUTH_ERROR_DESCRIPTION_LENGTH,
} as const;

function normalizeErrorCode(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length <= MAX_OAUTH_ERROR_LENGTH &&
      /^[A-Za-z0-9._~-]+$/.test(value)
    ? value
    : fallback;
}

function readOAuthCallbackParameters(url: URL): OAuthCallbackParameterResult {
  const values = new Map<keyof typeof CALLBACK_PARAMETER_LIMITS, string | null>();
  for (
    const [name, maximum] of Object.entries(CALLBACK_PARAMETER_LIMITS) as [
      keyof typeof CALLBACK_PARAMETER_LIMITS,
      number,
    ][]
  ) {
    const matches = url.searchParams.getAll(name);
    if (matches.length > 1) return { parameters: null, reason: "ambiguous" };
    const value = matches[0] ?? null;
    if (value !== null && value.length > maximum) {
      return { parameters: null, reason: "oversized" };
    }
    values.set(name, value);
  }

  const code = values.get("code") ?? null;
  const providerError = values.get("error") ?? null;
  if (code && providerError) return { parameters: null, reason: "ambiguous" };
  return {
    parameters: {
      code,
      state: values.get("state") ?? null,
      providerError,
    },
  };
}

/** The types don't offer `skipStateValidation`; refuse it from untyped callers. */
function assertStateValidationEnabled(
  options: OAuthCallbackHandlerOptions | OAuthCallbackDispatcherOptions,
): void {
  if ((options as { skipStateValidation?: unknown }).skipStateValidation) {
    throw new Error(
      "OAuth callback state validation cannot be disabled because it binds PKCE and user identity",
    );
  }
}

function createOAuthCallbackRuntime(
  options: OAuthCallbackRuntimeOptions,
): (request: Request) => Promise<Response> {
  const {
    tokenStore,
    expectedRedirectUri,
    appUrl,
    getUserId,
    successUrl,
    errorUrl,
    onSuccess,
    onError,
    defaultErrorServiceId,
    selectService,
  } = options;

  function redirectWithError(errorCode: string): Response {
    const target = new URL(errorUrl);
    target.searchParams.set("error", normalizeErrorCode(errorCode, "callback_error"));
    return createOAuthRedirect(target);
  }

  async function handleError(
    errorCode: string,
    serviceId: string | undefined,
    logMessage?: string,
    logData?: unknown,
  ): Promise<Response> {
    const normalizedCode = normalizeErrorCode(errorCode, "callback_error");
    if (logMessage) {
      logger.error(logMessage, {
        ...(serviceId === undefined ? {} : { serviceId }),
        data: logData,
      });
    }
    if (onError && serviceId !== undefined) {
      try {
        await onError(serviceId, normalizedCode);
      } catch (error) {
        logger.error("OAuth error callback failed", { serviceId }, error);
      }
    }
    return redirectWithError(normalizedCode);
  }

  function rejectTransaction(): Promise<Response> {
    transactionLogger.warn(
      "OAuth callback transaction cookie missing or unmatched",
      transactionLogContext(defaultErrorServiceId),
    );
    return handleError("invalid_state", defaultErrorServiceId);
  }

  return async function handler(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      return createOAuthJsonResponse(
        { error: "Method not allowed" },
        { status: 405, headers: { Allow: "GET" } },
      );
    }

    if (
      typeof request.url !== "string" || request.url.length > MAX_OAUTH_URL_LENGTH
    ) {
      return handleError(
        "invalid_request",
        defaultErrorServiceId,
        "Oversized OAuth callback URL",
      );
    }
    let callbackUrl: URL;
    try {
      callbackUrl = new URL(request.url);
    } catch {
      return handleError(
        "invalid_request",
        defaultErrorServiceId,
        "Invalid OAuth callback URL",
      );
    }
    const parsed = readOAuthCallbackParameters(callbackUrl);
    if (!parsed.parameters) {
      return handleError(
        "invalid_request",
        defaultErrorServiceId,
        parsed.reason === "oversized"
          ? "Oversized OAuth callback parameter"
          : "Ambiguous OAuth callback parameters",
      );
    }
    const { code, state, providerError } = parsed.parameters;
    if (!state) {
      return handleError("invalid_state", defaultErrorServiceId, "Missing state parameter");
    }

    const transaction = await readOAuthBrowserTransaction(
      state,
      appUrl,
      request.headers.get("cookie"),
    );
    if (!transaction) return rejectTransaction();
    const response = await completeCallback(request, transaction.stateKey, code, providerError);
    response.headers.append("Set-Cookie", transaction.clearCookie);
    return response;
  };

  async function completeCallback(
    request: Request,
    stateKey: string,
    code: string | null,
    providerError: string | null,
  ): Promise<Response> {
    let consumedState: unknown;
    try {
      consumedState = await tokenStore.consumeState(stateKey);
    } catch (error) {
      return handleError(
        "callback_error",
        defaultErrorServiceId,
        "OAuth state lookup failed",
        { error: error instanceof Error ? error.name : "Error" },
      );
    }

    if (consumedState === null) return rejectTransaction();
    const storedState = normalizeStoredOAuthStateForStorage(consumedState);
    const service = storedState ? selectService(storedState) : null;
    const stateHasRequiredPkce = service?.pkceMode === "unsupported"
      ? storedState?.codeVerifier === undefined
      : storedState?.codeVerifier !== undefined;
    if (
      !storedState || !service || storedState.redirectUri !== expectedRedirectUri ||
      !stateHasRequiredPkce
    ) {
      return handleError(
        "invalid_state",
        defaultErrorServiceId,
        "Invalid, expired, or mismatched state",
      );
    }
    const serviceId = service.serviceId;

    try {
      if (getUserId !== undefined && await getUserId(request) !== storedState.userId) {
        transactionLogger.warn(
          "OAuth callback current user does not match the initiating user",
          transactionLogContext(serviceId),
        );
        return handleError("invalid_state", serviceId);
      }
    } catch {
      transactionLogger.error("OAuth user lookup failed", transactionLogContext(serviceId));
      return handleError("callback_error", serviceId);
    }

    if (providerError) {
      const normalizedProviderError = normalizeErrorCode(providerError, "provider_error");
      logger.error("OAuth provider denied callback", {
        serviceId,
        error: normalizedProviderError,
      });
      return handleError(normalizedProviderError, serviceId);
    }

    if (!code) return handleError("no_code", serviceId);
    return await exchangeAndStore(service, storedState, code);
  }

  async function exchangeAndStore(
    service: OAuthService,
    storedState: NormalizedStoredOAuthState,
    code: string,
  ): Promise<Response> {
    const serviceId = service.serviceId;
    try {
      const result = await service.exchangeCode({
        code,
        redirectUri: storedState.redirectUri,
        codeVerifier: storedState.codeVerifier,
      });

      if (!result.success || !result.tokens) {
        return handleError(
          result.error ?? "token_exchange_failed",
          serviceId,
          "OAuth token exchange failed",
          { error: result.error },
        );
      }

      const { scopeSource: _providerScopeSource, ...exchangedTokens } = result.tokens;
      const tokens = {
        ...exchangedTokens,
        ...(result.tokens.scope === undefined && storedState.scopes.length > 0
          ? { scope: storedState.scopes.join(" ") }
          : {}),
        ...(storedState.scopeSource === undefined ? {} : { scopeSource: storedState.scopeSource }),
        ...(storedState.scopeSource === "explicit"
          ? { requestedScope: storedState.scopes.join(" ") }
          : {}),
      };
      if (service.isSupersededGrant(tokens)) {
        return handleError(
          "scope_mismatch",
          serviceId,
          "OAuth provider returned a permission that was not requested",
        );
      }
      await tokenStore.setTokens(serviceId, storedState.userId, { ...tokens });

      if (onSuccess) {
        try {
          await onSuccess(serviceId, { ...tokens }, storedState.userId);
        } catch (error) {
          logger.error("OAuth success callback failed", { serviceId }, error);
        }
      }

      const target = new URL(successUrl);
      target.searchParams.set("connected", serviceId);
      return createOAuthRedirect(target);
    } catch (error) {
      return handleError(
        "callback_error",
        serviceId,
        "OAuth callback failed",
        { error: error instanceof Error ? error.name : "Error" },
      );
    }
  }
}

/** Create a callback handler for one logical OAuth service. */
export function createOAuthCallbackHandler(
  config: OAuthServiceConfig,
  options: OAuthCallbackHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const {
    tokenStore: configuredTokenStore,
    baseUrl,
    getUserId,
    successRedirect = "/",
    errorRedirect = "/",
    onSuccess,
    onError,
    env = getEnvironmentConfig(),
    envReader = getEnv,
  } = options;

  assertStateValidationEnabled(options);
  const tokenStore = resolveOAuthHandlerTokenStore(configuredTokenStore, env);
  const service = new OAuthService(config, tokenStore, envReader);
  const appUrl = resolveOAuthApplicationUrl(baseUrl, env);

  return createOAuthCallbackRuntime({
    tokenStore,
    appUrl,
    getUserId,
    expectedRedirectUri: buildOAuthCallbackUrl(appUrl, service.serviceId),
    successUrl: resolveOAuthCompletionRedirect(appUrl, successRedirect),
    errorUrl: resolveOAuthCompletionRedirect(appUrl, errorRedirect),
    onSuccess,
    onError,
    defaultErrorServiceId: service.serviceId,
    selectService: (state) => state.serviceId === service.serviceId ? service : null,
  });
}

/**
 * Create one callback handler shared by a fixed allowlist of logical services.
 *
 * The consumed state selects a service only after generic state validation.
 * Configuration is snapshotted at construction and duplicate service IDs are
 * rejected so dispatch cannot depend on mutable array order.
 */
export function createOAuthCallbackDispatcher(
  configs: readonly OAuthServiceConfig[],
  options: OAuthCallbackDispatcherOptions,
): (request: Request) => Promise<Response> {
  const configSnapshot = snapshotDispatcherConfigs(configs);
  if (!options) {
    throw new Error("OAuth callback dispatcher requires a nonempty callbackRouteId");
  }

  const {
    tokenStore: configuredTokenStore,
    callbackRouteId,
    baseUrl,
    getUserId,
    successRedirect = "/",
    errorRedirect = "/",
    onSuccess,
    onError,
    env = getEnvironmentConfig(),
    envReader = getEnv,
  } = options;
  if (typeof callbackRouteId !== "string" || !callbackRouteId) {
    throw new Error("OAuth callback dispatcher requires a nonempty callbackRouteId");
  }

  assertStateValidationEnabled(options);
  const tokenStore = resolveOAuthHandlerTokenStore(configuredTokenStore, env);
  const services = new Map<string, OAuthService>();
  for (const config of configSnapshot) {
    const service = new OAuthService(config, tokenStore, envReader);
    if (services.has(service.serviceId)) {
      throw new Error("OAuth callback dispatcher service IDs must be unique");
    }
    services.set(service.serviceId, service);
  }

  const appUrl = resolveOAuthApplicationUrl(baseUrl, env);
  return createOAuthCallbackRuntime({
    tokenStore,
    appUrl,
    getUserId,
    expectedRedirectUri: buildOAuthCallbackUrl(appUrl, callbackRouteId),
    successUrl: resolveOAuthCompletionRedirect(appUrl, successRedirect),
    errorUrl: resolveOAuthCompletionRedirect(appUrl, errorRedirect),
    onSuccess,
    onError,
    selectService: (state) => services.get(state.serviceId) ?? null,
  });
}
