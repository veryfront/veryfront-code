import { isProxy } from "#veryfront/platform/compat/primordials/proxy.ts";
import { snapshotApplicationIdentity } from "#veryfront/security/application-auth/identity.ts";
import type { ApplicationIdentity } from "#veryfront/security/application-auth/types.ts";
import type {
  PreparedWorkerModule,
  SerializedDataContext,
  SerializedPagesContext,
  SerializedRequest,
} from "./worker-types.ts";
import { MAX_WORKER_BODY_BYTES, MAX_WORKER_MODULE_SOURCE_BYTES } from "./worker-types.ts";
import {
  arrayElement,
  byteLengthOf,
  consumeStringBudget,
  type DataRecord,
  defineDataProperty,
  encodeUtf8,
  invalidWorkerRequest,
  matches,
  MAX_WORKER_HEADER_UTF8_BYTES,
  MAX_WORKER_URL_CHARS,
  readDataProperty,
  readOptionalDataProperty,
  requireDenseArray,
  requirePlainDataRecord,
  requireRecordShape,
  requireString,
  snapshotStringRecord,
  type StringSnapshotBudget,
} from "./worker-request-validation.ts";

// Capture primordials before any project module is imported.
const apply = Reflect.apply;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getPrototypeOf = Object.getPrototypeOf;
const objectKeys = Object.keys;
const NativeArray = Array;
const NativeString = String;
const NativeUint8Array = Uint8Array;
const uint8ArrayPrototype = NativeUint8Array.prototype;
const typedArrayPrototype = getPrototypeOf(uint8ArrayPrototype);
const typedArrayByteLengthGetter = typedArrayPrototype
  ? getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get
  : undefined;
const setBytes = NativeUint8Array.prototype.set;
export const MAX_WORKER_PROJECT_ENV_UTF8_BYTES = 1024 * 1024;
export const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
export const LOWERCASE_SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const MAX_WORKER_PATH_CHARS = 32 * 1024;
const PROJECT_ENV_KEY_PATTERN = /^[^=\0]+$/;
const PROJECT_ENV_VALUE_PATTERN = /^[^\0]*$/;
const MAX_WORKER_HEADER_COUNT = 1_024;
const MAX_WORKER_HEADER_FIELD_CHARS = 64 * 1024;

export function copyUint8Array(
  value: unknown,
  field: string,
  maxBytes: number,
): Uint8Array {
  if (
    value === null ||
    typeof value !== "object" ||
    isProxy(value) ||
    getPrototypeOf(value) !== uint8ArrayPrototype ||
    !typedArrayByteLengthGetter
  ) {
    return invalidWorkerRequest(field);
  }

  let byteLength: number;
  let copy: Uint8Array;
  try {
    byteLength = apply(typedArrayByteLengthGetter, value, []) as number;
    if (byteLength > maxBytes) return invalidWorkerRequest(field);
    copy = new NativeUint8Array(byteLength);
    apply(setBytes, copy, [value]);
  } catch {
    return invalidWorkerRequest(field);
  }
  if (byteLength !== apply(typedArrayByteLengthGetter, copy, [])) {
    return invalidWorkerRequest(field);
  }
  return copy;
}

export function snapshotPreparedWorkerModule(value: unknown): PreparedWorkerModule {
  const record = requireRecordShape(
    value,
    ["source", "sha256"],
    [],
    "module",
  );
  const source = requireString(
    readDataProperty(record, "source"),
    "module.source",
    MAX_SAFE_INTEGER,
  );
  const sha256 = requireString(
    readDataProperty(record, "sha256"),
    "module.sha256",
    64,
    false,
  );
  if (
    !matches(LOWERCASE_SHA256_PATTERN, sha256) ||
    byteLengthOf(encodeUtf8(source)) > MAX_WORKER_MODULE_SOURCE_BYTES
  ) {
    return invalidWorkerRequest("module");
  }
  return { source, sha256 };
}

export function snapshotWorkerApplicationIdentity(value: unknown): ApplicationIdentity | null {
  if (value === null) return null;
  try {
    return snapshotApplicationIdentity(value);
  } catch {
    return invalidWorkerRequest("applicationIdentity");
  }
}

export function prevalidateWorkerRequestApplicationIdentity(value: unknown): void {
  const envelope = requirePlainDataRecord(value, "payload", 16).record;
  const type = requireString(
    readDataProperty(envelope, "type"),
    "type",
    64,
    false,
  );

  if (type === "execute-app-route") {
    const applicationIdentity = readOptionalDataProperty(
      envelope,
      "applicationIdentity",
    );
    if (!applicationIdentity.present) {
      return invalidWorkerRequest("applicationIdentity");
    }
    snapshotWorkerApplicationIdentity(applicationIdentity.value);
    return;
  }

  if (type === "execute-pages-route") {
    const applicationIdentity = readOptionalDataProperty(
      envelope,
      "applicationIdentity",
    );
    if (!applicationIdentity.present) {
      return invalidWorkerRequest("applicationIdentity");
    }
    snapshotWorkerApplicationIdentity(applicationIdentity.value);
  }
}

