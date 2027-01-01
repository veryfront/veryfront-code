/**
 * esm.sh as the build-time source of the dependency store.
 *
 * Used only when a dependency is not stored yet: once to learn which exact
 * version a range or tag selects, and once to fetch that version and bundle it
 * into a single ES module. React stays an import of that module, so whatever
 * links the module decides which React instance it runs against.
 *
 * @module transforms/dependency-store/esm-sh-source
 */
import { buildEsmShUrl } from "#veryfront/transforms/import-rewriter/url-builder.ts";
import { SERVER_ESM_TARGET } from "#veryfront/transforms/esm/http-cache-helpers.ts";
import {
  HttpModuleBodyEncodingError,
  HttpModuleBodyError,
  HttpModuleBodyTooLargeError,
  readHttpModuleText,
} from "#veryfront/transforms/shared/http-module-response.ts";
import {
  recordRemoteFetchFailure,
  remoteFetchMessage,
} from "#veryfront/errors/api-import-rejection.ts";
import {
  guardedOutboundFetch,
  OutboundRequestBlockedError,
} from "#veryfront/security/http/outbound-fetch.ts";
import {
  HTTP_MODULE_FETCH_TIMEOUT_MS,
  HTTP_NETWORK_CONNECT_TIMEOUT,
} from "#veryfront/utils/constants/http.ts";
import { MAX_BUNDLE_CHUNK_SIZE_BYTES } from "#veryfront/utils/constants/buffers.ts";
import {
  type ImportMetaLocator,
  type ImportMetaSites,
  rewriteImportMetaLocations,
} from "#veryfront/routing/api/module-loader/source-capability-analyzer.ts";
import { getProjectBuildLimiter } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { NODE_BUILTINS } from "#veryfront/transforms/import-rewriter/route-adapter.ts";
import { restrictedRuntimeModuleReason } from "#veryfront/routing/api/module-loader/http-validator.ts";
import { rangeAdmitsVersion } from "#veryfront/platform/compat/semver.ts";
import type { Plugin } from "veryfront/extensions/bundler";
import {
  type DependencyRequest,
  type DependencySource,
  dependencyUnavailableError,
  describeDependency,
  isDependencyUnavailableError,
} from "./store.ts";

const ESM_SH_ORIGIN = "https://esm.sh";
const SOURCE_NAMESPACE = "vf-dependency-source";
const FETCH_ATTEMPTS = 3;
const FETCH_RETRY_DELAY_MS = 100;
/**
 * Names the build rules below: the registry parameters (`bundle`, the default
 * target, which packages stay external) and how the registry's modules are
 * bundled into one. Bump it with any change to them, so servers running the
 * old and the new rules during a rolling deploy never share a module.
 */
export const ESM_SH_BUILDER_VERSION = "esm-sh.3";

