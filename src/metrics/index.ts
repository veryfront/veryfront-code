/**
 * Runtime/application metric hooks for project code.
 *
 * @module metrics
 *
 * @example
 * ```ts
 * import { metrics } from "veryfront/metrics";
 *
 * metrics.counter("orders_processed_total", 1, { status: "completed" });
 * metrics.histogram("order_processing_ms", 240);
 * metrics.gauge("orders_queued", 3);
 * ```
 */

import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import {
  type AttributeValue,
  type Counter,
  type Histogram,
  type ObservableGauge,
} from "#veryfront/observability";
import {
  type ExecutorMetricKind,
  type ExecutorMetricSample,
  getExecutorMetricsSink,
} from "./executor-sink.ts";
import { getGlobalMetricsAPI } from "#veryfront/observability/tracing/api-shim.ts";
import { getRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import {
  getEnv,
  getHostApiOriginExcludingEnvFile,
  getHostEnv,
} from "#veryfront/platform/compat/process.ts";
import { getDenoRuntime } from "#veryfront/platform/compat/runtime.ts";
import {
  getTrustedProjectEnvIdentity,
  isProjectEnvActive,
} from "#veryfront/server/project-env/storage.ts";
import { serverLogger } from "#veryfront/utils/logger/logger.ts";
import {
  assertNativeRequestProcessing,
  createNativeRequestInit,
  nativeFetchArguments,
} from "#veryfront/platform/compat/http/native-request-init.ts";

export type MetricAttributeValue = string | number | boolean | null | undefined;
export type MetricAttributes = Record<string, MetricAttributeValue>;

export interface MetricInstrumentOptions {
  description?: string;
  unit?: string;
}

interface GaugeSample {
  value: number;
  attributes: Record<string, AttributeValue>;
}

type DirectMetricKind = "counter" | "histogram" | "gauge";

interface DirectMetricsTarget {
  url: string;
  headers: Record<string, string>;
  serviceName: string;
  serviceVersion: string;
  deploymentEnvironment: string | undefined;
  capacityScope: string;
  internal: boolean;
  tenantScoped: boolean;
}

interface DirectMetricSample {
  kind: DirectMetricKind;
  name: string;
  value: number;
  attributes: Record<string, AttributeValue>;
  timestampUnixNano: string;
}

interface DirectExportGroup {
  key: string;
  target: DirectMetricsTarget;
  samples: DirectMetricSample[];
}

const counters = new Map<string, Counter>();
const histograms = new Map<string, Histogram>();
const gauges = new Map<
  string,
  { instrument: ObservableGauge; samples: Map<string, GaugeSample> }
>();
const directQueue: DirectMetricSample[] = [];
const directSampleTargets = new WeakMap<DirectMetricSample, string>();
const directTargetExportTails = new Map<string, Promise<void>>();
interface DirectCounterTotal {
  value: number;
  startTimeUnixNano: string;
  lastTimeUnixNano?: bigint;
}

interface DirectHistogramTotal {
  count: number;
  sum: number;
  bucketCounts: number[];
  startTimeUnixNano: string;
  lastTimeUnixNano?: bigint;
}

const directCounterTotals = new Map<string, DirectCounterTotal>();
const directHistogramTotals = new Map<string, DirectHistogramTotal>();
const directScopeSeries = new Map<string, Set<string>>();
// The internal proxy files a project's points under the project its token names.
// Any recent token of the project will do, so it is kept per scope rather than per
// target: a rotated token must not restart the cumulative totals kept per target.
const directScopeProjectTokens = new Map<string, string>();
const warnedReservedMetricNames = new Set<string>();
let warnedReservedMetricNameCount = 0;
let directFlushTimer: ReturnType<typeof setTimeout> | null = null;

const DIRECT_FLUSH_DELAY_MS = 1_000;
const DIRECT_EXPORT_TIMEOUT_MS = 10_000;
const DIRECT_MAX_BATCH_SIZE = 100;
const DIRECT_MAX_INTERNED_TARGETS = DIRECT_MAX_BATCH_SIZE;
const DIRECT_MAX_PROJECT_TARGETS = 90;
const DIRECT_MAX_TARGETS_PER_SCOPE = 16;
const DIRECT_MAX_QUEUED_SAMPLES = 1_000;
const DIRECT_MAX_PROJECT_PENDING_SAMPLES = 900;
const DIRECT_MAX_PENDING_SAMPLES_PER_SCOPE = DIRECT_MAX_BATCH_SIZE;
const DIRECT_MAX_INFLIGHT_SAMPLES_PER_SCOPE = DIRECT_MAX_BATCH_SIZE * 2;
const DIRECT_MAX_TENANT_ATTRIBUTES = 16;
const DIRECT_MAX_ATTRIBUTE_VALUE_LENGTH = 256;
const DIRECT_MAX_SERIES_PER_SCOPE = 500;
const DIRECT_METRIC_NAME = /^[A-Za-z_][A-Za-z0-9_.:]{0,127}$/;
const DIRECT_LABEL_KEY = /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/;
/**
 * Metric names the platform keeps for its own series. The tenant OTLP proxy
 * drops a project's sample with such a name, except `vf_eval_` for eval runners.
 */
export const RESERVED_PLATFORM_METRIC_NAME = /^(ai_gateway_|vf_(?!eval_))/;
const RESERVED_NAME_WARNING_LIMIT = 100;
// Prometheus treats a series as stale after five minutes without a sample, so
// a cumulative point after a longer gap is restated next to its previous total.
const DIRECT_RESTATE_AFTER_NS = 5n * 60n * 1_000_000_000n;
const DIRECT_RESTATE_OFFSET_NS = 1_000_000n;
const PROJECT_LABEL_KEYS = ["project_id", "project_slug", "environment", "branch"];
const HISTOGRAM_BOUNDS = [0, 10, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000];
const apply = Reflect.apply;
const NativeAbortController = AbortController;
const AbortControllerPrototypeAbort = AbortController.prototype.abort;
const AbortControllerSignalGetter = Object.getOwnPropertyDescriptor(
  AbortController.prototype,
  "signal",
)?.get;
const objectKeys = Object.keys;
const objectEntries = Object.entries;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectSetPrototypeOf = Object.setPrototypeOf;
const arrayIsArray = Array.isArray;
const arrayFindIndex = Array.prototype.findIndex;
const arraySort = Array.prototype.sort;
const mapDelete = Map.prototype.delete;
const mapForEach = Map.prototype.forEach;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapClear = Map.prototype.clear;
const setAdd = Set.prototype.add;
const setHas = Set.prototype.has;
const regExpTest = RegExp.prototype.test;
const arrayIncludes = Array.prototype.includes;
const stringStartsWith = String.prototype.startsWith;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const stringTrim = String.prototype.trim;
const weakMapDelete = WeakMap.prototype.delete;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const hostBtoa = typeof globalThis.btoa === "function" ? globalThis.btoa : undefined;
const mathMin = Math.min;
const NativeTextEncoder = TextEncoder;
const textEncoderEncode = NativeTextEncoder.prototype.encode;
const stringFromCharCode = String.fromCharCode;
const NativeString = String;
const jsonStringify = JSON.stringify;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  "byteLength",
)?.get;
const utf8Encoder = new NativeTextEncoder();
// One id per process, so replicas and restarts never write the same cumulative series.
const serviceInstanceId = crypto.randomUUID();
const hostClearTimeout = globalThis.clearTimeout.bind(globalThis);
const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
// Capture the runtime transport before project code can replace the ambient fetch.
// Host-authenticated telemetry must never cross a project-controlled function.
const hostFetch = globalThis.fetch.bind(globalThis);
const useAmbientFetchForTests = (() => {
  const deno = getDenoRuntime();
  if (!deno) return false;
  try {
    return deno.env.get("DENO_TESTING") === "1";
  } catch {
    return false;
  }
})();

