import {
  IMPORT_RESOLUTION_ERROR,
  INVALID_ARGUMENT,
  MODULE_NOT_FOUND,
  TIMEOUT_ERROR,
} from "#veryfront/errors";
import type {
  RuntimeModuleLoader,
  RuntimeModuleReference,
} from "#veryfront/platform/adapters/base.ts";
import {
  canIdentifyProxyWithoutHooks,
  isErrorAcrossRealms,
  isProxyWithoutHooks,
} from "#veryfront/platform/compat/error-introspection.ts";
import { isAbsolute, resolve } from "#veryfront/compat/path";
import {
  assertBoundedPathString,
  assertCanonicalProjectRelativePath,
  toCanonicalProjectRelativePath,
} from "#veryfront/utils/project-relative-path.ts";
import { isWellFormedString } from "#veryfront/utils/is-well-formed-string.ts";
import { normalizeTimerDurationMs } from "#veryfront/utils/timer.ts";
import { primordialPromiseThen } from "#veryfront/platform/compat/primordials/promise.ts";
import type { WorkerGenerationIdentity } from "#veryfront/security/sandbox/worker-generation.ts";
import {
  type RenderGenerationBinding,
  resolveRenderGenerationIdentity,
} from "#veryfront/rendering/render-generation-binding.ts";
import { withImportContextReset } from "#veryfront/platform/compat/import-context.ts";

type PreparedImport = () => Promise<Record<string, unknown>>;
type DataRecord = Record<PropertyKey, unknown>;

export interface PreparedRenderModuleLoaderOptions {
  readonly binding: RenderGenerationBinding;
  /** Replica-local root of the matching immutable source filesystem view. */
  readonly projectDir: string;
  /** Compiler-generated imports indexed by canonical project-relative source paths. */
  readonly sources: Readonly<Record<string, PreparedImport>>;
  /** Compiler-generated imports indexed by exact package specifiers. */
  readonly packages: Readonly<Record<string, PreparedImport>>;
  /** Combined source/package entry budget. The caller must bound source and artifact bytes. */
  readonly maxEntries: number;
}

/** One executor-owned import capability, never rebound to a different generation. */
export interface PreparedRenderModuleLoader extends RuntimeModuleLoader {
  readonly identity: Readonly<WorkerGenerationIdentity>;
  /**
   * Refuse every further prepared import, then settle once no import this
   * capability started is still running.
   *
   * Awaiting this is necessary before an owner releases the generation's
   * artifacts, and it is not sufficient. A prepared callback that is still
   * running reads those artifacts, and stopping request admission never reaches
   * it, so the owner must wait here too. An already loaded module can also read
   * them through a native static or dynamic import that this capability never
   * sees. Confirm that renders and loaded modules have stopped as well, for
   * example by executor process exit.
   *
   * A prepared import nested inside a running one is refused too, so a forced
   * stop admits no more of the prepared graph. Native imports are outside that
   * refusal for the same reason. A revoked import is refused exactly like an
   * unprepared one, so project code learns nothing about the generation's
   * lifecycle.
   *
   * There is no timeout. A prepared callback that never settles leaves this
   * pending forever, so the executor must bound its own wait and reject its
   * stop() or terminate its process when that bound expires. Repeated calls
   * settle together and never reject; revocation cannot be undone.
   */
  revoke(): Promise<void>;
}

const apply = Reflect.apply;
const freeze = Object.freeze;
const create = Object.create;
const defineProperty = Object.defineProperty;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ownKeys = Reflect.ownKeys;
const hasOwn = Object.hasOwn;
const isSafeInteger = Number.isSafeInteger;
const IntrinsicPromise = Promise;
// The shutdown bound is read at module load, so project code that replaces the
// global timers cannot keep a stalled import from being reported.
const setTimer: typeof setTimeout = globalThis.setTimeout.bind(globalThis);
const clearTimer: typeof clearTimeout = globalThis.clearTimeout.bind(globalThis);

function invalidInput() {
  return INVALID_ARGUMENT.create({ detail: "Prepared render imports require valid bounded data" });
}

function stalledImports() {
  return TIMEOUT_ERROR.create({
    detail: "Prepared render imports did not stop within the revocation bound",
  });
}