/** A string as source text that is also inert inside markup or a line-based reader. */
function sourceStringLiteral(value: string): string {
  return JSON.stringify(value).replace(
    /[<>/\u2028\u2029]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * What a static `import.meta.resolve(specifier)` becomes in a bundled registry
 * module. A path or URL resolves against the module's own URL. A package name
 * has nothing to resolve against: loaded from the registry by URL, the call
 * throws, and packages guard it for that reason, so it still throws here
 * instead of failing the whole build.
 */
function bundledImportMetaResolveCall(specifier: string, moduleUrl: string): string {
  if (/^(?:\.\.?\/|\/|[A-Za-z][A-Za-z\d+.-]*:)/.test(specifier)) {
    try {
      return sourceStringLiteral(new URL(specifier, moduleUrl).href);
    } catch {
      // Not a URL after all: it throws like any other unresolvable specifier.
    }
  }
  return `(() => { throw new TypeError("A package name cannot be resolved from a bundled dependency"); })()`;
}

/**
 * What a module does with `import.meta` that bundling cannot keep, or null.
 *
 * A resolve call without exactly one argument is located as one with a missing
 * argument. Rewriting it would drop the arguments it does have, so it is one.
 */
function refusedImportMetaUse(located: ImportMetaSites | null): string | null {
  if (located === null) return "its source cannot be parsed";
  for (const site of located.sites) {
    if (site.kind === "object") return "it uses the import.meta object itself";
    if (site.kind === "resolve-reference") return "it uses import.meta.resolve without calling it";
    if (site.kind !== "resolve-call" || site.argument.kind === "static") continue;
    return site.argument.kind === "missing"
      ? "it calls import.meta.resolve without exactly one argument"
      : "it calls import.meta.resolve with an argument that is not a fixed string";
  }
  return located.unsupported ? UNLOCATED_IMPORT_META_USE : null;
}

const UNLOCATED_IMPORT_META_USE = "it uses a form of import.meta that is not supported";

/**
 * Write a registry module's `import.meta` uses out for bundling, which erases
 * the module's own URL. Rejects, naming the use, when one cannot be kept.
 */
async function bindImportMeta(
  text: string,
  moduleUrl: string,
  request: DependencyRequest,
  locateImportMeta: ImportMetaLocator,
): Promise<string> {
  let refused: string | null = null;
  const rewritten = await rewriteImportMetaLocations(
    text,
    moduleUrl,
    undefined,
    bundledImportMetaResolveCall,
    undefined,
    undefined,
    async (source) => {
      const located = await locateImportMeta(source);
      refused = refusedImportMetaUse(located);
      return refused === null ? located : null;
    },
  );
  if (rewritten !== null) return rewritten;
  throw dependencyUnavailableError(
    `Dependency ${
      describeDependency(request)
    } uses import.meta in a way that cannot be kept when it is bundled: ${
      refused ?? UNLOCATED_IMPORT_META_USE
    }. Use another version of ${request.name}, or another package.`,
  );
}

const BUILTIN_MODULES: ReadonlySet<string> = new Set(NODE_BUILTINS);
/** The `node:` name of a built-in module, with or without the prefix, or null. */
function builtinModuleOf(specifier: string): string | null {
  if (specifier.startsWith("node:")) return specifier;
  return BUILTIN_MODULES.has(specifier) ? `node:${specifier}` : null;
}

/** Packages every linked module must share one instance of. */
const SHARED_PEERS = ["react", "react-dom"] as const;

export interface RegistryResponse {
  readonly status: number;
  /** The `x-esm-path` header: the build path, which names the exact version. */
  readonly buildPath: string | null;
  readonly text: string;
}

/** Fetch one module from the registry. Rejects only when it is unreachable. */
export type RegistryFetch = (url: string) => Promise<RegistryResponse>;

function isRetryable(status: number): boolean {
  return status === 429 || status >= 500;
}

class RegistryRequestError extends Error {
  constructor(cause: unknown) {
    super("Registry request failed", { cause });
    this.name = cause instanceof Error ? cause.name : typeof cause;
  }
}

async function fetchOnce(url: string): Promise<RegistryResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HTTP_MODULE_FETCH_TIMEOUT_MS);
  let dispatched = false;
  try {
    const response = await guardedOutboundFetch(url, {
      headers: { "user-agent": "Mozilla/5.0 Veryfront/1.0" },
      signal: controller.signal,
      redirect: "follow",
    }, {
      onRequestDispatched() {
        dispatched = true;
      },
      authorizeUrl(target: URL): void {
        if (target.origin !== ESM_SH_ORIGIN) {
          throw dependencyUnavailableError("Dependency source redirected to another host");
        }
      },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, buildPath: null, text: "" };
    }
    return {
      status: response.status,
      buildPath: response.headers.get("x-esm-path"),
      text: await readHttpModuleText(response, MAX_BUNDLE_CHUNK_SIZE_BYTES, controller.signal),
    };
  } catch (error) {
    if (
      !dispatched || error instanceof OutboundRequestBlockedError ||
      error instanceof HttpModuleBodyError || isDependencyUnavailableError(error)
    ) throw error;
    throw new RegistryRequestError(error);
  } finally {
    clearTimeout(timeout);
  }
}

