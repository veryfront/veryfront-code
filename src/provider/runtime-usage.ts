/** Gateway billing mode attached by Veryfront Cloud usage envelopes. */
export type GatewayBillingMode = "direct" | "deferred";

/** Provenance of the cost values attached to runtime usage. */
export type RuntimeUsageCostSource = "gateway" | "missing" | "partial";

/** Completeness of the usage captured for a runtime response. */
export type RuntimeUsageCaptureStatus = "complete" | "partial" | "missing";

/**
 * Canonical provider-neutral usage reported by text-generation runtimes.
 *
 * Token counters are non-negative safe integers. Cost and credit counters are
 * non-negative finite numbers; the gateway may send them as decimal strings,
 * which {@link readRuntimeCost} converts. Use {@link sanitizeRuntimeUsage} or
 * {@link mergeRuntimeUsage} when values originate outside the process.
 * Normalized usage is a data-only record and may have a null prototype so an
 * absent field cannot resolve through a polluted global prototype. Use
 * `Object.hasOwn(record, field)` instead of instance methods such as
 * `record.hasOwnProperty(field)`.
 */
export interface RuntimeUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheCreationInputTokens?: number;
  /**
   * The share of {@link RuntimeUsage.cacheCreationInputTokens} written with a
   * one-hour cache lifetime. A subset of that total, never added to it. Absent
   * when the provider does not report the split.
   */
  cacheCreation1hInputTokens?: number;
  cacheReadInputTokens?: number;
  /** Compatibility alias for {@link RuntimeUsage.cacheReadInputTokens}. */
  cachedInputTokens?: number;
  reasoningTokens?: number;
  billableInputTokens?: number;
  billableOutputTokens?: number;
  /**
   * Runtime-reported internal provider cost in USD, not a customer charge.
   * Independent of gateway-reported `providerCostUsd`; neither field fills in
   * the other. Customer-facing usage uses `costCredits`.
   */
  costUsd?: number;
  /** Total internal provider cost in USD. */
  providerCostUsd?: number;
  /** Internal provider cost for input in USD. */
  providerInputCostUsd?: number;
  /** Internal provider cost for output in USD. */
  providerOutputCostUsd?: number;
  /** @deprecated Use `costCredits` for customer charges. */
  veryfrontChargeUsd?: number;
  /** @deprecated Use `costCredits` for customer charges. */
  veryfrontInputChargeUsd?: number;
  /** @deprecated Use `costCredits` for customer charges. */
  veryfrontOutputChargeUsd?: number;
  /** @deprecated Use `costCredits` for customer charges. */
  veryfrontBilledUsd?: number;
  costCredits?: number;
  costSource?: RuntimeUsageCostSource;
  billingMode?: GatewayBillingMode;
  usageCaptureStatus?: RuntimeUsageCaptureStatus;
}

const RUNTIME_USAGE_NUMERIC_FIELDS = [
  ["inputTokens", "token"],
  ["outputTokens", "token"],
  ["totalTokens", "total"],
  ["cacheCreationInputTokens", "token"],
  ["cacheCreation1hInputTokens", "token"],
  ["cacheReadInputTokens", "token"],
  ["reasoningTokens", "token"],
  ["billableInputTokens", "token"],
  ["billableOutputTokens", "token"],
  ["costUsd", "cost"],
  ["providerCostUsd", "cost"],
  ["providerInputCostUsd", "cost"],
  ["providerOutputCostUsd", "cost"],
  ["veryfrontChargeUsd", "cost"],
  ["veryfrontInputChargeUsd", "cost"],
  ["veryfrontOutputChargeUsd", "cost"],
  ["veryfrontBilledUsd", "cost"],
  ["costCredits", "cost"],
] as const satisfies readonly (
  readonly [keyof RuntimeUsage, "token" | "total" | "cost"]
)[];

const RUNTIME_USAGE_FIELDS = [
  ...RUNTIME_USAGE_NUMERIC_FIELDS.map(([field]) => field),
  "cachedInputTokens",
  "costSource",
  "billingMode",
  "usageCaptureStatus",
] as const satisfies readonly (keyof RuntimeUsage)[];

