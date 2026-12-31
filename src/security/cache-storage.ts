/**
 * Gives each project and environment on a server its own web caches.
 *
 * The runtime keeps one set of caches for the whole process. The methods are
 * changed on the prototypes, so `caches` itself, `CacheStorage.prototype` and a
 * reference that code has kept all behave the same.
 *
 * @module security/cache-storage
 */

import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import {
  bindSettledResponseBody,
  captureAsyncContext,
  keepTimeoutSignalContext,
} from "#veryfront/platform/compat/http/request-async-scope.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

/** The project and environment that code runs for. */
export interface CacheSpaceOwner {
  /** For the project that the server is for. It keeps the caches of the process. */
  readonly own?: boolean;
  /** For a project that the server found in a folder. */
  readonly projectDir?: string;
  readonly projectId?: string;
  readonly projectSlug?: string;
  readonly environmentId?: string;
  /** Tells environments apart when there is no id. */
  readonly environmentName?: string | null;
  readonly mode?: string | null;
  readonly branch?: string | null;
  /** The project whose agent runs, when it runs for another project. */
  readonly agentProjectId?: string;
}

type Method = (...args: unknown[]) => Promise<unknown>;

const apply = Reflect.apply;
const ownKeys = Reflect.ownKeys;
const defineProperty = Object.defineProperty;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const startsWith = String.prototype.startsWith;
const slice = String.prototype.slice;
const setPrototypeOf = Object.setPrototypeOf;
const ObjectCreate = Object.create;
const hasOwn = Object.hasOwn;
const pipeThrough = ReadableStream.prototype.pipeThrough;
const NativeTransformStream = TransformStream;
const NativeRequest = Request;
const NativeResponse = Response;
const NativeDOMException = DOMException;
const NativeTypeError = TypeError;
const NativePromise = Promise;
const promiseReject = Promise.reject;

/** The caches of one request or other work. */
interface ActiveSpace {
  name: string | undefined;
}

const spaces = createPrivateAsyncLocalStorage<ActiveSpace>();

/** Text with its length in front, so that it cannot run into the next one. */
function part(value: string | null | undefined): string {
  return value === null || value === undefined ? "-" : `${value.length}:${value}`;
}

/** Every name with this start is one that this module made. */
const PREFIX = "veryfront:project-caches/";
/** The server's own project. */
const OWN = `${PREFIX}own/`;

/** A field that the server set. The owner has nothing from `Object.prototype`. */
function readField<Key extends keyof CacheSpaceOwner>(
  owner: CacheSpaceOwner,
  key: Key,
): CacheSpaceOwner[Key] {
  return getOwnPropertyDescriptor(owner, key)?.value;
}

/** Text before each cache name of one owner. No other owner's text starts with it. */
function describeSpace(owner: CacheSpaceOwner): string | undefined {
  if (readField(owner, "own") === true) return OWN;
  const projectDir = readField(owner, "projectDir");
  if (projectDir) return `${PREFIX}folder${part(projectDir)}/`;
  const projectId = readField(owner, "projectId");
  const projectSlug = readField(owner, "projectSlug");
  if (!projectId && !projectSlug) return undefined;
  const environmentId = readField(owner, "environmentId");
  const mode = part(readField(owner, "mode"));
  const environmentName = part(readField(owner, "environmentName"));
  const branch = part(readField(owner, "branch"));
  const environment = environmentId
    ? `id${part(environmentId)}`
    : `name${mode}${environmentName}${branch}`;
  const agent = part(readField(owner, "agentProjectId"));
  return `${PREFIX}id${part(projectId)}slug${part(projectSlug)}/${environment}/agent${agent}/`;
}

/** The own project keeps the names that it uses. */
function toStored(space: string, name: string): string {
  return space === OWN && !apply(startsWith, name, [PREFIX]) ? name : space + name;
}

/** Undefined for a name of another owner. */
function fromStored(space: string, stored: string): string | undefined {
  if (apply(startsWith, stored, [space])) return apply(slice, stored, [space.length]);
  return space === OWN && !apply(startsWith, stored, [PREFIX]) ? stored : undefined;
}

/** Whether every call needs a project that the request names. */
let requiresProject = false;
/** Whether the server has served a project other than its own. */
let servesOthers = false;

