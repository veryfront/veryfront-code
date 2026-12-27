/**
 * Report or refuse modules that are not part of the compiled server release.
 *
 * The compiled server embeds every module it needs. With the guard on, anything
 * else that the server process loads through `import`, `require` or a worker is
 * reported (`report`) or refused (`block`). Whether a module is embedded
 * decides, not its scheme: an embedded remote package is part of the release, a
 * file placed next to the embedded ones is not.
 *
 * The guard applies to the thread that installs it. Workers have their own
 * module loader, so only embedded worker scripts may start, and never the
 * project worker script: it belongs in the project process, which does not
 * install the guard.
 *
 * Not seen: WebAssembly compiled from bytes, native libraries opened directly,
 * `node:vm`, `Module.prototype._compile`, and other programs the server starts.
 *
 * @module security/module-load-guard
 */

import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CONFIG_INVALID } from "#veryfront/errors";
import { getHostEnvExcludingEnvFile } from "#veryfront/platform/compat/process.ts";
import { isCompiledBinary, serverLogger } from "#veryfront/utils";
import { HOST_PROJECT_EXECUTION_OVERRIDE_ENV } from "./host-execution-policy.ts";

export const MODULE_LOAD_GUARD_ENV = "VERYFRONT_MODULE_LOAD_GUARD";

export type ModuleLoadGuardMode = "off" | "report" | "block";

const logger = serverLogger.component("module-load-guard");

/** Read the mode from the host environment. An unknown value stops startup. */
export function readModuleLoadGuardMode(
  value: string | undefined = getHostEnvExcludingEnvFile(MODULE_LOAD_GUARD_ENV),
): ModuleLoadGuardMode {
  const mode = (value ?? "").trim().toLowerCase();
  if (mode === "" || mode === "off") return "off";
  if (mode === "report" || mode === "block") return mode;
  throw CONFIG_INVALID.create({
    detail: `${MODULE_LOAD_GUARD_ENV} must be off, report or block`,
  });
}

/** What a load outside the release looked like. Never holds a URL or a file name. */
export interface OutsideLoad {
  via: "import" | "require" | "worker";
  kind: "data" | "blob" | "remote" | "file" | "code" | "project-worker" | "other";
  /** Where a file is. */
  folder?: "release" | "temporary" | "other";
  /** The release module that asked for it, or "outside" for any other. */
  importer?: string;
}

export interface ModuleLoadGuardOptions {
  mode: "report" | "block";
  /** File URL of the folder that holds the embedded modules, with a trailing slash. */
  releaseRoot: string;
  /** Whether a file below the release root is embedded in this binary. */
  isEmbeddedFile: (path: string) => boolean;
  temporaryFolder: string;
  /** The script that evaluates project modules. */
  projectWorkerUrl: string;
  /** The module that stands in for `node:worker_threads`. */
  workerThreadsUrl: string;
  report: (load: OutsideLoad) => void;
}

interface HookContext {
  conditions?: readonly string[];
  parentURL?: string;
}
type ResolveResult = { url: string; format?: string | null; shortCircuit?: boolean };
type LoadResult = { source: null; format?: string; shortCircuit: true };

export interface ModuleLoadGuard {
  resolve(
    specifier: string,
    context: HookContext,
    next: (specifier: string, context: HookContext) => ResolveResult,
  ): ResolveResult;
  load(url: string, context: HookContext): LoadResult;
  /** Check a worker script and return the URL to start. */
  admitWorker(script: string | URL): string;
  /** Check a `node:worker_threads` script, which can also be a path or source code. */
  admitNodeWorker(script: string | URL, options?: { eval?: boolean }): string | URL;
}

const MAX_PENDING_IMPORTERS = 1_000;

