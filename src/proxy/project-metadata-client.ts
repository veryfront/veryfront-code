import {
  PROJECT_METADATA_ENVIRONMENTS as MAX_ENVIRONMENTS,
  PROJECT_METADATA_RESPONSE_BYTES as MAX_METADATA_RESPONSE_BYTES,
  PROJECT_METADATA_TOKEN_CODE_UNITS as MAX_TOKEN_CODE_UNITS,
} from "#veryfront/utils/project-metadata-limits.ts";
import {
  isCanonicalOpaqueProjectIdentifier,
  isCanonicalProjectSlug,
} from "#veryfront/utils/project-identity.ts";
import { sanitizeUrlForSpan } from "#veryfront/utils/logger/redact.ts";
import { isErrorAcrossRealms } from "#veryfront/platform/compat/error-introspection.ts";
import { injectContext, ProxySpanNames, withSpan } from "./tracing.ts";
import { readProxyResponseJson, settleProxyResponseBody } from "./response-body.ts";

const DEFAULT_LOOKUP_TIMEOUT_MS = 10_000;
const MAX_LOOKUP_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_INFLIGHT_LOOKUPS = 200;
const MAX_CONFIGURED_INFLIGHT_LOOKUPS = 10_000;
const MAX_API_BASE_URL_CODE_UNITS = 2_048;
const MAX_LOOKUP_KEY_CODE_UNITS = 256;
const MAX_DOMAINS_PER_ENVIRONMENT = 100;
const MAX_USERS = 10_000;
const MAX_ENVIRONMENT_NAME_CODE_UNITS = 256;
const MAX_DOMAIN_CODE_UNITS = 253;

export type ProxyLookupType = "domain" | "routing" | "access" | "branch";

export interface ProjectLookupEnvironment {
  id: string;
  name: string;
  domains?: string[];
  active_release_id?: string | null;
  active_framework_profile_digest?: string;
  protected?: boolean;
}

export interface ProjectRoutingLookupResult {
  id: string;
  slug: string;
  environments: ProjectLookupEnvironment[];
  nameConflict?: { names: readonly string[]; upstreamStatus: number };
}

export interface ProjectAccessLookupResult extends ProjectRoutingLookupResult {
  users?: Array<{ id: string }>;
}

export interface DomainLookupResult extends ProjectRoutingLookupResult {
  users?: Array<{ id: string }>;
}

interface ProjectMetadataLogger {
  debug(message: string, extra?: Record<string, unknown>): void;
}

export interface ProjectMetadataClientOptions {
  apiBaseUrl: string;
  fetchImpl?: typeof fetch;
  logger?: ProjectMetadataLogger;
  timeoutMs?: number;
  maxInflight?: number;
  /** Background jobs retain admission until their transport actually settles. */
  waitForProducer?: boolean;
  /** Select by unique ID or use selectProjectEnvironment on every request, including cache hits. */
  deferNameConflictsToSelection?: boolean;
}

export interface ProjectMetadataLookupOptions {
  signal?: AbortSignal;
}

export interface ProjectMetadataClient {
  lookupPreviewBranch(
    projectId: string,
    branchId: string,
    token: string,
    options?: ProjectMetadataLookupOptions,
  ): Promise<string | null>;
  lookupDomain(
    lookupKey: string,
    token: string,
    options?: ProjectMetadataLookupOptions,
  ): Promise<DomainLookupResult | null>;
  lookupRouting(
    lookupKey: string,
    token: string,
    options?: ProjectMetadataLookupOptions,
  ): Promise<ProjectRoutingLookupResult | null>;
  lookupAccess(
    lookupKey: string,
    token: string,
    includeUsers: boolean,
    options?: ProjectMetadataLookupOptions,
  ): Promise<ProjectAccessLookupResult | null>;
}

export class ProxyLookupAuthError extends Error {
  constructor(
    readonly lookupType: ProxyLookupType,
    readonly status: 401 | 403,
  ) {
    super(`Proxy ${lookupType} lookup rejected the service token`);
    this.name = "ProxyLookupAuthError";
  }
}