export const fetchFromEsmSh: RegistryFetch = async (url) => {
  let lastError: unknown;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchOnce(url);
      if (!isRetryable(response.status) || attempt === FETCH_ATTEMPTS) return response;
    } catch (error) {
      // What the source sent is wrong, and asking again gets the same answer.
      const final = isDependencyUnavailableError(error) || error instanceof HttpModuleBodyError;
      if (final || attempt === FETCH_ATTEMPTS) throw error;
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, FETCH_RETRY_DELAY_MS * attempt));
  }
  throw lastError;
};

/** The registry URL of a request's bundled entry module. */
export function dependencyEntryUrl(request: DependencyRequest): string {
  const params = new URLSearchParams(request.query);
  const target = params.get("target") ?? SERVER_ESM_TARGET;
  const external = new Set((params.get("external") ?? "").split(",").filter(Boolean));
  for (const peer of SHARED_PEERS) {
    // Only a peer's own entry module contains the peer. Its subpaths import it.
    if (peer !== request.name || request.subpath !== "") external.add(peer);
  }
  for (const managed of ["target", "external", "bundle"]) params.delete(managed);
  const rest = params.toString();
  const url = buildEsmShUrl(
    request.name,
    request.version ?? undefined,
    request.subpath || undefined,
    { target, external: [...external] },
  );
  const parameters = rest ? `&${rest}` : "";
  return `${url}&bundle${parameters}`;
}

/**
 * The version in the first `/<name>@<version>/` path of `text`. The name has
 * to start the path: `/@scope/foo@2.0.0/` is not a path of `foo`.
 */
function exactVersionIn(text: string | null, name: string): string | null {
  if (!text) return null;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const path = new RegExp(`(?:^|[^\\w@./~-])/${escaped}@([^/\\s"'*]+)`);
  return path.exec(text)?.[1] ?? null;
}

/** Dependency builds share one place in the analysis workers' round-robin. */
const DEPENDENCY_BUILD_KEY = "dependency-store";