function dataPropertyDescriptor(value: unknown): PropertyDescriptor {
  const descriptor = apply(objectCreate, Object, [null]) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.configurable = true;
  descriptor.enumerable = true;
  descriptor.writable = true;
  return descriptor;
}

function appendArrayValue<T>(target: T[], value: T): void {
  apply(objectDefineProperty, Object, [
    target,
    NativeString(target.length),
    dataPropertyDescriptor(value),
  ]);
}

function mapArrayValues<T, U>(
  target: readonly T[],
  mapper: (value: T, index: number) => U,
): U[] {
  const mapped: U[] = [];
  apply(objectSetPrototypeOf, Object, [mapped, null]);
  for (let index = 0; index < target.length; index++) {
    appendArrayValue(mapped, mapper(target[index]!, index));
  }
  return mapped;
}

function removeArrayRange<T>(target: T[], start: number, count: number): T[] {
  const removed: T[] = [];
  apply(objectSetPrototypeOf, Object, [removed, null]);
  const end = apply(mathMin, undefined, [start + count, target.length]) as number;
  for (let index = start; index < end; index++) {
    appendArrayValue(removed, target[index]!);
  }
  const remaining = target.length - end;
  for (let index = 0; index < remaining; index++) {
    apply(objectDefineProperty, Object, [
      target,
      NativeString(start + index),
      dataPropertyDescriptor(target[end + index]),
    ]);
  }
  target.length -= end - start;
  return removed;
}

function encodeHostBase64(value: string): string {
  if (!hostBtoa || !typedArrayByteLength) {
    throw new Error("Base64 encoding is not supported in this runtime");
  }
  try {
    return apply(hostBtoa, globalThis, [value]) as string;
  } catch {
    // Preserve the existing UTF-8 fallback without consulting mutable globals.
    const bytes = apply(textEncoderEncode, utf8Encoder, [value]) as Uint8Array;
    const byteLength = apply(typedArrayByteLength, bytes, []) as number;
    const chunkSize = 24 * 1_024;
    let encoded = "";
    for (let offset = 0; offset < byteLength; offset += chunkSize) {
      const end = apply(mathMin, undefined, [offset + chunkSize, byteLength]) as number;
      let binary = "";
      for (let index = offset; index < end; index++) {
        binary += apply(stringFromCharCode, undefined, [bytes[index]]) as string;
      }
      encoded += apply(hostBtoa, globalThis, [binary]) as string;
    }
    return encoded;
  }
}

function getMeter() {
  return getGlobalMetricsAPI()?.getMeter("veryfront.project.metrics");
}

function normalizeAttributes(attributes?: MetricAttributes): Record<string, AttributeValue> {
  const normalized = apply(objectCreate, Object, [null]) as Record<string, AttributeValue>;
  const entries = apply(objectEntries, Object, [attributes ?? {}]) as Array<
    [string, MetricAttributeValue]
  >;
  // Project code must not choose which project a tenant sample is filed under.
  const tenantScoped = hasTenantMetricsScope();
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const key = entry[0];
    const value = entry[1];
    if (value === null || value === undefined) continue;
    if (tenantScoped && apply(arrayIncludes, PROJECT_LABEL_KEYS, [key])) continue;
    apply(objectDefineProperty, Object, [normalized, key, dataPropertyDescriptor(value)]);
  }

  const context = getRuntimeRequestContext();
  const addAttribute = (key: string, value: AttributeValue): void => {
    apply(objectDefineProperty, Object, [normalized, key, dataPropertyDescriptor(value)]);
  };
  const trustedIdentity = context ? undefined : getTrustedProjectEnvIdentity();
  const projectId = context?.projectId ?? nonEmptyIdentity(trustedIdentity?.projectId);
  const projectSlug = context?.projectSlug ?? nonEmptyIdentity(trustedIdentity?.projectSlug);
  if (projectId) addAttribute("project_id", projectId);
  if (projectSlug) addAttribute("project_slug", projectSlug);
  if (context) {
    const environmentName = context.environmentName ??
      (!context.productionMode ? "preview" : undefined);
    if (environmentName) addAttribute("environment", environmentName);
    if (!context.productionMode) addAttribute("branch", context.branch ?? "main");
  }

  return normalized;
}

function attributesKey(attributes: Record<string, AttributeValue>): string {
  const entries = apply(objectEntries, Object, [attributes]) as Array<[string, AttributeValue]>;
  const sorted = apply(arraySort, entries, [
    (left: [string, AttributeValue], right: [string, AttributeValue]) =>
      left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0,
  ]) as Array<[string, AttributeValue]>;
  let serialized = "[";
  for (let index = 0; index < sorted.length; index++) {
    const entry = sorted[index];
    if (entry === undefined) continue;
    if (index > 0) serialized += ",";
    // Keys and values are validated primitives. Serialize them directly so
    // native JSON never looks up an inherited Array.prototype.toJSON hook on
    // ordinary Object.entries tuple arrays.
    serialized += `[${jsonStringify(entry[0])},${jsonStringify(entry[1])}]`;
  }
  return serialized + "]";
}

function getCounter(name: string, options?: MetricInstrumentOptions): Counter | null {
  const cached = counters.get(name);
  if (cached) return cached;

  const meter = getMeter();
  if (!meter) return null;

  const counter = meter.createCounter(name, options);
  counters.set(name, counter);
  return counter;
}