export interface ProxyLookupFailureUpstreamContext {
  /** HTTP status returned by the metadata API for the failed lookup. */
  upstreamStatus?: number;
  /** Schema field only, never the rejected response value. */
  validationField?: string;
}

export class ProxyLookupFailure extends Error {
  readonly upstreamStatus?: number;
  readonly validationField?: string;

  constructor(
    readonly lookupType: ProxyLookupType,
    readonly publicStatus: 502 | 503 | 504,
    message: string,
    options?: ErrorOptions & ProxyLookupFailureUpstreamContext,
  ) {
    super(message, options);
    this.name = "ProxyLookupFailure";
    this.upstreamStatus = options?.upstreamStatus;
    this.validationField = options?.validationField;
  }
}

function resolveApiBaseUrl(value: string): URL {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_API_BASE_URL_CODE_UNITS
  ) {
    throw new TypeError("Proxy metadata API base URL must be a bounded HTTP(S) URL");
  }
  const base = new URL(value);
  if (
    (base.protocol !== "http:" && base.protocol !== "https:") ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new TypeError(
      "Proxy metadata API base URL must be HTTP(S) without credentials, query, or fragment",
    );
  }
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  return base;
}

/** @internal Resolve and validate a metadata lookup timeout. */
export function resolveProjectMetadataTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_LOOKUP_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LOOKUP_TIMEOUT_MS) {
    throw new RangeError(
      `Proxy metadata timeout must be an integer between 1 and ${MAX_LOOKUP_TIMEOUT_MS}ms`,
    );
  }
  return value;
}

function resolveMaxInflight(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_INFLIGHT_LOOKUPS;
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_CONFIGURED_INFLIGHT_LOOKUPS
  ) {
    throw new RangeError(
      `Proxy metadata maxInflight must be an integer between 1 and ${MAX_CONFIGURED_INFLIGHT_LOOKUPS}`,
    );
  }
  return value;
}

function containsForbiddenLookupCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (
      code <= 0x20 ||
      code === 0x7f ||
      code === 0x2f ||
      code === 0x40 ||
      code === 0x3f ||
      code === 0x23
    ) {
      return true;
    }
  }
  return false;
}

export function normalizeProjectLookupKey(value: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_LOOKUP_KEY_CODE_UNITS + 6 ||
    value !== value.trim() ||
    containsForbiddenLookupCharacter(value)
  ) {
    throw new TypeError("Proxy project lookup key is invalid");
  }

  const withoutPort = value.replace(/:\d+$/u, "");
  if (
    withoutPort.length === 0 ||
    withoutPort.length > MAX_LOOKUP_KEY_CODE_UNITS ||
    withoutPort.includes(":")
  ) {
    throw new TypeError("Proxy project lookup key is invalid");
  }

  const normalized = withoutPort.toLowerCase().replace(/\.$/u, "");
  if (isCanonicalProjectSlug(normalized)) return normalized;

  try {
    const parsed = new URL(`http://${normalized}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash ||
      parsed.hostname !== normalized ||
      parsed.hostname.length === 0 ||
      parsed.hostname.length > MAX_DOMAIN_CODE_UNITS
    ) {
      throw new TypeError("Proxy project lookup key is invalid");
    }
    return parsed.hostname;
  } catch {
    throw new TypeError("Proxy project lookup key is invalid");
  }
}

class ProxyMetadataValidationError extends TypeError {
  constructor(readonly field: string, message: string) {
    super(message);
  }
}

function requireBoundedString(
  value: unknown,
  field: string,
  maxCodeUnits: number,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxCodeUnits ||
    value !== value.trim()
  ) {
    throw new ProxyMetadataValidationError(field, `Proxy metadata returned an invalid ${field}`);
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      throw new ProxyMetadataValidationError(field, `Proxy metadata returned an invalid ${field}`);
    }
  }
  return value;
}

function requireOpaqueId(value: unknown, field: string): string {
  if (!isCanonicalOpaqueProjectIdentifier(value)) {
    throw new ProxyMetadataValidationError(field, `Proxy metadata returned an invalid ${field}`);
  }
  return value;
}

function requireProjectSlug(value: unknown): string {
  if (typeof value !== "string" || !isCanonicalProjectSlug(value)) {
    throw new ProxyMetadataValidationError(
      "project slug",
      "Proxy metadata returned an invalid project slug",
    );
  }
  return value;
}

function normalizeUpstreamDomain(value: unknown): string {
  const domain = requireBoundedString(
    value,
    "environment domain",
    MAX_DOMAIN_CODE_UNITS + 1,
  ).toLowerCase().replace(/\.$/u, "");
  if (containsForbiddenLookupCharacter(domain) || domain.includes(":")) {
    throw new ProxyMetadataValidationError(
      "environment domain",
      "Proxy metadata returned an invalid environment domain",
    );
  }
  try {
    const parsed = new URL(`http://${domain}`);
    if (
      parsed.hostname !== domain ||
      parsed.pathname !== "/" ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.search ||
      parsed.hash ||
      parsed.hostname.length > MAX_DOMAIN_CODE_UNITS
    ) {
      throw new ProxyMetadataValidationError(
        "environment domain",
        "Proxy metadata returned an invalid environment domain",
      );
    }
    return parsed.hostname;
  } catch {
    throw new ProxyMetadataValidationError(
      "environment domain",
      "Proxy metadata returned an invalid environment domain",
    );
  }
}

