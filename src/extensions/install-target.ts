/**
 * Browser-safe half of the package-install hint.
 *
 * The contract registry (`contracts.ts`) sits in browser-safe entry graphs
 * such as `veryfront/schemas`, so it cannot import the manifest detector in
 * `install-command.ts`, which reads the disk. It asks this module instead: the
 * project detector once one is installed, otherwise the client of the runtime
 * running the code. `install-command.ts` installs its detector when it loads,
 * so the server and CLI print the client that owns the project, and a plain
 * Node script that only imports `veryfront/schemas` is told `npm install`
 * rather than `deno add`.
 *
 * @module extensions/install-target
 */

import { type RuntimeKind, runtimeKind } from "#veryfront/platform/compat/runtime.ts";
import type { PackageClient } from "#veryfront/utils/package-client.ts";

const NPM_SPECIFIER_PREFIX = "npm:";

/** Package client that owns a project's dependencies. */
export type InstallTarget = PackageClient;

/** Detects the client from the project's manifests; `undefined` when unreadable. */
export type ProjectInstallTargetDetector = () => InstallTarget | undefined;

let projectInstallTargetDetector: ProjectInstallTargetDetector | undefined;

/**
 * Install the detector that reads the project's manifests, and return the one
 * it replaces so a caller can restore it.
 */
export function setProjectInstallTargetDetector(
  detector: ProjectInstallTargetDetector | undefined,
): ProjectInstallTargetDetector | undefined {
  const previous = projectInstallTargetDetector;
  projectInstallTargetDetector = detector;
  return previous;
}

/** Return the client that ships with `runtime`. */
export function runtimeInstallTarget(runtime: RuntimeKind = runtimeKind): InstallTarget {
  if (runtime === "deno") return "deno";
  if (runtime === "bun") return "bun";
  // Node, Cloudflare, and unclassified hosts all consume the npm registry;
  // npm ships with Node, so it is the one client always present.
  return "npm";
}

/** Return the client to print: the project's when detectable, else the runtime's. */
export function currentInstallTarget(): InstallTarget {
  return projectInstallTargetDetector?.() ?? runtimeInstallTarget();
}

/**
 * Return the command that installs `packageName` with `target`.
 *
 * `packageName` may carry an `npm:` prefix (recommendations record some
 * entries that way); the prefix is re-applied per target rather than passed
 * through, so no caller can emit `npm install npm:@veryfront/ext-redis`.
 */
export function formatInstallCommandFor(packageName: string, target: InstallTarget): string {
  const bareName = packageName.startsWith(NPM_SPECIFIER_PREFIX)
    ? packageName.slice(NPM_SPECIFIER_PREFIX.length)
    : packageName;
  switch (target) {
    case "deno":
      // Deno reads an unprefixed specifier as JSR, which hosts no `@veryfront`.
      return `deno add ${NPM_SPECIFIER_PREFIX}${bareName}`;
    case "bun":
      return `bun add ${bareName}`;
    case "pnpm":
      return `pnpm add ${bareName}`;
    case "yarn":
      return `yarn add ${bareName}`;
    default:
      return `npm install ${bareName}`;
  }
}
