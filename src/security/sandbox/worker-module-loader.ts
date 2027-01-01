import { withImportContextReset } from "#veryfront/platform/compat/import-context.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import { resolveExecutableRouteMethods } from "#veryfront/routing/api/route-methods.ts";
import {
  isNativeErrorWithoutHooks,
  snapshotThrowableDiagnostic,
} from "#veryfront/errors/safe-diagnostics.ts";
import {
  MAX_WORKER_RETAINED_MODULE_SOURCE_BYTES,
  MAX_WORKER_RETAINED_MODULES,
  type PreparedWorkerModule,
} from "./worker-types.ts";
import { encodeSandboxBytesAsBase64, encodeSandboxBytesAsHex } from "./worker-byte-encoding.ts";
import {
  arrayElement,
  byteLengthOf,
  compareStrings,
  defineDataProperty,
  encodeUtf8,
  invalidWorkerRequest,
  matches,
  requireDenseArray,
  requireString,
} from "./worker-request-validation.ts";
import { snapshotSourceIntegrationPolicy } from "./worker-policy-catalog.ts";
import {
  MAX_WORKER_PATH_CHARS,
  snapshotPreparedWorkerModule,
  snapshotProjectEnv,
} from "./worker-request-fields.ts";
import {
  readNativeErrorStack,
  sanitizeWorkerDataModuleStack,
} from "./worker-error-serialization.ts";

// Capture primordials before any project module is imported.
const apply = Reflect.apply;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectKeys = Object.keys;
const defineProperty = Object.defineProperty;
const NativeArray = Array;
const NativeError = Error;
const NativeString = String;
const NativeTypeError = TypeError;
const NativeUint8Array = Uint8Array;
const digestBytes = crypto.subtle.digest.bind(crypto.subtle);
const arraySort = Array.prototype.sort;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const setAdd = Set.prototype.add;
const setHas = Set.prototype.has;
const setSizeGetter = getOwnPropertyDescriptor(Set.prototype, "size")?.get;
const CANONICAL_ROUTE_METHOD_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Z]{1,64}$/;
const MAX_WORKER_ROUTE_METHOD_COUNT = 128;

const moduleCache = new Map<string, Record<string, unknown>>();
const preparedModuleCache = new Map<
  string,
  Promise<Record<string, unknown>>
>();
const retainedPreparedModuleIdentities = new Set<string>();
const preparedModuleFailureCauses = new WeakMap<Error, { cause: unknown }>();
let retainedPreparedModuleSourceBytes = 0;
export const WORKER_MODULE_CAPACITY_ERROR = new NativeError(
  "Worker prepared-module retention capacity exceeded",
);

function wrapPreparedModuleFailure(
  cause: unknown,
  digest: string,
): Error {
  const diagnostic = sanitizeWorkerDataModuleStack(
    snapshotThrowableDiagnostic(cause),
    digest,
  );
  const error = new NativeError(
    diagnostic
      ? `Prepared API route module import failed: ${diagnostic}`
      : "Prepared API route module import failed",
  );
  const causeStack = readNativeErrorStack(cause);
  if (causeStack !== undefined) {
    defineProperty(error, "stack", {
      configurable: true,
      value: sanitizeWorkerDataModuleStack(causeStack, digest),
      writable: true,
    });
  }
  apply(weakMapSet, preparedModuleFailureCauses, [error, { cause }]);
  return error;
}

export function preparedModuleFailureCause(error: unknown): {
  failed: boolean;
  cause: unknown;
} {
  if (!isNativeErrorWithoutHooks(error)) {
    return { failed: false, cause: undefined };
  }
  const record = apply(weakMapGet, preparedModuleFailureCauses, [error]) as
    | { cause: unknown }
    | undefined;
  return record === undefined
    ? { failed: false, cause: undefined }
    : { failed: true, cause: record.cause };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await digestBytes("SHA-256", bytes as BufferSource);
  return encodeSandboxBytesAsHex(new NativeUint8Array(digest));
}

export async function loadModule(modulePath: string): Promise<Record<string, unknown>> {
  const cached = apply(mapGet, moduleCache, [modulePath]) as
    | Record<string, unknown>
    | undefined;
  if (cached) return cached;

  const mod = await withImportContextReset(
    `file://${modulePath}`,
    (address) => import(address),
  ) as Record<string, unknown>;
  apply(mapSet, moduleCache, [modulePath, mod]);
  return mod;
}

function sortedOwnKeys(record: Record<string, unknown>): string[] {
  const keys = objectKeys(record);
  apply(arraySort, keys, [compareStrings]);
  return keys;
}

function appendIdentityField(identity: string, value: string): string {
  return `${identity}${value.length}:${value};`;
}

function appendToolIdentity(
  identity: string,
  allowedToolIds: readonly string[] | null,
): string {
  if (allowedToolIds === null) return `${identity}all;`;
  const sortedToolIds = new NativeArray<string>(allowedToolIds.length);
  for (let toolIndex = 0; toolIndex < allowedToolIds.length; toolIndex++) {
    defineDataProperty(
      sortedToolIds,
      NativeString(toolIndex),
      allowedToolIds[toolIndex],
    );
  }
  apply(arraySort, sortedToolIds, [compareStrings]);
  identity += "tools;";
  for (let toolIndex = 0; toolIndex < sortedToolIds.length; toolIndex++) {
    identity = appendIdentityField(identity, sortedToolIds[toolIndex]!);
  }
  return identity;
}