function getHistogram(name: string, options?: MetricInstrumentOptions): Histogram | null {
  const cached = histograms.get(name);
  if (cached) return cached;

  const meter = getMeter();
  if (!meter) return null;

  const histogram = meter.createHistogram(name, options);
  histograms.set(name, histogram);
  return histogram;
}

function getGauge(name: string, options?: MetricInstrumentOptions) {
  const cached = gauges.get(name);
  if (cached) return cached;

  const meter = getMeter();
  if (!meter) return null;

  const samples = new Map<string, GaugeSample>();
  const instrument = meter.createObservableGauge(name, options);
  instrument.addCallback((result) => {
    for (const sample of samples.values()) {
      result.observe(sample.value, sample.attributes);
    }
  });

  const gauge = { instrument, samples };
  gauges.set(name, gauge);
  return gauge;
}

function readEnv(name: string): string | undefined {
  return getEnv(name);
}

function readHostEnv(name: string): string | undefined {
  return getHostEnv(name);
}

function readProjectEnv(name: string): string | undefined {
  return isProjectEnvActive() ? getEnv(name) : undefined;
}

function isDedicatedRuntime(): boolean {
  return Boolean(readHostEnv("SERVER_ID") && readHostEnv("ENVIRONMENT_IDS"));
}

function resolveProjectOtlpMetricsUrl(): string | null {
  if (readProjectEnv("OTEL_METRICS_ENABLED") !== "true") return null;
  const endpoint = readProjectEnv("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT") ??
    readProjectEnv("OTEL_EXPORTER_OTLP_ENDPOINT");
  if (!endpoint) return null;
  const trimmed = endpoint.replace(/\/$/, "");
  return trimmed.endsWith("/v1/metrics") ? trimmed : `${trimmed}/v1/metrics`;
}

function resolveOtlpMetricsUrl(): string | null {
  if (readEnv("OTEL_METRICS_ENABLED") !== "true") return null;
  const endpoint = readEnv("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT") ??
    readEnv("OTEL_EXPORTER_OTLP_ENDPOINT");
  if (!endpoint) return null;
  const trimmed = endpoint.replace(/\/$/, "");
  return trimmed.endsWith("/v1/metrics") ? trimmed : `${trimmed}/v1/metrics`;
}

function resolveInternalMetricsUrl(): string | null {
  if (readHostEnv("OTEL_METRICS_ENABLED") !== "true") return null;
  // The same origin as the other internal requests: the internal one when the host names it.
  const apiBaseUrl = getHostApiOriginExcludingEnvFile("VERYFRONT_API_INTERNAL_URL") ??
    readHostEnv("VERYFRONT_API_BASE_URL") ?? readHostEnv("VERYFRONT_API_URL");
  const username = readHostEnv("VERYFRONT_API_INTERNAL_USER");
  const password = readHostEnv("VERYFRONT_API_INTERNAL_PASS");
  if (!apiBaseUrl || !username || !password) return null;
  return `${apiBaseUrl.replace(/\/$/, "")}/internal/metrics/otlp/v1/metrics`;
}

function buildBasicAuth(username: string, password: string): string {
  const credentials = `${username}:${password}`;
  return `Basic ${encodeHostBase64(credentials)}`;
}

function parseHeaders(headerInput: string | undefined): Record<string, string> {
  if (!headerInput) return {};
  if (headerInput.startsWith("Basic ")) return { Authorization: headerInput };
  if (headerInput.startsWith("Authorization=")) {
    return { Authorization: headerInput.slice("Authorization=".length) };
  }
  return parseKeyValueList(headerInput);
}

/** Parse the OTel `key=value,key=value` env format. */
function parseKeyValueList(input: string | undefined): Record<string, string> {
  // Host values are parsed with captured intrinsics into a record without a
  // prototype, so project code that patched String or Object never sees them.
  const result = apply(objectCreate, Object, [null]) as Record<string, string>;
  if (!input) return result;
  let start = 0;
  while (start <= input.length) {
    let end = apply(stringIndexOf, input, [",", start]) as number;
    if (end === -1) end = input.length;
    const part = apply(stringSlice, input, [start, end]) as string;
    const separator = apply(stringIndexOf, part, ["="]) as number;
    if (separator > 0) {
      const key = apply(stringTrim, apply(stringSlice, part, [0, separator]), []) as string;
      result[key] = apply(stringTrim, apply(stringSlice, part, [separator + 1]), []) as string;
    }
    start = end + 1;
  }
  return result;
}

// Shared runtimes read the identity from the host, so hosted project metrics
// name the platform service, release and deployment that emitted them.
function resolveDirectServiceIdentity(
  read: (name: string) => string | undefined,
): Pick<DirectMetricsTarget, "serviceName" | "serviceVersion" | "deploymentEnvironment"> {
  const resource = parseKeyValueList(read("OTEL_RESOURCE_ATTRIBUTES"));
  return {
    serviceName: read("OTEL_SERVICE_NAME") ?? resource["service.name"] ?? "veryfront",
    serviceVersion: resource["service.version"] ??
      read("OTEL_SERVICE_VERSION") ??
      read("VERYFRONT_VERSION") ??
      read("RELEASE_VERSION") ??
      "unknown",
    deploymentEnvironment: resource["deployment.environment.name"] ??
      resource["deployment.environment"] ??
      read("OTEL_DEPLOYMENT_ENVIRONMENT"),
  };
}