export function createEsmShDependencySource(
  options: {
    fetch?: RegistryFetch;
    /** Bytes of registry modules one build may read before it is stopped. */
    maxBuildBytes?: number;
    /**
     * Where a module's `import.meta` reads are found. Defaults to the
     * server's analysis workers: the parse is synchronous CPU work on a
     * module of up to megabytes, and dependencies are built on the server
     * every project shares.
     */
    locateImportMeta?: ImportMetaLocator;
  } = {},
): DependencySource {
  const fetchModule = options.fetch ?? fetchFromEsmSh;
  const locateImportMeta: ImportMetaLocator = options.locateImportMeta ??
    ((source) => getProjectBuildLimiter().sharedImportMetaLocator(DEPENDENCY_BUILD_KEY)(source));

  async function fetchText(url: string, request: DependencyRequest): Promise<RegistryResponse> {
    const label = describeDependency(request);
    let response: RegistryResponse;
    try {
      response = await fetchModule(url);
    } catch (error) {
      if (isDependencyUnavailableError(error)) throw error;
      if (error instanceof HttpModuleBodyTooLargeError) {
        throw dependencyUnavailableError(
          `Dependency ${label} has a module over the ${error.maxBytes}-byte limit for one dependency`,
        );
      }
      if (error instanceof HttpModuleBodyEncodingError) {
        throw dependencyUnavailableError(
          `Dependency ${label} has a module that is not valid UTF-8 text`,
        );
      }
      const failure = dependencyUnavailableError(
        `Dependency ${label} is not in the dependency store and its build source is ` +
          `unreachable (${error instanceof Error ? error.name : typeof error})`,
      );
      throw error instanceof RegistryRequestError
        ? recordRemoteFetchFailure(failure, url, HTTP_NETWORK_CONNECT_TIMEOUT)
        : failure;
    }
    if (response.status < 200 || response.status >= 300) {
      const message = response.status === 404
        ? `Dependency ${label} was not found (404)`
        : `Dependency ${label} is not in the dependency store and its build source answered ${response.status}`;
      throw recordRemoteFetchFailure(dependencyUnavailableError(message), url, response.status);
    }
    return response;
  }

  function sourcePlugin(request: DependencyRequest): Plugin {
    const limit = options.maxBuildBytes ?? Number.POSITIVE_INFINITY;
    let read = 0;
    return {
      name: "vf-dependency-source",
      setup(build): void {
        build.onResolve({ filter: /.*/ }, (args) => {
          const builtin = builtinModuleOf(args.path);
          if (builtin !== null) {
            // Here, before bundling: a `require` of one is rewritten by it.
            const restricted = restrictedRuntimeModuleReason(builtin);
            if (restricted) {
              return {
                errors: [{ text: `Dependency ${describeDependency(request)} is ${restricted}` }],
              };
            }
            return { path: args.path, external: true };
          }
          const fromRegistry = args.namespace === SOURCE_NAMESPACE;
          const isPath = /^(?:https?:\/\/|\/|\.\.?\/)/i.test(args.path);
          // A bare import is a peer the linking build resolves.
          if (!isPath) return { path: args.path, external: true };
          const url = new URL(args.path, fromRegistry ? args.importer : undefined);
          if (url.origin !== ESM_SH_ORIGIN) {
            return {
              errors: [{ text: `Dependency ${describeDependency(request)} imports another host` }],
            };
          }
          return { path: url.href, namespace: SOURCE_NAMESPACE };
        });
        build.onLoad({ filter: /.*/, namespace: SOURCE_NAMESPACE }, async (args) => {
          try {
            const { text } = await fetchText(args.path, request);
            read += new TextEncoder().encode(text).byteLength;
            if (read > limit) {
              throw dependencyUnavailableError(
                `Dependency ${
                  describeDependency(request)
                } is over the ${limit}-byte limit for the modules of one dependency`,
              );
            }
            const contents = await bindImportMeta(text, args.path, request, locateImportMeta);
            return { contents, loader: "js" };
          } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            return { errors: [{ text, detail: remoteFetchMessage(error) ? error : undefined }] };
          }
        });
      },
    };
  }

  return {
    builderVersion: ESM_SH_BUILDER_VERSION,

    async resolveVersion(request) {
      const response = await fetchText(dependencyEntryUrl(request), request);
      const version = exactVersionIn(response.buildPath, request.name) ??
        exactVersionIn(response.text, request.name);
      if (version === null) {
        throw dependencyUnavailableError(
          `Dependency ${describeDependency(request)} did not resolve to an exact version`,
        );
      }
      // A tag such as `latest` is not a range and admits any version.
      if (request.version !== null && rangeAdmitsVersion(request.version, version) === false) {
        throw dependencyUnavailableError(
          `Dependency ${
            describeDependency(request)
          } resolved to ${version}, outside the requested ${request.version}`,
        );
      }
      return version;
    },

    async build(request) {
      const { build } = await import("veryfront/extensions/bundler");
      try {
        const result = await build({
          entryPoints: [dependencyEntryUrl(request)],
          bundle: true,
          write: false,
          format: "esm",
          platform: "neutral",
          target: "es2022",
          logLevel: "silent",
          plugins: [sourcePlugin(request)],
        });
        const code = result.outputFiles?.[0]?.text;
        if (code === undefined) throw new Error("the bundler produced no module");
        return code;
      } catch (error) {
        if (isDependencyUnavailableError(error)) throw error;
        const errors = (error as { errors?: Array<{ text?: string; detail?: unknown }> }).errors;
        if (errors?.length && errors.every(({ detail }) => remoteFetchMessage(detail))) {
          throw errors[0]!.detail;
        }
        const first = errors?.[0]?.text;
        throw dependencyUnavailableError(
          first ??
            `Dependency ${describeDependency(request)} could not be bundled: ${
              error instanceof Error ? error.message : String(error)
            }`,
        );
      }
    },
  };
}
