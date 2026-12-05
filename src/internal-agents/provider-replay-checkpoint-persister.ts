import {
  readRecoveryAppendAcknowledgement,
  type RecoveryAppendAcknowledgement,
} from "./recovery-append-acknowledgement.ts";
import { instrumentConversationRunFetch } from "#veryfront/agent/conversation/durable.ts";
import {
  assertNativeRequestProcessing,
  createNativeRequestInit,
} from "#veryfront/platform/compat/http/native-request-init.ts";
import { MAX_ROOT_RUN_EVENT_WRITER_TOKEN_BYTES } from "#veryfront/agent/conversation/run-event-limits.ts";
import {
  MAX_PROVIDER_REPLAY_RAW_METADATA_DEPTH,
  MAX_PROVIDER_REPLAY_RAW_METADATA_NODES,
} from "#veryfront/agent/runtime/provider-replay-limits.ts";
import {
  createProviderReplayCheckpointEvent,
  type ProviderReplayCheckpoint,
} from "#veryfront/agent/runtime/provider-replay.ts";
import { DURABLE_RUN_EVENT_PERSISTENCE_FAILED } from "#veryfront/errors";
import {
  createVeryfrontApiRequestUrlResolver,
  type VeryfrontApiRequestUrlResolver,
} from "#veryfront/platform/adapters/veryfront-api-url.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";

const DEFAULT_PROVIDER_REPLAY_APPEND_TIMEOUT_MS = 15_000;
const MAX_PROBLEM_BODY_CHARS = 4096;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROBLEM_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

type Fetch = typeof globalThis.fetch;

// Capture credential-touching intrinsics before project code can mutate the
// shared realm. The opaque writer token must never be passed to ambient
// prototype methods after project discovery.
const NativeTextEncoder = TextEncoder;
const apply = Reflect.apply;
const jsonStringify = JSON.stringify;
const jsonParse = JSON.parse;
const regExpTest = RegExp.prototype.test;
const stringTrim = String.prototype.trim;
const textEncoderEncode = NativeTextEncoder.prototype.encode;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayByteLengthGetterCandidate = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  "byteLength",
)?.get;
const textEncoder = new NativeTextEncoder();

if (typeof typedArrayByteLengthGetterCandidate !== "function") {
  throw new TypeError("Required Uint8Array byteLength intrinsic is unavailable");
}
const typedArrayByteLengthGetter = typedArrayByteLengthGetterCandidate;

// Capturing JSON.stringify is not enough on its own: it performs a dynamic
// `toJSON` lookup on every object and array it visits and reads properties
// through their getters. The append body must therefore be rebuilt out of
// null-prototype containers before it is serialized, so project code loaded
// during discovery cannot install Object.prototype.toJSON, observe the private
// checkpoint, and substitute the bytes appended under the run event token.
const objectCreate = Object.create;
const setPrototypeOf = Object.setPrototypeOf;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwnProperty = Object.prototype.hasOwnProperty;
const reflectOwnKeys = Reflect.ownKeys;
const isArray = Array.isArray;

/**
 * Descriptor objects returned by `Object.getOwnPropertyDescriptor` are ordinary
 * objects that inherit from `Object.prototype`, so a plain `descriptor.get`
 * read on a data descriptor resolves through that shared prototype and would
 * invoke a tenant-installed accessor with the descriptor as `this`. Every
 * descriptor field is therefore probed as an own property first.
 */
function hasOwn(object: PropertyDescriptor, key: PropertyKey): boolean {
  return apply(objectHasOwnProperty, object, [key]) as boolean;
}

/** Marks values JSON.stringify drops, so detaching reproduces its output. */
const OMITTED = Symbol("omitted-json-value");

function createDetachedObject(): Record<string, unknown> {
  return apply(objectCreate, Object, [null]) as Record<string, unknown>;
}

function createDetachedArray(): unknown[] {
  // Detach before writing: a poisoned Array.prototype index accessor would
  // otherwise observe or rewrite entries as they are assigned.
  return apply(setPrototypeOf, Object, [[], null]) as unknown[];
}

