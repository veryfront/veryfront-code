import { MiddlewarePipeline } from "#veryfront/middleware/core/pipeline/index.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import { COMPILATION_ERROR } from "#veryfront/errors";
import { isVirtualFilesystem } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { wrapWithCurrentContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { isNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import { dirname, join, normalize } from "#veryfront/compat/path/index.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import type { BundlerPlugin } from "veryfront/extensions/bundler";
import { cors } from "#veryfront/security";
import { getBaseLogger, type RequestContext, runWithRequestContextAsync } from "#veryfront/utils";
import { getEsbuildLoader, getExtension, isWithinDirectory } from "#veryfront/utils/path-utils.ts";
import { generateRequestId } from "#veryfront/utils/request-id.ts";
import { splitSpecifierSuffix } from "#veryfront/transforms/shared/specifier-suffix.ts";
import { isExplicitHostProjectCodeExecutionAllowed } from "#veryfront/security/project-locality.ts";

export type MiddlewareFunction = MiddlewareHandler;

interface MiddlewareLoadOptions {
  throwOnError?: boolean;
  /** Explicit host-owned capability for a trusted local or dedicated runtime. */
  allowHostProjectCodeExecution?: boolean;
}

/**
 * Internal control signal used when project middleware exists but the current
 * runtime is not permitted to evaluate it in the host process.
 */
export class ProjectMiddlewareHostExecutionDeniedError extends TypeError {
  constructor() {
    super("Project middleware host loading requires explicit trusted-local execution");
    this.name = "ProjectMiddlewareHostExecutionDeniedError";
  }
}

const baseLogger = getBaseLogger("SERVER");

const logger = baseLogger.component("middleware");

function createRequestLoggerMiddleware(): MiddlewareFunction {
  return async (c, next) => {
    const start = performance.now();
    const { pathname } = new URL(c.req.url);
    const method = c.req.method;
    const incomingId = c.req.headers.get("x-request-id") ?? "";
    const requestId = generateRequestId(incomingId);

    const host = c.req.headers.get("host") ?? "";
    const domain = host.replace(/:\d+$/, "");
    const projectSlug = c.req.headers.get("x-project-slug") ?? undefined;
    const projectId = c.req.headers.get("x-project-id") ?? undefined;
    const releaseId = c.req.headers.get("x-release-id") ?? undefined;
    const branchId = c.req.headers.get("x-branch-id") ?? undefined;
    const branchName = c.req.headers.get("x-branch-name") ?? undefined;

    const reqLogger = logger.child({
      requestId,
      request_url: c.req.url,
      domain,
      project_slug: projectSlug,
      project_id: projectId,
      release_id: releaseId,
      branch_id: branchId,
      branch_name: branchName,
      pathname,
    });

    c.var.requestId = requestId;
    c.var.logger = reqLogger;

    const requestContext: RequestContext = {
      logger: reqLogger,
      requestId,
      projectSlug,
      projectId,
      domain,
    };

    return runWithRequestContextAsync(requestContext, async () => {
      try {
        await enrichSpanWithRequestInfo(method, pathname, requestId);
        reqLogger.debug(`${method} ${pathname} started`);
      } catch (_) {
        /* expected: OpenTelemetry may not be available in dev */
      }

      let response: Response | undefined;
      try {
        response = await next();
      } catch (error) {
        const durationMs = Math.round(performance.now() - start);
        reqLogger.error(`${method} ${pathname} failed`, { durationMs }, error);
        throw error;
      }

      const durationMs = Math.round(performance.now() - start);

      if (response && response.status !== 101) {
        response.headers.set("x-request-id", requestId);
      }

      try {
        reqLogger.debug(`${method} ${pathname} completed`, {
          status: response?.status ?? 0,
          durationMs,
        });
      } catch (_) {
        /* expected: logging may fail in edge cases */
      }

      return response;
    });
  };
}

/**
 * Whether a project without the host-execution capability may have this
 * middleware file. `exists()` may answer `false` for a path it could not look
 * up, so only a not-found answer counts as absent.
 */
async function mayHaveMiddleware(path: string, adapter: RuntimeAdapter): Promise<boolean> {
  try {
    await adapter.fs.stat(path);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    logger.warn("Project middleware could not be looked up", {
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

export async function loadMiddlewareFile(
  projectDir: string,
  adapter: RuntimeAdapter,
  options: MiddlewareLoadOptions = {},
): Promise<MiddlewareFunction[]> {
  const middlewareFiles = ["middleware.ts", "middleware.js", "middleware.mjs"];
  const allowHostExecution = isExplicitHostProjectCodeExecutionAllowed(options);

  for (const middlewareFile of middlewareFiles) {
    const middlewarePath = join(projectDir, middlewareFile);
    // Shared runtimes may inspect project-scoped metadata to determine that no
    // middleware exists, but they must never read or evaluate a discovered
    // middleware module in the host process.
    if (!allowHostExecution) {
      if (!(await mayHaveMiddleware(middlewarePath, adapter))) continue;
      throw new ProjectMiddlewareHostExecutionDeniedError();
    }
    if (!(await adapter.fs.exists(middlewarePath))) continue;

    try {
      logger.debug(`Loading ${middlewareFile}`);

      // Transpile via the embedded esbuild before importing, for both FS kinds.
      // A `deno compile` binary does not transpile an external on-disk `.ts` at
      // import time, so a raw `import(middleware.ts)` throws on TS syntax and
      // takes down every route. The virtual-FS path already transpiled; the
      // real-FS path now does too (writing the output adjacent to the source so
      // its bare/relative imports resolve identically to the original file).
      return isVirtualFilesystem(adapter.fs)
        ? await loadMiddlewareFromVirtualFS(
          middlewarePath,
          adapter,
          options.throwOnError === true,
          middlewareFile,
        )
        : await loadMiddlewareFromRealFS(
          middlewarePath,
          adapter,
          options.throwOnError === true,
          middlewareFile,
        );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.warn(`Failed to load ${middlewareFile}: ${errorMessage}`);
      if (options.throwOnError) throw error;
    }
  }

  return [];
}

/**
 * Transpile a middleware source file to ESM JavaScript via the embedded esbuild.
 * A `deno compile` binary cannot transpile an external `.ts` at import time, so
 * middleware is always transpiled to JS before it is imported.
 */
const VIRTUAL_PROJECT_NAMESPACE = "veryfront-project-middleware";
/**
 * Same probe order as the project import resolver (`transforms/esm/import-parser.ts`).
 * JSON is only resolved when the specifier names the file explicitly.
 */
const SOURCE_MODULE_EXTENSIONS = [
  ".tsx",
  ".ts",
  ".mts",
  ".cts",
  ".jsx",
  ".js",
  ".mjs",
  ".cjs",
];
/** Loaders for extensions the shared `getEsbuildLoader` does not cover. */
const VIRTUAL_MODULE_LOADERS: Record<string, "ts" | "json"> = {
  ".mts": "ts",
  ".cts": "ts",
  ".json": "json",
};
/** Extensions that name a file exactly; only source ones fall back to alternatives. */
const HAS_EXTENSION_RE = /\.(?:tsx?|jsx?|mjs|cjs|mts|cts|mdx?|css|json)$/;
/** Authored source extensions that may name another source (`./auth.js` -> `auth.ts`). */
const SOURCE_SPECIFIER_EXTENSION_RE = /\.(?:tsx?|jsx?|mjs)$/;

async function isVirtualFile(path: string, adapter: RuntimeAdapter): Promise<boolean> {
  if (!(await adapter.fs.exists(path))) return false;
  return (await adapter.fs.stat(path)).isFile;
}

async function resolveVirtualModulePath(
  path: string,
  adapter: RuntimeAdapter,
): Promise<string | undefined> {
  if (await isVirtualFile(path, adapter)) return path;

  const sourceSpecifier = SOURCE_SPECIFIER_EXTENSION_RE.test(path);
  if (HAS_EXTENSION_RE.test(path) && !sourceSpecifier) return undefined;

  const base = sourceSpecifier ? path.replace(SOURCE_SPECIFIER_EXTENSION_RE, "") : path;
  const candidates = [
    ...SOURCE_MODULE_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...SOURCE_MODULE_EXTENSIONS.map((extension) => join(base, `index${extension}`)),
  ];

  for (const candidate of candidates) {
    if (await isVirtualFile(candidate, adapter)) return candidate;
  }

  return undefined;
}

/**
 * Map a middleware import specifier to a path inside the project, or return
 * undefined for package and framework specifiers. Root-absolute imports and
 * the `@/` alias are project-relative, never host paths.
 */
function toProjectModulePath(
  specifier: string,
  importer: string,
  projectDir: string,
): string | undefined {
  if (specifier.startsWith(".")) return normalize(join(dirname(importer), specifier));
  if (specifier.startsWith("@/")) return normalize(join(projectDir, specifier.slice(2)));
  if (specifier.startsWith("/")) return normalize(join(projectDir, specifier));
  return undefined;
}

function getVirtualModuleLoader(path: string): "tsx" | "jsx" | "ts" | "js" | "json" {
  return VIRTUAL_MODULE_LOADERS[getExtension(path).toLowerCase()] ?? getEsbuildLoader(path);
}

/**
 * Resolve project-local middleware imports through the runtime adapter.
 *
 * A virtual filesystem cannot be mounted into the host's temporary directory
 * used for the transpiled entry module. Bundle only project-local modules from
 * the adapter and leave framework/package imports external so they continue to
 * resolve in the server runtime. Project-local imports never fall back to the
 * host filesystem.
 */
function createVirtualProjectMiddlewarePlugin(
  projectDir: string,
  adapter: RuntimeAdapter,
): BundlerPlugin {
  return {
    name: "veryfront-project-middleware-files",
    setup(build) {
      // esbuild invokes plugin callbacks outside the caller's AsyncLocalStorage
      // context; re-enter it so MultiProjectFSAdapter can select the project.
      build.onResolve(
        { filter: /.*/ },
        wrapWithCurrentContext(async (args) => {
          const importer = args.importer || join(projectDir, "middleware.ts");
          // A query or fragment is not part of the file path; keep it separate.
          const { path: specifierPath, suffix } = splitSpecifierSuffix(args.path);
          const candidate = toProjectModulePath(specifierPath, importer, projectDir);
          // Suffixes can carry credentials; keep them out of logged diagnostics.
          const reported = suffix === "" ? specifierPath : `${specifierPath}<redacted suffix>`;

          // Keep the existing runtime resolution contract for package and
          // framework imports. The host can resolve these after bundling.
          if (candidate === undefined) return { path: args.path, external: true };

          if (!isWithinDirectory(projectDir, candidate)) {
            return {
              errors: [{ text: `Middleware import "${reported}" is outside the project root` }],
            };
          }

          const resolved = await resolveVirtualModulePath(candidate, adapter);
          if (resolved) {
            return {
              path: resolved,
              namespace: VIRTUAL_PROJECT_NAMESPACE,
              ...(suffix ? { suffix } : {}),
            };
          }

          return {
            errors: [{ text: `Could not resolve middleware import "${reported}"` }],
          };
        }),
      );

      build.onLoad(
        { filter: /.*/, namespace: VIRTUAL_PROJECT_NAMESPACE },
        wrapWithCurrentContext(async (args) => {
          const content = await adapter.fs.readFile(args.path);
          const source = typeof content === "string" ? content : new TextDecoder().decode(content);

          return {
            contents: source,
            loader: getVirtualModuleLoader(args.path),
            resolveDir: dirname(args.path),
          };
        }),
      );
    },
  };
}

async function transpileMiddlewareSource(
  source: string,
  middlewarePath: string,
  adapter?: RuntimeAdapter,
): Promise<string> {
  const loader = getEsbuildLoader(middlewarePath);

  const { build } = await import("veryfront/extensions/bundler");
  const result = await build({
    bundle: adapter !== undefined,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    jsx: "automatic",
    jsxImportSource: "react",
    ...(adapter
      ? { plugins: [createVirtualProjectMiddlewarePlugin(dirname(middlewarePath), adapter)] }
      : {}),
    stdin: {
      contents: source,
      loader,
      resolveDir: dirname(middlewarePath),
      sourcefile: middlewarePath,
    },
  });

  const firstError = result.errors?.[0]?.text;
  if (firstError) {
    throw COMPILATION_ERROR.create({ detail: `Failed to transpile middleware: ${firstError}` });
  }

  return result.outputFiles?.[0]?.text ?? "export default []";
}

async function loadMiddlewareFromVirtualFS(
  middlewarePath: string,
  adapter: RuntimeAdapter,
  strictExport: boolean,
  sourceFile = "middleware.ts",
): Promise<MiddlewareFunction[]> {
  const fs = createFileSystem();

  const content = await adapter.fs.readFile(middlewarePath);
  const source = typeof content === "string" ? content : new TextDecoder().decode(content);
  const js = await transpileMiddlewareSource(source, middlewarePath, adapter);

  const tempDir = await fs.makeTempDir({ prefix: "vf-middleware-" });
  const tempFile = join(tempDir, "middleware.mjs");

  try {
    await fs.writeTextFile(tempFile, js);
    const middlewareModule = await import(`file://${tempFile}?v=${Date.now()}`);
    return normalizeMiddlewareExport(middlewareModule, strictExport, sourceFile);
  } finally {
    await fs.remove(tempDir, { recursive: true });
  }
}

/**
 * Load a real-filesystem middleware file. Transpiles to ESM JS and imports the
 * output from a temp file written ADJACENT to the source, so the middleware's
 * bare (`veryfront/middleware`) and relative imports resolve exactly as they
 * would when importing the original file. This is what lets a TypeScript root
 * `middleware.ts` load under the compiled binary, where a raw `import()` of a
 * `.ts` is not transpiled by the `deno compile` runtime.
 */
async function loadMiddlewareFromRealFS(
  middlewarePath: string,
  adapter: RuntimeAdapter,
  strictExport: boolean,
  sourceFile = "middleware.ts",
): Promise<MiddlewareFunction[]> {
  const fs = createFileSystem();

  const content = await adapter.fs.readFile(middlewarePath);
  const source = typeof content === "string" ? content : new TextDecoder().decode(content);
  const js = await transpileMiddlewareSource(source, middlewarePath);

  const tempFile = join(dirname(middlewarePath), `.vf-middleware-${crypto.randomUUID()}.mjs`);

  try {
    await fs.writeTextFile(tempFile, js);
    const middlewareModule = await import(`file://${tempFile}?v=${Date.now()}`);
    return normalizeMiddlewareExport(middlewareModule, strictExport, sourceFile);
  } finally {
    await fs.remove(tempFile).catch(() => {});
  }
}

/** Describe the shape of the default export that was rejected. */
function describeDefaultExport(exported: unknown): string {
  if (Array.isArray(exported)) {
    if (exported.length === 0) return `Found an empty default export array.`;
    const badIndex = exported.findIndex((value) => typeof value !== "function");
    if (badIndex >= 0) {
      return `Found a default export array with a non-function at index ${badIndex} ` +
        `(${typeof exported[badIndex]}).`;
    }
  }

  if (exported && typeof exported === "object") {
    const keys = Object.keys(exported as Record<string, unknown>);
    return keys.length > 0
      ? `Found a default export of type object with keys: ${keys.join(", ")}.`
      : `Found a default export of type object with no keys.`;
  }

  return `Found a default export of type ${typeof exported}.`;
}

/**
 * Explain what a root middleware file must export. When the module looks like it
 * was written for Next.js, say so, because that is overwhelmingly why this
 * fails. A bad root middleware takes down every route, so the message has
 * to be enough to fix the file without reading the source.
 */
function invalidMiddlewareExport(
  middlewareModule: unknown,
  sourceFile: string,
  exported: unknown,
): TypeError {
  const named = middlewareModule && typeof middlewareModule === "object"
    ? Object.keys(middlewareModule as Record<string, unknown>)
    : [];

  const looksLikeNext = named.includes("middleware") &&
    typeof (middlewareModule as { middleware?: unknown }).middleware === "function";

  const hasDefault = middlewareModule && typeof middlewareModule === "object" &&
    "default" in middlewareModule;

  const detail = looksLikeNext
    ? `Found a named "middleware" export, which is the Next.js convention. ` +
      `Veryfront expects a default export, and its middleware receives ` +
      `(c, next), where c is a context carrying c.req, not the Request itself.`
    : hasDefault
    ? describeDefaultExport(exported)
    : named.length > 0
    ? `Found export(s): ${named.join(", ")}.`
    : `The module has no usable export.`;

  return new TypeError(
    `Invalid middleware export in ${sourceFile}. ${detail}\n` +
      `Expected a default export that is a middleware function, or a non-empty ` +
      `array of them:\n\n` +
      `  export default async function middleware(c, next) {\n` +
      `    const response = await next();\n` +
      `    return response;\n` +
      `  }\n\n` +
      `See docs/guides/middleware.md.`,
  );
}

function normalizeMiddlewareExport(
  middlewareModule: unknown,
  strict = false,
  sourceFile = "middleware.ts",
): MiddlewareFunction[] {
  const exported = middlewareModule && typeof middlewareModule === "object" &&
      "default" in middlewareModule
    ? (middlewareModule as { default?: unknown }).default
    : middlewareModule;

  if (Array.isArray(exported)) {
    if (
      strict && (exported.length === 0 || exported.some((value) => typeof value !== "function"))
    ) {
      throw invalidMiddlewareExport(middlewareModule, sourceFile, exported);
    }
    return exported.filter((middleware): middleware is MiddlewareFunction =>
      typeof middleware === "function"
    );
  }

  if (typeof exported === "function") {
    return [exported as MiddlewareFunction];
  }

  if (strict) {
    throw invalidMiddlewareExport(middlewareModule, sourceFile, exported);
  }

  return [];
}

export async function setupMiddleware(
  pipeline: MiddlewarePipeline,
  config: VeryfrontConfig,
  requestHandler: (req: Request) => Promise<Response>,
): Promise<void> {
  pipeline.use(createRequestLoggerMiddleware());

  const corsConfig = config.security?.cors;
  if (corsConfig) {
    pipeline.use(cors(corsConfig === true ? {} : corsConfig));
  }

  pipeline.use((c) => requestHandler(c.req));
}

async function enrichSpanWithRequestInfo(
  method: string,
  pathname: string,
  requestId: string,
): Promise<void> {
  try {
    const { trace } = await import("#veryfront/observability/tracing/api-shim.ts");
    const span = trace.getActiveSpan();
    if (!span) return;

    span.setAttribute("http.route", pathname);
    span.setAttribute("veryfront.request_id", requestId);
    span.updateName(`${method} ${pathname}`);
  } catch (_) {
    /* expected: OpenTelemetry is optional */
  }
}