function parseUsers(value: unknown): Array<{ id: string }> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_USERS) {
    throw new ProxyMetadataValidationError(
      "project users",
      "Proxy metadata returned invalid project users",
    );
  }
  const seen = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ProxyMetadataValidationError(
        "project user",
        "Proxy metadata returned an invalid project user",
      );
    }
    const id = requireOpaqueId((entry as Record<string, unknown>).id, "project user ID");
    if (seen.has(id)) {
      throw new ProxyMetadataValidationError(
        "project users",
        "Proxy metadata returned duplicate project users",
      );
    }
    seen.add(id);
    return Object.freeze({ id });
  });
}

export function isFrameworkProfileDigest(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
}

function parseEnvironments(
  value: unknown,
  requireProtectionFlag: boolean,
  conflicts?: Set<string>,
): ProjectLookupEnvironment[] {
  if (!Array.isArray(value) || value.length > MAX_ENVIRONMENTS) {
    throw new ProxyMetadataValidationError(
      "project environments",
      "Proxy metadata returned invalid project environments",
    );
  }
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const seenDomains = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ProxyMetadataValidationError(
        "project environment",
        "Proxy metadata returned an invalid project environment",
      );
    }
    const record = entry as Record<string, unknown>;
    const id = requireOpaqueId(record.id, "environment ID");
    const name = requireBoundedString(
      record.name,
      "environment name",
      MAX_ENVIRONMENT_NAME_CODE_UNITS,
    );
    const normalizedName = name.toLowerCase();
    if (seenIds.has(id)) {
      throw new ProxyMetadataValidationError(
        "environment ID",
        "Proxy metadata returned duplicate project environments",
      );
    }
    if (seenNames.has(normalizedName)) {
      if (!conflicts) {
        throw new ProxyMetadataValidationError(
          "environment name",
          "Proxy metadata returned duplicate project environments",
        );
      }
      conflicts.add(normalizedName);
    }
    seenIds.add(id);
    seenNames.add(normalizedName);

    let domains: string[] | undefined;
    if (record.domains !== undefined) {
      if (!Array.isArray(record.domains) || record.domains.length > MAX_DOMAINS_PER_ENVIRONMENT) {
        throw new ProxyMetadataValidationError(
          "environment domains",
          "Proxy metadata returned invalid environment domains",
        );
      }
      domains = record.domains.map((domain) => {
        const normalized = normalizeUpstreamDomain(domain);
        if (seenDomains.has(normalized)) {
          throw new ProxyMetadataValidationError(
            "environment domains",
            "Proxy metadata returned duplicate environment domains",
          );
        }
        seenDomains.add(normalized);
        return normalized;
      });
      Object.freeze(domains);
    }

    let activeReleaseId: string | null | undefined;
    if (record.active_release_id === null) {
      activeReleaseId = null;
    } else if (record.active_release_id !== undefined) {
      activeReleaseId = requireOpaqueId(record.active_release_id, "active release ID");
    }

    const profile = record.active_framework_profile_digest;
    if (profile !== undefined && (!activeReleaseId || !isFrameworkProfileDigest(profile))) {
      throw new ProxyMetadataValidationError(
        "active framework profile digest",
        "Proxy metadata returned an invalid framework profile",
      );
    }

    let protectedEnvironment: boolean | undefined;
    if (record.protected !== undefined) {
      if (typeof record.protected !== "boolean") {
        throw new ProxyMetadataValidationError(
          "environment protection flag",
          "Proxy metadata returned an invalid environment protection flag",
        );
      }
      protectedEnvironment = record.protected;
    } else if (requireProtectionFlag) {
      throw new ProxyMetadataValidationError(
        "environment protection flag",
        "Proxy access metadata omitted an environment protection flag",
      );
    }

    return Object.freeze({
      id,
      name,
      ...(domains ? { domains } : {}),
      ...(activeReleaseId !== undefined ? { active_release_id: activeReleaseId } : {}),
      ...(profile !== undefined ? { active_framework_profile_digest: profile } : {}),
      ...(protectedEnvironment !== undefined ? { protected: protectedEnvironment } : {}),
    });
  });
}