/**
 * Runs project code with the caches of this owner. Without a project it has
 * none on a server that serves several.
 */
function runInSpace<T>(owner: CacheSpaceOwner, operation: () => T): T {
  const name = describeSpace(owner);
  if (name !== undefined && name !== OWN) servesOthers = true;
  return spaces.run({ name }, operation);
}

/** Work that has begun goes on with the caches of this owner. */
function continueInSpace(owner: CacheSpaceOwner): void {
  const active = spaces.getStore();
  if (active && requiresProject) active.name = describeSpace(owner);
}

function currentSpace(): string {
  const name = spaces.getStore()?.name;
  if (name !== undefined && (name !== OWN || !requiresProject)) return name;
  if (!requiresProject && !servesOthers) return OWN;
  throw new NativeDOMException(
    "The Cache API is available only while a project's request is handled.",
    "NotSupportedError",
  );
}

/** Changes methods in place and returns a function that puts the old ones back. */
function replaceMethods(
  prototype: CacheStorage | Cache,
  replace: (key: PropertyKey, native: Method) => Method,
): () => void {
  const originals: { key: PropertyKey; descriptor: PropertyDescriptor }[] = [];
  const keys = ownKeys(prototype);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const descriptor = getOwnPropertyDescriptor(prototype, key)!;
    if (key === "constructor" || typeof descriptor.value !== "function") continue;
    // Only describes the object in a log.
    if (typeof key === "symbol" && key.description === "Deno.privateCustomInspect") continue;
    const native = descriptor.value as Method;
    const value = replace(key, native);
    defineProperty(value, "name", { value: native.name, configurable: true });
    defineProperty(value, "length", { value: native.length, configurable: true });
    originals.push({ key, descriptor });
    defineProperty(prototype, key, { ...descriptor, value });
  }
  return () => {
    for (const { key, descriptor } of originals) defineProperty(prototype, key, descriptor);
  };
}

interface CachePrototypes {
  storage: CacheStorage;
  cache: Cache;
}

/** Undefined where the runtime has no Cache API. */
function cachePrototypes(): CachePrototypes | undefined {
  if (typeof CacheStorage !== "function" || typeof Cache !== "function") return undefined;
  return { storage: CacheStorage.prototype, cache: Cache.prototype };
}

/** The runtime's own methods. */
interface NativeMethods {
  open: Method;
  has: Method;
  delete: Method;
  keys: Method;
  matchInCache: Method;
  cachePrototype: Cache;
}

interface OpenedCache {
  space: string;
  name: string;
  /** The object whose method opened it. */
  storage: unknown;
}

/** Every cache that was handed out. */
const opened = createPrivateWeakStore<object, OpenedCache>();

/** A descriptor that takes nothing from `Object.prototype`. */
function plainDescriptor(fields: PropertyDescriptor): PropertyDescriptor {
  return setPrototypeOf(fields, null);
}

const FIXED = plainDescriptor({ writable: false, configurable: false });

/** The runtime sets this key on each new cache, and nothing else can take it. */
function reserveKey(prototype: Cache, key: PropertyKey): void {
  defineProperty(prototype, key, plainDescriptor({ value: undefined, writable: true }));
}

/** Reserves the keys of a cache before there is one. */
function reserveCacheKeys(prototype: Cache): void {
  const keys: symbol[] = [];
  const stop = new NativeTypeError("Only reads the keys");
  const probe = new Proxy(ObjectCreate(prototype), {
    get(_target, key) {
      if (typeof key !== "symbol") return undefined;
      keys[keys.length] = key;
      // The first key has itself as its value. The cache is not read.
      if (keys.length > 1) throw stop;
      return key;
    },
  });
  const probed = apply(prototype.delete, probe, ["https://localhost/"]) as Promise<unknown>;
  probed.catch(() => {});
  for (const key of keys) reserveKey(prototype, key);
}

async function openIn(
  native: NativeMethods,
  { space, name, storage }: OpenedCache,
): Promise<object> {
  const cache = await apply(native.open, storage, [toStored(space, name)]) as object;
  const keys = ownKeys(cache);
  if (keys.length !== 2) throw new NativeTypeError("Unexpected cache object");
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const descriptor = getOwnPropertyDescriptor(cache, key)!;
    if (!hasOwn(descriptor, "value")) throw new NativeTypeError("Unexpected cache object");
    defineProperty(cache, key, FIXED);
    reserveKey(native.cachePrototype, key);
  }
  opened.set(cache, { space, name, storage });
  return cache;
}

