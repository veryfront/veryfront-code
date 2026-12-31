import {
  createApiImportRejection,
  isApiImportRejection,
  markApiImportRejection,
  recordRemoteFetchFailure,
} from "#veryfront/errors/api-import-rejection.ts";
import {
  computeIntegrity,
  createLockfileManager,
  getLockfileEntryForBuild,
  HTTP_MODULE_FETCH_TIMEOUT_MS,
  HTTP_NETWORK_CONNECT_TIMEOUT,
  type LockfileManager,
  serverLogger,
  setLockfileEntryForBuild,
  sleep,
} from "#veryfront/utils";
import type { Message, Plugin } from "veryfront/extensions/bundler";
import { isAllowedRemoteHost, type SourceAnalyzer, validateHTTPImports } from "./http-validator.ts";
import { getLoaderForFile } from "./loader-helpers.ts";
import {
  type ImportMetaSpecifierResolver,
  rewriteImportMetaLocations,
} from "./source-capability-analyzer.ts";
import {
  guardedOutboundFetch,
  OutboundRequestBlockedError,
} from "#veryfront/security/http/outbound-fetch.ts";
import {
  HttpModuleBodyError,
  readHttpModuleText,
} from "../../../transforms/shared/http-module-response.ts";
import { MAX_BUNDLE_CHUNK_SIZE_BYTES } from "#veryfront/utils/constants/buffers.ts";
import { isNotFoundError, remove } from "#veryfront/platform/compat/fs.ts";
import * as pathHelper from "#veryfront/compat/path";

const logger = serverLogger.component("api");
const LEGACY_HTTP_MODULE_CACHE_DIR = ".veryfront/cache/api-http-imports";
const HTTP_MODULE_FETCH_MAX_ATTEMPTS = 3;
const HTTP_MODULE_FETCH_RETRY_DELAY_MS = 100;

interface HTTPPluginOptions {
  /** The handler runs in the host process and can use installed dependencies. */
  hostExecution?: boolean;
  allowedHosts: string[];
  /** Runs each fetched module's capability analysis; in-process by default. */
  analyze?: SourceAnalyzer;
  /** One end-to-end deadline for response headers and the bounded source body. */
  fetchTimeoutMs?: number;
  lockfile?: LockfileManager;
  projectDir?: string;
  resolveImportMetaSpecifier?: ImportMetaSpecifierResolver;
  strict?: boolean;
}

type RemoteModuleFetchResult =
  | {
    ok: true;
    status: number;
    text: string;
    url: string;
  }
  | {
    ok: false;
    remote: boolean;
    status: number;
    url: string;
  };

function fetchDiagnostic(
  url: string,
  failure: Extract<RemoteModuleFetchResult, { ok: false }>,
  locked = false,
) {
  const prefix = locked ? "Failed to fetch locked remote module" : "Failed to fetch";
  const text = `${prefix} ${describeRemoteModuleUrl(url)}: ${failure.status}`;
  const detail = failure.remote
    ? recordRemoteFetchFailure(createApiImportRejection(text), url, failure.status)
    : undefined;
  return { errors: [{ text, detail }] };
}

function describeErrorCategory(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code ? `${error.name || "Error"}(${code})` : error.name;
}

async function validateRemoteModuleSource(
  contents: string,
  allowedHosts: string[],
  moduleUrl: string,
  resolveImportMetaSpecifier: ImportMetaSpecifierResolver | undefined,
  analyze: SourceAnalyzer | undefined,
): Promise<{
  readonly contents: string;
  readonly loader: "js" | "jsx" | "ts" | "tsx";
}> {
  // A fetched module is ESM; a top-level `return` must not parse as CommonJS.
  const scan = await validateHTTPImports(contents, allowedHosts, {
    commonJS: false,
    path: describeRemoteModuleUrl(moduleUrl),
    analyze,
  });
  if (scan.localWorkerSpecifiers.length > 0) {
    throw createApiImportRejection(
      "[API] handler build failed: a fetched remote module cannot start a local Worker whose graph is outside remote source validation.",
    );
  }
  const rewritten = await rewriteImportMetaLocations(
    contents,
    moduleUrl,
    resolveImportMetaSpecifier,
    undefined,
    undefined,
    undefined,
    analyze?.locateImportMeta,
  );
  if (rewritten === null) {
    throw new TypeError(
      "[API] handler build failed: import.meta location cannot be preserved because the remote module source could not be parsed or its resolver is dynamic",
    );
  }
  const pathname = new URL(moduleUrl).pathname.toLowerCase();
  // .mts and .cts are TypeScript module extensions the shared helper does not map.
  const loader = /\.[mc]ts$/.test(pathname) ? "ts" : getLoaderForFile(pathname);
  // Remote sources are validated as executable modules, not JSON. Query
  // parameters and redirect aliases must not determine their source grammar.
  return { contents: rewritten, loader: loader === "json" ? "js" : loader };
}