/** Never let row order or a domain alias choose between IDs with the same name. */
export function selectProjectEnvironment(
  result: ProjectRoutingLookupResult,
  matches: (env: ProjectLookupEnvironment) => boolean,
  lookupType: "routing" | "access" | "domain",
): ProjectLookupEnvironment | undefined {
  const match = result.environments.find(matches);
  const conflict = result.nameConflict;
  if (!match || !conflict) return match;

  const ambiguous = conflict.names.includes(match.name.toLowerCase());
  // A legacy full-project response may omit protection. Do not start accepting
  // an implicit public default for a project that previously failed closed.
  if (ambiguous || (lookupType === "domain" && match.protected === undefined)) {
    throw new ProxyLookupFailure(
      lookupType,
      502,
      `Proxy ${lookupType} metadata returned an invalid response`,
      {
        upstreamStatus: conflict.upstreamStatus,
        validationField: ambiguous ? "environment name" : "environment protection flag",
      },
    );
  }
  return match;
}

function parseProjectMetadata(
  value: unknown,
  lookupType: ProxyLookupType,
  upstreamStatus: number,
  deferNameConflicts?: boolean,
): DomainLookupResult | ProjectRoutingLookupResult | ProjectAccessLookupResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProxyMetadataValidationError(
      "response envelope",
      "Proxy metadata returned an invalid response envelope",
    );
  }
  const record = value as Record<string, unknown>;
  const conflicts = deferNameConflicts ? new Set<string>() : undefined;
  const result = {
    id: requireOpaqueId(record.id, "project ID"),
    slug: requireProjectSlug(record.slug),
    environments: Object.freeze(
      parseEnvironments(record.environments, lookupType === "access", conflicts),
    ) as ProjectLookupEnvironment[],
    ...(conflicts?.size
      ? { nameConflict: Object.freeze({ names: Object.freeze([...conflicts]), upstreamStatus }) }
      : {}),
  };
  if (lookupType === "routing") return Object.freeze(result);
  const users = parseUsers(record.users);
  return Object.freeze({
    ...result,
    ...(users ? { users: Object.freeze(users) as Array<{ id: string }> } : {}),
  });
}

function requireToken(value: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_TOKEN_CODE_UNITS
  ) {
    throw new TypeError("Proxy metadata authorization token is invalid");
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) {
      throw new TypeError("Proxy metadata authorization token is invalid");
    }
  }
  return value;
}

function abortReason(signal: AbortSignal): Error {
  return isErrorAcrossRealms(signal.reason)
    ? signal.reason
    : new DOMException("Proxy metadata lookup was aborted", "AbortError");
}