async function namesIn(native: NativeMethods, storage: unknown, space: string): Promise<string[]> {
  const all = await apply(native.keys, storage, []) as string[];
  const names: string[] = [];
  for (let index = 0; index < all.length; index++) {
    const value = fromStored(space, all[index]!);
    if (value === undefined) continue;
    defineProperty(
      names,
      names.length,
      plainDescriptor({ value, writable: true, enumerable: true, configurable: true }),
    );
  }
  return names;
}

/** The request as it is now, because the caller can change it later. */
function snapshotRequest(request: unknown): unknown {
  if (!(request instanceof NativeRequest)) return new NativeRequest(`${request}`);
  const { url, method, headers } = request;
  return new NativeRequest(url, { method, headers });
}

/** Whether the runtime stores this response for this request. */
function canStore(request: unknown, response: Response): boolean {
  if (!(request instanceof NativeRequest) || request.method !== "GET") return false;
  if (!/^https?:/.test(request.url) || response.status < 200 || response.status === 206) {
    return false;
  }
  if (response.bodyUsed || response.body?.locked) return false;
  return !/(?:^|,)\s*\*\s*(?:,|$)/.test(response.headers.get("vary") ?? "");
}

/** The response as it is now. Its body is in use from here on. */
function takeResponse(response: Response): Response {
  const { status, statusText, headers } = response;
  const body = response.body && apply(pipeThrough, response.body, [new NativeTransformStream()]);
  return new NativeResponse(body, { status, statusText, headers });
}

/** The options as they are now. */
function snapshotOptions(options: unknown): unknown {
  if (typeof options !== "object" || options === null) return options;
  const { cacheName, ignoreMethod, ignoreSearch, ignoreVary } = options as MultiCacheQueryOptions;
  return { cacheName, ignoreMethod, ignoreSearch, ignoreVary };
}