function snapshotHeaders(value: unknown): [string, string][] {
  const rawHeaders = requireDenseArray(
    value,
    "headers",
    MAX_WORKER_HEADER_COUNT,
  );
  const headers = new NativeArray<[string, string]>(rawHeaders.length);
  const budget: StringSnapshotBudget = {
    values: 0,
    utf8Bytes: 0,
    maxValues: MAX_WORKER_HEADER_COUNT * 2,
    maxUtf8Bytes: MAX_WORKER_HEADER_UTF8_BYTES,
  };

  for (let index = 0; index < rawHeaders.length; index++) {
    const rawPair = requireDenseArray(
      arrayElement(rawHeaders, index, "headers"),
      "header",
      2,
    );
    if (rawPair.length !== 2) return invalidWorkerRequest("header");
    const name = requireString(
      arrayElement(rawPair, 0, "header"),
      "header.name",
      MAX_WORKER_HEADER_FIELD_CHARS,
    );
    const headerValue = requireString(
      arrayElement(rawPair, 1, "header"),
      "header.value",
      MAX_WORKER_HEADER_FIELD_CHARS,
    );
    consumeStringBudget(budget, name, "headers");
    consumeStringBudget(budget, headerValue, "headers");
    const pair: [string, string] = [
      name,
      headerValue,
    ];
    defineDataProperty(headers, NativeString(index), pair);
  }
  return headers;
}

export function snapshotSerializedRequest(value: unknown): SerializedRequest {
  const record = requireRecordShape(
    value,
    ["url", "method", "headers", "body"],
    [],
    "request",
  );
  const rawBody = readDataProperty(record, "body");
  return {
    url: requireString(
      readDataProperty(record, "url"),
      "request.url",
      MAX_WORKER_URL_CHARS,
      false,
    ),
    method: requireString(
      readDataProperty(record, "method"),
      "request.method",
      64,
      false,
    ),
    headers: snapshotHeaders(readDataProperty(record, "headers")),
    body: rawBody === null ? null : copyUint8Array(rawBody, "request.body", MAX_WORKER_BODY_BYTES),
  };
}

export function snapshotPagesContext(value: unknown): SerializedPagesContext {
  const record = requireRecordShape(
    value,
    ["url", "method", "headers", "body", "params", "cookies"],
    [],
    "context",
  );
  const request = snapshotSerializedRequest({
    url: readDataProperty(record, "url"),
    method: readDataProperty(record, "method"),
    headers: readDataProperty(record, "headers"),
    body: readDataProperty(record, "body"),
  });
  return {
    ...request,
    params: snapshotStringRecord(
      readDataProperty(record, "params"),
      "context.params",
      true,
    ),
    cookies: snapshotStringRecord(
      readDataProperty(record, "cookies"),
      "context.cookies",
      false,
    ) as Record<string, string>,
  };
}

export function snapshotDataContext(value: unknown): SerializedDataContext {
  const record = requireRecordShape(
    value,
    ["params", "query", "request", "url"],
    ["applicationIdentity"],
    "context",
  );
  const applicationIdentity = readOptionalDataProperty(
    record,
    "applicationIdentity",
  );
  return {
    params: snapshotStringRecord(
      readDataProperty(record, "params"),
      "context.params",
      true,
    ),
    query: requireString(
      readDataProperty(record, "query"),
      "context.query",
      MAX_WORKER_URL_CHARS,
    ),
    request: snapshotSerializedRequest(readDataProperty(record, "request")),
    url: requireString(
      readDataProperty(record, "url"),
      "context.url",
      MAX_WORKER_URL_CHARS,
      false,
    ),
    applicationIdentity: applicationIdentity.present
      ? snapshotWorkerApplicationIdentity(applicationIdentity.value)
      : null,
  };
}

export function snapshotProjectEnvRecord(value: unknown): Record<string, string> {
  return snapshotStringRecord(
    value,
    "projectEnv",
    false,
    MAX_WORKER_PROJECT_ENV_UTF8_BYTES,
  );
}

export function snapshotProjectEnv(
  value: unknown,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const env = snapshotProjectEnvRecord(value);
  const keys = objectKeys(env);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const envValue = env[key]!;
    if (
      key.length > 1024 ||
      !matches(PROJECT_ENV_KEY_PATTERN, key) ||
      !matches(PROJECT_ENV_VALUE_PATTERN, envValue)
    ) {
      return invalidWorkerRequest("projectEnv");
    }
  }
  return env;
}

export function snapshotConsoleLevelMask(request: DataRecord): number | undefined {
  const mask = readOptionalDataProperty(request, "consoleLevelMask");
  if (!mask.present || mask.value === undefined) return undefined;
  if (
    typeof mask.value !== "number" || mask.value < 0 || mask.value > 15 ||
    (mask.value | 0) !== mask.value
  ) {
    return invalidWorkerRequest("consoleLevelMask");
  }
  return mask.value;
}
