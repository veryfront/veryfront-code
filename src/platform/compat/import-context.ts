/**
 * Dynamic imports that leave no async context behind.
 *
 * Deno evaluates a dynamically imported module in the importer's async
 * context and keeps that context afterwards. Callbacks the runtime starts on
 * its own, such as an `AbortSignal.timeout()` abort event or `node:net` socket
 * data, then run in it until another dynamic import evaluates a module.
 * Importing a new, empty module from the context captured when this file was
 * evaluated replaces it.
 *
 * Not covered: callbacks that fire between module evaluation starting and the
 * reset completing, including synchronous evaluation and pending top-level
 * `await`, `import()` calls that loaded code makes itself, and the first lazy
 * `import()` of a framework module made inside a request. The next reset
 * after a newly evaluated module clears what those leave behind.
 *
 * @module platform/compat/import-context
 */

import { AsyncResource } from "node:async_hooks";
import { isProxyWithoutHooks } from "./error-introspection.ts";

// Captured at module evaluation so loaded code cannot replace them later.
const hostContext = new AsyncResource("VeryfrontImportContext");
const AsyncResourceRunInAsyncScope = AsyncResource.prototype.runInAsyncScope;
const IntrinsicReflectApply = Reflect.apply;
const IntrinsicString = String;
const IntrinsicGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const WeakMapGet = WeakMap.prototype.get;
const WeakMapSet = WeakMap.prototype.set;

const MapGet = Map.prototype.get;
const MapSet = Map.prototype.set;
const MapClear = Map.prototype.clear;
const MapSize = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
const StringPrototypeConcat = String.prototype.concat;

const settledImports = new WeakMap<object, Promise<void>>();
// Bounded: clearing it only costs extra resets.
const MAX_SEEN_FAILURES = 1024;
const seenFailures = new Map<string, Promise<void>>();

let emptyModuleCount = 0;
let pendingReset: Promise<void> | undefined;

function importEmptyModule(): Promise<unknown> {
  emptyModuleCount++;
  // Each reset needs a module that has not been evaluated yet: importing a
  // cached one does not touch the async context.
  return import(`data:text/javascript,//${IntrinsicString(emptyModuleCount)}`);
}

async function runReset(): Promise<void> {
  // Native await never calls a Promise's mutable then or species hooks. The
  // first await lets every call made in the same job share this import.
  await undefined; // NOSONAR S4123: yielding here coalesces resets without calling mutable Promise hooks.
  pendingReset = undefined;
  try {
    await (IntrinsicReflectApply(AsyncResourceRunInAsyncScope, hostContext, [
      importEmptyModule,
      null,
    ]) as Promise<unknown>);
  } catch {
    // A failed reset leaves the context as it was; the import result stands.
  }
}

/**
 * Replace the async context a finished dynamic import left behind with the
 * host's. Calls made before the empty module is requested share one import.
 */
export function resetImportContext(): Promise<void> {
  pendingReset ??= runReset();
  return pendingReset;
}

/**
 * Run the dynamic import of `specifier`, then reset the async context it left
 * behind, whether the import resolves or rejects.
 *
 * Nothing is evaluated when the runtime answers from its module cache, so a
 * namespace seen before needs no reset, and neither does a failure of
 * `specifier` already seen with the same message. Every other outcome resets,
 * so the number of empty modules follows the modules actually evaluated.
 */
export async function withImportContextReset<T>(
  specifier: string,
  load: (specifier: string) => Promise<T>,
): Promise<T> {
  let resolved = false;
  let outcome: unknown;
  try {
    outcome = await load(specifier);
    resolved = true;
    return outcome as T;
  } catch (error) {
    outcome = error;
    throw error;
  } finally {
    await resetAfter(specifier, resolved, outcome);
  }
}

function isObject(value: unknown): value is object {
  return (typeof value === "object" || typeof value === "function") && value !== null;
}

function resetAfter(specifier: string, resolved: boolean, outcome: unknown): Promise<void> {
  if (resolved && isObject(outcome)) {
    // Each module has one namespace: seeing it again means a cache hit.
    // Concurrent imports of one module wait for the reset the first started.
    const started = IntrinsicReflectApply(WeakMapGet, settledImports, [outcome]) as
      | Promise<void>
      | undefined;
    if (started) return started;
    const reset = resetImportContext();
    IntrinsicReflectApply(WeakMapSet, settledImports, [outcome, reset]);
    return reset;
  }
  // A rejection says nothing about which module evaluated, so failures are
  // keyed by the specifier that was imported and the message it failed with.
  const failure = `${resolved ? "resolved" : "rejected"}\0${specifier}\0${failureMessage(outcome)}`;
  const started = IntrinsicReflectApply(MapGet, seenFailures, [failure]) as
    | Promise<void>
    | undefined;
  if (started) return started;
  if (IntrinsicReflectApply(MapSize, seenFailures, []) >= MAX_SEEN_FAILURES) {
    IntrinsicReflectApply(MapClear, seenFailures, []);
  }
  const reset = resetImportContext();
  IntrinsicReflectApply(MapSet, seenFailures, [failure, reset]);
  return reset;
}

/** Read a rejection's message without running code the rejected value defines. */
function failureMessage(error: unknown): string {
  if (typeof error === "symbol") return "symbol";
  if (!isObject(error)) return IntrinsicReflectApply(StringPrototypeConcat, "", [error]) as string;
  if (isProxyWithoutHooks(error)) return "";
  try {
    const message = IntrinsicGetOwnPropertyDescriptor(error, "message");
    return message !== undefined && typeof message.value === "string" ? message.value : "";
  } catch {
    return "";
  }
}

/** Number of empty modules imported so far, for tests. */
export function getImportContextResetCount(): number {
  return emptyModuleCount;
}