/**
 * Optional usage fields shared by every "cache + billing" usage projection
 * across the agent runtime, AG-UI, and streaming lifecycle layers.
 *
 * Excludes the token totals (`inputTokens`/`outputTokens`/`totalTokens`):
 * each call site sources those from a different mandatory field (some alias
 * them as `promptTokens`/`completionTokens`) and assigns them
 * unconditionally, never through this list.
 */
export const RUNTIME_USAGE_OPTIONAL_TAIL_FIELDS = [
  "cachedInputTokens",
  "cacheCreationInputTokens",
  "cacheCreation1hInputTokens",
  "cacheReadInputTokens",
  "reasoningTokens",
  "billableInputTokens",
  "billableOutputTokens",
  "costUsd",
  "providerInputCostUsd",
  "providerOutputCostUsd",
  "providerCostUsd",
  "veryfrontInputChargeUsd",
  "veryfrontOutputChargeUsd",
  "veryfrontChargeUsd",
  "veryfrontBilledUsd",
  "costCredits",
  "costSource",
  "billingMode",
  "usageCaptureStatus",
] as const satisfies readonly (keyof RuntimeUsage)[];

/**
 * Copies each named field from `source` into a new object, omitting any
 * field whose value is `undefined` rather than assigning it explicitly.
 *
 * Shared by usage projections that otherwise repeat the same
 * `...(x.field !== undefined ? { field: x.field } : {})` chain per field.
 */
export function pickDefinedUsageFields<T extends object, K extends keyof T>(
  source: T,
  fields: readonly K[],
): Pick<T, K> {
  const result = {} as Pick<T, K>;
  for (const field of fields) {
    const value = source[field];
    if (value !== undefined) {
      result[field] = value;
    }
  }
  return result;
}

/** Read a non-negative safe-integer token counter. */
export function readRuntimeTokenCount(value: unknown): number | undefined {
  return typeof value === "number" &&
      Number.isFinite(value) &&
      Number.isSafeInteger(value) &&
      value >= 0
    ? value
    : undefined;
}

/**
 * Read the one-hour cache-write share of a cache-write total.
 *
 * Both values must be non-negative safe integers. The share is absent without
 * a valid total and never exceeds it.
 */
export function readCacheWrite1hShare(total: unknown, share: unknown): number | undefined {
  const validTotal = readRuntimeTokenCount(total);
  const validShare = readRuntimeTokenCount(share);
  return validTotal === undefined || validShare === undefined
    ? undefined
    : Math.min(validShare, validTotal);
}

/**
 * Add two optional token counters without returning an unsafe integer.
 *
 * An absent pair remains absent; an overflowing pair is rejected.
 */
export function sumRuntimeTokenCounts(
  first: number | undefined,
  second: number | undefined,
): number | undefined {
  if (first === undefined && second === undefined) {
    return undefined;
  }
  return readRuntimeTokenCount((first ?? 0) + (second ?? 0));
}

/** Decimal amount as the Veryfront API sends money: digits and an optional fraction. */
const DECIMAL_AMOUNT_PATTERN = /^-?\d+(?:\.\d+)?$/;

/** Read a finite cost or credit amount sent as a number or a decimal string. */
export function readRuntimeAmount(value: unknown): number | undefined {
  const amount = typeof value === "string" && DECIMAL_AMOUNT_PATTERN.test(value)
    ? Number(value)
    : value;
  return typeof amount === "number" && Number.isFinite(amount) ? amount : undefined;
}

/** Read a non-negative finite cost or credit value. */
export function readRuntimeCost(value: unknown): number | undefined {
  const amount = readRuntimeAmount(value);
  return amount !== undefined && amount >= 0 ? amount : undefined;
}

const GATEWAY_USAGE_COST_FIELDS = [
  ["costCredits", "cost_credits"],
] as const satisfies readonly (readonly [keyof RuntimeUsage, string])[];

/**
 * Read the credit amount of a gateway `veryfront` usage envelope.
 *
 * Credits are the unit of account; the envelope's USD keys are provider-cost
 * facts the runtime does not surface. The result is a null-prototype data
 * record so a polluted `Object.prototype` can neither intercept the writes nor
 * surface absent fields.
 */