// An identity field that is present but empty carries no tenant, so it must
// never become a capacity scope: every tenant whose runtime supplied an empty
// id would otherwise share one quota bucket.
function nonEmptyIdentity(value: string | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function capacityIdentity(kind: string, value: string | undefined): string | undefined {
  const identity = nonEmptyIdentity(value);
  return identity === undefined ? undefined : `${kind}:${identity}`;
}

function resolveDirectCapacityScope(): string {
  const trustedIdentity = getTrustedProjectEnvIdentity();
  if (trustedIdentity) {
    return capacityIdentity("project-id", trustedIdentity.projectId) ??
      capacityIdentity("project-slug", trustedIdentity.projectSlug) ??
      capacityIdentity("environment-id", trustedIdentity.environmentId) ??
      "project:unattributed";
  }

  const requestContext = getRuntimeRequestContext();
  return capacityIdentity("project-id", requestContext?.projectId) ??
    capacityIdentity("project-slug", requestContext?.projectSlug) ??
    "project:unattributed";
}

// Workflow workers restore only the request context, so a project named there
// makes the sample the project's too.
function hasTenantMetricsScope(): boolean {
  const context = getRuntimeRequestContext();
  return getExecutorMetricsSink() !== undefined || getTrustedProjectEnvIdentity() !== undefined ||
    isProjectEnvActive() ||
    (nonEmptyIdentity(context?.projectId) ?? nonEmptyIdentity(context?.projectSlug)) !== undefined;
}

function resolveDirectMetricsTarget(): DirectMetricsTarget | null {
  // An executor never exports directly, even when project configuration names an endpoint:
  // the host admits, attributes and bounds every sample it sends.
  if (getExecutorMetricsSink() !== undefined) return null;
  const projectOtlpUrl = resolveProjectOtlpMetricsUrl();
  if (isDedicatedRuntime() && projectOtlpUrl) {
    return {
      url: projectOtlpUrl,
      headers: parseHeaders(
        readProjectEnv("OTEL_EXPORTER_OTLP_METRICS_HEADERS") ??
          readProjectEnv("OTEL_EXPORTER_OTLP_HEADERS"),
      ),
      ...resolveDirectServiceIdentity(readEnv),
      capacityScope: resolveDirectCapacityScope(),
      internal: false,
      tenantScoped: true,
    };
  }

  const internalUrl = resolveInternalMetricsUrl();
  if (internalUrl) {
    const tenantScoped = hasTenantMetricsScope();
    return {
      url: internalUrl,
      headers: {
        Authorization: buildBasicAuth(
          readHostEnv("VERYFRONT_API_INTERNAL_USER") ?? "",
          readHostEnv("VERYFRONT_API_INTERNAL_PASS") ?? "",
        ),
      },
      ...resolveDirectServiceIdentity(readHostEnv),
      capacityScope: tenantScoped ? resolveDirectCapacityScope() : "internal",
      internal: true,
      tenantScoped,
    };
  }

  const otlpUrl = resolveOtlpMetricsUrl();
  if (!otlpUrl) return null;
  const tenantScoped = hasTenantMetricsScope();
  return {
    url: otlpUrl,
    headers: parseHeaders(
      readEnv("OTEL_EXPORTER_OTLP_METRICS_HEADERS") ??
        readEnv("OTEL_EXPORTER_OTLP_HEADERS"),
    ),
    ...resolveDirectServiceIdentity(readEnv),
    capacityScope: tenantScoped ? resolveDirectCapacityScope() : "host",
    internal: false,
    tenantScoped,
  };
}

function sortHeaderNames(names: string[]): string[] {
  return apply(arraySort, names, [
    (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0),
  ]) as string[];
}

function headersEqual(
  left: Record<string, string>,
  right: Record<string, string>,
): boolean {
  const leftNames = sortHeaderNames(apply(objectKeys, Object, [left]) as string[]);
  const rightNames = sortHeaderNames(apply(objectKeys, Object, [right]) as string[]);
  if (leftNames.length !== rightNames.length) return false;
  for (let index = 0; index < leftNames.length; index++) {
    const name = leftNames[index];
    if (name === undefined || name !== rightNames[index]) return false;
    if (left[name] !== right[name]) return false;
  }
  return true;
}

// Target identities are interned so the key is an opaque counter rather than a
// rendering of the target itself. `headers` can carry the host-generated
// internal-proxy Basic credential, and the key ends up in long-lived map keys
// and in the flush grouping, so it must never contain that secret. Comparison
// runs on captured intrinsics and primitive operators only: in a dedicated
// runtime, project code can replace `Object.entries`, `Array.prototype.sort`,
// `String.prototype.localeCompare` and `JSON.stringify`, and any of those would
// otherwise be handed the credential. A fixed LRU bound prevents mutable
// project telemetry settings from retaining an unbounded number of targets.
interface InternedDirectMetricsTarget {
  target: DirectMetricsTarget;
  key: string;
  // Samples still waiting in `directQueue`. Only these consume the per-scope
  // pending quota: a sample that already left the queue can never be replaced
  // by a newer one, so holding its slot would drop everything a tenant emits
  // while its export is on the wire.
  queuedSamples: number;
  // Samples handed to an export and not yet released. They keep the target
  // interned and are bounded separately.
  inFlightSamples: number;
  lastUsed: number;
}

const internedTargets: InternedDirectMetricsTarget[] = [];
let nextInternedTargetId = 0;
let nextInternedTargetUse = 0;
let directExportTimeoutMs = DIRECT_EXPORT_TIMEOUT_MS;
let droppedDirectSamples = 0;

function deleteDirectTotalsForTarget(targetKey: string): void {
  const prefix = `${targetKey}:`;
  const deleteMatching = (_value: unknown, key: string, totals: Map<string, unknown>): void => {
    if (apply(stringStartsWith, key, [prefix])) {
      apply(mapDelete, totals, [key]);
    }
  };
  apply(mapForEach, directCounterTotals, [deleteMatching]);
  apply(mapForEach, directHistogramTotals, [deleteMatching]);
}

function evictUnusedDirectTarget(
  predicate: (target: DirectMetricsTarget) => boolean = () => true,
): boolean {
  let candidateIndex = -1;
  let candidateUse = Number.POSITIVE_INFINITY;
  for (let index = 0; index < internedTargets.length; index++) {
    const interned = internedTargets[index];
    if (
      interned !== undefined && predicate(interned.target) && interned.queuedSamples === 0 &&
      interned.inFlightSamples === 0 && interned.lastUsed < candidateUse
    ) {
      candidateIndex = index;
      candidateUse = interned.lastUsed;
    }
  }
  if (candidateIndex === -1) return false;
  const evicted = removeArrayRange(internedTargets, candidateIndex, 1)[0];
  if (evicted) {
    deleteDirectTotalsForTarget(evicted.key);
    const scope = evicted.target.capacityScope;
    if (countDirectTargets((target) => target.capacityScope === scope) === 0) {
      apply(mapDelete, directScopeSeries, [scope]);
      apply(mapDelete, directScopeProjectTokens, [scope]);
    }
  }
  return true;
}

function countDirectTargets(predicate: (target: DirectMetricsTarget) => boolean): number {
  let count = 0;
  for (let index = 0; index < internedTargets.length; index++) {
    const interned = internedTargets[index];
    if (interned !== undefined && predicate(interned.target)) count++;
  }
  return count;
}

function countRetainedDirectSamples(
  predicate: (target: DirectMetricsTarget) => boolean = () => true,
): number {
  let count = 0;
  for (let index = 0; index < internedTargets.length; index++) {
    const interned = internedTargets[index];
    if (interned !== undefined && predicate(interned.target)) {
      count += interned.queuedSamples + interned.inFlightSamples;
    }
  }
  return count;
}

function countQueuedDirectSamples(
  predicate: (target: DirectMetricsTarget) => boolean,
): number {
  let count = 0;
  for (let index = 0; index < internedTargets.length; index++) {
    const interned = internedTargets[index];
    if (interned !== undefined && predicate(interned.target)) {
      count += interned.queuedSamples;
    }
  }
  return count;
}

function countInFlightDirectSamples(
  predicate: (target: DirectMetricsTarget) => boolean,
): number {
  let count = 0;
  for (let index = 0; index < internedTargets.length; index++) {
    const interned = internedTargets[index];
    if (interned !== undefined && predicate(interned.target)) {
      count += interned.inFlightSamples;
    }
  }
  return count;
}

function hasDirectSampleCapacity(target: DirectMetricsTarget): boolean {
  // Retained totals bound memory, so they include samples already on the wire.
  if (countRetainedDirectSamples() >= DIRECT_MAX_QUEUED_SAMPLES) return false;
  if (!target.tenantScoped) return true;
  if (
    countRetainedDirectSamples((candidate) => candidate.tenantScoped) >=
      DIRECT_MAX_PROJECT_PENDING_SAMPLES
  ) return false;
  const inScope = (candidate: DirectMetricsTarget) =>
    candidate.tenantScoped && candidate.capacityScope === target.capacityScope;
  // The queue slot quota governs only what is still queued. A slow or stalled
  // tenant endpoint holds its batch for the whole export deadline, and that
  // must not silently discard everything the tenant emits meanwhile.
  if (countQueuedDirectSamples(inScope) >= DIRECT_MAX_PENDING_SAMPLES_PER_SCOPE) return false;
  return countInFlightDirectSamples(inScope) < DIRECT_MAX_INFLIGHT_SAMPLES_PER_SCOPE;
}

function retainDirectTarget(target: DirectMetricsTarget): string | null {
  for (let index = 0; index < internedTargets.length; index++) {
    const interned = internedTargets[index];
    if (
      interned !== undefined &&
      interned.target.url === target.url &&
      interned.target.serviceName === target.serviceName &&
      interned.target.serviceVersion === target.serviceVersion &&
      interned.target.deploymentEnvironment === target.deploymentEnvironment &&
      interned.target.capacityScope === target.capacityScope &&
      interned.target.internal === target.internal &&
      interned.target.tenantScoped === target.tenantScoped &&
      headersEqual(interned.target.headers, target.headers)
    ) {
      interned.queuedSamples++;
      interned.lastUsed = nextInternedTargetUse++;
      return interned.key;
    }
  }
  if (target.tenantScoped) {
    const scopeTargets = countDirectTargets((candidate) =>
      candidate.tenantScoped && candidate.capacityScope === target.capacityScope
    );
    if (
      scopeTargets >= DIRECT_MAX_TARGETS_PER_SCOPE &&
      !evictUnusedDirectTarget((candidate) =>
        candidate.tenantScoped && candidate.capacityScope === target.capacityScope
      )
    ) return null;

    const projectTargets = countDirectTargets((candidate) => candidate.tenantScoped);
    if (
      projectTargets >= DIRECT_MAX_PROJECT_TARGETS &&
      !evictUnusedDirectTarget((candidate) => candidate.tenantScoped)
    ) return null;
  }
  if (
    internedTargets.length >= DIRECT_MAX_INTERNED_TARGETS &&
    !evictUnusedDirectTarget()
  ) {
    return null;
  }
  const key = `t${nextInternedTargetId++}`;
  appendArrayValue(internedTargets, {
    target,
    key,
    queuedSamples: 1,
    inFlightSamples: 0,
    lastUsed: nextInternedTargetUse++,
  });
  return key;
}

function takeDirectTargetForSample(
  sample: DirectMetricSample,
): { key: string; target: DirectMetricsTarget } | undefined {
  const key = apply(weakMapGet, directSampleTargets, [sample]) as string | undefined;
  apply(weakMapDelete, directSampleTargets, [sample]);
  if (key === undefined) return undefined;
  for (let index = 0; index < internedTargets.length; index++) {
    const interned = internedTargets[index];
    if (interned?.key === key) {
      return { key, target: interned.target };
    }
  }
  return undefined;
}

// Move a dispatched batch off the queue quota and onto the in-flight count.
// Runs synchronously at dispatch so a batch waiting behind another export for
// the same target never keeps holding queue slots.
function beginDirectTargetExport(targetKey: string, count: number): void {
  for (let index = 0; index < internedTargets.length; index++) {
    const interned = internedTargets[index];
    if (interned?.key !== targetKey) continue;
    const remaining = interned.queuedSamples - count;
    interned.queuedSamples = remaining > 0 ? remaining : 0;
    interned.inFlightSamples += count;
    return;
  }
}

function releaseDirectTargetSamples(targetKey: string, count: number): void {
  for (let index = 0; index < internedTargets.length; index++) {
    const interned = internedTargets[index];
    if (interned?.key !== targetKey) continue;
    const remaining = interned.inFlightSamples - count;
    interned.inFlightSamples = remaining > 0 ? remaining : 0;
    return;
  }
}

function toOtlpValue(value: AttributeValue) {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return { doubleValue: value };
  return { stringValue: NativeString(value) };
}

function toOtlpAttributes(attributes: Record<string, AttributeValue>) {
  const entries = apply(objectEntries, Object, [attributes]) as Array<[string, AttributeValue]>;
  return mapArrayValues(entries, (entry) => ({
    key: entry[0],
    value: toOtlpValue(entry[1]),
  }));
}

function getUnixNanoTimestamp(): string {
  return NativeString(BigInt(Date.now()) * 1_000_000n);
}

function buildHistogramBuckets(value: number): number[] {
  const counts = new Array(HISTOGRAM_BOUNDS.length + 1).fill(0);
  const bucketIndex = apply(arrayFindIndex, HISTOGRAM_BOUNDS, [
    (bound: number) => value <= bound,
  ]) as number;
  counts[bucketIndex === -1 ? counts.length - 1 : bucketIndex] = 1;
  return counts;
}

// A sparse cumulative series (one point per daily job, say) gives range
// queries a single sample per window, which counts as no increase. Emitting the
// previous total just before the new point makes every increment countable. A
// new series restates zero at its start time.
function restatesPreviousTotal(lastTimeUnixNano: bigint | undefined, time: bigint): boolean {
  return lastTimeUnixNano === undefined || time - lastTimeUnixNano > DIRECT_RESTATE_AFTER_NS;
}

function buildDirectMetric(sample: DirectMetricSample, targetKey: string) {
  const attributes = toOtlpAttributes(sample.attributes);
  const time = BigInt(sample.timestampUnixNano);
  const restatedTimeUnixNano = NativeString(time - DIRECT_RESTATE_OFFSET_NS);
  if (sample.kind === "counter") {
    const key = `${targetKey}:${sample.name}:${attributesKey(sample.attributes)}`;
    const total: DirectCounterTotal =
      (apply(mapGet, directCounterTotals, [key]) as DirectCounterTotal | undefined) ??
        { value: 0, startTimeUnixNano: restatedTimeUnixNano };
    const point = (timeUnixNano: string) => ({
      attributes,
      startTimeUnixNano: total.startTimeUnixNano,
      timeUnixNano,
      asDouble: total.value,
    });
    const dataPoints = restatesPreviousTotal(total.lastTimeUnixNano, time)
      ? [point(restatedTimeUnixNano)]
      : [];
    total.value += sample.value;
    total.lastTimeUnixNano = time;
    apply(mapSet, directCounterTotals, [key, total]);
    appendArrayValue(dataPoints, point(sample.timestampUnixNano));

    return {
      name: sample.name,
      sum: {
        dataPoints,
        aggregationTemporality: 2,
        isMonotonic: true,
      },
    };
  }

  if (sample.kind === "histogram") {
    const key = `${targetKey}:${sample.name}:${attributesKey(sample.attributes)}`;
    const total: DirectHistogramTotal =
      (apply(mapGet, directHistogramTotals, [key]) as DirectHistogramTotal | undefined) ?? {
        count: 0,
        sum: 0,
        bucketCounts: new Array(HISTOGRAM_BOUNDS.length + 1).fill(0),
        startTimeUnixNano: restatedTimeUnixNano,
      };
    const point = (timeUnixNano: string) => ({
      attributes,
      startTimeUnixNano: total.startTimeUnixNano,
      timeUnixNano,
      count: total.count,
      sum: total.sum,
      explicitBounds: HISTOGRAM_BOUNDS,
      bucketCounts: total.bucketCounts,
    });
    const dataPoints = restatesPreviousTotal(total.lastTimeUnixNano, time)
      ? [point(restatedTimeUnixNano)]
      : [];
    const sampleBuckets = buildHistogramBuckets(sample.value);
    total.count += 1;
    total.sum += sample.value;
    total.bucketCounts = mapArrayValues(
      total.bucketCounts,
      (count, index) => count + (sampleBuckets[index] ?? 0),
    );
    total.lastTimeUnixNano = time;
    apply(mapSet, directHistogramTotals, [key, total]);
    appendArrayValue(dataPoints, point(sample.timestampUnixNano));

    return {
      name: sample.name,
      histogram: {
        dataPoints,
        aggregationTemporality: 2,
      },
    };
  }

  return {
    name: sample.name,
    gauge: {
      dataPoints: [{
        attributes,
        timeUnixNano: sample.timestampUnixNano,
        asDouble: sample.value,
      }],
    },
  };
}

function buildDirectOtlpBody(
  samples: DirectMetricSample[],
  target: DirectMetricsTarget,
  targetKey: string,
) {
  return {
    resourceMetrics: [{
      resource: {
        // Resolved at enqueue time alongside the target — never from the
        // ambient context of whichever environment happens to run the flush.
        attributes: toOtlpAttributes({
          "service.name": target.serviceName,
          "service.version": target.serviceVersion,
          "service.instance.id": serviceInstanceId,
          ...(target.deploymentEnvironment === undefined
            ? {}
            : { "deployment.environment": target.deploymentEnvironment }),
        }),
      },
      scopeMetrics: [{
        scope: {
          name: "veryfront.project.metrics",
        },
        metrics: mapArrayValues(samples, (sample) => buildDirectMetric(sample, targetKey)),
      }],
    }],
  };
}

function toHookFreeJsonValue(value: unknown): unknown {
  if (arrayIsArray(value)) {
    const result: unknown[] = [];
    apply(objectSetPrototypeOf, Object, [result, null]);
    for (let index = 0; index < value.length; index++) {
      apply(objectDefineProperty, Object, [
        result,
        NativeString(index),
        dataPropertyDescriptor(toHookFreeJsonValue(value[index])),
      ]);
    }
    return result;
  }
  if (typeof value !== "object" || value === null) return value;

  const result = apply(objectCreate, Object, [null]) as Record<string, unknown>;
  const entries = apply(objectEntries, Object, [value]) as Array<[string, unknown]>;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry === undefined) continue;
    apply(objectDefineProperty, Object, [
      result,
      entry[0],
      dataPropertyDescriptor(toHookFreeJsonValue(entry[1])),
    ]);
  }
  return result;
}

