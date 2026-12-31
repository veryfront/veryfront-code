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
  entry: StoredEntry,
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

function toResponse(entry: StoredEntry): Response {
  return new Response(entry.body === null ? null : entry.body.slice(), {
    status: entry.status,
    statusText: entry.statusText,
    headers: entry.headers,
  });
}

class MemoryCache implements Cache {
  #entries: StoredEntry[] = [];

  match(request: RequestInfo | URL, options?: CacheQueryOptions): Promise<Response | undefined> {
    return this.matchAll(request, options).then((responses) => responses[0]);
  }

  matchAll(
    request?: RequestInfo | URL,
    options?: CacheQueryOptions,
  ): Promise<readonly Response[]> {
    const query = request === undefined ? undefined : toRequest(request);
    const found = query === undefined
      ? this.#entries
      : this.#entries.filter((entry) => matches(entry, query, options));
    return Promise.resolve(found.map(toResponse));
  }

  async add(request: RequestInfo | URL): Promise<void> {
    await this.addAll([toRequest(request)]);
  }

  async addAll(requests: Iterable<RequestInfo>): Promise<void> {
    const pairs = await Promise.all(Array.from(requests, async (item) => {
      const request = toRequest(item);
      const response = await fetch(request);
      if (!response.ok) {
        throw new TypeError(`Cache.addAll: ${request.url} answered ${response.status}`);
      }
      return [request, response] as const;
    }));
    for (const [request, response] of pairs) await this.put(request, response);
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const stored = toRequest(request);
    const scheme = new URL(stored.url).protocol;
    if (scheme !== "http:" && scheme !== "https:") {
      throw new TypeError("Cache.put: request URL must be http or https");
    }
    if (stored.method !== "GET") throw new TypeError("Cache.put: request method must be GET");
    if (response.status === 206) {
      throw new TypeError("Cache.put: partial responses cannot be stored");
    }
    if (varyNames(response.headers).includes("*")) {
      throw new TypeError("Cache.put: a response that varies on * cannot be stored");
    }
    if (response.bodyUsed) throw new TypeError("Cache.put: response body is already used");
    const body = response.body === null ? null : new Uint8Array(await response.arrayBuffer());
    const entry: StoredEntry = {
      request: new Request(stored.url, { headers: stored.headers }),
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
      body,
    };
    this.#entries = this.#entries.filter((existing) => !matches(existing, stored));
    this.#entries.push(entry);
  }

  delete(request: RequestInfo | URL, options?: CacheQueryOptions): Promise<boolean> {
    const query = toRequest(request);
    const before = this.#entries.length;
    this.#entries = this.#entries.filter((entry) => !matches(entry, query, options));
    return Promise.resolve(this.#entries.length !== before);
  }

  keys(request?: RequestInfo | URL, options?: CacheQueryOptions): Promise<readonly Request[]> {
    const query = request === undefined ? undefined : toRequest(request);
    const found = query === undefined
      ? this.#entries
      : this.#entries.filter((entry) => matches(entry, query, options));
    return Promise.resolve(found.map((entry) => entry.request.clone()));
  }
}

class MemoryCacheStorage implements CacheStorage {
  #caches = new Map<string, MemoryCache>();

  open(name: string): Promise<Cache> {
    const key = String(name);
    let cache = this.#caches.get(key);
    if (!cache) {
      cache = new MemoryCache();
      this.#caches.set(key, cache);
    }
    return Promise.resolve(cache);
  }

  has(name: string): Promise<boolean> {
    return Promise.resolve(this.#caches.has(String(name)));
  }

  delete(name: string): Promise<boolean> {
    return Promise.resolve(this.#caches.delete(String(name)));
  }

  keys(): Promise<string[]> {
    return Promise.resolve([...this.#caches.keys()]);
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
export function installMemoryCacheStorage(target: typeof globalThis = globalThis): void {
  Object.defineProperty(target, "caches", {
    configurable: true,
    enumerable: true,
    writable: false,
    value: new MemoryCacheStorage(),
  });
}