function buildModuleSemanticIdentity(
  policy: SourceIntegrationPolicyManifest,
  env: Record<string, string> | undefined,
): string {
  let identity = "policy;";
  identity = appendIdentityField(identity, policy.mode);

  if (policy.mode === "allowlist") {
    const integrationNames = sortedOwnKeys(policy.integrations);
    for (let index = 0; index < integrationNames.length; index++) {
      const integrationName = integrationNames[index]!;
      identity = appendIdentityField(identity, integrationName);
      identity = appendToolIdentity(
        identity,
        policy.integrations[integrationName]!.allowedToolIds,
      );
    }
  }

  // Modules see an empty environment and none at all differently.
  identity += env ? "env;" : "no-env;";
  if (env) {
    const envKeys = sortedOwnKeys(env);
    for (let index = 0; index < envKeys.length; index++) {
      const key = envKeys[index]!;
      identity = appendIdentityField(identity, key);
      identity = appendIdentityField(identity, env[key]!);
    }
  }
  return identity;
}

function reservePreparedModuleIdentity(
  cacheKey: string,
  sourceBytes: number,
): void {
  if (apply(setHas, retainedPreparedModuleIdentities, [cacheKey])) return;
  if (!setSizeGetter) throw WORKER_MODULE_CAPACITY_ERROR;

  const entryCount = apply(
    setSizeGetter,
    retainedPreparedModuleIdentities,
    [],
  ) as number;
  if (
    entryCount >= MAX_WORKER_RETAINED_MODULES ||
    sourceBytes >
      MAX_WORKER_RETAINED_MODULE_SOURCE_BYTES -
        retainedPreparedModuleSourceBytes
  ) {
    throw WORKER_MODULE_CAPACITY_ERROR;
  }

  apply(setAdd, retainedPreparedModuleIdentities, [cacheKey]);
  retainedPreparedModuleSourceBytes += sourceBytes;
}

export function snapshotResolvedRouteMethods(
  methods: unknown,
  allowEmpty: boolean,
): string[] {
  const input = requireDenseArray(
    methods,
    "route methods",
    MAX_WORKER_ROUTE_METHOD_COUNT,
  );
  if (!allowEmpty && input.length === 0) {
    throw new NativeTypeError(
      "Prepared API route module has no callable route export",
    );
  }

  const output = new NativeArray<string>(input.length);
  for (let index = 0; index < input.length; index++) {
    const method = requireString(
      arrayElement(input, index, "route methods"),
      "route method",
      64,
      false,
    );
    if (!matches(CANONICAL_ROUTE_METHOD_PATTERN, method)) {
      return invalidWorkerRequest("route method");
    }
    defineDataProperty(output, NativeString(index), method);
  }
  return output;
}

function validatePreparedRouteModule(
  module: Record<string, unknown>,
): Record<string, unknown> {
  snapshotResolvedRouteMethods(
    resolveExecutableRouteMethods(
      module,
      undefined,
      { includeFrameworkOptions: false },
    ),
    false,
  );
  return module;
}

interface PreparedModuleLoadOptions {
  logicalModuleId: string;
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  projectEnv?: Record<string, string>;
  /**
   * Validate the evaluated module as an API route (default). Page modules
   * prepared for data fetching export components, not route handlers.
   */
  kind?: "route" | "page";
}

/**
 * Rehash, content-address, import, and validate one host-prepared API module.
 *
 * The ESM identity includes logical route, source, and top-level semantic
 * context. No raw path, source, policy, or env value appears in the URL.
 */
export async function loadPreparedModule(
  value: PreparedWorkerModule,
  options: PreparedModuleLoadOptions,
): Promise<Record<string, unknown>> {
  const prepared = snapshotPreparedWorkerModule(value);
  const logicalModuleId = requireString(
    options.logicalModuleId,
    "modulePath",
    MAX_WORKER_PATH_CHARS,
    false,
  );
  const policy = snapshotSourceIntegrationPolicy(options.sourceIntegrationPolicy);
  const env = snapshotProjectEnv(options.projectEnv);
  const semanticIdentity = buildModuleSemanticIdentity(policy, env);
  const sourceBytes = encodeUtf8(prepared.source);
  const sourceByteLength = byteLengthOf(sourceBytes);

  const actualDigest = await sha256Hex(sourceBytes);
  if (actualDigest !== prepared.sha256) {
    throw new NativeTypeError("Prepared API route module digest mismatch");
  }

  const logicalModuleHash = await sha256Hex(encodeUtf8(logicalModuleId));
  const semanticContextHash = await sha256Hex(encodeUtf8(semanticIdentity));
  const cacheKey = `${options.kind ?? "route"}:${logicalModuleHash}:${semanticContextHash}:` +
    prepared.sha256;
  const cached = apply(mapGet, preparedModuleCache, [cacheKey]) as
    | Promise<Record<string, unknown>>
    | undefined;
  if (cached !== undefined) return await cached;

  reservePreparedModuleIdentity(cacheKey, sourceByteLength);
  const encodedSource = encodeSandboxBytesAsBase64(sourceBytes);
  const moduleUrl = `data:text/javascript;base64,${encodedSource}#vf-route=${logicalModuleHash}` +
    `&vf-context=${semanticContextHash}&sha256=${prepared.sha256}`;
  const pending = (async () => {
    try {
      const module = await withImportContextReset(
        moduleUrl,
        (address) => import(address),
      ) as Record<string, unknown>;
      return options.kind === "page" ? module : validatePreparedRouteModule(module);
    } catch (error) {
      throw wrapPreparedModuleFailure(error, prepared.sha256);
    }
  })();
  apply(mapSet, preparedModuleCache, [cacheKey, pending]);
  return await pending;
}

/** @internal Read-only retention counters for deterministic capacity tests. */
export function getPreparedModuleRetentionStats(): {
  entries: number;
  sourceBytes: number;
} {
  const entries = setSizeGetter
    ? apply(setSizeGetter, retainedPreparedModuleIdentities, []) as number
    : 0;
  return { entries, sourceBytes: retainedPreparedModuleSourceBytes };
}