/** A JSON container the copier reads own data properties from. */
type DetachableContainer = Record<string, unknown> | readonly unknown[];

/** Read an own enumerable data property; accessors are never invoked. */
function readDetachableProperty(target: DetachableContainer, key: string): unknown {
  const descriptor = apply(getOwnPropertyDescriptor, Object, [target, key]) as
    | PropertyDescriptor
    | undefined;
  if (descriptor === undefined) return OMITTED;
  // A data descriptor owns `value`; an accessor descriptor owns `get`/`set`
  // instead. Testing for the own `value` field keeps accessors out without ever
  // reading a field the descriptor lacks through `Object.prototype`.
  if (!hasOwn(descriptor, "value")) return OMITTED;
  if (!hasOwn(descriptor, "enumerable") || descriptor.enumerable !== true) return OMITTED;
  return descriptor.value;
}

function detachJsonArray(value: unknown[], depth: number, budget: { nodes: number }): unknown[] {
  const detached = createDetachedArray();
  // `length` is a non-enumerable own data property on every array exotic
  // object, so it is read directly rather than through the enumerable check.
  const lengthDescriptor = apply(getOwnPropertyDescriptor, Object, [value, "length"]) as
    | PropertyDescriptor
    | undefined;
  const length = lengthDescriptor !== undefined && hasOwn(lengthDescriptor, "value") &&
      typeof lengthDescriptor.value === "number"
    ? lengthDescriptor.value
    : 0;
  for (let index = 0; index < length; index += 1) {
    const entry = detachJsonValue(readDetachableProperty(value, `${index}`), depth + 1, budget);
    // JSON.stringify writes null for array entries it cannot represent.
    detached[index] = entry === OMITTED ? null : entry;
  }
  return detached;
}

function detachJsonRecord(
  record: Record<string, unknown>,
  depth: number,
  budget: { nodes: number },
): Record<string, unknown> {
  const detached = createDetachedObject();
  // `Reflect.ownKeys` hands back an ordinary array, so `for...of` would resolve
  // `Symbol.iterator` through the shared `Array.prototype` and hand a tenant
  // hook the private field names — along with the chance to drop, reorder, or
  // never finish yielding them. Indexed reads of own data properties keep the
  // key list out of reach of every shared prototype.
  const keys = apply(reflectOwnKeys, Reflect, [record]) as (string | symbol)[];
  const keysLengthDescriptor = apply(getOwnPropertyDescriptor, Object, [keys, "length"]) as
    | PropertyDescriptor
    | undefined;
  const keyCount = keysLengthDescriptor !== undefined && hasOwn(keysLengthDescriptor, "value") &&
      typeof keysLengthDescriptor.value === "number"
    ? keysLengthDescriptor.value
    : 0;
  for (let keyIndex = 0; keyIndex < keyCount; keyIndex += 1) {
    const key = readDetachableProperty(keys, `${keyIndex}`);
    // JSON.stringify only serializes string keys.
    if (typeof key !== "string") continue;
    const property = readDetachableProperty(record, key);
    if (property === OMITTED) continue;
    const detachedProperty = detachJsonValue(property, depth + 1, budget);
    if (detachedProperty === OMITTED) continue;
    detached[key] = detachedProperty;
  }
  return detached;
}

/** Copy a validated JSON value into containers no tenant prototype can reach. */
function detachJsonValue(value: unknown, depth: number, budget: { nodes: number }): unknown {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (
    value === undefined || typeof value === "function" || typeof value === "symbol"
  ) {
    return OMITTED;
  }
  if (typeof value !== "object") {
    // bigint, and any other primitive JSON.stringify refuses to represent.
    throw persistenceFailure("Provider replay checkpoint carries a non-serializable value");
  }
  // Root sits at depth 0 and the maximum depth is inclusive, matching the
  // `depth > maxDepth` rule the snapshot validator behind
  // `parseProviderReplayCheckpointEvent` applies. Keeping the two in step means
  // the persister never rejects a checkpoint that read-back would accept.
  if (depth > MAX_PROVIDER_REPLAY_RAW_METADATA_DEPTH) {
    throw persistenceFailure("Provider replay checkpoint exceeds the serializable depth bound");
  }
  if (budget.nodes <= 0) {
    throw persistenceFailure("Provider replay checkpoint exceeds the serializable node bound");
  }
  budget.nodes -= 1;

  if (isArray(value)) {
    return detachJsonArray(value, depth, budget);
  }

  return detachJsonRecord(value as Record<string, unknown>, depth, budget);
}

