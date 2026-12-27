/**
 * Prepare the modules every new project needs before a hosted server is ready.
 *
 * The first page a server renders compiles the framework modules it imports
 * and downloads the npm packages of the starter's Markdown renderer. Without
 * this step the first visitor after each server start waits for that work.
 *
 * It fills the same per-server files the first render fills. Its only input is
 * the fixed list below: it never reads a project's files, configuration or
 * credentials. The React version, the import map and each package's address
 * are part of the file identity, so a project that selects other versions
 * keeps getting its own.
 */

import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { loadImportMap } from "#veryfront/modules/import-map/loader.ts";
import { transformToESM } from "#veryfront/transforms/pipeline/index.ts";
import { hashDependencyPins } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { joinPath } from "#veryfront/utils/path-utils.ts";
import { serverLogger } from "#veryfront/utils";

const logger = serverLogger.component("starter-module-preparation");

/** Framework entries imported by the starter templates' pages and layouts. */
export const STARTER_FRAMEWORK_IMPORTS = [
  "veryfront/chat",
  "veryfront/head",
  "veryfront/markdown",
] as const;

/** npm packages imported by the starter templates' Markdown renderer. */
export const STARTER_PACKAGES = [
  { name: "react-markdown", version: "9.0.3" },
  { name: "remark-gfm", version: "4.0.1" },
] as const;

/** Longest time preparation may hold back readiness. */
export const STARTER_MODULE_PREPARATION_TIMEOUT_MS = 20_000;

/** Internal identity for the pod-local transform entry; not a project id. */
const PREPARATION_ID = "veryfront-starter-modules";

export interface StarterModulePreparationInput {
  /** Directory hosted requests render from; it scopes compiled framework files. */
  projectDir: string;
  /** Adapter for the server's own disk, not for a project's files. */
  adapter: RuntimeAdapter;
  config: VeryfrontConfig;
  /** Stops preparation when the server shuts down. */
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Source that imports every specifier. It is compiled and never executed. */
function importAll(specifiers: readonly string[]): string {
  const names = specifiers.map((_, index) => `m${index}`);
  return [
    ...specifiers.map((specifier, index) =>
      `import * as ${names[index]} from ${JSON.stringify(specifier)};`
    ),
    `export default [${names.join(", ")}];`,
    "",
  ].join("\n");
}

const NO_PINS = Object.freeze({});

/**
 * What to compile, written the way the starters import it. Dependency pinning
 * decides whether the server requests a package's inline version or its
 * version-less address, and it is on for some projects only, so cover both.
 */
export function getStarterPreparations() {
  const packages = importAll(STARTER_PACKAGES.map(({ name, version }) => `${name}@${version}`));
  const pinningOff = { dependencyPinningCacheKey: "off" };
  const pinningOn = {
    dependencyPinningCacheKey: `on:${hashDependencyPins(NO_PINS)}`,
    dependencyPinningDependencies: NO_PINS,
  };
  return [
    { source: importAll(STARTER_FRAMEWORK_IMPORTS), pinning: pinningOff },
    { source: packages, pinning: pinningOn },
    { source: packages, pinning: pinningOff },
  ];
}

async function compileStarterModules(
  input: StarterModulePreparationInput,
  abortSignal: AbortSignal,
): Promise<void> {
  const importMap = await loadImportMap(input.projectDir, input.adapter, input.config);
  for (const [index, { source, pinning }] of getStarterPreparations().entries()) {
    abortSignal.throwIfAborted();
    await transformToESM(
      source,
      joinPath(input.projectDir, `${PREPARATION_ID}-${index}.tsx`),
      input.projectDir,
      undefined,
      {
        projectId: PREPARATION_ID,
        dev: false,
        ssr: true,
        reactVersion: REACT_DEFAULT_VERSION,
        preloadedImportMap: importMap,
        ...pinning,
        abortSignal,
      },
    );
  }
}

/**
 * Compile and download the starter's shared modules once.
 *
 * Never rejects: on failure or timeout the server starts anyway and the first
 * render does the remaining work, as it did before. Returns whether it finished.
 */
export async function prepareStarterModules(
  input: StarterModulePreparationInput,
): Promise<boolean> {
  const startedAt = performance.now();
  const controller = new AbortController();
  const abort = () => controller.abort(input.signal?.reason);
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();

  const timeoutMs = input.timeoutMs ?? STARTER_MODULE_PREPARATION_TIMEOUT_MS;
  const timer = setTimeout(
    () =>
      controller.abort(new DOMException("Starter module preparation timed out", "TimeoutError")),
    timeoutMs,
  );
  // A stage that ignores the signal must not hold back readiness either.
  const aborted = new Promise<never>((_, reject) => {
    const fail = () => reject(controller.signal.reason);
    if (controller.signal.aborted) fail();
    else controller.signal.addEventListener("abort", fail, { once: true });
  });

  try {
    await Promise.race([compileStarterModules(input, controller.signal), aborted]);
    logger.info("Starter modules prepared", {
      durationMs: Math.round(performance.now() - startedAt),
    });
    return true;
  } catch (error) {
    if (!input.signal?.aborted) {
      logger.warn("Starter modules not prepared; the first render will do it", {
        durationMs: Math.round(performance.now() - startedAt),
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return false;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", abort);
  }
}
