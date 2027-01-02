import { isProxy } from "#veryfront/platform/compat/primordials/proxy.ts";
import type {
  InstalledWorkerEgressGuardOptions,
  WorkerEgressHttpBrokerConfig,
  WorkerEgressSocksProxyConfig,
} from "./worker-egress-guard.ts";
import {
  invalidWorkerRequest,
  MAX_WORKER_URL_CHARS,
  MAX_WORKER_VALUE_CHARS,
  readDataProperty,
  readOptionalDataProperty,
  requireRecordShape,
  requireString,
} from "./worker-request-validation.ts";
import {
  MAX_WORKER_REQUEST_ID_CHARS,
  MAX_WORKER_SSR_OUTPUT_CHUNKS,
  type WorkerSSRExecutionOpen,
  type WorkerStreamCredit,
} from "./worker-types.ts";

const cloneStructuredValue = globalThis.structuredClone.bind(globalThis);
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const isArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const MAX_SSR_WIRE_TOKEN_CHARS = 256;

export function snapshotControlMessageId(value: unknown): string {
  if (
    value === null ||
    typeof value !== "object" ||
    isProxy(value) ||
    isArray(value)
  ) {
    return "";
  }
  const descriptor = getOwnPropertyDescriptor(value, "id");
  return descriptor && "value" in descriptor &&
      typeof descriptor.value === "string" &&
      descriptor.value.length > 0 &&
      descriptor.value.length <= MAX_WORKER_REQUEST_ID_CHARS
    ? descriptor.value
    : "";
}

export function snapshotSSRExecutionOpen(message: unknown): WorkerSSRExecutionOpen {
  const cloned = cloneStructuredValue(message);
  const open = requireRecordShape(
    cloned,
    ["type", "id", "generation", "token", "delivery"],
    [],
    "SSR execution open",
  );
  if (readDataProperty(open, "type") !== "ssr-execution-open") {
    return invalidWorkerRequest("type");
  }
  const delivery = readDataProperty(open, "delivery");
  if (delivery !== "string" && delivery !== "stream") {
    return invalidWorkerRequest("delivery");
  }
  return {
    type: "ssr-execution-open",
    id: requireString(
      readDataProperty(open, "id"),
      "id",
      MAX_WORKER_REQUEST_ID_CHARS,
      false,
    ),
    generation: requireString(
      readDataProperty(open, "generation"),
      "generation",
      MAX_SSR_WIRE_TOKEN_CHARS,
      false,
    ),
    token: requireString(
      readDataProperty(open, "token"),
      "token",
      MAX_SSR_WIRE_TOKEN_CHARS,
      false,
    ),
    delivery,
  };
}

export function snapshotStreamCredit(message: unknown): WorkerStreamCredit {
  const cloned = cloneStructuredValue(message);
  const credit = requireRecordShape(
    cloned,
    ["type", "id", "generation", "token", "sequence"],
    [],
    "stream credit",
  );
  if (readDataProperty(credit, "type") !== "stream-credit") {
    return invalidWorkerRequest("type");
  }
  const sequence = readDataProperty(credit, "sequence");
  if (
    typeof sequence !== "number" ||
    !numberIsSafeInteger(sequence) ||
    sequence < 1 ||
    sequence > MAX_WORKER_SSR_OUTPUT_CHUNKS
  ) {
    return invalidWorkerRequest("sequence");
  }
  return {
    type: "stream-credit",
    id: requireString(
      readDataProperty(credit, "id"),
      "id",
      MAX_WORKER_REQUEST_ID_CHARS,
      false,
    ),
    generation: requireString(
      readDataProperty(credit, "generation"),
      "generation",
      MAX_SSR_WIRE_TOKEN_CHARS,
      false,
    ),
    token: requireString(
      readDataProperty(credit, "token"),
      "token",
      MAX_SSR_WIRE_TOKEN_CHARS,
      false,
    ),
    sequence,
  };
}

function snapshotOptionalSocketPath(
  record: Record<PropertyKey, unknown>,
  label: string,
): string | undefined {
  const path = readOptionalDataProperty(record, "path");
  if (!path.present || path.value === undefined) return undefined;
  return requireString(path.value, label, MAX_WORKER_URL_CHARS, false);
}

function snapshotWorkerEgressSocksProxy(
  value: unknown,
): WorkerEgressSocksProxyConfig {
  const record = requireRecordShape(
    value,
    ["hostname", "port", "username", "password"],
    ["path"],
    "bootstrap options socksProxy",
  );
  const path = snapshotOptionalSocketPath(record, "bootstrap options socksProxy path");
  const port = readDataProperty(record, "port");
  // A proxy on a socket file has no port.
  if (
    typeof port !== "number" ||
    !numberIsSafeInteger(port) ||
    port < (path === undefined ? 1 : 0) ||
    port > 65_535
  ) {
    return invalidWorkerRequest("bootstrap options socksProxy");
  }
  return {
    ...(path === undefined ? {} : { path }),
    hostname: requireString(
      readDataProperty(record, "hostname"),
      "bootstrap options socksProxy hostname",
      MAX_WORKER_URL_CHARS,
      false,
    ),
    port,
    username: requireString(
      readDataProperty(record, "username"),
      "bootstrap options socksProxy username",
      MAX_WORKER_VALUE_CHARS,
      false,
    ),
    password: requireString(
      readDataProperty(record, "password"),
      "bootstrap options socksProxy password",
      MAX_WORKER_VALUE_CHARS,
      false,
    ),
  };
}

function snapshotWorkerEgressHttpBroker(
  value: unknown,
): WorkerEgressHttpBrokerConfig {
  const record = requireRecordShape(
    value,
    ["url", "token"],
    ["path"],
    "bootstrap options httpBroker",
  );
  const path = snapshotOptionalSocketPath(record, "bootstrap options httpBroker path");
  return {
    ...(path === undefined ? {} : { path }),
    url: requireString(
      readDataProperty(record, "url"),
      "bootstrap options httpBroker url",
      MAX_WORKER_URL_CHARS,
      false,
    ),
    token: requireString(
      readDataProperty(record, "token"),
      "bootstrap options httpBroker token",
      MAX_WORKER_VALUE_CHARS,
      false,
    ),
  };
}

export function snapshotWorkerEgressBootstrapOptions(
  value: unknown,
): InstalledWorkerEgressGuardOptions {
  const cloned = cloneStructuredValue(value);
  const record = requireRecordShape(
    cloned,
    ["allowInternalEgress"],
    ["socksProxy", "httpBroker"],
    "bootstrap options",
  );
  const allowInternalEgress = readDataProperty(
    record,
    "allowInternalEgress",
  );
  if (typeof allowInternalEgress !== "boolean") {
    return invalidWorkerRequest("bootstrap options allowInternalEgress");
  }

  const socksProxy = readOptionalDataProperty(record, "socksProxy");
  const httpBroker = readOptionalDataProperty(record, "httpBroker");
  return {
    allowInternalEgress,
    ...(socksProxy.present && socksProxy.value !== undefined
      ? { socksProxy: snapshotWorkerEgressSocksProxy(socksProxy.value) }
      : {}),
    ...(httpBroker.present && httpBroker.value !== undefined
      ? { httpBroker: snapshotWorkerEgressHttpBroker(httpBroker.value) }
      : {}),
  };
}