export function readGatewayUsageCosts(
  envelope: Record<string, unknown> | undefined,
): RuntimeUsage {
  const costs = Object.create(null) as RuntimeUsage;
  if (!envelope) return costs;
  for (const [field, key] of GATEWAY_USAGE_COST_FIELDS) {
    const amount = readRuntimeCost(Object.hasOwn(envelope, key) ? envelope[key] : undefined);
    if (amount !== undefined) defineRuntimeUsageDataProperty(costs, field, amount);
  }
  return costs;
}

/** Read a trusted gateway billing mode from provider metadata. */
export function readGatewayBillingMode(value: unknown): GatewayBillingMode | undefined {
  return value === "direct" || value === "deferred" ? value : undefined;
}

function readRuntimeUsageCostSource(value: unknown): RuntimeUsageCostSource | undefined {
  return value === "gateway" || value === "missing" || value === "partial" ? value : undefined;
}

function readRuntimeUsageCaptureStatus(
  value: unknown,
): RuntimeUsageCaptureStatus | undefined {
  return value === "complete" || value === "partial" || value === "missing" ? value : undefined;
}

function latestValidValue<T>(
  next: unknown,
  current: unknown,
  read: (value: unknown) => T | undefined,
): T | undefined {
  return read(next) ?? read(current);
}