function describeRemoteModuleUrl(value: string): string {
  try {
    const url = new URL(value);
    return url.origin;
  } catch {
    return "remote module";
  }
}

async function removeLegacyHTTPModuleCache(projectDir: string | undefined): Promise<void> {
  if (!projectDir) return;

  const cacheDir = pathHelper.join(projectDir, LEGACY_HTTP_MODULE_CACHE_DIR);
  try {
    await remove(cacheDir, { recursive: true });
  } catch (error) {
    if (isNotFoundError(error)) return;
    logger.warn(
      `[http] could not remove legacy module cache ${LEGACY_HTTP_MODULE_CACHE_DIR}: ${
        describeErrorCategory(error)
      }`,
    );
  }
}

/** The esm.sh build a remote import gets. */
export const ESM_SH_REMOTE_TARGET = "es2020";

export function createHTTPPlugin(options: HTTPPluginOptions | string[]): Plugin {
  const opts: HTTPPluginOptions = Array.isArray(options) ? { allowedHosts: options } : options;
  const { allowedHosts, analyze, resolveImportMetaSpecifier, strict = false } = opts;
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? HTTP_MODULE_FETCH_TIMEOUT_MS;
  if (!Number.isSafeInteger(fetchTimeoutMs) || fetchTimeoutMs <= 0) {
    throw new TypeError("HTTP module fetch timeout must be a positive safe integer");
  }
  const lockfile = opts.lockfile ??
    (opts.projectDir ? createLockfileManager(opts.projectDir) : null);
  let lockfileFlushDisabled = false;
  void removeLegacyHTTPModuleCache(opts.projectDir);

  return {
    name: "vf-api-http-fetch",
    setup(build): void {
      const resolvedUrls: string[] = [];
      const nodeMapped: Array<{ from: string; to: string }> = [];

      function authorizeRemoteUrl(url: URL): void {
        if (isAllowedRemoteHost(url, allowedHosts)) return;
        // A redirect to a host outside the allow-list is the same deliberate
        // refusal as a blocked import in the source: the class stays
        // OutboundRequestBlockedError for the guard and the callers below, and
        // only this instance is branded, so the egress guard's own blocks are
        // still reported as server faults.
        throw markApiImportRejection(
          new OutboundRequestBlockedError(
            `Remote import blocked by allow-list: ${url.origin}`,
          ),
        );
      }

      async function fetchRemoteModuleAttempt(url: string): Promise<RemoteModuleFetchResult> {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), fetchTimeoutMs);
        let response: Response | undefined;
        let dispatched = false;

        try {
          response = await guardedOutboundFetch(url, {
            headers: { "user-agent": "Mozilla/5.0 Veryfront/1.0" },
            signal: controller.signal,
            redirect: "follow",
          }, {
            authorizeUrl: authorizeRemoteUrl,
            onRequestDispatched: () => {
              dispatched = true;
            },
          });

          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return {
              ok: false,
              remote: true,
              status: response.status,
              url: response.url || url,
            };
          }

          return {
            ok: true,
            status: response.status,
            text: await readHttpModuleText(
              response,
              MAX_BUNDLE_CHUNK_SIZE_BYTES,
              controller.signal,
            ),
            url: response.url || url,
          };
        } catch (error) {
          if (response) await response.body?.cancel().catch(() => undefined);
          if (
            error instanceof OutboundRequestBlockedError ||
            error instanceof HttpModuleBodyError
          ) {
            throw error;
          }
          return {
            ok: false,
            // A transport setup fault also gets status 599, but stays reportable.
            remote: dispatched,
            status: HTTP_NETWORK_CONNECT_TIMEOUT,
            url,
          };
        } finally {
          clearTimeout(timeout);
        }
      }

      function shouldRetryFetch(status: number): boolean {
        return status === 429 || status >= 500 || status === HTTP_NETWORK_CONNECT_TIMEOUT;
      }

      function describePersistenceError(error: unknown): string {
        if (!(error instanceof Error)) return typeof error;

        const code = (error as { code?: unknown }).code;
        const name = error.name || "Error";
        return typeof code === "string" && code ? `${name}(${code})` : name;
      }

      function isReadOnlyFileSystemError(error: unknown): boolean {
        if (error == null) return false;

        const message = error instanceof Error ? error.message : String(error);
        if (/read-only file ?system|os error 30|erofs/i.test(message)) return true;

        return error instanceof Error && isReadOnlyFileSystemError(error.cause);
      }

      async function persistLockfileEntry(
        url: string,
        entry: {
          resolved: string;
          integrity: string;
          fetchedAt: string;
        },
      ): Promise<void> {
        if (!lockfile) return;

        // An unreadable lockfile skips persistence instead of failing the
        // refetched load; the file stays intact for `veryfront lock --clear`.
        const staged = await setLockfileEntryForBuild(lockfile, url, entry);
        if (!staged) return;

        if (lockfileFlushDisabled) return;

        try {
          await lockfile.flush();
          logger.debug(
            `[http] lockfile updated: ${describeRemoteModuleUrl(url)} -> ${
              describeRemoteModuleUrl(entry.resolved)
            }`,
          );
        } catch (error) {
          if (!isReadOnlyFileSystemError(error)) throw error;
          lockfileFlushDisabled = true;
          logger.debug(
            `[http] lockfile flush disabled on read-only filesystem for ${
              describeRemoteModuleUrl(url)
            }: ${describePersistenceError(error)}`,
          );
        }
      }

      async function fetchRemoteModule(url: string): Promise<RemoteModuleFetchResult> {
        for (let attempt = 1; attempt <= HTTP_MODULE_FETCH_MAX_ATTEMPTS; attempt += 1) {
          const response = await fetchRemoteModuleAttempt(url);
          if (!shouldRetryFetch(response.status) || attempt === HTTP_MODULE_FETCH_MAX_ATTEMPTS) {
            return response;
          }

          logger.warn(
            `[http] fetch attempt ${attempt} failed ${
              describeRemoteModuleUrl(url)
            } ${response.status}; retrying`,
          );
          await sleep(HTTP_MODULE_FETCH_RETRY_DELAY_MS * attempt);
        }

        return { ok: false, remote: false, status: HTTP_NETWORK_CONNECT_TIMEOUT, url };
      }

      build.onResolve({ filter: /^https?:\/\//i }, (args) => ({
        path: args.path,
        namespace: "http-url",
      }));

      build.onResolve({ filter: /^react\/(jsx-runtime|jsx-dev-runtime)$/ }, (args) => {
        const runtime = args.path.split("/")[1];
        const reactUrl = `https://esm.sh/react@18/${runtime}`;
        logger.debug(`[http] map '${args.path}' -> '${reactUrl}'`);
        return { path: reactUrl, namespace: "http-url" };
      });

      // Node.js built-in modules — mark as external so they resolve at runtime
      // via Deno's node: compat layer or Node.js itself. Post-processing in
      // rewriteExternalImports converts bare names to node: prefix for Deno.
      const nodeBuiltinPattern =
        /^(node:|assert$|buffer$|child_process$|cluster$|crypto$|dgram$|dns$|events$|fs$|http$|http2$|https$|net$|os$|path$|perf_hooks$|querystring$|readline$|stream$|string_decoder$|tls$|tty$|url$|util$|v8$|vm$|worker_threads$|zlib$)/;

      build.onResolve({ filter: nodeBuiltinPattern }, (args) => {
        nodeMapped.push({
          from: args.path,
          to: args.path.startsWith("node:") ? args.path : `node:${args.path}`,
        });
        return { path: args.path, external: true };
      });

      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace !== "http-url") return undefined;

        try {
          const resolved = new URL(args.path, args.importer).toString();
          resolvedUrls.push(resolved);
          return { path: resolved, namespace: "http-url" };
        } catch (_) {
          /* expected: relative URL resolution may fail */
          return undefined;
        }
      });

      build.onLoad({ filter: /.*/, namespace: "http-url" }, async (args) => {
        let requestUrl = args.path;

        try {
          const u = new URL(args.path);

          if (!isAllowedRemoteHost(u, allowedHosts)) {
            const remediation =
              `Add "${u.origin}" to security.remoteHosts in veryfront.config.(ts|js) or replace with an approved CDN (e.g., https://esm.sh).`;
            return {
              errors: [
                {
                  text: `Remote import blocked by allow-list: ${u.origin}. ${remediation}`,
                  detail: createApiImportRejection(
                    `Remote import blocked by allow-list: ${u.origin}. ${remediation}`,
                  ),
                } as Message,
              ],
            };
          }

          // These two bundles exceed the source analysis budget or use computed
          // reads it cannot verify. Only match the two confirmed major URLs.
          // Pinned versions and other paths can serve different code.
          if (
            opts.hostExecution && u.origin === "https://esm.sh" &&
            (u.pathname === "/zod@3" || u.pathname === "/zod@4")
          ) {
            const dependency = u.pathname.slice(1);
            const text = `Veryfront cannot validate the remote bundle for esm.sh/${dependency}. ` +
              "Remove any import map entry that maps `zod` to esm.sh. " +
              `Run \`npm install ${dependency}\` in your project and use \`import { z } from "zod"\`.`;
            return { errors: [{ text, detail: createApiImportRejection(text) }] };
          }

          if (u.hostname === "esm.sh") {
            if (u.pathname.includes("/denonext/")) {
              u.pathname = u.pathname.replace("/denonext/", "/");
            }
            u.searchParams.set("target", ESM_SH_REMOTE_TARGET);
            u.searchParams.set("bundle", "true");
            logger.debug(
              `[http] esm.sh rewrite: ${describeRemoteModuleUrl(args.path)} -> ${
                describeRemoteModuleUrl(u.toString())
              }`,
            );
            requestUrl = u.toString();
          }
        } catch (e) {
          logger.warn("API URL parse failed", e);
        }

        // A newer-format lockfile keeps failing the load loudly; an unreadable
        // or malformed lockfile degrades to a cache miss with a logged remedy.
        const lockfileEntry = lockfile ? await getLockfileEntryForBuild(lockfile, args.path) : null;

        if (lockfileEntry) {
          logger.debug(`[http] lockfile hit: ${describeRemoteModuleUrl(args.path)}`);
          try {
            const res = await fetchRemoteModule(lockfileEntry.resolved);
            if (res.ok) {
              const text = res.text;
              const integrity = await computeIntegrity(text);

              if (integrity === lockfileEntry.integrity) {
                const loaded = await validateRemoteModuleSource(
                  text,
                  allowedHosts,
                  res.url,
                  resolveImportMetaSpecifier,
                  analyze,
                );
                return loaded;
              }

              if (strict) {
                return {
                  errors: [
                    {
                      text: `Integrity mismatch for ${
                        describeRemoteModuleUrl(args.path)
                      }: expected ${lockfileEntry.integrity}, got ${integrity}`,
                    } as Message,
                  ],
                };
              }

              logger.warn(
                `[http] integrity mismatch, refetching: ${describeRemoteModuleUrl(args.path)}`,
              );
            } else {
              return fetchDiagnostic(lockfileEntry.resolved, res, true);
            }
          } catch (error) {
            if (error instanceof OutboundRequestBlockedError) throw error;
            // The fetch succeeded and the validator refused the source: report
            // the refusal itself, not "failed to fetch". Suppressing the Sentry
            // capture is only correct while the user still gets the reason and
            // the remedy in the response.
            const rejected = isApiImportRejection(error);
            return {
              errors: [{
                text: rejected
                  ? (error as Error).message
                  : `Failed to fetch locked remote module ${
                    describeRemoteModuleUrl(lockfileEntry.resolved)
                  }`,
                detail: rejected ? error : undefined,
              } as Message],
            };
          }
        }

        let res: RemoteModuleFetchResult;
        try {
          res = await fetchRemoteModule(requestUrl);
        } catch (error) {
          if (error instanceof OutboundRequestBlockedError) {
            return {
              errors: [{
                text: error.message,
                detail: isApiImportRejection(error) ? error : undefined,
              } as Message],
            };
          }
          throw error;
        }

        if (!res.ok) {
          logger.error(
            `[http] fetch failed ${describeRemoteModuleUrl(requestUrl)} ${res.status}`,
          );
          return fetchDiagnostic(args.path, res);
        }

        const text = res.text;
        const resolvedUrl = res.url;
        const integrity = await computeIntegrity(text);
        const loaded = await validateRemoteModuleSource(
          text,
          allowedHosts,
          resolvedUrl,
          resolveImportMetaSpecifier,
          analyze,
        );

        await persistLockfileEntry(args.path, {
          resolved: resolvedUrl,
          integrity,
          fetchedAt: new Date().toISOString(),
        });
        return loaded;
      });

      logger.debug(
        `[API][http] resolvedUrls: ${resolvedUrls.length}, nodeMapped: ${nodeMapped.length}`,
      );
    },
  };
}