function recordDirectSampleDrop(reason: string): void {
  droppedDirectSamples++;
  // Log the first drop, then at most one line per 1000 further drops so a
  // stalled tenant endpoint cannot flood the log.
  if (droppedDirectSamples === 1 || droppedDirectSamples % 1_000 === 0) {
    // debug level - suppressed at default INFO threshold, visible with --debug.
    serverLogger.debug("metrics: direct OTLP sample dropped", {
      reason,
      dropped: droppedDirectSamples,
    });
  }
}

function logDirectExportFailure(error: unknown): void {
  // debug level — suppressed at default INFO threshold, visible with --debug / LOG_LEVEL=DEBUG.
  serverLogger.debug(
    "metrics: direct OTLP export failed",
    error instanceof Error ? error : { reason: String(error) },
  );
}

function createDirectExportDeadline(): {
  signal: AbortSignal;
  clear(): void;
} {
  if (!AbortControllerSignalGetter) {
    throw new TypeError("AbortController signal intrinsic is unavailable");
  }
  const controller = new NativeAbortController();
  const signal = apply(AbortControllerSignalGetter, controller, []) as AbortSignal;
  const timeout = runOutsideRequests(() =>
    hostSetTimeout(() => {
      apply(AbortControllerPrototypeAbort, controller, []);
    }, directExportTimeoutMs)
  );
  return {
    signal,
    clear: () => hostClearTimeout(timeout),
  };
}