async function matchAny(
  native: NativeMethods,
  storage: unknown,
  args: unknown[],
): Promise<unknown> {
  const space = currentSpace();
  const request = snapshotRequest(args[0]);
  const options = snapshotOptions(args[1]) as MultiCacheQueryOptions | null | undefined;
  const wanted = options?.cacheName;
  const only = wanted === undefined ? undefined : `${wanted}`;
  const names = await namesIn(native, storage, space);
  for (let index = 0; index < names.length; index++) {
    const name = names[index]!;
    if (only !== undefined && name !== only) continue;
    const cache = await openIn(native, { space, name, storage });
    const found = await apply(native.matchInCache, cache, [request, options]);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** What a method of `caches` does for the project that calls it. */
async function callStorage(
  native: NativeMethods,
  key: PropertyKey,
  storage: unknown,
  args: unknown[],
): Promise<unknown> {
  switch (key) {
    case "open":
      return await openIn(native, { space: currentSpace(), name: `${args[0]}`, storage });
    case "has":
      return await apply(native.has, storage, [toStored(currentSpace(), `${args[0]}`)]);
    case "delete":
      return await apply(native.delete, storage, [toStored(currentSpace(), `${args[0]}`)]);
    case "keys":
      return await namesIn(native, storage, currentSpace());
    case "match":
      return await matchAny(native, storage, args);
    default:
      throw new NativeDOMException("This Cache API method is not available.", "NotSupportedError");
  }
}

/** Calls a method on the caller's own cache of the same name. */
async function callInSpace(
  native: NativeMethods,
  method: Method,
  known: OpenedCache,
  space: string,
  args: unknown[],
): Promise<unknown> {
  const own: unknown[] = [];
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    // The request comes first, then a response or options.
    let copy: unknown;
    if (index === 0 && value !== undefined) copy = snapshotRequest(value);
    else if (!(value instanceof NativeResponse)) copy = snapshotOptions(value);
    // The runtime gives its own error for one that it does not store.
    else copy = canStore(own[0], value) ? takeResponse(value) : value;
    defineProperty(
      own,
      index,
      plainDescriptor({ value: copy, writable: true, enumerable: true, configurable: true }),
    );
  }
  return await apply(method, await openIn(native, { ...known, space }), own);
}

/** Calls a method of a cache without a wait, so that it reads its arguments at once. */
function callCache(
  native: NativeMethods,
  method: Method,
  cache: unknown,
  args: unknown[],
): Promise<unknown> {
  let space: string;
  try {
    space = currentSpace();
  } catch (error) {
    return apply(promiseReject, NativePromise, [error]) as Promise<never>;
  }
  const known = typeof cache === "object" && cache !== null ? opened.get(cache) : undefined;
  if (known && known.space !== space) return callInSpace(native, method, known, space, args);
  // An app can hold a cache from before it started the server.
  if (known || (space === OWN && !servesOthers)) return apply(method, cache, args);
  return apply(promiseReject, NativePromise, [
    new NativeTypeError("Illegal invocation"),
  ]) as Promise<never>;
}

let restore: (() => void) | undefined;

/** Whether the server has begun to run project code. */
let sealed = false;

/**
 * Separates the caches of projects for the rest of the process. Call it before
 * any project code runs. From then on nobody can claim {@link CacheSpaces}.
 */
export function separateCacheStorage(): void {
  sealed = true;
  const prototypes = restore ? undefined : cachePrototypes();
  if (!prototypes) return;
  const { storage, cache } = prototypes;
  const native: NativeMethods = {
    open: storage.open as Method,
    has: storage.has as Method,
    delete: storage.delete as Method,
    keys: storage.keys as Method,
    matchInCache: cache.match as Method,
    cachePrototype: cache,
  };

  reserveCacheKeys(cache);
  // A cache is a plain result of a promise, never one itself.
  // oxlint-disable-next-line unicorn/no-thenable -- keeps `then` undefined
  defineProperty(cache, "then", plainDescriptor({ value: undefined }));
  const restoreTimeouts = keepTimeoutSignalContext();
  const restoreStorage = replaceMethods(
    storage,
    (key, method) =>
      async function (this: unknown, ...args: unknown[]) {
        // The runtime's own error for a missing argument.
        if (args.length === 0 && key !== "keys") return await apply(method, this, args);
        return await callStorage(native, key, this, args);
      },
  );
  const restoreCache = replaceMethods(
    cache,
    (_key, method) =>
      function (this: unknown, ...args: unknown[]) {
        return callCache(native, method, this, args);
      },
  );
  restore = () => {
    restoreStorage();
    restoreCache();
    restoreTimeouts();
    requiresProject = false;
    servesOthers = false;
    sealed = false;
    restore = undefined;
  };
}

/**
 * Answers a request with the caches of this owner. The transport reads a
 * streamed body later, and the code that writes it keeps the same caches.
 */
function answerInSpace(
  owner: CacheSpaceOwner,
  answer: () => Promise<Response>,
): Promise<Response> {
  if (!restore) return answer();
  return runInSpace(
    owner,
    () => bindSettledResponseBody(answer(), captureAsyncContext()) as Promise<Response>,
  );
}

/** From now on, only code that runs for a project of a request can use the caches. */
function requireProject(): void {
  separateCacheStorage();
  requiresProject = true;
}

/** What the server's own modules use to say whose caches code has. */
export interface CacheSpaces {
  run: typeof runInSpace;
  answer: typeof answerInSpace;
  continueIn: typeof continueInSpace;
  requireProject: typeof requireProject;
  /** Whether only code that runs for a project of a request can use the caches. */
  requiresProject(): boolean;
  /** Puts the runtime's own methods back. */
  restoreForTests(): void;
}

/** Changes nothing about the caches that code has. */
const NO_SPACES: CacheSpaces = {
  run: (_owner, operation) => operation(),
  answer: (_owner, answer) => answer(),
  continueIn: () => {},
  requireProject: () => {},
  requiresProject: () => false,
  restoreForTests: () => {},
};

/**
 * Hands out {@link CacheSpaces} to a server module while it loads. A module
 * that loads after project code can run gets one that changes nothing.
 */
export function claimCacheSpaces(): CacheSpaces {
  if (sealed) return NO_SPACES;
  return {
    run: runInSpace,
    answer: answerInSpace,
    continueIn: continueInSpace,
    requireProject,
    requiresProject: () => requiresProject,
    restoreForTests: () => restore?.(),
  };
}