function validateSignal(value: AbortSignal | undefined): AbortSignal | undefined {
  if (value !== undefined && !(value instanceof AbortSignal)) {
    throw new TypeError("Proxy metadata lookup signal must be an AbortSignal");
  }
  return value;
}

async function awaitAbortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw abortReason(signal);
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

export function createProjectMetadataClient(
  options: ProjectMetadataClientOptions,
): ProjectMetadataClient {
  const baseUrl = resolveApiBaseUrl(options.apiBaseUrl);
  const timeoutMs = resolveProjectMetadataTimeoutMs(options.timeoutMs);
  const maxInflight = resolveMaxInflight(options.maxInflight);
  const fetchImpl = options.fetchImpl ?? fetch;
  const logger = options.logger;
  const deferNameConflicts = options.deferNameConflictsToSelection;
  let activeLookups = 0;

  function parseMetadata(type: "domain" | "routing" | "access") {
    return (value: unknown, status: number) =>
      parseProjectMetadata(value, type, status, deferNameConflicts);
  }

  async function lookup<T>(
    lookupType: ProxyLookupType,
    path: string,
    token: string,
    parse: (value: unknown, status: number) => T,
    externalSignal: AbortSignal | undefined,
  ): Promise<T | null> {
    const url = new URL(path, baseUrl);
    const authorizationToken = requireToken(token);
    const headers = new Headers({
      Authorization: `Bearer ${authorizationToken}`,
      Accept: "application/json",
    });
    injectContext(headers);
    if (externalSignal?.aborted) throw abortReason(externalSignal);
    if (activeLookups >= maxInflight) {
      throw new ProxyLookupFailure(
        lookupType,
        503,
        "Proxy metadata lookup capacity is exhausted",
      );
    }
    activeLookups++;

    const controller = new AbortController();
    const timeoutError = new ProxyLookupFailure(
      lookupType,
      504,
      `Proxy ${lookupType} metadata request timed out`,
    );
    const timeoutId = setTimeout(() => controller.abort(timeoutError), timeoutMs);
    const abortFromCaller = (): void => controller.abort(externalSignal?.reason);
    if (externalSignal?.aborted) abortFromCaller();
    else externalSignal?.addEventListener("abort", abortFromCaller, { once: true });

    const producer = (async (): Promise<T | null> => {
      try {
        logger?.debug("Looking up proxy project metadata", {
          lookupType,
          url: url.toString(),
        });
        const response = await withSpan(
          ProxySpanNames.HTTP_CLIENT_FETCH,
          () => fetchImpl(url, { headers, signal: controller.signal }),
          {
            "http.method": "GET",
            "http.url": sanitizeUrlForSpan(url.toString()),
            "http.host": url.host,
            "proxy.lookup_type": lookupType,
          },
        );

        if (controller.signal.aborted) {
          await settleProxyResponseBody(response);
          throw abortReason(controller.signal);
        }

        if (response.status === 404) {
          await settleProxyResponseBody(response);
          return null;
        }
        if (response.status === 401 || response.status === 403) {
          await settleProxyResponseBody(response);
          throw new ProxyLookupAuthError(lookupType, response.status);
        }
        if (!response.ok) {
          await settleProxyResponseBody(response);
          const publicStatus = response.status === 429 ? 503 : 502;
          throw new ProxyLookupFailure(
            lookupType,
            publicStatus,
            `Proxy ${lookupType} metadata request was rejected`,
            { upstreamStatus: response.status },
          );
        }

        const contentType = response.headers.get("content-type")?.split(";")[0]?.trim()
          .toLowerCase();
        if (contentType !== "application/json") {
          await settleProxyResponseBody(response);
          throw new ProxyLookupFailure(
            lookupType,
            502,
            `Proxy ${lookupType} metadata returned an invalid content type`,
            { upstreamStatus: response.status },
          );
        }

        try {
          return parse(
            await readProxyResponseJson(
              response,
              MAX_METADATA_RESPONSE_BYTES,
              controller.signal,
            ),
            response.status,
          );
        } catch (error) {
          if (controller.signal.aborted) throw abortReason(controller.signal);
          if (error instanceof ProxyLookupFailure) throw error;
          throw new ProxyLookupFailure(
            lookupType,
            502,
            `Proxy ${lookupType} metadata returned an invalid response`,
            {
              cause: error,
              upstreamStatus: response.status,
              ...(error instanceof ProxyMetadataValidationError
                ? { validationField: error.field }
                : {}),
            },
          );
        }
      } catch (error) {
        if (error instanceof ProxyLookupAuthError || error instanceof ProxyLookupFailure) {
          throw error;
        }
        if (externalSignal?.aborted) throw abortReason(externalSignal);
        if (controller.signal.aborted) throw abortReason(controller.signal);
        throw new ProxyLookupFailure(
          lookupType,
          502,
          `Proxy ${lookupType} metadata request failed`,
          { cause: error },
        );
      }
    })().finally(() => {
      activeLookups--;
    });

    try {
      return options.waitForProducer
        ? await producer
        : await awaitAbortable(producer, controller.signal);
    } finally {
      clearTimeout(timeoutId);
      externalSignal?.removeEventListener("abort", abortFromCaller);
    }
  }

  return Object.freeze({
    async lookupPreviewBranch(
      projectId: string,
      branchId: string,
      token: string,
      lookupOptions: ProjectMetadataLookupOptions = {},
    ): Promise<string | null> {
      return await lookup(
        "branch",
        `projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}`,
        token,
        (value) => {
          const branch = value as Record<string, unknown> | null;
          if (
            branch?.id !== branchId || branch.project_id !== projectId || branch.status !== "active"
          ) {
            return null;
          }
          return requireBoundedString(branch.name, "branch name", 255);
        },
        validateSignal(lookupOptions.signal),
      );
    },
    async lookupDomain(
      lookupKey: string,
      token: string,
      lookupOptions: ProjectMetadataLookupOptions = {},
    ): Promise<DomainLookupResult | null> {
      const normalized = normalizeProjectLookupKey(lookupKey);
      const signal = validateSignal(lookupOptions.signal);
      return await withSpan(
        ProxySpanNames.PROXY_DOMAIN_LOOKUP,
        () =>
          lookup(
            "domain",
            `projects/${encodeURIComponent(normalized)}`,
            token,
            parseMetadata("domain"),
            signal,
          ),
        { "proxy.lookup_key": normalized },
      );
    },
    async lookupRouting(
      lookupKey: string,
      token: string,
      lookupOptions: ProjectMetadataLookupOptions = {},
    ): Promise<ProjectRoutingLookupResult | null> {
      const normalized = normalizeProjectLookupKey(lookupKey);
      const signal = validateSignal(lookupOptions.signal);
      return await withSpan(
        ProxySpanNames.PROXY_DOMAIN_LOOKUP,
        () =>
          lookup(
            "routing",
            `projects/-/proxy-routing/${encodeURIComponent(normalized)}`,
            token,
            parseMetadata("routing"),
            signal,
          ),
        { "proxy.lookup_key": normalized },
      );
    },
    async lookupAccess(
      lookupKey: string,
      token: string,
      includeUsers: boolean,
      lookupOptions: ProjectMetadataLookupOptions = {},
    ): Promise<ProjectAccessLookupResult | null> {
      if (typeof includeUsers !== "boolean") {
        throw new TypeError("Proxy access metadata includeUsers must be a boolean");
      }
      const normalized = normalizeProjectLookupKey(lookupKey);
      const signal = validateSignal(lookupOptions.signal);
      const path = new URL(
        `projects/-/proxy-access/${encodeURIComponent(normalized)}`,
        baseUrl,
      );
      path.searchParams.set("include_users", includeUsers ? "true" : "false");
      return await withSpan(
        ProxySpanNames.PROXY_DOMAIN_LOOKUP,
        () =>
          lookup(
            "access",
            path.toString(),
            token,
            parseMetadata("access"),
            signal,
          ),
        { "proxy.lookup_key": normalized },
      );
    },
  });
}

export const PROJECT_METADATA_RESPONSE_LIMIT_BYTES = MAX_METADATA_RESPONSE_BYTES;