function rememberProjectToken(target: DirectMetricsTarget): void {
  const token = getRuntimeRequestContext()?.token;
  if (target.internal && target.tenantScoped && token) {
    apply(mapSet, directScopeProjectTokens, [target.capacityScope, token]);
  }
}

function projectTokenHeader(target: DirectMetricsTarget): Record<string, string> {
  const token = target.internal && target.tenantScoped
    ? apply(mapGet, directScopeProjectTokens, [target.capacityScope]) as string | undefined
    : undefined;
  return token === undefined ? {} : { "x-token": token };
}

async function exportDirectGroup(group: DirectExportGroup): Promise<void> {
  const deadline = createDirectExportDeadline();
  try {
    // The headers can carry the project's x-token: a null-prototype init with
    // every field its own, so no inherited getter or iterator reaches them.
    const init = createNativeRequestInit(undefined, {
      method: "POST",
      headers: {
        ...group.target.headers,
        ...projectTokenHeader(group.target),
        "Content-Type": "application/json",
      },
      redirect: group.target.internal ? "error" : "follow",
      body: jsonStringify(
        toHookFreeJsonValue(buildDirectOtlpBody(group.samples, group.target, group.key)),
      ),
      signal: deadline.signal,
    });
    assertNativeRequestProcessing();
    // Indexed, not spread: spreading runs Array.prototype's iterator over a
    // tuple that holds the credential-bearing init.
    const fetchArguments = nativeFetchArguments(group.target.url, init);
    const response = await (useAmbientFetchForTests ? globalThis.fetch : hostFetch)(
      fetchArguments[0],
      fetchArguments[1],
    );
    if (!response.ok) logDirectExportFailure(`HTTP ${response.status}`);
  } catch (error) {
    logDirectExportFailure(error);
  } finally {
    deadline.clear();
  }
}