function requireRecord(value: unknown): DataRecord {
  if (
    !canIdentifyProxyWithoutHooks || value === null || typeof value !== "object" ||
    isProxyWithoutHooks(value)
  ) throw invalidInput();
  return value as DataRecord;
}

function dataProperty(value: DataRecord, key: string): unknown {
  const descriptor = getOwnPropertyDescriptor(value, key);
  if (!descriptor || !hasOwn(descriptor, "value")) throw invalidInput();
  return descriptor.value;
}

function specifier(value: unknown): string {
  try {
    const text = assertBoundedPathString(value);
    if (!isWellFormedString(text)) throw invalidInput();
    return text;
  } catch {
    throw invalidInput();
  }
}

/**
 * Capture a prepared source/package import table before serving one generation.
 * All inputs are captured before hashing yields; creation never imports a module.
 * Unknown references fail without filesystem, cache, package, or network fallback.
 * Native imports own module caching; this capability adds no request queue or cache.
 *
 * The trusted bootstrap must verify the compiler-generated table against the
 * binding's artifact identity and retain its matching immutable filesystem view.
 * This function captures callbacks, not source bytes, and does not establish
 * authority, verify artifact contents, or sandbox their execution. Install it once
 * in a dedicated execution realm; stop that executor before releasing artifacts.
 */
let preparedLoaderCount = 0;

export async function createPreparedRenderModuleLoader(
  options: PreparedRenderModuleLoaderOptions,
): Promise<PreparedRenderModuleLoader> {
  const input = requireRecord(options);
  const binding = dataProperty(input, "binding") as RenderGenerationBinding;
  const root = specifier(dataProperty(input, "projectDir"));
  if (!isAbsolute(root)) throw invalidInput();
  const projectDir = resolve(root);
  const maxEntries = dataProperty(input, "maxEntries");
  if (typeof maxEntries !== "number" || !isSafeInteger(maxEntries) || maxEntries < 1) {
    throw invalidInput();
  }
  const entryLimit = maxEntries;
  let entryCount = 0;
  function capture(value: unknown, source: boolean): Readonly<Record<string, PreparedImport>> {
    const table = requireRecord(value);
    const keys = ownKeys(table);
    entryCount += keys.length;
    if (entryCount > entryLimit) throw invalidInput();
    const captured = create(null) as Record<string, PreparedImport>;
    for (let index = 0; index < keys.length; index++) {
      const key = specifier(keys[index]);
      if (source) {
        try {
          assertCanonicalProjectRelativePath(key);
        } catch {
          throw invalidInput();
        }
      }
      const load = dataProperty(table, key);
      if (typeof load !== "function" || isProxyWithoutHooks(load)) throw invalidInput();
      const descriptor = create(null) as PropertyDescriptor;
      descriptor.value = load;
      descriptor.enumerable = true;
      defineProperty(captured, key, descriptor);
    }
    return freeze(captured);
  }
  const sources = capture(dataProperty(input, "sources"), true);
  const packages = capture(dataProperty(input, "packages"), false);
  const identity = await resolveRenderGenerationIdentity(binding);
  // Keys name modules within this table only, so failures are tracked per loader.
  const resetScope = `prepared:${++preparedLoaderCount}:`;
  let revoked = false;
  let running = 0;
  let quiesced: Promise<void> | undefined;
  let settle: (() => void) | undefined;
  return freeze({
    identity,
    revoke(): Promise<void> {
      revoked = true;
      if (!quiesced) {
        quiesced = new IntrinsicPromise<void>((resolve) => {
          settle = resolve;
        });
        // A prepared import reserves itself synchronously after its refusal
        // check, so none can start between the assignment above and this read.
        if (running === 0) settle?.();
      }
      return quiesced;
    },
    async importModule(reference: RuntimeModuleReference): Promise<Record<string, unknown>> {
      if (revoked) {
        throw MODULE_NOT_FOUND.create({ detail: "Module was not prepared for this generation" });
      }
      const value = requireRecord(reference);
      const kind = dataProperty(value, "kind");
      let key: string;
      let table: Readonly<Record<string, PreparedImport>>;
      if (kind === "source") {
        try {
          key = toCanonicalProjectRelativePath(projectDir, specifier(dataProperty(value, "path")));
        } catch {
          throw invalidInput();
        }
        table = sources;
      } else if (kind === "package") {
        key = specifier(dataProperty(value, "specifier"));
        table = packages;
      } else throw invalidInput();
      const load = table[key];
      if (!load) {
        throw MODULE_NOT_FOUND.create({ detail: "Module was not prepared for this generation" });
      }
      // Hold the generation open for exactly as long as the callback can read
      // its artifacts, whether it resolves or throws.
      running++;
      let module: unknown;
      try {
        module = await withImportContextReset(
          `${resetScope}${kind}:${key}`,
          () => apply(load, undefined, []) as Promise<unknown>,
        );
      } finally {
        running--;
        if (revoked && running === 0) settle?.();
      }
      if (module === null || typeof module !== "object") {
        throw IMPORT_RESOLUTION_ERROR.create({
          detail: "Prepared import did not return a module namespace",
        });
      }
      return module as Record<string, unknown>;
    },
  });
}