/** Serialize the privileged append body without touching a shared prototype. */
function serializeCheckpointAppendBody(checkpoint: ProviderReplayCheckpoint): string {
  const budget = { nodes: MAX_PROVIDER_REPLAY_RAW_METADATA_NODES };
  const event = detachJsonValue(createProviderReplayCheckpointEvent(checkpoint), 0, budget);
  if (event === OMITTED || event === null) {
    throw persistenceFailure("Provider replay checkpoint is not serializable");
  }
  const events = createDetachedArray();
  events[0] = event;
  const body = createDetachedObject();
  body.events = events;
  return apply(jsonStringify, JSON, [body]) as string;
}

function serializeCheckpointAppendBodyOpaque(checkpoint: ProviderReplayCheckpoint): string {
  try {
    return serializeCheckpointAppendBody(checkpoint);
  } catch (error) {
    if (isPersistenceFailure(error)) throw error;
    throw persistenceFailure("Provider replay checkpoint is not serializable");
  }
}

function snapshotFetch(fetchImpl: Fetch): Fetch {
  return (input, init) => apply(fetchImpl, undefined, [input, init]) as Promise<Response>;
}

function isValidRunEventAppendToken(token: string | null | undefined): token is string {
  if (
    typeof token !== "string" || token.length === 0 ||
    apply(stringTrim, token, []) !== token
  ) {
    return false;
  }
  const encoded = apply(textEncoderEncode, textEncoder, [token]) as Uint8Array;
  return (apply(typedArrayByteLengthGetter, encoded, []) as number) <=
    MAX_ROOT_RUN_EVENT_WRITER_TOKEN_BYTES;
}

function getAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("This operation was aborted", "AbortError");
}

function persistenceFailure(detail: string) {
  return DURABLE_RUN_EVENT_PERSISTENCE_FAILED.create({ detail });
}

/**
 * Read the registered problem slug of an API rejection. The detail can carry
 * request data, so only a slug-shaped identifier crosses the boundary.
 */
async function readProblemSlug(response: Response): Promise<string | undefined> {
  try {
    const text = await response.text();
    if (text.length > MAX_PROBLEM_BODY_CHARS) return undefined;
    const parsed: unknown = apply(jsonParse, JSON, [text]);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const slug = (parsed as { slug?: unknown }).slug;
    return typeof slug === "string" && apply(regExpTest, PROBLEM_SLUG_PATTERN, [slug])
      ? slug
      : undefined;
  } catch {
    return undefined;
  }
}

/** True for the typed failures this module raises itself, which carry no payload. */
function isPersistenceFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && "slug" in error &&
    error.slug === DURABLE_RUN_EVENT_PERSISTENCE_FAILED.slug;
}

/** Trusted host callback that durably appends checkpoints before continuation. */
export type ProviderReplayCheckpointPersister = (
  checkpoint: ProviderReplayCheckpoint,
  abortSignal?: AbortSignal,
) => Promise<void>;