async function exportAndReleaseDirectGroup(group: DirectExportGroup): Promise<void> {
  try {
    await exportDirectGroup(group);
  } finally {
    releaseDirectTargetSamples(group.key, group.samples.length);
  }
}

function dispatchDirectMetricsBatch(): void {
  if (directQueue.length === 0) return;

  // Group by the target each sample was bound to when it was enqueued. The
  // queue is shared across concurrent project environments, so a single
  // ambient-context target resolution here would misroute other tenants'
  // samples.
  const batch = removeArrayRange(directQueue, 0, DIRECT_MAX_BATCH_SIZE);
  // Plain arrays and index loops rather than a Map or iterator protocol: a
  // group holds the target, and `target.headers` can carry the internal-proxy
  // credential, so it must not be handed to `Map.prototype.set` or to
  // `Array.prototype[Symbol.iterator]`, both replaceable by project code.
  const groups: DirectExportGroup[] = [];
  for (let index = 0; index < batch.length; index++) {
    const sample = batch[index];
    if (sample === undefined) continue;
    const binding = takeDirectTargetForSample(sample);
    if (!binding) continue;
    const { key, target } = binding;
    let group: DirectExportGroup | undefined;
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const candidate = groups[groupIndex];
      if (candidate !== undefined && candidate.key === key) {
        group = candidate;
        break;
      }
    }
    if (!group) {
      group = { key, target, samples: [] };
      appendArrayValue(groups, group);
    }
    appendArrayValue(group.samples, sample);
  }

  // Start every target request before awaiting any of them. Each request owns
  // a deadline, so one tenant endpoint cannot block another target or retain a
  // removed batch indefinitely.
  for (let index = 0; index < groups.length; index++) {
    const group = groups[index]!;
    beginDirectTargetExport(group.key, group.samples.length);
    const previous = apply(mapGet, directTargetExportTails, [group.key]) as
      | Promise<void>
      | undefined;
    const pending = (async () => {
      if (previous) {
        try {
          await previous;
        } catch { /* a failed prior export does not block this target */ }
      }
      await exportAndReleaseDirectGroup(group);
    })();
    apply(mapSet, directTargetExportTails, [group.key, pending]);
    void (async () => {
      try {
        await pending;
      } finally {
        if (apply(mapGet, directTargetExportTails, [group.key]) === pending) {
          apply(mapDelete, directTargetExportTails, [group.key]);
        }
      }
    })();
  }
}

function dispatchQueuedDirectMetrics(): void {
  if (directFlushTimer) {
    clearTimeout(directFlushTimer);
    directFlushTimer = null;
  }
  while (directQueue.length > 0) dispatchDirectMetricsBatch();
}

function snapshotDirectTargetExports(): Promise<void>[] {
  const exports: Promise<void>[] = [];
  const collect = (pending: Promise<void>): void => {
    appendArrayValue(exports, pending);
  };
  apply(mapForEach, directTargetExportTails, [collect]);
  return exports;
}

async function flushDirectMetrics(): Promise<void> {
  while (true) {
    dispatchQueuedDirectMetrics();
    const exports = snapshotDirectTargetExports();
    if (exports.length === 0) return;
    for (let index = 0; index < exports.length; index++) {
      await exports[index];
    }
  }
}

function scheduleDirectFlush(): void {
  if (directFlushTimer) return;
  directFlushTimer = runOutsideRequests(() =>
    setTimeout(() => {
      void flushDirectMetrics();
    }, DIRECT_FLUSH_DELAY_MS)
  );
  try {
    if (typeof directFlushTimer === "number") {
      Deno.unrefTimer(directFlushTimer);
    } else {
      (directFlushTimer as { unref?: () => void }).unref?.();
    }
  } catch {
    // Some runtimes do not expose unref support; exporting still works there.
  }
}

function isBoundedTenantSample(
  name: string,
  attributes: Record<string, AttributeValue>,
): boolean {
  if (!apply(regExpTest, DIRECT_METRIC_NAME, [name])) return false;
  const entries = apply(objectEntries, Object, [attributes]) as Array<[string, AttributeValue]>;
  let ownAttributes = 0;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry === undefined) continue;
    if (apply(arrayIncludes, PROJECT_LABEL_KEYS, [entry[0]])) continue;
    ownAttributes++;
    if (!apply(regExpTest, DIRECT_LABEL_KEY, [entry[0]])) return false;
    if (typeof entry[1] === "string" && entry[1].length > DIRECT_MAX_ATTRIBUTE_VALUE_LENGTH) {
      return false;
    }
  }
  return ownAttributes <= DIRECT_MAX_TENANT_ATTRIBUTES;
}

// Bounds what one tenant can add to the shared metrics backend from one
// process: a new name/label combination beyond the budget is dropped, while
// series already exported keep flowing. A series is reserved only once its
// sample is queued, so samples dropped for capacity never use up the budget.
function hasTenantSeriesCapacity(capacityScope: string, seriesKey: string): boolean {
  const series = apply(mapGet, directScopeSeries, [capacityScope]) as Set<string> | undefined;
  return series === undefined || series.size < DIRECT_MAX_SERIES_PER_SCOPE ||
    apply(setHas, series, [seriesKey]) as boolean;
}

function retainTenantSeries(capacityScope: string, seriesKey: string): void {
  let series = apply(mapGet, directScopeSeries, [capacityScope]) as Set<string> | undefined;
  if (series === undefined) {
    series = new Set<string>();
    apply(mapSet, directScopeSeries, [capacityScope, series]);
  }
  apply(setAdd, series, [seriesKey]);
}