type RevocationWaiter = (failure?: Error) => void;

const pendingRevocations = new WeakMap<Promise<void>, Set<RevocationWaiter>>();
const getWaiters = pendingRevocations.get.bind(pendingRevocations);
const setWaiters = pendingRevocations.set.bind(pendingRevocations);
const deleteWaiters = pendingRevocations.delete.bind(pendingRevocations);
const IntrinsicSet = Set;
const setAdd = Set.prototype.add;
const setDelete = Set.prototype.delete;
const setForEach = Set.prototype.forEach;

function revocationWaiters(quiesced: Promise<void>): Set<RevocationWaiter> {
  const existing = getWaiters(quiesced);
  if (existing) return existing;

  // Keep the observer even when the last deadline expires. A retry must reuse
  // it while the same import is stalled, without retaining any expired wait.
  const waiters = new IntrinsicSet<RevocationWaiter>();
  setWaiters(quiesced, waiters);
  function finish(failure?: Error) {
    deleteWaiters(quiesced);
    apply(setForEach, waiters, [(notify: RevocationWaiter) => notify(failure)]);
  }
  void primordialPromiseThen(quiesced, () => finish(), (error: unknown) => {
    finish(isErrorAcrossRealms(error) ? error : stalledImports());
  });
  return waiters;
}

/**
 * Revoke a prepared import capability and bound the wait for the imports it has
 * already started.
 *
 * `revoke()` itself never times out, so one prepared callback that never
 * settles leaves an owner's shutdown pending for the life of the process: its
 * artifacts are never released and the admission slot the generation holds is
 * never returned. Bounding that wait turns the stall into a rejection the owner
 * observes, which is the outcome its contract already defines — quiescence that
 * cannot be confirmed keeps the artifacts owned, so the owner can retry, replace
 * the generation or terminate its executor instead of waiting forever.
 *
 * Further prepared imports are refused from this call on, whether or not the
 * bound expires. Expiry does not abandon the capability either: a later call
 * awaits the same quiescence and settles as soon as the import does, so a
 * retried shutdown still releases the artifacts. A bound of zero accepts only an
 * already quiesced capability.
 *
 * This bounds the prepared graph only. An already loaded module that reads the
 * artifacts through a native import is outside it, so the owner must still
 * confirm that renders and loaded modules have stopped, for example by executor
 * process exit.
 */
export function revokePreparedRenderImports(
  loader: Pick<PreparedRenderModuleLoader, "revoke">,
  timeoutMs: number,
): Promise<void> {
  const bound = normalizeTimerDurationMs(timeoutMs, "Prepared render import revocation bound");
  // Refuse further imports before the bound can expire, so an expired bound
  // never leaves a capability that still admits imports.
  const waiters = revocationWaiters(loader.revoke());
  return new IntrinsicPromise<void>((resolve, reject) => {
    const timer = setTimer(() => {
      apply(setDelete, waiters, [notify]);
      reject(stalledImports());
    }, bound);
    function notify(failure?: Error) {
      clearTimer(timer);
      if (failure) reject(failure);
      else resolve();
    }
    apply(setAdd, waiters, [notify]);
  });
}