/** Create an exact-run checkpoint writer backed by the API's durable append route. */
export function createRunScopedProviderReplayCheckpointPersister(input: {
  apiUrl: string;
  runId: string;
  runEventAppendToken: string | null | undefined;
  timeoutMs?: number;
  /** Private managed host only; requires the actual canonical UUID and durable external cursor. */
  onAcknowledged?: (
    checkpoint: ProviderReplayCheckpoint,
    acknowledgement: RecoveryAppendAcknowledgement,
  ) => Promise<void>;
  /** Explicit host-owned transport for tests; it joins the active trace like the default. */
  fetch?: Fetch;
}): ProviderReplayCheckpointPersister | undefined {
  if (!isValidRunEventAppendToken(input.runEventAppendToken)) return undefined;

  const onAcknowledged = input.onAcknowledged;
  const canonicalRunId = input.runId;
  const token = input.runEventAppendToken;
  const timeoutMs = input.timeoutMs ?? DEFAULT_PROVIDER_REPLAY_APPEND_TIMEOUT_MS;
  // Checkpoint appends are the only durable writes the shared runtime makes
  // over HTTP during a streamed run, so they must carry the execution trace to
  // veryfront-api. The wrapper is a no-op until a tracer provider is installed.
  const fetchImpl = instrumentConversationRunFetch(
    input.fetch
      ? snapshotFetch(input.fetch)
      : createVeryfrontApiOriginBoundOutboundFetch(input.apiUrl),
  );
  const resolveApiUrl: VeryfrontApiRequestUrlResolver = createVeryfrontApiRequestUrlResolver(
    input.apiUrl,
  );
  const url = resolveApiUrl(`/runs/${encodeURIComponent(input.runId)}/events`);
  // The API's append route accepts only the canonical run UUID. A public
  // `run_<hex>` id would be rejected with a 400 after the model turn, so refuse
  // it here with a cause that names the wrong identity.
  const hasCanonicalRunId = apply(regExpTest, UUID_PATTERN, [canonicalRunId]) as boolean;

  return async (checkpoint, abortSignal) => {
    if (abortSignal?.aborted) throw getAbortReason(abortSignal);
    if (!hasCanonicalRunId) {
      throw persistenceFailure("Provider replay checkpoint append requires the canonical run UUID");
    }

    // Copying the checkpoint can still run exotic member code — a Proxy trap
    // reached through `Reflect.ownKeys` or `getOwnPropertyDescriptor` — which
    // may throw a tenant-controlled value. Only this module's own typed
    // failures may cross the boundary; everything else becomes opaque, exactly
    // as it did when the body was serialized inside the request's try block.
    const body = serializeCheckpointAppendBodyOpaque(checkpoint);
    const controller = new AbortController();
    const timeoutError = persistenceFailure("Provider replay checkpoint persistence timed out");
    const timeout = setTimeout(() => controller.abort(timeoutError), timeoutMs);
    const onAbort = () => controller.abort(getAbortReason(abortSignal!));
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    try {
      // A null-prototype init and header record, checked in the same turn as
      // the send: no inherited getter or patched array intrinsic sees the token.
      const init = createNativeRequestInit(undefined, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          "Cache-Control": "no-store",
          "Content-Type": "application/json; charset=utf-8",
        },
        body,
        cache: "no-store",
        signal: controller.signal,
      });
      assertNativeRequestProcessing();
      const response = await fetchImpl(url, init);
      if (!response.ok) {
        const slug = await readProblemSlug(response);
        throw persistenceFailure(
          `Provider replay checkpoint append failed with status ${response.status}` +
            (slug ? ` (${slug})` : ""),
        );
      }
      if (onAcknowledged) {
        const acknowledgement = await readRecoveryAppendAcknowledgement(response, canonicalRunId);
        if (abortSignal?.aborted) throw getAbortReason(abortSignal);
        await onAcknowledged(checkpoint, acknowledgement);
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      if (abortSignal?.aborted) throw getAbortReason(abortSignal);
    } catch (error) {
      if (abortSignal?.aborted) throw getAbortReason(abortSignal);
      if (controller.signal.aborted) throw controller.signal.reason ?? timeoutError;
      if (isPersistenceFailure(error)) throw error;
      throw persistenceFailure("Provider replay checkpoint append failed");
    } finally {
      clearTimeout(timeout);
      abortSignal?.removeEventListener("abort", onAbort);
    }
  };
}
