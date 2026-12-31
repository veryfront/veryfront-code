/**
 * Cache API held in the worker's memory.
 *
 * A project runner has no writable directory, and Deno keeps the Cache API on
 * disk. This implementation keeps each cache for as long as the runner lives,
 * so project code that uses `caches` works in the runner as it does elsewhere.
 *
 * @module security/sandbox/worker-memory-cache
 */

interface StoredEntry {
  request: Request;
  status: number;
  statusText: string;
  url: string;
  redirected: boolean;
  headers: [string, string][];
  body: Uint8Array | null;
}

function toRequest(request: RequestInfo | URL): Request {
  return request instanceof Request ? request : new Request(request);
}

function urlKey(url: string, ignoreSearch: boolean | undefined): string {
  const parsed = new URL(url);
  parsed.hash = "";
  if (ignoreSearch) parsed.search = "";
  return parsed.href;
}

function varyNames(headers: Headers | [string, string][]): string[] {
  const vary = new Headers(headers).get("vary");
  if (!vary) return [];
  return vary.split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
}

function matches(
  entry: Pick<StoredEntry, "request" | "headers">,
  request: Request,
  options: CacheQueryOptions = {},
): boolean {
  if (!options.ignoreMethod && request.method !== "GET") return false;
  if (
    urlKey(entry.request.url, options.ignoreSearch) !== urlKey(request.url, options.ignoreSearch)
  ) {
    return false;
  }
  if (options.ignoreVary) return true;
  for (const name of varyNames(entry.headers)) {
    if (name === "*") return false;
    if (entry.request.headers.get(name) !== request.headers.get(name)) return false;
  }
  return true;
}

function restoreResponseMetadata(
  response: Response,
  url: string,
  redirected: boolean,
): Response {
  // ResponseInit cannot set the final URL or redirect flag. Preserve both on
  // cloned cache hits too, while the native clone still manages the body.
  const clone = response.clone.bind(response);
  Object.defineProperties(response, {
    url: { value: url, configurable: true },
    redirected: { value: redirected, configurable: true },
    clone: {
      value: () => restoreResponseMetadata(clone(), url, redirected),
      configurable: true,
      writable: true,
    },
  });
  return response;
}

function toResponse(entry: StoredEntry): Response {
  const response = new Response(entry.body === null ? null : entry.body.slice(), {
    status: entry.status,
    statusText: entry.statusText,
    headers: entry.headers,
  });
  return restoreResponseMetadata(response, entry.url, entry.redirected);
}

/** A request the Cache API may store: GET over http or https. */
function toStorableRequest(request: RequestInfo | URL): Request {
  const stored = toRequest(request);
  const scheme = new URL(stored.url).protocol;
  if (scheme !== "http:" && scheme !== "https:") {
    throw new TypeError("Cache: request URL must be http or https");
  }
  if (stored.method !== "GET") throw new TypeError("Cache: request method must be GET");
  return stored;
}

/** Check a request and response the way `Cache.put` does, and read the body. */
async function toEntry(request: RequestInfo | URL, response: Response): Promise<StoredEntry> {
  const stored = toStorableRequest(request);
  if (response.status === 206) {
    throw new TypeError("Cache.put: partial responses cannot be stored");
  }
  if (varyNames(response.headers).includes("*")) {
    throw new TypeError("Cache.put: a response that varies on * cannot be stored");
  }
  if (response.bodyUsed) throw new TypeError("Cache.put: response body is already used");
  return {
    request: new Request(stored.url, { headers: stored.headers }),
    status: response.status,
    statusText: response.statusText,
    url: response.url,
    redirected: response.redirected,
    headers: [...response.headers],
    body: response.body === null ? null : new Uint8Array(await response.arrayBuffer()),
  };
}

type FetchRequest = (request: Request) => Promise<Response>;

class MemoryCache implements Cache {
  #entries: StoredEntry[] = [];

  constructor(private readonly fetchRequest: FetchRequest) {}

  async match(
    request: RequestInfo | URL,
    options?: CacheQueryOptions,
  ): Promise<Response | undefined> {
    return (await this.matchAll(request, options))[0];
  }

  async matchAll(
    request?: RequestInfo | URL,
    options?: CacheQueryOptions,
  ): Promise<readonly Response[]> {
    return this.#find(request, options).map(toResponse);
  }

  async add(request: RequestInfo | URL): Promise<void> {
    await this.addAll([toRequest(request)]);
  }

  async addAll(requests: Iterable<RequestInfo>): Promise<void> {
    // Every response is checked and read before the cache changes, so a
    // failed batch stores nothing.
    // Nothing is fetched unless every request could be stored.
    const batch = Array.from(requests, toStorableRequest);
    const entries = await Promise.all(batch.map(async (request) => {
      const response = await this.fetchRequest(request);
      if (!response.ok) {
        throw new TypeError(`Cache.addAll: a request answered ${response.status}`);
      }
      return await toEntry(request, response);
    }));
    for (const [index, entry] of entries.entries()) {
      if (entries.some((other, at) => at < index && matches(other, entry.request))) {
        throw new DOMException("Cache.addAll: the batch repeats a request", "InvalidStateError");
      }
    }
    for (const entry of entries) this.#store(entry);
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    this.#store(await toEntry(request, response));
  }

  async delete(request: RequestInfo | URL, options?: CacheQueryOptions): Promise<boolean> {
    const query = toRequest(request);
    const before = this.#entries.length;
    this.#entries = this.#entries.filter((entry) => !matches(entry, query, options));
    return this.#entries.length !== before;
  }

  async keys(
    request?: RequestInfo | URL,
    options?: CacheQueryOptions,
  ): Promise<readonly Request[]> {
    return this.#find(request, options).map((entry) => entry.request.clone());
  }

  #find(request: RequestInfo | URL | undefined, options?: CacheQueryOptions): StoredEntry[] {
    if (request === undefined) return this.#entries;
    const query = toRequest(request);
    return this.#entries.filter((entry) => matches(entry, query, options));
  }

  #store(entry: StoredEntry): void {
    this.#entries = this.#entries.filter((existing) => !matches(existing, entry.request));
    this.#entries.push(entry);
  }
}

class MemoryCacheStorage implements CacheStorage {
  readonly #caches = new Map<string, MemoryCache>();

  constructor(private readonly fetchRequest: FetchRequest) {}

  async open(name: string): Promise<Cache> {
    const key = String(name);
    let cache = this.#caches.get(key);
    if (!cache) {
      cache = new MemoryCache(this.fetchRequest);
      this.#caches.set(key, cache);
    }
    return cache;
  }

  async has(name: string): Promise<boolean> {
    return this.#caches.has(String(name));
  }

  async delete(name: string): Promise<boolean> {
    return this.#caches.delete(String(name));
  }

  async keys(): Promise<string[]> {
    return [...this.#caches.keys()];
  }

  async match(
    request: RequestInfo | URL,
    options?: MultiCacheQueryOptions,
  ): Promise<Response | undefined> {
    if (options?.cacheName !== undefined) {
      return await this.#caches.get(String(options.cacheName))?.match(request, options);
    }
    for (const cache of this.#caches.values()) {
      const response = await cache.match(request, options);
      if (response) return response;
    }
    return undefined;
  }
}

/** Replace the global `caches` with one held in this worker's memory. */
export function installMemoryCacheStorage(
  target: typeof globalThis = globalThis,
  fetchRequest: FetchRequest = (request) => fetch(request),
): void {
  Object.defineProperty(target, "caches", {
    configurable: true,
    enumerable: true,
    writable: false,
    value: new MemoryCacheStorage(fetchRequest),
  });
}