export function createModuleLoadGuard(options: ModuleLoadGuardOptions): ModuleLoadGuard {
  const { mode, releaseRoot } = options;
  // The load hook does not say who asked, so remember it from the resolve hook.
  const importers = new Map<string, string>();

  const filePath = (url: string): string | undefined => {
    try {
      return fileURLToPath(url);
    } catch {
      // expected: not a file URL, or a path that no file can have
      return undefined;
    }
  };

  const projectWorkerPath = filePath(options.projectWorkerUrl);

  const isEmbedded = (url: string): boolean => {
    if (!url.startsWith(releaseRoot)) return false;
    const path = filePath(url);
    return path !== undefined && options.isEmbeddedFile(path);
  };

  const releaseImporter = (parentUrl: string | undefined): string =>
    parentUrl !== undefined && isEmbedded(parentUrl)
      ? parentUrl.slice(releaseRoot.length).replace(/[?#].*$/, "")
      : "outside";

  const describe = (url: string): Pick<OutsideLoad, "kind" | "folder"> => {
    if (url.startsWith("data:")) return { kind: "data" };
    if (url.startsWith("blob:")) return { kind: "blob" };
    if (/^https?:/.test(url)) return { kind: "remote" };
    if (!url.startsWith("file:")) return { kind: "other" };
    if (url.startsWith(releaseRoot)) return { kind: "file", folder: "release" };
    const path = filePath(url);
    return {
      kind: "file",
      folder: path !== undefined && isBelow(path, options.temporaryFolder) ? "temporary" : "other",
    };
  };

  const outside = (load: OutsideLoad): void => {
    options.report(load);
    if (mode === "block") {
      throw new TypeError("Refused to load a module that is not part of the server release");
    }
  };

  return {
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      const url = result.url;
      const via = context.conditions?.includes("require") ? "require" : "import";
      if (url === "node:worker_threads") {
        return via === "import" && context.parentURL !== options.workerThreadsUrl
          ? { url: options.workerThreadsUrl, shortCircuit: true }
          : result;
      }
      // The load hook never sees these two.
      if (url.startsWith("data:") || url.startsWith("blob:")) {
        outside({ via, ...describe(url), importer: releaseImporter(context.parentURL) });
      } else if (!url.startsWith("node:") && !isEmbedded(url)) {
        if (importers.size >= MAX_PENDING_IMPORTERS) importers.clear();
        importers.set(url, releaseImporter(context.parentURL));
      }
      return result;
    },

    load(url, context) {
      // For `require`, this result runs the default loader. The hook's own
      // default reads native and JSON files as source text and breaks them.
      const required = context.conditions?.includes("require") === true;
      const result: LoadResult = required
        ? { source: null, format: "builtin", shortCircuit: true }
        : { source: null, shortCircuit: true };
      if (url.startsWith("node:") || isEmbedded(url)) return result;
      const importer = importers.get(url);
      importers.delete(url);
      outside({
        via: required ? "require" : "import",
        ...describe(url),
        ...(importer === undefined ? {} : { importer }),
      });
      return result;
    },

    admitWorker(script) {
      const url = parseUrl(script);
      if (url === undefined) return String(script);
      if (filePath(url) === projectWorkerPath) {
        outside({ via: "worker", kind: "project-worker" });
      } else if (!isEmbedded(url)) {
        outside({ via: "worker", ...describe(url) });
      }
      return url;
    },

    admitNodeWorker(script, workerOptions) {
      if (workerOptions?.eval === true) {
        outside({ via: "worker", kind: "code" });
        return script;
      }
      const url = parseUrl(script) ?? pathToFileURL(String(script)).href;
      return new URL(this.admitWorker(url));
    },
  };
}

function isBelow(path: string, folder: string): boolean {
  // macOS reports the same folder with and without this prefix.
  const plain = (value: string) => value.replace(/^\/private\//, "/").replace(/[\\/]+$/, "");
  const root = plain(folder);
  const candidate = plain(path);
  return candidate.startsWith(`${root}/`) || candidate.startsWith(`${root}\\`) ||
    candidate.startsWith("/tmp/");
}

function parseUrl(value: string | URL): string | undefined {
  const text = String(value);
  // One letter before the colon is a Windows drive, not a scheme.
  return /^[a-z][a-z0-9+.-]+:/i.test(text) ? new URL(text).href : undefined;
}

const MAX_REPORTS = 100;

/** Log each distinct load once, up to a limit. */
export function createLoadReporter(
  mode: "report" | "block",
  log: Pick<typeof logger, "warn" | "error"> = logger,
): (load: OutsideLoad) => void {
  const seen = new Set<string>();
  const [write, message] = mode === "block"
    ? [log.error.bind(log), "Refused a module outside the server release"] as const
    : [log.warn.bind(log), "Loaded a module outside the server release"] as const;
  return (load) => {
    if (seen.size > MAX_REPORTS) return;
    const key = JSON.stringify([load.via, load.kind, load.folder, load.importer]);
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > MAX_REPORTS) {
      write("Too many different modules outside the server release, no more reports");
      return;
    }
    write(message, { ...load });
  };
}

export interface ModuleLoadGuardContext {
  /** The runtime serves more than its own project. */
  sharedRuntime: boolean;
  /** The server process may run project code itself. */
  hostExecutionAllowed: boolean;
}

/**
 * Why the guard cannot be installed here, or undefined when it can.
 *
 * A server that runs project code itself has to load modules that are not in
 * the release, and a server that runs from source has no embedded release.
 */
export function moduleLoadGuardObstacle(
  { sharedRuntime, hostExecutionAllowed }: ModuleLoadGuardContext,
  compiled: boolean = isCompiledBinary(),
): string | undefined {
  if (!sharedRuntime) return "it needs a shared runtime";
  if (hostExecutionAllowed) return `it needs ${HOST_PROJECT_EXECUTION_OVERRIDE_ENV} to be off`;
  if (!compiled) return "it needs the compiled server";
  return undefined;
}

type WorkerConstructor = typeof globalThis.Worker;
type NodeWorkerThreads = {
  default: { Worker: new (script: string | URL, options?: { eval?: boolean }) => object };
};
type NodeModule = {
  registerHooks?: (hooks: Pick<ModuleLoadGuard, "resolve" | "load">) => unknown;
};

let installed = false;

/**
 * Install the guard for the rest of the process, after startup has loaded the
 * server's own config and extensions. A mode that cannot apply stops startup
 * for `block` and is logged for `report`.
 */
export async function installModuleLoadGuard(
  context: ModuleLoadGuardContext,
  mode: ModuleLoadGuardMode = readModuleLoadGuardMode(),
): Promise<void> {
  if (mode === "off" || installed) return;
  const nodeModule = await import("node:module") as unknown as NodeModule;
  const obstacle = moduleLoadGuardObstacle(context) ??
    (typeof nodeModule.registerHooks === "function"
      ? undefined
      : "this runtime has no module hooks");
  if (obstacle !== undefined) {
    const detail = `${MODULE_LOAD_GUARD_ENV}=${mode} cannot apply: ${obstacle}`;
    if (mode === "block") throw CONFIG_INVALID.create({ detail });
    logger.warn(detail);
    return;
  }

  const workerThreadsUrl = new URL("./guarded-worker-threads.ts", import.meta.url).href;
  const guard = createModuleLoadGuard({
    mode,
    releaseRoot: new URL("../../", import.meta.url).href,
    // Below the release root, the compiled runtime's file system only has embedded files.
    isEmbeddedFile: (path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true,
    temporaryFolder: tmpdir(),
    projectWorkerUrl: new URL("./sandbox/worker-script.ts", import.meta.url).href,
    workerThreadsUrl,
    report: createLoadReporter(mode),
  });

  const NativeWorker = globalThis.Worker;
  const GuardedWorker = class Worker extends NativeWorker {
    constructor(script: string | URL, options?: WorkerOptions) {
      super(guard.admitWorker(script), options);
    }
  } as WorkerConstructor;
  const threads = await import("node:worker_threads") as unknown as NodeWorkerThreads;
  const NativeNodeWorker = threads.default.Worker;
  threads.default.Worker = class Worker extends NativeNodeWorker {
    constructor(script: string | URL, options?: { eval?: boolean }) {
      super(guard.admitNodeWorker(script, options), options);
    }
  };
  // Evaluated after the replacement above, so its named export is guarded.
  await import("./guarded-worker-threads.ts");

  Object.defineProperty(globalThis, "Worker", {
    value: GuardedWorker,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  nodeModule.registerHooks!({ resolve: guard.resolve, load: guard.load });
  installed = true;
  logger.info("Module load guard installed", { mode });
}