function defineRuntimeUsageDataProperty(
  usage: RuntimeUsage,
  field: keyof RuntimeUsage,
  value: RuntimeUsage[keyof RuntimeUsage],
): void {
  Object.defineProperty(usage, field, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

/**
 * Snapshot usage fields without consulting prototypes or invoking accessors.
 *
 * Runtime usage crosses provider and gateway trust boundaries. Even though the
 * public merge signature is typed, callers can still supply values originating
 * from decoded JavaScript objects at runtime. If reflection itself fails (for
 * example, for a revoked or malformed proxy), the whole operand is treated as
 * empty instead of retaining a partial snapshot.
 */
function snapshotRuntimeUsageDataProperties(
  usage: RuntimeUsage,
): RuntimeUsage {
  const snapshot = Object.create(null) as RuntimeUsage;
  try {
    if (
      typeof usage !== "object" ||
      usage === null ||
      Array.isArray(usage)
    ) {
      return snapshot;
    }

    for (const field of RUNTIME_USAGE_FIELDS) {
      const descriptor = Object.getOwnPropertyDescriptor(usage, field);
      if (descriptor && Object.hasOwn(descriptor, "value")) {
        defineRuntimeUsageDataProperty(snapshot, field, descriptor.value);
      }
    }
    return snapshot;
  } catch {
    return Object.create(null) as RuntimeUsage;
  }
}

/**
 * Merge two usage snapshots using the latest valid value for each counter.
 *
 * A deferred billing mode remains deferred across internal gateway turns.
 * When input/output counters are present, `totalTokens` is the greater of the
 * valid reported total and their overflow-safe sum. This preserves
 * provider-reported reasoning tokens without allowing an undercount.
 *
 * Only own data properties participate. Inherited properties and accessors are
 * ignored without invoking their getters. The returned canonical record has a
 * null prototype so reads of absent fields cannot fall through to a polluted
 * global object prototype; its enumerable JSON shape remains unchanged.
 */
export function mergeRuntimeUsage(
  current: RuntimeUsage | undefined,
  next: RuntimeUsage | undefined,
): RuntimeUsage | undefined {
  if (!current && !next) return undefined;

  const previous = snapshotRuntimeUsageDataProperties(current ?? {});
  const incoming = snapshotRuntimeUsageDataProperties(next ?? {});
  const normalizedNumbers = Object.create(null) as RuntimeUsage;

  for (const [field, kind] of RUNTIME_USAGE_NUMERIC_FIELDS) {
    if (
      kind === "total" ||
      field === "cacheReadInputTokens" ||
      field === "cacheCreation1hInputTokens"
    ) continue;
    const read = kind === "token" ? readRuntimeTokenCount : readRuntimeCost;
    const value = latestValidValue(
      incoming[field],
      previous[field],
      read,
    );
    if (value !== undefined) {
      normalizedNumbers[field] = value;
    }
  }

  // The one-hour share is valid only beside a valid total in its own snapshot,
  // and never exceeds the merged cache-write total.
  const cacheCreation1hInputTokens = readCacheWrite1hShare(
    normalizedNumbers.cacheCreationInputTokens,
    readCacheWrite1hShare(incoming.cacheCreationInputTokens, incoming.cacheCreation1hInputTokens) ??
      readCacheWrite1hShare(previous.cacheCreationInputTokens, previous.cacheCreation1hInputTokens),
  );
  if (cacheCreation1hInputTokens !== undefined) {
    normalizedNumbers.cacheCreation1hInputTokens = cacheCreation1hInputTokens;
  }

  const cacheReadInputTokens = readRuntimeTokenCount(incoming.cacheReadInputTokens) ??
    readRuntimeTokenCount(incoming.cachedInputTokens) ??
    readRuntimeTokenCount(previous.cacheReadInputTokens) ??
    readRuntimeTokenCount(previous.cachedInputTokens);
  if (cacheReadInputTokens !== undefined) {
    normalizedNumbers.cacheReadInputTokens = cacheReadInputTokens;
  }

  const reportedTotal = latestValidValue(
    incoming.totalTokens,
    previous.totalTokens,
    readRuntimeTokenCount,
  );
  const hasInputOrOutput = normalizedNumbers.inputTokens !== undefined ||
    normalizedNumbers.outputTokens !== undefined;
  const recomputedTotal = sumRuntimeTokenCounts(
    normalizedNumbers.inputTokens,
    normalizedNumbers.outputTokens,
  );
  const totalTokens = hasInputOrOutput && recomputedTotal === undefined
    ? undefined
    : reportedTotal !== undefined && recomputedTotal !== undefined
    ? Math.max(reportedTotal, recomputedTotal)
    : reportedTotal ?? recomputedTotal;
  if (totalTokens !== undefined) {
    normalizedNumbers.totalTokens = totalTokens;
  }

  // Preserve the established serialized field order of the legacy provider
  // facade while keeping validation driven by one numeric-field vocabulary.
  const merged = Object.create(null) as RuntimeUsage;
  for (const [field] of RUNTIME_USAGE_NUMERIC_FIELDS) {
    const value = normalizedNumbers[field];
    if (value !== undefined) {
      defineRuntimeUsageDataProperty(merged, field, value);
      if (field === "cacheReadInputTokens") {
        defineRuntimeUsageDataProperty(merged, "cachedInputTokens", value);
      }
    }
  }

  const costSource = latestValidValue(
    incoming.costSource,
    previous.costSource,
    readRuntimeUsageCostSource,
  );
  if (costSource !== undefined) {
    defineRuntimeUsageDataProperty(merged, "costSource", costSource);
  }

  const incomingBillingMode = incoming.billingMode;
  const previousBillingMode = previous.billingMode;
  const billingMode = incomingBillingMode === "deferred" ||
      previousBillingMode === "deferred"
    ? "deferred"
    : readGatewayBillingMode(incomingBillingMode) ??
      readGatewayBillingMode(previousBillingMode);
  if (billingMode !== undefined) {
    defineRuntimeUsageDataProperty(merged, "billingMode", billingMode);
  }

  const usageCaptureStatus = latestValidValue(
    incoming.usageCaptureStatus,
    previous.usageCaptureStatus,
    readRuntimeUsageCaptureStatus,
  );
  if (usageCaptureStatus !== undefined) {
    defineRuntimeUsageDataProperty(merged, "usageCaptureStatus", usageCaptureStatus);
  }

  return merged;
}

/**
 * Validate and normalize one externally sourced usage snapshot.
 *
 * Returns `undefined` when the input is absent or contains no valid own data
 * fields. Inherited properties and accessors are ignored without invoking
 * their getters.
 */
export function sanitizeRuntimeUsage(
  usage: unknown,
): RuntimeUsage | undefined {
  try {
    if (
      typeof usage !== "object" ||
      usage === null ||
      Array.isArray(usage)
    ) {
      return undefined;
    }

    const sanitized = mergeRuntimeUsage(
      undefined,
      usage as RuntimeUsage,
    );
    return sanitized && Object.keys(sanitized).length > 0 ? sanitized : undefined;
  } catch {
    return undefined;
  }
}