function enqueueDirectMetric(
  kind: DirectMetricKind,
  name: string,
  value: number,
  attributes: Record<string, AttributeValue>,
): void {
  const target = resolveDirectMetricsTarget();
  if (target === null) return;
  if (target.tenantScoped && !isBoundedTenantSample(name, attributes)) {
    recordDirectSampleDrop("label-bounds");
    return;
  }
  const seriesKey = `${name}:${attributesKey(attributes)}`;
  if (target.tenantScoped && !hasTenantSeriesCapacity(target.capacityScope, seriesKey)) {
    recordDirectSampleDrop("series-quota");
    return;
  }
  if (!hasDirectSampleCapacity(target)) {
    recordDirectSampleDrop("sample-quota");
    return;
  }
  // Complete every fallible field before incrementing the target's retained
  // sample count. A failed clock/BigInt conversion must not consume quota for
  // a sample that can never enter the queue.
  const timestampUnixNano = getUnixNanoTimestamp();
  const targetKey = retainDirectTarget(target);
  if (targetKey === null) {
    recordDirectSampleDrop("target-quota");
    return;
  }
  if (target.tenantScoped) retainTenantSeries(target.capacityScope, seriesKey);
  rememberProjectToken(target);
  const sample: DirectMetricSample = {
    kind,
    name,
    value,
    attributes,
    timestampUnixNano,
  };
  apply(weakMapSet, directSampleTargets, [sample, targetKey]);
  appendArrayValue(directQueue, sample);
  if (directQueue.length >= DIRECT_MAX_BATCH_SIZE) {
    void flushDirectMetrics();
    return;
  }
  scheduleDirectFlush();
}

// A project's sample under a platform name would be dropped by the tenant proxy
// with a 200, so drop it here and say why once per name. Platform code that
// records outside any project scope keeps these names.
function isReservedProjectMetric(name: string): boolean {
  if (!apply(regExpTest, RESERVED_PLATFORM_METRIC_NAME, [name])) return false;
  if (!(resolveDirectMetricsTarget()?.tenantScoped || hasTenantMetricsScope())) return false;
  if (
    !apply(setHas, warnedReservedMetricNames, [name]) &&
    warnedReservedMetricNameCount < RESERVED_NAME_WARNING_LIMIT
  ) {
    apply(setAdd, warnedReservedMetricNames, [name]);
    warnedReservedMetricNameCount++;
    serverLogger.warn(
      "metrics: names starting with vf_ or ai_gateway_ are reserved for platform metrics; " +
        "this metric is not exported. Rename it without the prefix (vf_eval_ is allowed).",
      { metric: name },
    );
  }
  return true;
}

// An executor pod has no export target and no internal credential, so its
// samples go to the host over the run's channel. The host files them under the
// admitted run's project and applies the name, label and series limits again.
function sendViaExecutorSink(
  kind: ExecutorMetricKind,
  name: string,
  value: number,
  attributes: Record<string, AttributeValue>,
): boolean {
  const sink = getExecutorMetricsSink();
  if (sink === undefined) return false;
  const own: ExecutorMetricSample["attributes"] = apply(objectCreate, Object, [null]);
  const entries = apply(objectEntries, Object, [attributes]) as Array<[string, AttributeValue]>;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const attribute = entry[1];
    if (
      typeof attribute === "string" || typeof attribute === "number" ||
      typeof attribute === "boolean"
    ) {
      if (apply(arrayIncludes, PROJECT_LABEL_KEYS, [entry[0]])) continue;
      apply(objectDefineProperty, Object, [own, entry[0], dataPropertyDescriptor(attribute)]);
    }
  }
  sink({ kind, name, value, attributes: own });
  return true;
}

export function counter(
  name: string,
  value = 1,
  attributes?: MetricAttributes,
  options?: MetricInstrumentOptions,
): void {
  if (isReservedProjectMetric(name)) return;
  const normalizedAttributes = normalizeAttributes(attributes);
  if (resolveDirectMetricsTarget() === null) {
    if (sendViaExecutorSink("counter", name, value, normalizedAttributes)) return;
    getCounter(name, options)?.add(value, normalizedAttributes);
    return;
  }
  enqueueDirectMetric("counter", name, value, normalizedAttributes);
}

export function histogram(
  name: string,
  value: number,
  attributes?: MetricAttributes,
  options?: MetricInstrumentOptions,
): void {
  if (isReservedProjectMetric(name)) return;
  const normalizedAttributes = normalizeAttributes(attributes);
  if (resolveDirectMetricsTarget() === null) {
    if (sendViaExecutorSink("histogram", name, value, normalizedAttributes)) return;
    getHistogram(name, options)?.record(value, normalizedAttributes);
    return;
  }
  enqueueDirectMetric("histogram", name, value, normalizedAttributes);
}

export function gauge(
  name: string,
  value: number,
  attributes?: MetricAttributes,
  options?: MetricInstrumentOptions,
): void {
  if (isReservedProjectMetric(name)) return;
  const normalizedAttributes = normalizeAttributes(attributes);
  if (resolveDirectMetricsTarget() !== null) {
    enqueueDirectMetric("gauge", name, value, normalizedAttributes);
    return;
  }
  if (sendViaExecutorSink("gauge", name, value, normalizedAttributes)) return;
  const target = getGauge(name, options);
  if (!target) return;

  target.samples.set(attributesKey(normalizedAttributes), {
    value,
    attributes: normalizedAttributes,
  });
}

export const metrics = {
  counter,
  histogram,
  gauge,
  async __flushForTests(): Promise<void> {
    await flushDirectMetrics();
  },
  __setDirectExportTimeoutForTests(timeoutMs: number): void {
    directExportTimeoutMs = timeoutMs;
  },
  __getDirectTargetCountForTests(): number {
    return internedTargets.length;
  },
  __getDroppedDirectSampleCountForTests(): number {
    return droppedDirectSamples;
  },
  __getTenantSeriesScopeCountForTests(): number {
    return directScopeSeries.size;
  },
  __resetForTests(): void {
    counters.clear();
    histograms.clear();
    gauges.clear();
    directQueue.length = 0;
    directCounterTotals.clear();
    directHistogramTotals.clear();
    directScopeSeries.clear();
    directScopeProjectTokens.clear();
    warnedReservedMetricNames.clear();
    warnedReservedMetricNameCount = 0;
    apply(mapClear, directTargetExportTails, []);
    internedTargets.length = 0;
    nextInternedTargetId = 0;
    nextInternedTargetUse = 0;
    droppedDirectSamples = 0;
    directExportTimeoutMs = DIRECT_EXPORT_TIMEOUT_MS;
    if (directFlushTimer) {
      clearTimeout(directFlushTimer);
      directFlushTimer = null;
    }
  },
};
