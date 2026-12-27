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
 * It covers `import`, `require` and workers, and nothing else that can evaluate
 * code. A module that does not exist fails as it does without the guard.
 *
 * It starts after the server's own config and extensions have loaded. A worker
 * constructor that they imported before that stays as it was.
 *
 * @module security/module-load-guard
 */

import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { WorkerOptions as NodeWorkerOptions } from "node:worker_threads";
import { CONFIG_INVALID } from "#veryfront/errors";
import { getHostEnvExcludingEnvFile } from "#veryfront/platform/compat/process.ts";
import { isCompiledBinary, serverLogger } from "#veryfront/utils";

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

/** What a load outside the release looked like. It never names that module. */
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
  fileExists: (path: string) => boolean;
  /** Whether the runtime has a `node:` module. */
  hasBuiltin: (url: string) => boolean;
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
type ResolveResult = { url: string | null; format?: string | null; shortCircuit?: boolean };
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

  const outside = (load: OutsideLoad, refusal?: Error): void => {
    options.report(load);
    if (mode === "block") {
      throw refusal ??
        new TypeError("Refused to load a module that is not part of the server release");
    }
  };

  return {
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      const url = result.url;
      // Not a valid URL. The import fails after this hook.
      if (url === null) return result;
      const via = context.conditions?.includes("require") ? "require" : "import";
      if (
        via === "import" && isBesideImporter(specifier, url, context.parentURL) &&
        // An import map can name an embedded file next to its importer.
        (!isEmbedded(url) || /^(?:[?#]|$)/.test(specifier))
      ) {
        // With a hook, the runtime turns a package it cannot find into a path
        // next to the importer. Keep the error it has without one.
        const message = `Import "${specifier}" not a dependency and not in import map ` +
          `from "${context.parentURL}"`;
        throw Object.assign(new TypeError(message), { name: "" });
      }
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
      if (required && url.startsWith("node:") && !options.hasBuiltin(url)) {
        // The default loader would return an empty module here.
        throw Object.assign(new Error(`No such built-in module: ${url}`), {
          code: "ERR_UNKNOWN_BUILTIN_MODULE",
        });
      }
      if (url.startsWith("node:") || isEmbedded(url)) return result;
      const importer = importers.get(url);
      importers.delete(url);
      const place = describe(url);
      const path = filePath(url);
      const notFound = () => Object.assign(new TypeError(`Module not found: ${url}`), { name: "" });
      // Below the release root, only embedded files can be seen, so a file that
      // is missing and one that was added look the same there.
      if (
        !required && path !== undefined && place.folder !== "release" && !options.fileExists(path)
      ) {
        // Fail here, so a file created after this check is not loaded.
        throw notFound();
      }
      outside({
        via: required ? "require" : "import",
        ...place,
        ...(importer === undefined ? {} : { importer }),
      }, !required && place.folder === "release" ? notFound() : undefined);
      return result;
    },

    admitWorker(script) {
      const text = String(script);
      const url = parseUrl(text);
      if (url === undefined) {
        outside({ via: "worker", kind: "other" });
        return text;
      }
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
      const text = String(script);
      const url = parseUrl(text) ?? pathToFileURL(text).href;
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

function parseUrl(value: string): string | undefined {
  const url = URL.parse(value);
  // One letter before the colon is a Windows drive, not a scheme.
  return url !== null && url.protocol.length > 2 ? url.href : undefined;
}

/** Whether `url` is what a package name gives when it is read as a path. */
function isBesideImporter(specifier: string, url: string, parentUrl: string | undefined): boolean {
  return !/^(?:\.{0,2}\/|\.{1,2}$|[a-z][a-z0-9+.-]*:)/i.test(specifier) &&
    url === URL.parse(specifier, parentUrl)?.href;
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
    : [log.warn.bind(log), "Asked for a module outside the server release"] as const;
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

/**
 * Why the guard cannot be installed here, or undefined when it can.
 *
 * A server that runs project code itself has to load modules that are not in
 * the release, and a server that runs from source has no embedded release.
 */
export function moduleLoadGuardObstacle(
  serverRunsProjectCode: boolean,
  compiled: boolean = isCompiledBinary(),
): string | undefined {
  if (serverRunsProjectCode) return "this server runs project code itself";
  if (!compiled) return "it needs the compiled server";
  return undefined;
}

type RegisterHooks = (hooks: Pick<ModuleLoadGuard, "resolve" | "load">) => unknown;

/** `module.registerHooks`, which not every supported runtime has. */
async function readRegisterHooks(): Promise<RegisterHooks | undefined> {
  const registerHooks: unknown = Reflect.get(await import("node:module"), "registerHooks");
  return typeof registerHooks === "function" ? registerHooks as RegisterHooks : undefined;
}

let installed = false;

/**
 * Install the guard for the rest of the process, after startup has loaded the
 * server's own config and extensions. A mode that cannot apply stops startup
 * for `block` and is logged for `report`.
 */
export async function installModuleLoadGuard(
  serverRunsProjectCode: boolean,
  mode: ModuleLoadGuardMode = readModuleLoadGuardMode(),
): Promise<void> {
  if (mode === "off" || installed) return;
  const registerHooks = await readRegisterHooks();
  const obstacle = moduleLoadGuardObstacle(serverRunsProjectCode) ??
    (registerHooks === undefined ? "this runtime has no module hooks" : undefined);
  if (obstacle !== undefined || registerHooks === undefined) {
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
    fileExists: existsSync,
    hasBuiltin: (url) => process.getBuiltinModule(url) !== undefined,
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
  };
  const { default: threads } = await import("node:worker_threads");
  threads.Worker = class Worker extends threads.Worker {
    constructor(script: string | URL, options?: NodeWorkerOptions) {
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
  registerHooks({ resolve: guard.resolve, load: guard.load });
  installed = true;
  logger.info("Module load guard installed", { mode });
}
