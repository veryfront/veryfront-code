import type {
  BuildManifest,
  ManifestChunkInfo,
} from "#veryfront/build/production-build/manifest.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";

function sanitizeCacheKey(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "");
}

function buildCacheVersion(manifest: BuildManifest): string {
  const manifestVersion = sanitizeCacheKey(manifest.version ?? "dev");
  const buildStamp = sanitizeCacheKey(manifest.buildTime ?? new Date().toISOString());
  return `veryfront-${manifestVersion}-${buildStamp}`;
}

/**
 * The code splitter writes every chunk under `_veryfront/chunks` and records
 * each path relative to that directory, shared chunks included
 * (`chunks/chunk-<hash>.js` lives at `/_veryfront/chunks/chunks/...`).
 */
const CHUNK_URL_BASE = "/_veryfront/chunks";

function chunkUrl(path: string | null | undefined): string | null {
  if (!path || /^https?:\/\//.test(path)) return null;
  const relativePath = path.replace(/^\.\//, "");
  if (relativePath.startsWith("/")) return relativePath;
  return `${CHUNK_URL_BASE}/${relativePath}`;
}

function buildManifestAssets(manifest: BuildManifest): string[] {
  const assets = new Set<string>([
    "/",
    "/_veryfront/router.js",
    "/_veryfront/prefetch.js",
    "/_veryfront/manifest.json",
    "/sw.js",
  ]);

  const addAsset = (path: string | null | undefined): void => {
    const url = chunkUrl(path);
    if (url) assets.add(url);
  };

  const chunks = manifest.chunks;
  if (chunks) {
    const chunkList = Object.values(chunks.chunks ?? {}) as ManifestChunkInfo[];
    for (const chunk of chunkList) {
      addAsset(chunk.file);
      addAsset(chunk.css);

      for (const dependency of chunk.imports ?? []) {
        addAsset(dependency);
      }
    }

    for (const shared of chunks.shared ?? []) {
      addAsset(shared);
    }
  }

  for (const route of manifest.routes ?? []) {
    if (!Array.isArray(route.chunks)) continue;

    for (const chunk of route.chunks) {
      addAsset(chunk);
    }
  }

  return Array.from(assets).sort(compareStrings);
}

export function generateServiceWorker(manifest: BuildManifest): string {
  const cacheVersion = buildCacheVersion(manifest);
  const staticAssets = buildManifestAssets(manifest);

  return `// Veryfront Service Worker
// Generated at: ${new Date().toISOString()}

const CACHE_VERSION = '${cacheVersion}';

// Static resources to cache
const STATIC_CACHE_URLS = ${JSON.stringify(staticAssets, null, 2)};

// Cache strategies
const CACHE_STRATEGIES = {
  networkFirst: [
    /\\/api\\//,
    /\\/_veryfront\\/data\\//,
  ],
  cacheFirst: [
    /\\.(?:png|jpg|jpeg|svg|gif|webp|woff2?)$/,
    /\\/_veryfront\\/chunks\\//,
    /\\/assets\\//,
  ],
  staleWhileRevalidate: [
    /\\.(?:js|css)$/,
    /\\.html$/,
  ],
};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then(cache => cache.addAll(STATIC_CACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then(cacheNames => Promise.all(
        cacheNames
          .filter(name => name !== CACHE_VERSION)
          .map(name => caches.delete(name))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (request.method !== 'GET') return;
  if (url.protocol === 'chrome-extension:') return;

  let strategy = 'networkFirst';

  for (const [strat, patterns] of Object.entries(CACHE_STRATEGIES)) {
    if (patterns.some(pattern => pattern.test(url.pathname))) {
      strategy = strat;
      break;
    }
  }

  event.respondWith(handleRequest(request, strategy));
});

async function handleRequest(request, strategy) {
  const cache = await caches.open(CACHE_VERSION);

  switch (strategy) {
    case 'networkFirst':
      try {
        const response = await fetch(request);
        if (response.ok) cache.put(request, response.clone());
        return response;
      } catch (_) {
        // expected: network unavailable, fall back to cache
        return cache.match(request);
      }

    case 'cacheFirst': {
      const cached = await cache.match(request);
      if (cached) return cached;

      const response = await fetch(request);
      if (response.ok) cache.put(request, response.clone());
      return response;
    }

    case 'staleWhileRevalidate': {
      const cachedResponse = await cache.match(request);
      const fetchPromise = fetch(request).then(response => {
        if (response.ok) cache.put(request, response.clone());
        return response;
      });

      return cachedResponse || fetchPromise;
    }

    default:
      return fetch(request);
  }
}

self.addEventListener('message', (event) => {
  if (event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
`;
}
