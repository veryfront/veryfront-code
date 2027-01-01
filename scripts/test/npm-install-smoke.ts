/**
 * Clean-room install/import smoke for the generated npm packages.
 *
 * Verifies, against the real `deno task build:npm` artifacts installed into a
 * throwaway npm project, that:
 *   1. a `veryfront` install with co-published required packages runs the CLI
 *      and activates first-party extensions under Node and Deno
 *   2. the @huggingface/transformers and @veryfront/ext-document-kreuzberg
 *      optional peers are declared (the latter follows the extension contract)
 *   3. loading a missing extension fails naming the installable package
 *   4. installing @veryfront/ext-auth-jwt makes the extension load
 *   5. a broken transitive dependency surfaces the real error, not a
 *      misleading "extension not installed" skip
 *   6. `veryfront/internal/scaffold` resolves by its published subpath and materializes
 *      a project, so a hosted "create project" flow never has to walk into the
 *      package's build output to reach the starter templates
 *  6b. `veryfront init --integrations linear` writes the Linear client, tools
 *      and auth route from the packed template manifest
 *  6c. `veryfront/runs/target` resolves by its published subpath and its Runs
 *      SDK drives run list/detail, stream/snapshot, child runs, resume and
 *      input responses over the prepared operation fixtures
 *   7. TypeScript config graphs and CommonJS requires build at the Node 22.3
 *      minimum without native type stripping or staging-directory resolution
 *   8. the packed ai-agent starter starts under Node, renders a page, and
 *      loads an API route without unresolved or runtime-specific generated
 *      helpers
 *   9. a packed agent workflow reaches a non-responsive provider, respects
 *      its configured deadline, persists failure, and leaves the server
 *      healthy
 *  10. the managed broker executes through a separate executor process,
 *      retains persistence during shutdown, and keeps synthetic credentials
 *      out of project-controlled hooks
 *  11. the Linux Actions opt-in runs the retained header/body credential probes
 *      in separate installed-package Node processes with cleared environments
 *  12. the canonical artifact on the minimum Node leg creates, typechecks,
 *      renders, builds and serves a starter on the minimum versions of Node,
 *      Deno and Bun, including a non-default extension on Bun
 *
 * This orchestrator never imports the repository's runtime
 * sources into the smoke path. A `deno eval` against the repository config
 * writes the Runs operation fixtures as JSON data for the consumer.
 *
 * Requires: `deno task build:npm` output in ./npm, node + npm on PATH.
 */

import { firstPartyVersions } from "../../src/extensions/first-party-versions.ts";
import { dirname, fromFileUrl } from "#std/path";
import {
  CURRENT_NPM_SMOKE_NODE_RELEASE_LINE,
  MINIMUM_BUN_VERSION,
  MINIMUM_DENO_VERSION,
  MINIMUM_NODE_VERSION,
  MINIMUM_REACT_VERSION,
} from "../build/runtime-support.ts";
import {
  installedCredentialProbeProfile,
  runInstalledCredentialProbes,
  withInstalledProbeCleanup,
} from "./installed-credential-probes.ts";
import {
  formatNpmCompatibilityArtifactCliError,
  loadNpmCompatibilityArtifact,
} from "../ci/npm-compatibility-artifact.ts";

const ROOT_DIR = fromFileUrl(new URL("../../", import.meta.url)).replace(
  /\/$/,
  "",
);

const AUTO_LOADED_EXTENSIONS = [
  "ext-bundler-esbuild",
  "ext-content-mdx",
  "ext-css-tailwind",
  "ext-dev-ui-react",
  "ext-node-websocket-ws",
  "ext-parser-babel",
  "ext-yaml",
] as const;
const AUTH_EXTENSION = "ext-auth-jwt";
const AUTH_PACKAGE = "@veryfront/ext-auth-jwt";

class SmokeFailure extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly devLog?: string,
  ) {
    super(message);
  }
}

/** Mirrors the Bash harness's SMOKE_FAILURE_STATUS: 1 outside registry mode,
 * 22 while validating registry configuration, 21 once artifacts install. */
let smokeFailureStatus = 1;

function fail(message: string, devLog?: string): never {
  throw new SmokeFailure(message, smokeFailureStatus, devLog);
}

const PUBLIC_NPM_REGISTRY_HOST = "registry.npmjs.org";
const PRIVATE_REGISTRY_PLACEHOLDER = "<private-registry>";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Name the registry in failure output only when it is the public npm registry.
 * A private registry's host is internal infrastructure (AGENTS.md, "Secret and
 * internal-detail safety"), so it is replaced both in the context line and
 * wherever npm echoes it, while the rest of npm's report (error code, status,
 * package path) is kept because that is the diagnosis.
 */
function redactPrivateRegistry(
  combined: string,
  registryUrl: string,
): { registry: string; output: string } {
  let host: string;
  let hostname: string;
  try {
    ({ host, hostname } = new URL(registryUrl));
  } catch {
    return { registry: PRIVATE_REGISTRY_PLACEHOLDER, output: combined };
  }
  if (host.toLowerCase() === PUBLIC_NPM_REGISTRY_HOST) {
    return { registry: registryUrl, output: combined };
  }
  let output = combined;
  for (const name of new Set([host, hostname])) {
    output = output.replace(
      new RegExp(escapeRegExp(name), "gi"),
      PRIVATE_REGISTRY_PLACEHOLDER,
    );
  }
  return { registry: PRIVATE_REGISTRY_PLACEHOLDER, output };
}

function failRegistryInstall(
  combined: string,
  registryUrl: string,
  specCount: number,
  attempts: number,
): never {
  const { registry, output } = redactPrivateRegistry(combined, registryUrl);
  const devLog =
    `[registry=${registry} specs=${specCount} attempts=${attempts}]\n${output}`;
  throw new SmokeFailure("exact-version registry install failed", 20, devLog);
}

/** Matches the end of an exact version: `1.2.3-rc.4` must not match `1.2.3-rc.45`. */
const VERSION_END = String.raw`(?![0-9A-Za-z-]|\.[0-9A-Za-z])`;

/**
 * Match the registry tarball URL of exactly `name@version`: the full package
 * path before `/-/` must be the package under test, so `@other/ext-x` never
 * matches `@veryfront/ext-x` and `@other/veryfront` never matches `veryfront`.
 * A scoped name may appear with its separator literal or URL-encoded (`%2f`).
 */
function tarballUrlPattern(name: string, version: string): RegExp {
  const scoped = /^(@[^/]+)\/(.+)$/.exec(name);
  const basename = scoped?.[2] ?? name;
  const packagePath = scoped?.[1]
    ? `${escapeRegExp(scoped[1])}(?:/|%2[fF])${escapeRegExp(basename)}`
    // An unscoped name is its own path segment, not the tail of a scope.
    : `(?<!@[^/\\s]*/)${escapeRegExp(name)}`;
  // The .tgz suffix already bounds the version, and VERSION_END would reject
  // it as a longer prerelease identifier.
  return new RegExp(
    `/${packagePath}/-/${escapeRegExp(basename)}-${
      escapeRegExp(version)
    }\\.tgz\\b`,
  );
}

function npmErrorCode(output: string): string | undefined {
  return /^npm (?:error|ERR!) code (\w+)/m.exec(output)?.[1];
}

/**
 * Recognize npm reading registry metadata that predates the release under
 * test. The integrity check has already confirmed every exact version through
 * the registry API, but `npm install` reads packuments through the registry
 * CDN, which can serve a stale copy for a few minutes after publish (CI runs
 * 35432458903 and 35445818678). Only failures that name a package under test
 * at the exact version, or resolve one as `@undefined`, qualify. Everything
 * else, including auth errors and genuine peer conflicts, is not skew.
 *
 * Returns a short reason for the retry log, or undefined when not skew.
 */
export function registryPropagationSkew(
  output: string,
  packageNames: readonly string[],
  version: string,
): string | undefined {
  const exactVersion = escapeRegExp(version) + VERSION_END;
  const code = npmErrorCode(output);
  for (const name of packageNames) {
    const packageName = escapeRegExp(name);
    const spec = `${name}@${version}`;
    switch (code) {
      case "ETARGET":
        if (
          new RegExp(
            `No matching version found for ${packageName}@[\\^~]?${exactVersion}`,
          ).test(output)
        ) {
          return `ETARGET: ${spec}`;
        }
        break;
      case "ERESOLVE":
        if (new RegExp(`Found: ${packageName}@undefined\\b`).test(output)) {
          return `ERESOLVE: ${name}@undefined`;
        }
        break;
      case "E404": {
        if (
          new RegExp(`'${packageName}@${exactVersion}' is not in this registry`)
            .test(output) ||
          tarballUrlPattern(name, version).test(output)
        ) {
          return `E404: ${spec}`;
        }
        break;
      }
    }
  }
  return undefined;
}

const DEFAULT_REGISTRY_INSTALL_ATTEMPTS = 5;
const DEFAULT_REGISTRY_RETRY_DELAY_MS = 15_000;
const MAX_REGISTRY_RETRY_DELAY_MS = 60_000;

function nonNegativeIntegerEnv(name: string, fallback: number): number {
  const value = Deno.env.get(name);
  if (value === undefined || !/^\d+$/.test(value)) return fallback;
  return Number(value);
}

/** Backoff between skewed attempts: 15s, 30s, 60s, 60s by default. */
function registryRetryDelayMs(attempt: number): number {
  const base = nonNegativeIntegerEnv(
    "VF_NPM_REGISTRY_RETRY_DELAY_MS",
    DEFAULT_REGISTRY_RETRY_DELAY_MS,
  );
  return Math.min(base * 2 ** (attempt - 1), MAX_REGISTRY_RETRY_DELAY_MS);
}

async function pathExists(path: string): Promise<boolean> {
  return await Deno.lstat(path).then(() => true, () => false);
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  combined: string;
}

const decoder = new TextDecoder();

/**
 * The wall clock the whole smoke may spend once a budget is started.
 *
 * Its own step timeouts do not bound it: a registry-mode install retries
 * propagation skew up to five times at ten minutes each, and the smoke runs
 * two of them, so the permitted worst case is over an hour and a half -- far
 * past the job that runs it. Without a budget the runner is simply killed
 * mid-install, which reports nothing about the release at all; the release
 * gate exists to say WHY it failed, so the smoke has to be the one that
 * stops. `registry-release-workflow.test.ts` sizes the job against this.
 *
 * Every wait honours it, not only the child commands: `run` caps a command at
 * what is left, `budgetedDelay` caps a readiness poll, and `fetchWithTimeout`
 * caps a request. A ceiling one phase can walk past is not a ceiling.
 *
 * @internal Exported so the workflow test can size the job against it.
 */
export const DEFAULT_SMOKE_BUDGET_MS = 20 * 60_000;

let smokeDeadline = Number.POSITIVE_INFINITY;

/**
 * An operation stopped because the smoke ran out of budget, not because that
 * operation was itself slow. Carried as its own error so the caller can
 * classify it: an install cut short this way is an install failure, and
 * reporting it as a behaviour failure sends the reader to the wrong place.
 */
class SmokeBudgetExpired extends Error {
  constructor(what: string) {
    super(`the smoke budget ran out during ${what}`);
  }
}

/** Stop here when nothing is left, so no wait can outlive the budget. */
function requireSmokeBudget(what: string): number {
  const remainingMs = remainingSmokeBudgetMs();
  if (remainingMs <= 0) throw new SmokeBudgetExpired(what);
  return remainingMs;
}

/** Start the budget. Until this is called the smoke is bounded only by its steps. */
function startSmokeBudget(): number {
  const budgetMs = nonNegativeIntegerEnv(
    "VF_NPM_SMOKE_BUDGET_MS",
    DEFAULT_SMOKE_BUDGET_MS,
  );
  smokeDeadline = budgetMs > 0
    ? Date.now() + budgetMs
    : Number.POSITIVE_INFINITY;
  return budgetMs;
}

/** What is left of it, or `Infinity` when none was started. */
function remainingSmokeBudgetMs(): number {
  return smokeDeadline === Number.POSITIVE_INFINITY
    ? Number.POSITIVE_INFINITY
    : smokeDeadline - Date.now();
}

async function run(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    clearEnv?: boolean;
    timeoutMs: number;
  },
): Promise<RunResult> {
  // A command may not outlive the budget: an install that starts with two
  // minutes left is given two, not its own ten.
  const remainingMs = requireSmokeBudget(command);
  const budgeted = remainingMs < options.timeoutMs;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    Math.min(options.timeoutMs, remainingMs),
  );
  try {
    const output = await new Deno.Command(command, {
      args,
      cwd: options.cwd,
      env: options.env,
      clearEnv: options.clearEnv,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: controller.signal,
    }).output();
    const stdout = decoder.decode(output.stdout);
    const stderr = decoder.decode(output.stderr);
    return { code: output.code, stdout, stderr, combined: stdout + stderr };
  } catch (error) {
    if (controller.signal.aborted) {
      // Which clock ran out decides what the reader is told: the command's own
      // timeout names the command, the budget names the smoke.
      if (budgeted) {
        throw new SmokeBudgetExpired(`${command} ${args.join(" ")}`);
      }
      throw new Error(
        `${command} ${args.join(" ")} timed out after ${options.timeoutMs}ms`,
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function runChecked(
  step: string,
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    clearEnv?: boolean;
    timeoutMs: number;
  },
): Promise<RunResult> {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    fail(`${step}: ${command} exited ${result.code}\n${result.combined}`);
  }
  return result;
}

/**
 * Redact absolute filesystem paths, matching the path passes of
 * sanitize_npm_lookup_output in scripts/ci/publish-npm-packages.sh. npm's own
 * failure output ends with the runner's home directory in the debug-log line,
 * which AGENTS.md ("Secret and internal-detail safety") forbids in CI output.
 *
 * The leading-slash pass skips a doubled slash so that protocol-relative
 * .npmrc registry keys (//host/path/:_authToken=...) keep their registry
 * context instead of collapsing into a single <path>.
 */
function redactAbsolutePaths(text: string): string {
  return text
    .replace(/(file:\/\/)\/[^\s"'\]),]*/gi, "$1<path>")
    .replace(/(^|[\s"=(\[])\/(?!\/)[^\s"'\]),]*/gm, "$1<path>")
    .replace(/(^|[\s"=(\[])[A-Za-z]:[\\/][^\s"'\]),]*/gm, "$1<path>")
    .replace(/(^|[\s"=(\[])\\\\[^\s"'\]),]*/gm, "$1<path>");
}

/**
 * Redact secrets and machine-specific detail before echoing diagnostics.
 *
 * The credential passes mirror sanitize_npm_lookup_output in
 * scripts/ci/publish-npm-packages.sh, which is the repository's existing
 * contract for forwarding arbitrary npm output to CI. A private registry host
 * is redacted earlier, by redactPrivateRegistry in failRegistryInstall, where
 * the configured registry is known.
 */
function sanitizeDiagnostics(text: string): string {
  let sanitized = text;
  for (const [name, value] of Object.entries(Deno.env.toObject())) {
    if (
      value.length >= 4 &&
      /(TOKEN|SECRET|PASSWORD|API_?KEY|CREDENTIAL|AUTH)/i.test(name)
    ) {
      sanitized = sanitized.replaceAll(value, `<${name}>`);
    }
  }
  // Scrub URL userinfo that npm may echo from .npmrc or lockfiles, including
  // token-only forms (https://token@host). The userinfo cannot contain / ? #,
  // so an @ later in a path, query or fragment is left alone.
  sanitized = sanitized.replace(
    /(\bhttps?:\/\/)[^@/?#\s]+@/gi,
    "$1<redacted>@",
  );
  // Scrub bearer credentials npm echoes back from an authorization header.
  sanitized = sanitized.replace(/(Bearer )[^\s"'\]),]+/g, "$1<redacted>");
  // Scrub token-bearing query strings on registry URLs npm reports as failed.
  sanitized = sanitized.replace(
    /([?&]token=)[^\s"'\]),&]+/gi,
    "$1<redacted>",
  );
  // Scrub _authToken values emitted by npm when registry config is echoed.
  sanitized = sanitized.replace(/(_authToken\s*=\s*)\S+/gi, "$1<redacted>");
  // Drop npm's debug-log pointer outright; the file is unreachable from CI logs
  // and the line exists only to name a path on the runner.
  sanitized = sanitized.replace(
    /^npm (?:error|ERR!) A complete log of this run can be found in:.*(?:\n|$)/gim,
    "",
  );
  return redactAbsolutePaths(sanitized);
}

/**
 * Pin every first-party package, direct or transitive, to its release asset
 * and close the registry to the @veryfront scope: any first-party package npm
 * would still fetch from the registry fails the install.
 */
export async function pinReleaseAssets(
  workDir: string,
  overrides: Record<string, string>,
  registryPort: number,
): Promise<void> {
  const manifestPath = `${workDir}/package.json`;
  const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
  manifest.overrides = { ...overrides };
  await Deno.writeTextFile(
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await Deno.writeTextFile(
    `${workDir}/.npmrc`,
    `@veryfront:registry=http://127.0.0.1:${registryPort}/\n`,
  );
}

/** Deterministic ordinal ordering, matching the Bash glob expansion order. */
function compareOrdinal(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function listTarballs(
  directory: string,
  pattern: RegExp,
  description: string,
): Promise<string[]> {
  const matches: string[] = [];
  for await (const entry of Deno.readDir(directory)) {
    if (entry.isFile && pattern.test(entry.name)) {
      matches.push(`./${entry.name}`);
    }
  }
  if (matches.length === 0) fail(`no packed tarball matched ${description}`);
  return matches.sort(compareOrdinal);
}

interface InstallPlan {
  rootInstallSpecs: string[];
  authInstallSpecs: string[];
  npmEnv: Record<string, string> | undefined;
  registryMode: boolean;
  /** Registry mode only: the package names and exact version under test. */
  registryPackageNames?: string[];
  registryVersion?: string;
  /**
   * Release-asset mode only: every first-party package installs from its
   * release asset URL, pinned by `overrides`, with the registry closed to the
   * @veryfront scope so nothing first-party can come from npm.
   */
  releaseAssetOverrides?: Record<string, string>;
}

/** Release asset file name of a first-party package, as `npm pack` names it. */
export function releaseAssetName(packageName: string, version: string): string {
  if (packageName === "veryfront") return `veryfront-${version}.tgz`;
  const match = /^@veryfront\/(ext-[a-z0-9][a-z0-9-]*)$/.exec(packageName);
  if (!match) fail(`package ${packageName} has no release asset name`);
  return `veryfront-${match[1]}-${version}.tgz`;
}

// npm prefetches scoped manifests even for dependencies overridden to asset
// URLs. A DNS failure costs npm's full network backoff for each batch. A 404
// still fails any required lookup, but speculative misses finish immediately.
function startClosedRegistry() {
  return Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => new Response(null, { status: 404 }),
  );
}

function parseRegistryConfiguration(): {
  registryUrl: string;
  rootSpecs: string[];
  authSpec: string;
  packageNames: string[];
  version: string;
  releaseAssetOverrides?: Record<string, string>;
} {
  const version = Deno.env.get("VF_NPM_REGISTRY_VERSION")!;
  const packages = Deno.env.get("VF_NPM_REGISTRY_PACKAGES");
  if (!packages) fail("registry package list is required in registry mode");
  const registryUrl = Deno.env.get("VF_NPM_REGISTRY_URL") ||
    "https://registry.npmjs.org";
  if (registryUrl.includes("?") || registryUrl.includes("#")) {
    fail("registry URL must not include a query or fragment");
  }
  if (!/^https?:\/\//.test(registryUrl)) {
    fail("registry URL must use HTTP or HTTPS");
  }
  const authority = registryUrl.replace(/^[a-z]+:\/\//, "").split("/", 1)[0];
  if (!authority || authority.includes("@")) {
    fail("registry URL authority is invalid");
  }
  // While npm refuses the core package, the release ships it as a tested
  // tarball. The core then installs from that exact file; every other package
  // still installs from the registry at the same exact version.
  const coreTarball = Deno.env.get("VF_NPM_REGISTRY_CORE_TARBALL") ?? "";
  if (
    coreTarball !== "" &&
    (!coreTarball.startsWith("/") ||
      coreTarball.split("/").at(-1) !== `veryfront-${version}.tgz`)
  ) {
    fail(
      "core tarball must be an absolute path to the exact veryfront version",
    );
  }

  // Release-asset mode installs every first-party package from the release
  // download URL of this exact version instead of the registry.
  const releaseAssetUrl = Deno.env.get("VF_NPM_RELEASE_ASSET_URL") ?? "";
  if (releaseAssetUrl !== "") {
    if (coreTarball !== "") {
      fail("release-asset mode and a core tarball are exclusive");
    }
    if (
      !releaseAssetUrl.startsWith("https://") ||
      releaseAssetUrl.includes("?") || releaseAssetUrl.includes("#") ||
      !releaseAssetUrl.endsWith(`/v${version}`)
    ) {
      fail(
        "release asset URL must be the HTTPS download URL of this exact release",
      );
    }
  }
  const releaseAssetOverrides: Record<string, string> = {};

  const rootSpecs: string[] = [];
  const packageNames: string[] = [];
  let authSpec = "";
  for (const line of packages.split("\n")) {
    const packageName = line.trim();
    if (!packageName) continue;
    if (
      packageName.length > 214 ||
      !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(packageName)
    ) {
      fail("registry package list contains an invalid package name");
    }
    let spec = packageName === "veryfront" && coreTarball !== ""
      ? coreTarball
      : `${packageName}@${version}`;
    if (releaseAssetUrl !== "") {
      spec = `${releaseAssetUrl}/${releaseAssetName(packageName, version)}`;
      releaseAssetOverrides[packageName] = spec;
    }
    packageNames.push(packageName);
    if (packageName === AUTH_PACKAGE) {
      authSpec = spec;
    } else {
      rootSpecs.push(spec);
    }
  }
  if (rootSpecs.length === 0) {
    fail("registry package list has no root install packages");
  }
  if (!authSpec) {
    fail(`registry package list is missing ${AUTH_PACKAGE}`);
  }
  if (coreTarball !== "" && !rootSpecs.includes(coreTarball)) {
    fail(
      "core tarball was given but the registry package list has no veryfront",
    );
  }
  return {
    registryUrl,
    rootSpecs,
    authSpec,
    packageNames,
    version,
    ...(releaseAssetUrl === "" ? {} : { releaseAssetOverrides }),
  };
}

/** How the Deno load checks treat the consumer's node_modules. */
let denoNodeModulesDir: "auto" | "manual" = "auto";

async function prepareArtifacts(workDir: string): Promise<InstallPlan> {
  if (Deno.env.get("VF_NPM_REGISTRY_VERSION")) {
    smokeFailureStatus = 22;
    const {
      registryUrl,
      rootSpecs,
      authSpec,
      packageNames,
      version,
      releaseAssetOverrides,
    } = parseRegistryConfiguration();
    if (releaseAssetOverrides) {
      // URL dependencies need the npm-built node_modules, as a core tarball does.
      denoNodeModulesDir = "manual";
    }
    const coreSpec = rootSpecs.find((spec) => spec.startsWith("/"));
    let installSpecs = rootSpecs;
    if (coreSpec) {
      const stat = await Deno.stat(coreSpec).catch(() => undefined);
      if (!stat?.isFile) fail("core tarball is missing");
      // The tested core installs from a local tarball and every extension
      // still installs from the registry, as a consumer would while npm lacks
      // the core. Deno must then use that npm-built node_modules (manual):
      // its auto mode re-resolves package.json, links node_modules/veryfront
      // to the .tgz file itself and fails with os error 20.
      const name = coreSpec.split("/").at(-1)!;
      await Deno.copyFile(coreSpec, `${workDir}/${name}`);
      installSpecs = rootSpecs.map((spec) =>
        spec === coreSpec ? `./${name}` : spec
      );
      denoNodeModulesDir = "manual";
    }
    smokeFailureStatus = 21;
    return {
      rootInstallSpecs: installSpecs,
      authInstallSpecs: [authSpec],
      npmEnv: { NPM_CONFIG_REGISTRY: registryUrl },
      registryMode: true,
      registryPackageNames: packageNames,
      registryVersion: version,
      ...(releaseAssetOverrides ? { releaseAssetOverrides } : {}),
    };
  }

  const packDir = Deno.env.get("VF_NPM_PACK_DIR");
  if (packDir) {
    const stat = await Deno.stat(packDir).catch(() => undefined);
    if (!stat?.isDirectory) fail("canonical npm artifact directory missing");
    try {
      await loadNpmCompatibilityArtifact(packDir);
    } catch (error) {
      fail(
        `canonical npm artifact verification failed: ${
          formatNpmCompatibilityArtifactCliError(error, "verify")
        }`,
      );
    }
    for await (const entry of Deno.readDir(packDir)) {
      if (entry.isFile && entry.name.endsWith(".tgz")) {
        await Deno.copyFile(
          `${packDir}/${entry.name}`,
          `${workDir}/${entry.name}`,
        );
      }
    }
  } else {
    const npmDir = await Deno.stat(`${ROOT_DIR}/npm`).catch(() => undefined);
    if (!npmDir?.isDirectory) {
      fail("npm build output missing; run 'deno task build:npm' first");
    }
    const packageDirs = [`${ROOT_DIR}/npm`];
    for (const extension of [...AUTO_LOADED_EXTENSIONS, AUTH_EXTENSION]) {
      const directory = `${ROOT_DIR}/npm/extensions/${extension}`;
      const stat = await Deno.stat(directory).catch(() => undefined);
      if (!stat?.isDirectory) fail(`${extension} package output missing`);
      packageDirs.push(directory);
    }
    for (const directory of packageDirs) {
      await runChecked("npm pack", "npm", [
        "pack",
        "--silent",
        "--pack-destination",
        workDir,
      ], { cwd: directory, timeoutMs: 120_000 });
    }
  }

  const rootInstallSpecs = [
    ...await listTarballs(workDir, /^veryfront-\d.*\.tgz$/, "veryfront"),
  ];
  for (const extension of AUTO_LOADED_EXTENSIONS) {
    rootInstallSpecs.push(
      ...await listTarballs(
        workDir,
        new RegExp(`^veryfront-${extension}-.*\\.tgz$`),
        extension,
      ),
    );
  }
  return {
    rootInstallSpecs,
    authInstallSpecs: await listTarballs(
      workDir,
      new RegExp(`^veryfront-${AUTH_EXTENSION}-.*\\.tgz$`),
      AUTH_EXTENSION,
    ),
    npmEnv: undefined,
    registryMode: false,
  };
}

async function npmInstall(
  workDir: string,
  plan: InstallPlan,
  specs: string[],
): Promise<void> {
  // --loglevel=error, not --silent: npm documents --silent as --loglevel silent,
  // which suppresses stdout and stderr entirely, so a failing install would hand
  // failRegistryInstall an empty string and the release gate would again report a
  // failure it cannot explain. At error level npm still prints its own summary
  // line on success, which is one line of benign noise for a readable failure.
  const args = [
    "install",
    "--no-fund",
    "--no-audit",
    "--loglevel=error",
    "--ignore-scripts",
    // Deno resolves the consumer manifest again. Keep registry smoke on the
    // selected release even when a newer prerelease is published concurrently.
    "--save-exact",
  ];
  if (!plan.registryMode) {
    const result = await run("npm", [...args, ...specs], {
      cwd: workDir,
      env: plan.npmEnv,
      timeoutMs: 600_000,
    });
    if (result.code !== 0) fail(`npm install failed\n${result.combined}`);
    return;
  }

  // Registry mode retries only npm registry propagation skew (see
  // registryPropagationSkew). --prefer-online makes npm revalidate cached
  // packuments instead of reusing the stale copy that caused the failure.
  const maxAttempts = Math.max(
    1,
    nonNegativeIntegerEnv(
      "VF_NPM_REGISTRY_INSTALL_ATTEMPTS",
      DEFAULT_REGISTRY_INSTALL_ATTEMPTS,
    ),
  );
  const nodeModules = `${workDir}/node_modules`;
  const lockfile = `${workDir}/package-lock.json`;
  const freshProject = !(await pathExists(nodeModules)) &&
    !(await pathExists(lockfile));
  const registryUrl = plan.npmEnv?.NPM_CONFIG_REGISTRY ??
    "https://registry.npmjs.org";
  for (let attempt = 1;; attempt++) {
    let result: RunResult;
    try {
      result = await run("npm", [...args, "--prefer-online", ...specs], {
        cwd: workDir,
        env: plan.npmEnv,
        timeoutMs: 600_000,
      });
    } catch (error) {
      // An install the budget cut short is an install failure: reporting it
      // as a behaviour failure sends the reader to the wrong half of the gate.
      if (!(error instanceof SmokeBudgetExpired)) throw error;
      failRegistryInstall(error.message, registryUrl, specs.length, attempt);
    }
    if (result.code === 0) return;

    const skew = attempt < maxAttempts
      ? registryPropagationSkew(
        result.combined,
        plan.registryPackageNames ?? [],
        plan.registryVersion ?? "",
      )
      : undefined;
    if (!skew) {
      failRegistryInstall(result.combined, registryUrl, specs.length, attempt);
    }

    const delayMs = registryRetryDelayMs(attempt);
    // A retry that cannot finish inside what is left is not a retry, it is
    // the runner being killed with the failure unexplained.
    if (remainingSmokeBudgetMs() <= delayMs) {
      failRegistryInstall(result.combined, registryUrl, specs.length, attempt);
    }
    console.error(
      `Registry install attempt ${attempt}/${maxAttempts} hit npm registry propagation skew (${skew}); retrying in ${
        Math.round(delayMs / 1000)
      }s.`,
    );
    // Start the retry from the same project state as the first attempt.
    if (freshProject) {
      await Deno.remove(nodeModules, { recursive: true }).catch(() => {});
      await Deno.remove(lockfile).catch(() => {});
    }
    await delay(delayMs);
  }
}

const DEFERRED_PARSER_SCRIPT = `
const m = await import('./node_modules/veryfront/esm/src/extensions/builtin-extensions.js');
const { getDeferredExtensionState } = await import(
  './node_modules/veryfront/esm/src/extensions/deferred-extension.js'
);
const resolved = m.createDeferredBuiltinExtension({
  name: 'ext-parser-babel',
  origin: 'veryfront/ext-parser-babel',
  sourceDirectory: 'ext-parser-babel',
  availability: 'package',
  contracts: { provides: ['CodeParser'] },
  capabilities: [],
});
let codeParser;
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const deferred = getDeferredExtensionState(resolved);
if (!deferred) throw new Error('Parser extension was not deferred');
const extension = await deferred.load(logger);
if (!extension) throw new Error('Parser extension failed to load');
await extension.setup?.({
  get() {},
  require() { throw new Error('unexpected contract requirement'); },
  provide(name, impl) { if (name === 'CodeParser') codeParser = impl; },
  config: {},
  logger,
});
if (!codeParser) throw new Error('CodeParser was not registered');
const ast = await codeParser.parse({
  code: 'export default function Page(): JSX.Element { return <main />; }',
  filePath: 'app/page.tsx',
});
if (ast?.type !== 'File') throw new Error('TSX parse failed');
await extension.teardown?.();
`;

const DENO_BUNDLER_SCRIPT = `
const loader = await import('./node_modules/veryfront/esm/src/extensions/first-party-import.js');
const extension = await loader.importFirstPartyExtensionModule(
  'ext-bundler-esbuild',
  '@veryfront/ext-bundler-esbuild',
);
if (typeof extension.EsbuildBundler !== 'function') {
  throw new Error('Deno could not load the packed bundler extension');
}
`;

const DENO_NOT_FOUND_SCRIPT = `
const { isNotFoundError, isCanonicalNotFoundError } = await import(
  './node_modules/veryfront/esm/src/platform/compat/not-found-error.js'
);
const missing = new Deno.errors.NotFound('synthetic missing file');
for (const error of [missing, new Error('wrapped', { cause: missing })]) {
  if (!isNotFoundError(error) || !isCanonicalNotFoundError(error)) {
    throw new Error('Packed classifier lost native Deno NotFound identity');
  }
}
if (isCanonicalNotFoundError({ code: 'ENOENT' })) {
  throw new Error('Packed strict classifier accepted an error-shaped record');
}
let hooks = 0;
const hostile = new Proxy(missing, {
  get() { hooks++; throw new Error('unexpected get'); },
  getPrototypeOf() { hooks++; throw new Error('unexpected prototype read'); },
  getOwnPropertyDescriptor() { hooks++; throw new Error('unexpected descriptor read'); },
});
const accessor = new Error('accessor');
Object.defineProperty(accessor, 'cause', {
  get() { hooks++; throw new Error('unexpected cause getter'); },
});
for (const error of [hostile, accessor]) {
  if (isNotFoundError(error) || isCanonicalNotFoundError(error)) {
    throw new Error('Packed classifier accepted hostile error hooks');
  }
}
if (hooks !== 0) throw new Error('Packed classifier invoked project hooks');
const nativeDeno = Deno;
for (const mutation of ['namespace accessor', 'namespace proxy', 'version accessor', 'build accessor']) {
  const owner = mutation.startsWith('namespace') ? globalThis : nativeDeno;
  const key = mutation.startsWith('namespace') ? 'Deno' : mutation === 'version accessor' ? 'version' : 'build';
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  const fail = () => { hooks++; throw new Error('late project hook invoked'); };
  try {
    Object.defineProperty(owner, key, mutation === 'namespace proxy'
      ? { configurable: true, value: new Proxy(nativeDeno, { get: fail, getOwnPropertyDescriptor: fail, getPrototypeOf: fail }) }
      : { configurable: true, get: fail });
    const classifier = await import(
      './node_modules/veryfront/esm/src/platform/compat/not-found-error.js?late-' + encodeURIComponent(mutation)
    );
    if (!classifier.isCanonicalNotFoundError(missing) || !classifier.isCanonicalNotFoundError(new Error('wrapped', { cause: missing }))) {
      throw new Error('Packed late-import classifier lost native identity');
    }
  } finally {
    Object.defineProperty(owner, key, descriptor);
  }
}
if (hooks !== 0) throw new Error('Packed late import invoked project hooks');
`;

const AUTH_IMPORT_SCRIPT = `
import('./node_modules/veryfront/esm/src/extensions/first-party-import.js').then(async (m) => {
  await m.importFirstPartyExtensionModule('ext-auth-jwt', '@veryfront/ext-auth-jwt');
  console.log('UNEXPECTEDLY_LOADED');
}).catch((e) => { console.error(e.message); process.exit(1); });
`;

const AUTH_LOADED_SCRIPT = `
import('./node_modules/veryfront/esm/src/extensions/first-party-import.js').then(async (m) => {
  const mod = await m.importFirstPartyExtensionModule('ext-auth-jwt', '@veryfront/ext-auth-jwt');
  if (typeof mod.createAuthProvider !== 'function') process.exit(1);
});
`;

// Deliberately a bare specifier, resolved by Node against the package's own
// `exports`. The deep `./node_modules/veryfront/esm/...` paths used above
// bypass that map, so only this proves the subpath is actually exported —
// the failure a hosted create-project flow would hit, and the one this
// repository's in-tree tests cannot see because they all import by relative
// path. Without the entry it fails with ERR_PACKAGE_PATH_NOT_EXPORTED.
const SCAFFOLD_SCRIPT = `
const { materializeScaffold, listScaffoldTemplates } = await import('veryfront/internal/scaffold');
const { mkdir, writeFile } = await import('node:fs/promises');
const { dirname, resolve, sep } = await import('node:path');
const names = listScaffoldTemplates();
for (const name of ['minimal', 'ai-agent', 'agentic-workflow']) {
  if (!names.includes(name)) throw new Error('scaffold cannot create ' + name);
}
const { files } = await materializeScaffold({
  template: 'ai-agent',
  projectName: 'smoke-app',
});
const paths = files.map((file) => file.path);
for (const required of ['package.json', 'AGENTS.md', '.gitignore']) {
  if (!paths.includes(required)) {
    throw new Error('materialized project is missing ' + required);
  }
}
const pkg = JSON.parse(files.find((file) => file.path === 'package.json').content);
if (pkg.name !== 'smoke-app') {
  throw new Error('materialized package.json has the wrong name: ' + pkg.name);
}
const projectRoot = resolve('.');
for (const file of files) {
  const target = resolve(projectRoot, file.path);
  if (!target.startsWith(projectRoot + sep)) {
    throw new Error('materialized project contains an invalid path: ' + file.path);
  }
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, file.content);
}
`;

async function checkRootInstall(workDir: string): Promise<void> {
  console.log(
    "== 1. root install: CLI and deferred parser extension run under Node",
  );
  const version = await run("node", [
    "node_modules/veryfront/bin/veryfront.js",
    "--version",
  ], { cwd: workDir, timeoutMs: 120_000 });
  if (version.code !== 0 || !version.stdout.includes("Veryfront CLI")) {
    fail("CLI --version failed on root install");
  }
  const schema = await run("node", [
    "node_modules/veryfront/bin/veryfront.js",
    "schema",
    "--json",
  ], { cwd: workDir, timeoutMs: 120_000 });
  if (schema.code !== 0) {
    fail(
      "CLI schema --json failed on root install (bundled ext-schema-zod broken)",
    );
  }

  const pins = await run("node", [
    "-e",
    `
const p = require('./node_modules/veryfront/package.json');
if (p.dependencies?.['@veryfront/ext-parser-babel'] !== p.version) process.exit(1);
if (p.dependencies?.['@veryfront/ext-dev-ui-react'] !== p.version) process.exit(1);
if (p.dependencies?.['@veryfront/ext-yaml'] !== p.version) process.exit(1);
if (p.dependencies?.['@veryfront/ext-node-websocket-ws'] !== p.version) process.exit(1);
`,
  ], { cwd: workDir, timeoutMs: 120_000 });
  if (pins.code !== 0) {
    fail("root package does not pin standard extensions to its version");
  }

  const deferred = await run("node", [
    "--input-type=module",
    "-e",
    DEFERRED_PARSER_SCRIPT,
  ], { cwd: workDir, timeoutMs: 120_000 });
  if (deferred.code !== 0) {
    fail(
      `root deferred builtin did not register a working CodeParser\n${deferred.combined}`,
    );
  }

  await runChecked("root MLflow public import", "node", [
    "--input-type=module",
    "-e",
    `import factory from "veryfront/extensions/ext-eval-report-mlflow";
if (factory({ trackingUri: "https://mlflow.example.test" }).name !== "ext-eval-report-mlflow") {
  throw new Error("Bundled MLflow factory is unavailable");
}`,
  ], { cwd: workDir, timeoutMs: 120_000 });

  const mlflowProject = `${workDir}/mlflow-config-smoke`;
  await Deno.mkdir(mlflowProject);
  await Deno.writeTextFile(
    `${mlflowProject}/veryfront.config.ts`,
    `
import extEvalReportMlflow from "veryfront/extensions/ext-eval-report-mlflow";
import { defineConfig } from "veryfront";
export default defineConfig({
  extensions: [extEvalReportMlflow({ trackingUri: "https://mlflow.example.test" })],
});
`,
  );
  const mlflowConfig = await runChecked("root MLflow config", "node", [
    "../node_modules/veryfront/bin/veryfront.js",
    "eval",
    "--list",
  ], { cwd: mlflowProject, timeoutMs: 120_000 });
  if (!mlflowConfig.combined.includes("No evals found.")) {
    fail(
      `MLflow config did not reach eval discovery\n${mlflowConfig.combined}`,
    );
  }

  console.log(
    "== 1b. root install: workspace-source fallback loads under Deno",
  );
  const denoLoad = await run("deno", [
    "eval",
    `--node-modules-dir=${denoNodeModulesDir}`,
    DENO_BUNDLER_SCRIPT,
  ], { cwd: workDir, timeoutMs: 120_000 });
  if (denoLoad.code !== 0) {
    fail(
      `Deno could not load the packed bundler extension\n${denoLoad.combined}`,
    );
  }
  const denoNotFound = await run("deno", [
    "eval",
    `--node-modules-dir=${denoNodeModulesDir}`,
    DENO_NOT_FOUND_SCRIPT,
  ], { cwd: workDir, timeoutMs: 120_000 });
  if (denoNotFound.code !== 0) {
    fail(`Packed Deno absence classifier failed\n${denoNotFound.combined}`);
  }
}

async function checkOptionalPeer(
  workDir: string,
  registryVersion?: string,
): Promise<void> {
  console.log("== 2. root install: optional peers declared");
  const version = registryVersion ?? JSON.parse(
    await Deno.readTextFile(`${workDir}/node_modules/veryfront/package.json`),
  ).version;
  const peers = await run("node", [
    "-e",
    `
const p = require('./node_modules/veryfront/package.json');
if (!p.peerDependencies?.['@huggingface/transformers']) process.exit(1);
if (p.peerDependenciesMeta?.['@huggingface/transformers']?.optional !== true) process.exit(1);
for (const name of ['@veryfront/ext-document-kreuzberg', '@veryfront/ext-content-mdx']) {
  if (p.peerDependencies?.[name] !== process.argv[1]) process.exit(2);
  if (p.peerDependenciesMeta?.[name]?.optional !== true || p.dependencies?.[name]) process.exit(2);
}
`,
    firstPartyVersions(version).peer,
  ], { cwd: workDir, timeoutMs: 120_000 });
  if (peers.code === 2) {
    fail(
      "MDX and Kreuzberg must be optional peers in the compatible framework range",
    );
  }
  if (peers.code !== 0) {
    fail(
      "@huggingface/transformers optional peer missing from root package.json",
    );
  }
}

async function checkExtensionVersions(workDir: string): Promise<void> {
  await runChecked("extension versions", "node", [
    "--input-type=module",
    "-e",
    `
import { mkdir, writeFile } from "node:fs/promises";
import { equal, rejects } from "node:assert/strict";
import { importFirstPartyExtensionModule } from "veryfront/internal/extensions/first-party-import";
import { createRequire } from "node:module";
const { version } = createRequire(import.meta.url)("veryfront/package.json");
async function fixture(name, installed, source) {
  // Keep fixtures private to the packed framework even if the registry
  // smoke installed a real Sentry extension in the consumer.
  const dir = "node_modules/veryfront/node_modules/" + name;
  await mkdir(dir + "/esm", { recursive: true });
  await writeFile(dir + "/package.json", JSON.stringify({
    name, version: installed,
    exports: { ".": { import: "./esm/index.js" }, "./node": { import: "./esm/node.js" } },
  }), { flag: "wx" });
  await writeFile(dir + "/esm/package.json", '{"type":"module"}');
  await writeFile(dir + "/esm/index.js", source);
  await writeFile(dir + "/esm/node.js", source);
}
const name = "@veryfront/ext-version-check";
await fixture(name, version, "export const loaded = true");
for (const options of [{}, { sourceEntry: "node", packageSubpath: "node" }]) {
  const extension = await importFirstPartyExtensionModule("ext-version-check", name, options);
  equal(extension.loaded, true);
}
async function checkMismatch(name, load) {
  await fixture(name, "99.9.9", "throw Error('incompatible package executed')");
  await rejects(load,
    (error) => error.message.includes("veryfront@" + version) &&
      error.message.includes(name + "@99.9.9") &&
      error.message.includes("Run ") && error.message.includes(name + "@" + version),
  );
}
const mismatch = "@veryfront/ext-version-mismatch";
await checkMismatch(mismatch, () => importFirstPartyExtensionModule("ext-version-mismatch", mismatch));
const { initializeNodeAgentServiceSentryApplicationErrors } =
  await import("./node_modules/veryfront/esm/src/agent/service/node-sentry.js");
await checkMismatch("@veryfront/ext-observability-sentry", () =>
  initializeNodeAgentServiceSentryApplicationErrors({
    env: { SENTRY_ENABLED: "true", SENTRY_DSN: "fixture" },
  }),
);
`,
  ], { cwd: workDir, timeoutMs: 120_000 });
}

async function checkMissingExtension(workDir: string): Promise<void> {
  console.log(
    "== 3. root install: missing extension failure names the installable package",
  );
  const missing = await run("node", ["-e", AUTH_IMPORT_SCRIPT], {
    cwd: workDir,
    timeoutMs: 120_000,
  });
  if (missing.code === 0) {
    fail("ext-auth-jwt import unexpectedly succeeded on bare install");
  }
  if (
    !missing.combined.includes(
      "install @veryfront/ext-auth-jwt alongside veryfront",
    )
  ) {
    fail(
      `missing-extension error lacks the install hint: ${missing.combined}`,
    );
  }
}

async function checkAuthExtensionLoads(
  workDir: string,
  plan: InstallPlan,
): Promise<void> {
  console.log("== 4. with @veryfront/ext-auth-jwt installed: extension loads");
  // Keep the root install's automatic peer resolution under test. The next
  // scaffold replaces package.json without another install, so include its
  // exact React pair now, while npm still has the tested first-party specs.
  await npmInstall(workDir, plan, [
    ...plan.authInstallSpecs,
    `react@${MINIMUM_REACT_VERSION}`,
    `react-dom@${MINIMUM_REACT_VERSION}`,
  ]);
  const loaded = await run("node", ["-e", AUTH_LOADED_SCRIPT], {
    cwd: workDir,
    timeoutMs: 120_000,
  });
  if (loaded.code !== 0) {
    fail(
      `ext-auth-jwt did not load after installing @veryfront/ext-auth-jwt\n${loaded.combined}`,
    );
  }
}

async function checkBrokenTransitiveDependency(workDir: string): Promise<void> {
  console.log("== 5. broken transitive dependency surfaces the real error");
  await Deno.rename(
    `${workDir}/node_modules/jose`,
    `${workDir}/node_modules/jose.smoke-removed`,
  );
  let broken: RunResult;
  try {
    broken = await run("node", ["-e", AUTH_IMPORT_SCRIPT], {
      cwd: workDir,
      timeoutMs: 120_000,
    });
  } finally {
    await Deno.rename(
      `${workDir}/node_modules/jose.smoke-removed`,
      `${workDir}/node_modules/jose`,
    );
  }
  if (broken.code === 0) {
    fail("ext-auth-jwt import unexpectedly succeeded with jose removed");
  }
  if (!broken.combined.includes("jose")) {
    fail(
      `broken transitive dependency error does not name the real missing package: ${broken.combined}`,
    );
  }
  if (
    broken.combined.includes(
      "install @veryfront/ext-auth-jwt alongside veryfront",
    )
  ) {
    fail(
      `broken transitive dependency was misclassified as a missing extension: ${broken.combined}`,
    );
  }
}

async function checkScaffoldExport(workDir: string): Promise<void> {
  console.log("== 6. scaffold resolves through the published exports map");
  const scaffold = await run("node", [
    "--input-type=module",
    "-e",
    SCAFFOLD_SCRIPT,
  ], { cwd: workDir, timeoutMs: 120_000 });
  if (scaffold.code !== 0) {
    fail(
      `veryfront/internal/scaffold did not resolve from an installed package\n${scaffold.combined}`,
    );
  }
}

/** Operations a published Studio consumer drives through `veryfront/runs/target`. */
const RUNS_SDK_CONSUMER_OPERATIONS = [
  "listRuns",
  "getRun",
  "getRunSnapshot",
  "streamRunEvents",
  "listRunChildRuns",
  "resumeRun",
  "createInputResponse",
] as const;

const RUNS_SDK_SCRIPT = `
const { readFile } = await import('node:fs/promises');
const { createServer } = await import('node:http');
const { deepStrictEqual, ok } = await import('node:assert/strict');
const { createRunsApiTransport, createRunsSdk, RUNS_OPERATIONS } = await import(
  'veryfront/runs/target'
);
const fixtures = JSON.parse(await readFile('runs-operation-fixtures.json', 'utf8'));
let fixture;
const requests = [];
const server = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    requests.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    const { status, body } = fixture.response;
    if (body === undefined) return response.writeHead(status).end();
    if (typeof body === 'string') {
      return response.writeHead(status, { 'Content-Type': 'text/event-stream' }).end(body);
    }
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
try {
  const runs = createRunsSdk({
    transport: createRunsApiTransport({
      apiUrl: 'http://127.0.0.1:' + server.address().port,
      authToken: 'consumer-token',
      retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
    }),
  });
  for (const [operationId, operationFixture] of Object.entries(fixtures)) {
    fixture = operationFixture;
    requests.length = 0;
    const result = runs[operationId](fixture.input);
    if (RUNS_OPERATIONS[operationId].stream) {
      const frames = [];
      for await (const frame of result) frames.push(frame);
      const expected = fixture.response.body.split('\\n\\n').filter(Boolean).map((block) => {
        const lines = block.split('\\n');
        const id = lines.find((line) => line.startsWith('id: '));
        const data = lines.filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
        return { id: id ? id.slice(4) : null, event: JSON.parse(data.join('\\n')) };
      });
      ok(expected.length > 0, operationId + ' fixture has no frames');
      deepStrictEqual(frames, expected, operationId);
      deepStrictEqual(Object.keys(frames[0].event).sort(), ['created_at', 'event_id', 'event_type', 'is_error', 'payload']);
      deepStrictEqual(frames[0].id, String(frames[0].event.event_id));
      deepStrictEqual(frames[0].event.payload.type, frames[0].event.event_type);
    } else {
      deepStrictEqual(await result, fixture.response.body, operationId);
    }
    const [request] = requests;
    deepStrictEqual(requests.map(({ url }) => url), [fixture.url], operationId);
    deepStrictEqual(request.method, RUNS_OPERATIONS[operationId].method, operationId);
    deepStrictEqual(request.headers.authorization, 'Bearer consumer-token', operationId);
    for (const [name, value] of Object.entries(fixture.input.headers ?? {})) {
      deepStrictEqual(request.headers[name.toLowerCase()], String(value), operationId + ' ' + name);
    }
    if (fixture.input.body !== undefined) {
      deepStrictEqual(JSON.parse(request.body), fixture.input.body, operationId + ' body');
    }
  }
} finally {
  server.close();
}
`;

async function checkRunsSdkExport(workDir: string): Promise<void> {
  console.log(
    "== 6c. runs/target SDK drives Runs operations from the published exports map",
  );
  const fixturesModule = `${ROOT_DIR}/src/runs/target/client.test-helpers.ts`;
  const fixturesPath = `${workDir}/runs-operation-fixtures.json`;
  await runChecked(
    "write Runs operation fixtures",
    "deno",
    [
      "eval",
      `--config=${ROOT_DIR}/deno.json`,
      `const { RUNS_OPERATION_FIXTURES } = await import(${
        JSON.stringify(fixturesModule)
      });
const operations = ${JSON.stringify(RUNS_SDK_CONSUMER_OPERATIONS)};
await Deno.writeTextFile(
  ${JSON.stringify(fixturesPath)},
  JSON.stringify(Object.fromEntries(operations.map((id) => [id, RUNS_OPERATION_FIXTURES[id]]))),
);`,
    ],
    { cwd: ROOT_DIR, timeoutMs: 120_000 },
  );
  const runsSdk = await run("node", [
    "--input-type=module",
    "-e",
    RUNS_SDK_SCRIPT,
  ], { cwd: workDir, timeoutMs: 120_000 });
  if (runsSdk.code !== 0) {
    fail(
      `veryfront/runs/target did not drive the Runs SDK from an installed package\n${runsSdk.combined}`,
    );
  }
}

async function checkInitIntegrations(workDir: string): Promise<void> {
  console.log("== 6b. init --integrations writes the integration scaffold");
  const init = await run("node", [
    "node_modules/veryfront/bin/veryfront.js",
    "init",
    "integration-demo",
    "--integrations",
    "linear",
    "--skip-install",
    "--skip-env-prompt",
  ], { cwd: workDir, timeoutMs: 120_000 });
  if (init.code !== 0) {
    fail(`init --integrations linear failed\n${init.combined}`);
  }
  if (init.combined.includes("Integration not found")) {
    fail(`init --integrations skipped linear\n${init.combined}`);
  }
  for (
    const path of [
      "lib/linear-client.ts",
      "tools/linear-create-issue.ts",
      "app/api/auth/linear/route.ts",
    ]
  ) {
    if (!(await pathExists(`${workDir}/integration-demo/${path}`))) {
      fail(
        `init --integrations linear did not write ${path}\n${init.combined}`,
      );
    }
  }
  await Deno.remove(`${workDir}/integration-demo`, { recursive: true });
}

async function writeFixtureTree(
  files: Record<string, string>,
): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), {
      recursive: true,
    });
    await Deno.writeTextFile(path, content);
  }
}

async function checkNodeTypeScriptConfig(workDir: string): Promise<void> {
  console.log(
    "== 7. TypeScript config loads without native Node type stripping",
  );
  const configSmoke = `${workDir}/node-config-smoke`;
  const esmDependency = `${workDir}/node_modules/vf-esm-config-condition-smoke`;
  const nestedHelper = `${configSmoke}/config-helper`;
  const nestedDependency =
    `${nestedHelper}/node_modules/vf-nested-config-smoke`;

  await writeFixtureTree({
    [`${configSmoke}/package.json`]: `{
  "type": "module",
  "imports": {
    "#config-values": "./config-values.ts"
  }
}
`,
    [`${esmDependency}/package.json`]: `{
  "name": "vf-esm-config-condition-smoke",
  "type": "module",
  "exports": {
    "node": {
      "import": "./import.js"
    }
  }
}
`,
    [`${esmDependency}/import.js`]: `export const suffix = "config smoke";
`,
    [`${configSmoke}/config-values.ts`]:
      `import { suffix } from "vf-esm-config-condition-smoke";

if (!import.meta.url.endsWith("/config-values.ts")) {
  throw new Error("Config helper import.meta.url did not preserve the source location");
}
if (!import.meta.resolve("vf-esm-config-condition-smoke").endsWith("/import.js")) {
  throw new Error("Config helper import.meta.resolve did not use ESM package conditions");
}

export const title: string = \`Node minimum \${suffix}\`;
`,
    [`${nestedDependency}/package.json`]: `{
  "name": "vf-nested-config-smoke",
  "type": "module",
  "exports": {
    "import": "./import.js"
  }
}
`,
    [`${nestedDependency}/import.js`]: `export default "nested config smoke";
`,
    [`${nestedHelper}/values.ts`]: `import nested from "vf-nested-config-smoke";

if (
  !import.meta.resolve("vf-nested-config-smoke").endsWith(
    "/config-helper/node_modules/vf-nested-config-smoke/import.js"
  )
) {
  throw new Error("Nested config dependency did not resolve from its declaring module");
}

export const nestedTitle: string = nested;
`,
    [`${configSmoke}/file-url-values.ts`]:
      `export const fileUrlTitle: string = "file URL config smoke";
`,
    [`${configSmoke}/app/page.tsx`]:
      `export default function Page(): React.ReactNode {
  return <main>Node minimum config smoke</main>;
}
`,
  });

  const fileUrl = (await runChecked("config file URL", "node", [
    "-e",
    'console.log(require("node:url").pathToFileURL(process.argv[1]).href)',
    `${configSmoke}/file-url-values.ts`,
  ], { timeoutMs: 30_000 })).stdout.trim();

  await Deno.writeTextFile(
    `${configSmoke}/veryfront.config.ts`,
    `const { defineConfig } = await import("veryfront");
import { title } from "#config-values";
import { nestedTitle } from "./config-helper/values.ts";
import { fileUrlTitle } from "${fileUrl}";

if (!import.meta.url.endsWith("/veryfront.config.ts")) {
  throw new Error("Config import.meta.url did not preserve the source location");
}

export default defineConfig({ title: title + " " + nestedTitle + " " + fileUrlTitle });
`,
  );

  const nodeHelp = await runChecked("node --help", "node", ["--help"], {
    timeoutMs: 30_000,
  });
  const stripTypesFlags = nodeHelp.stdout.includes("--no-strip-types")
    ? ["--no-strip-types"]
    : nodeHelp.stdout.includes("--no-experimental-strip-types")
    ? ["--no-experimental-strip-types"]
    : [];

  const esmBuild = await run("node", [
    ...stripTypesFlags,
    "../node_modules/veryfront/bin/veryfront.js",
    "build",
  ], {
    cwd: configSmoke,
    env: { VERYFRONT_NO_UPDATE_CHECK: "1" },
    timeoutMs: 300_000,
  });
  if (esmBuild.code !== 0) {
    fail(
      `TypeScript config module graph required Node native type stripping\n${esmBuild.combined}`,
    );
  }

  const cjsSmoke = `${workDir}/node-cjs-config-smoke`;
  const cjsDependency = `${workDir}/node_modules/vf-cjs-config-condition-smoke`;
  await writeFixtureTree({
    [`${cjsSmoke}/package.json`]: `{ "type": "commonjs" }
`,
    [`${cjsDependency}/package.json`]: `{
  "name": "vf-cjs-config-condition-smoke",
  "type": "module",
  "exports": {
    "require": "./require.cjs",
    "import": "./import.js"
  }
}
`,
    [`${cjsDependency}/require.cjs`]: `module.exports = "require-condition";
`,
    [`${cjsDependency}/import.js`]: `export default "wrong import condition";
`,
    [`${cjsSmoke}/veryfront.config.ts`]: `const path = require("node:path");
const title: string = require("vf-cjs-config-condition-smoke");
const filename = path.basename(__filename);
module.exports = {
  title: \`\${title} \${filename}\`,
  build: { outDir: \`dist-\${title}-\${filename}\` },
};
`,
    [`${cjsSmoke}/app/page.tsx`]:
      `export default function Page(): React.ReactNode {
  return <main>CommonJS config smoke</main>;
}
`,
  });

  const cjsBuild = await run("node", [
    "../node_modules/veryfront/bin/veryfront.js",
    "build",
  ], {
    cwd: cjsSmoke,
    env: { VERYFRONT_NO_UPDATE_CHECK: "1" },
    timeoutMs: 300_000,
  });
  if (cjsBuild.code !== 0) {
    fail(
      `CommonJS config requires did not resolve from the original project\n${cjsBuild.combined}`,
    );
  }
  const canary = await Deno.stat(
    `${cjsSmoke}/dist-require-condition-veryfront.config.ts`,
  ).catch(() => undefined);
  if (!canary?.isDirectory) {
    fail(
      "CommonJS config require condition or original filename canary was not applied",
    );
  }
}

// The starter's Markdown renderer imports react-markdown and remark-gfm from
// esm.sh, which the dev server fetches while it renders the page. A CDN stall
// then failed the release gate although the packed artifact was fine
// (veryfront-issue-inbox#4036). The timed starter render uses a local
// renderer instead, and the CDN-backed renderer moves to its own page, checked
// last, whose esm.sh outages are reported as such and never fail the smoke.
const CDN_MARKDOWN_ROUTE = "npm-cdn-markdown";
const CDN_MARKDOWN_TEXT = "cdn markdown smoke";
// The statuses shouldRetryHttpModuleFetch retries, once retries run out.
export const ESM_SH_OUTAGE: RegExp =
  /Failed to fetch https?:\/\/esm\.sh\/[^\s"]*: (?:5\d\d|408|425|429|[A-Z][A-Za-z]*Error)\b/;

async function isolateStarterCdnImports(workDir: string): Promise<void> {
  const rendererPath = `${workDir}/app/markdown-renderer.tsx`;
  const renderer = await Deno.readTextFile(rendererPath);
  if (!renderer.includes("react-markdown@")) {
    fail(
      "the ai-agent starter's Markdown renderer no longer imports react-markdown",
    );
  }
  await writeFixtureTree({
    [`${workDir}/app/${CDN_MARKDOWN_ROUTE}/markdown-renderer.tsx`]: renderer,
    [`${workDir}/app/${CDN_MARKDOWN_ROUTE}/page.tsx`]: `"use client";

import { MarkdownRenderer } from "./markdown-renderer.tsx";

export default function CdnMarkdownPage(): React.JSX.Element {
  return <MarkdownRenderer source="**${CDN_MARKDOWN_TEXT}**" />;
}
`,
    [rendererPath]: `"use client";

import type { MarkdownRendererProps } from "veryfront/markdown";

export function MarkdownRenderer({ source }: MarkdownRendererProps): React.JSX.Element {
  return <div>{source}</div>;
}
`,
  });
}

async function checkStarterCdnMarkdown(
  server: DevServer,
  devUrl: string,
): Promise<void> {
  console.log(
    "== 8c. starter Markdown renderer through esm.sh (CDN availability reported separately)",
  );
  const logStart = server.log().length;
  let status = 0;
  let body = "";
  let error = "";
  try {
    const page = await fetchWithTimeout(
      `${devUrl}${CDN_MARKDOWN_ROUTE}`,
      // Long enough for every module fetch to finish its bounded retries, so
      // an outage reaches its terminal error before this request gives up.
      120_000,
      {
        headers: { accept: "text/html" },
      },
    );
    status = page.status;
    body = page.body;
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  if (
    status === 200 && body.includes(`<strong>${CDN_MARKDOWN_TEXT}</strong>`)
  ) {
    console.log("esm.sh served the starter's Markdown modules.");
    return;
  }
  const requestLog = server.log().slice(logStart);
  // Only the terminal fetch error proves an outage: a retry warning can be
  // followed by a successful retry and an unrelated failure. A 4xx other than
  // 429 means the resolver asked for a wrong URL, which is a real regression.
  if (ESM_SH_OUTAGE.test(requestLog)) {
    console.log(
      `::warning::esm.sh did not serve the starter's Markdown modules (status ${
        status || error
      }); the packed artifact passed every other check. This is a CDN outage, not an artifact failure.`,
    );
    return;
  }
  fail(
    `starter Markdown page failed without an esm.sh fetch failure (status ${
      status || error
    })`,
    requestLog,
  );
}

async function writeStarterFixtures(workDir: string): Promise<void> {
  await isolateStarterCdnImports(workDir);
  await writeFixtureTree({
    [`${workDir}/app/api/npm-smoke/route.ts`]:
      `export function GET(): Response {
  return Response.json({ ok: true });
}
`,
    // The fixture points ANTHROPIC_BASE_URL at its own dev server, so the
    // provider transport reaches `/api/npm-black-hole` as a server-to-server
    // POST holding no `__Host-vf_csrf` cookie. No third-party API client can
    // perform double-submit, and `security.csrf.excludePaths` is the
    // documented remedy for exactly that. It is scoped to the stand-in
    // provider route; the workflow routes the browser calls stay enforced,
    // and the smoke echoes their token below.
    [`${workDir}/veryfront.config.ts`]: `export default {
  security: {
    csrf: {
      excludePaths: ["/api/npm-black-hole"],
    },
  },
};
`,
    [`${workDir}/app/api/npm-black-hole/messages/route.ts`]:
      `export async function POST(request: Request): Promise<Response> {
  const body = await request.json() as { model?: unknown };
  const url = new URL(request.url);
  if (
    url.pathname !== "/api/npm-black-hole/messages" ||
    request.headers.get("x-api-key") !== "npm-smoke-key" ||
    body.model !== "claude-haiku-4-5-20251001"
  ) {
    return Response.json({ error: "unexpected Anthropic request" }, { status: 400 });
  }
  console.log("NPM_SMOKE_BLACK_HOLE_RECEIVED");
  return await new Promise<Response>(() => {});
}
`,
    [`${workDir}/agents/timeout-smoke.ts`]:
      `import { agent } from "veryfront/agent";

export default agent({
  id: "timeout-smoke",
  model: "anthropic/claude-haiku-4-5-20251001",
  system: "Reply with OK.",
  maxSteps: 1,
});
`,
    [`${workDir}/workflows/timeout-smoke.ts`]:
      `import { agentStep, workflow } from "veryfront/workflow";
import { defineSchema } from "veryfront/schemas";

export default workflow({
  id: "timeout-smoke",
  inputSchema: defineSchema((v) => v.object({ message: v.string() }))(),
  steps: [
    agentStep("call-provider", "timeout-smoke", {
      input: (context) => (context.input as { message: string }).message,
      timeout: "2s",
    }),
  ],
});
`,
    [`${workDir}/lib/workflows.ts`]:
      `import { getAgent, getAllAgentIds } from "veryfront/agent";
import { getTool } from "veryfront/tool";
import { createWorkflowClient, type Workflow } from "veryfront/workflow";
import timeoutSmoke from "../workflows/timeout-smoke.ts";

const globalScope = globalThis as typeof globalThis & {
  npmSmokeWorkflowClient?: ReturnType<typeof createWorkflowClient>;
};

export const workflows = globalScope.npmSmokeWorkflowClient ??= createWorkflowClient({
  executor: {
    stepExecutor: {
      agentRegistry: { get: getAgent, list: getAllAgentIds },
      toolRegistry: { get: getTool },
    },
  },
});

workflows.register(timeoutSmoke as Workflow<unknown, unknown>);
`,
    [`${workDir}/app/api/workflows/[...path]/route.ts`]:
      `import { createWorkflowHandler } from "veryfront/workflow";
import { workflows } from "../../../../lib/workflows.ts";

export const { GET, POST } = createWorkflowHandler(workflows, {
  authorize: () => "npm-smoke-test",
});
`,
  });
}

interface DevServer {
  child: Deno.ChildProcess;
  exitCode: () => number | undefined;
  status: Promise<Deno.CommandStatus>;
  log: () => string;
  pumps: Promise<void>[];
}

function pumpStream(
  stream: ReadableStream<Uint8Array>,
  chunks: string[],
): Promise<void> {
  const streamDecoder = new TextDecoder();
  return (async () => {
    for await (const chunk of stream) {
      chunks.push(streamDecoder.decode(chunk, { stream: true }));
    }
    chunks.push(streamDecoder.decode());
  })().catch(() => {});
}

// The reusable public-pool workflow is loaded from main. Keep the checks in
// the checked-out smoke so the first merge group exercises the candidate.
export async function checkMinimumRuntimes(
  workDir: string,
  specs: string[],
): Promise<void> {
  const node = await runChecked("Node version", "node", ["--version"], {
    cwd: workDir,
    timeoutMs: 30_000,
  });
  // The other matrix leg runs the existing Node smoke on the current line.
  if (node.stdout.startsWith(`v${CURRENT_NPM_SMOKE_NODE_RELEASE_LINE}.`)) {
    return;
  }

  const fixture = `${workDir}/runtime-tools`;
  await Deno.mkdir(fixture);
  for (const file of ["package.json", "package-lock.json"]) {
    await Deno.copyFile(
      `${ROOT_DIR}/tests/node/minimum-runtimes/${file}`,
      `${fixture}/${file}`,
    );
  }
  await runChecked("install pinned smoke runtimes", "npm", [
    "ci",
    "--ignore-scripts",
    "--include=optional",
    "--no-audit",
    "--no-fund",
  ], { cwd: fixture, timeoutMs: 180_000 });
  const modules = `${fixture}/node_modules`;
  const mac = Deno.build.os === "darwin";
  const deno = mac ? "@deno/darwin-arm64" : "@deno/linux-x64-glibc";
  const bun = mac ? "@oven/bun-darwin-aarch64" : "@oven/bun-linux-x64";
  const runtimes = [
    ["node", "node", MINIMUM_NODE_VERSION],
    ["deno", `${modules}/${deno}/deno`, MINIMUM_DENO_VERSION],
    ["bun", `${modules}/${bun}/bin/bun`, MINIMUM_BUN_VERSION],
  ] as const;
  for (const [runtime, executable, version] of runtimes) {
    await checkMinimumStarter(workDir, runtime, executable, version, specs);
  }
}

/** Exercise the installed bin directly so a shebang cannot substitute Node. */
async function checkMinimumStarter(
  workDir: string,
  runtime: "node" | "deno" | "bun",
  executable: string,
  version: string,
  specs: string[],
): Promise<void> {
  const name = `minimum-${runtime}`;
  const cwd = `${workDir}/${name}`;
  const label = `${runtime} ${version}`;
  const env = {
    ...(runtime === "node"
      ? {}
      : { PATH: `${dirname(executable)}:${Deno.env.get("PATH")}` }),
    CI: "1",
    VERYFRONT_NO_UPDATE_CHECK: "1",
  };
  const exec = (step: string, dir: string, ...args: string[]) =>
    runChecked(`${label} ${step}`, executable, args, {
      cwd: dir,
      env,
      timeoutMs: 120_000,
    });
  const actual = await exec("version", workDir, "--version");
  const reported =
    actual.stdout.trim().replace(/^(deno |v)/, "").split(/\s+/)[0];
  if (reported !== version) {
    fail(`Expected ${label}, got ${actual.stdout}`);
  }
  console.log(`== ${label}: create and typecheck minimal starter`);
  // npm owns the installed local tarballs. Deno auto mode resolves them again.
  const runner = runtime === "deno"
    ? ["run", "-A", "--node-modules-dir=manual"]
    : [];
  const cli = [...runner, "node_modules/veryfront/bin/veryfront.js"];
  await exec(
    "init",
    workDir,
    ...cli,
    "init",
    name,
    "--template",
    "minimal",
    "--runtime",
    runtime,
    "--skip-install",
    "--skip-env-prompt",
  );
  // A non-default extension exercises file URL resolution during discovery.
  const extraSpecs = runtime === "bun"
    ? await listTarballs(
      workDir,
      /^veryfront-ext-llm-anthropic-.*\.tgz$/,
      "ext-llm-anthropic",
    )
    : [];
  await runChecked(`${label} install`, "npm", [
    "install",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    "--save-exact",
    ...[...specs, ...extraSpecs].map((spec) => `${workDir}/${spec}`),
    `react@${MINIMUM_REACT_VERSION}`,
    `react-dom@${MINIMUM_REACT_VERSION}`,
  ], { cwd, timeoutMs: 180_000 });
  await exec(
    "typecheck",
    cwd,
    ...runner,
    "node_modules/typescript/bin/tsc",
    "--noEmit",
  );
  if (runtime === "node") {
    console.log(`== ${label}: check the types of every public entry point`);
    await writePublishedTypesProject(cwd);
    await exec(
      "library typecheck",
      cwd,
      "node_modules/typescript/bin/tsc",
      "-p",
      "published-types",
    );
  }
  if (runtime === "deno") {
    await Deno.copyFile(
      `${ROOT_DIR}/tests/node/minimum-runtimes/deno-cli.mjs`,
      `${cwd}/deno-cli.mjs`,
    );
  }
  const starterCli = runtime === "deno" ? [...runner, "deno-cli.mjs"] : cli;
  for (const mode of ["dev", "serve"]) {
    if (mode === "serve") {
      console.log(`== ${label}: build`);
      await exec("build", cwd, ...starterCli, "build");
    }
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const port = String(listener.addr.port);
    listener.close();
    const server = startServer(cwd, executable, [
      ...starterCli,
      mode,
      "--port",
      port,
      ...(mode === "dev" ? ["--no-hmr"] : []),
    ], env);
    try {
      await checkMinimumStarterPage(
        server,
        `http://127.0.0.1:${port}/`,
        `${label} ${mode}`,
      );
    } finally {
      await stopDevServer(server);
    }
  }
}

/**
 * Write a TypeScript project that imports every public entry point with
 * library checking on. The starters turn `skipLibCheck` on, so their typecheck
 * accepts a published declaration that does not compile.
 */
export async function writePublishedTypesProject(cwd: string): Promise<void> {
  const { exports } = JSON.parse(
    await Deno.readTextFile(`${cwd}/node_modules/veryfront/package.json`),
  );
  const entries = Object.keys(exports).filter((entry) =>
    !entry.endsWith(".json") && !entry.includes("*")
  );
  if (entries.length === 0) {
    fail("The installed veryfront package has no entry points");
  }
  await Deno.mkdir(`${cwd}/published-types`, { recursive: true });
  await Deno.writeTextFile(
    `${cwd}/published-types/index.ts`,
    entries.map((entry, index) =>
      `export type * as entry${index} from "veryfront${entry.slice(1)}";\n`
    ).join(""),
  );
  await Deno.writeTextFile(
    `${cwd}/published-types/tsconfig.json`,
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        lib: ["ES2023", "DOM", "DOM.Iterable"],
        jsx: "react-jsx",
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        // Load only what the declarations refer to. By default TypeScript also
        // loads every installed `@types` package, and `@types/mdx` does not
        // compile with the React 19 types.
        types: [],
      },
      files: ["index.ts"],
    }),
  );
}

export async function checkMinimumStarterPage(
  server: Pick<DevServer, "exitCode" | "log">,
  url: string,
  label: string,
  request = fetchWithTimeout,
): Promise<void> {
  const failPage = (message: string): never => {
    const code = server.exitCode();
    const exit = code === undefined ? "" : ` (server exit code ${code})`;
    fail(`${label}: ${message}${exit}`, server.log());
  };
  const deadline = Date.now() + 60_000;
  let page;
  while (server.exitCode() === undefined && Date.now() < deadline) {
    try {
      page = await request(url, 30_000, {
        headers: { accept: "text/html" },
      });
      break;
    } catch (error) {
      if (!(error instanceof TypeError)) {
        failPage(`starter request failed (${error})`);
      }
      await budgetedDelay(250, label);
    }
  }
  if (page?.status !== 200 || !page.body.includes("Welcome to Veryfront")) {
    failPage(
      `expected the starter home page (HTTP ${page?.status ?? "unavailable"})`,
    );
  }
  console.log(
    `== ${label} GET / returned 200 and the starter heading`,
  );
}

function startDevServer(workDir: string, port: string): DevServer {
  return startServer(workDir, "node", [
    "node_modules/veryfront/bin/veryfront.js",
    "dev",
    "--port",
    port,
    "--no-hmr",
  ], {
    CI: "1",
    NO_COLOR: "1",
    NODE_ENV: "development",
    LOG_FORMAT: "text",
    VERYFRONT_NO_UPDATE_CHECK: "1",
    VF_DISABLE_LRU_INTERVAL: "1",
    SSR_TRANSFORM_PER_PROJECT_LIMIT: "0",
    REVALIDATION_PER_PROJECT_LIMIT: "0",
    ANTHROPIC_API_KEY: "npm-smoke-key",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/api/npm-black-hole`,
    VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS: "true",
  });
}

// Servers are detached. The signal handler must also stop the starter that
// is running when the job is cancelled.
let activeServer: DevServer | undefined;

function startServer(
  cwd: string,
  executable: string,
  args: string[],
  env: Record<string, string>,
): DevServer {
  const child = new Deno.Command(executable, {
    args,
    cwd,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    detached: true,
  }).spawn();

  const chunks: string[] = [];
  let exitCode: number | undefined;
  const status = child.status.then((result) => {
    exitCode = result.code;
    return result;
  });
  activeServer = {
    child,
    exitCode: () => exitCode,
    status,
    log: () => chunks.join(""),
    pumps: [
      pumpStream(child.stdout, chunks),
      pumpStream(child.stderr, chunks),
    ],
  };
  return activeServer;
}

function killDevServer(server: DevServer, signal: Deno.Signal): void {
  try {
    Deno.kill(-server.child.pid, signal);
  } catch {
    try {
      server.child.kill(signal);
    } catch {
      // The server may already have exited.
    }
  }
}

async function stopDevServer(server: DevServer | undefined): Promise<void> {
  if (!server) return;
  killDevServer(server, "SIGTERM");
  for (
    let attempt = 0;
    attempt < 50 && server.exitCode() === undefined;
    attempt++
  ) {
    await delay(100);
  }
  if (server.exitCode() === undefined) killDevServer(server, "SIGKILL");
  await server.status.catch(() => {});
  await Promise.all(server.pumps);
  if (server === activeServer) activeServer = undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A wait bounded by the budget as well as its own length, so a readiness poll
 * cannot carry the smoke past its deadline one interval at a time.
 */
function budgetedDelay(ms: number, what: string): Promise<void> {
  return delay(Math.min(ms, requireSmokeBudget(what)));
}

async function fetchWithTimeout(
  url: URL | string,
  timeoutMs: number,
  init: RequestInit = {},
): Promise<{ status: number; body: string; headers: Headers }> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(
      Math.min(timeoutMs, requireSmokeBudget(String(url))),
    ),
  });
  return {
    status: response.status,
    body: await response.text(),
    headers: response.headers,
  };
}

async function checkStarterDevServer(
  server: DevServer,
  devUrl: string,
): Promise<{ csrfToken: string }> {
  console.log(
    "== 8. published ai-agent starter: page and API route render over HTTP",
  );

  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (server.exitCode() !== undefined) break;
    if (server.log().includes("✓ App ready")) {
      ready = true;
      break;
    }
    await budgetedDelay(250, "the dev server readiness wait");
  }
  if (!ready) {
    fail(
      "packed ai-agent starter dev server did not become ready",
      server.log(),
    );
  }

  let page: { status: number; body: string; headers: Headers };
  try {
    page = await fetchWithTimeout(devUrl, 30_000, {
      headers: { accept: "text/html" },
    });
  } catch (error) {
    fail(
      `packed ai-agent starter did not return HTTP 200 (${
        error instanceof Error ? error.message : String(error)
      })`,
      server.log(),
    );
  }
  if (page.status !== 200) {
    fail(
      `packed ai-agent starter did not return HTTP 200 (last status: ${page.status})`,
      server.log(),
    );
  }
  // The starter names no agent id, so its title is the resolved agent's name
  // and the server has no agent to resolve from: the document ships the
  // fallback and the client swaps in the agent's name once `GET /api/agents`
  // answers. Asserting a fixed name here is what hard-wired `assistant` into
  // the template. That the route and the page resolve the right agent — and
  // keep working when it is renamed — is covered by
  // `src/agent/ag-ui/app-agent.test.ts` and the isolated-route integration
  // test; what this asserts is that the document renders a managed title at
  // all, which is what broke when the page went blank.
  if (!/<title[^>]*data-vf-head="true"[^>]*>Chat<\/title>/.test(page.body)) {
    fail(
      `packed ai-agent starter response did not contain its title\n${
        page.body.slice(0, 2_000)
      }`,
    );
  }

  let api: { status: number; body: string };
  try {
    api = await fetchWithTimeout(`${devUrl}api/npm-smoke`, 30_000);
  } catch (error) {
    fail(
      `packed npm API route did not return HTTP 200 (${
        error instanceof Error ? error.message : String(error)
      })`,
      server.log(),
    );
  }
  if (api.status !== 200) {
    fail(
      `packed npm API route did not return HTTP 200 (last status: ${api.status})`,
      server.log(),
    );
  }
  if (api.body !== '{"ok":true}') {
    fail(
      `packed npm API route returned an unexpected body: ${api.body}`,
      server.log(),
    );
  }

  if (
    /Could not resolve relative import|Cached module has missing dependency|Critical page module failed to load|Failed to preload TSX layout|Cannot find module.*_dnt/
      .test(server.log())
  ) {
    fail(
      "packed ai-agent starter logged an SSR module-resolution failure",
      server.log(),
    );
  }

  // `createWorkflowHandler` is mounted at a project API path, so the
  // project's `security.csrf` gate covers it in local development exactly as
  // it does after deploy. The framework's own workflow React hooks satisfy
  // that gate by echoing the issued cookie back in the header, and this
  // smoke has to do the same.
  let csrfToken = "";
  for (const cookie of page.headers.getSetCookie()) {
    const match = /^__Host-vf_csrf=([^;]*)/.exec(cookie);
    if (match) {
      csrfToken = match[1] ?? "";
      break;
    }
  }
  if (!csrfToken) {
    fail(
      "packed ai-agent starter served no __Host-vf_csrf cookie on its HTML document",
      server.log(),
    );
  }
  return { csrfToken };
}

async function checkWorkflowTimeout(
  server: DevServer,
  devUrl: string,
  csrfToken: string,
): Promise<void> {
  console.log("== 9. packed workflow: provider hang reaches a durable timeout");
  const mutationHeaders = {
    "content-type": "application/json",
    cookie: `__Host-vf_csrf=${csrfToken}`,
    "x-csrf-token": csrfToken,
  };

  try {
    const startResponse = await fetchWithTimeout(
      new URL("api/workflows/timeout-smoke/start", devUrl),
      30_000,
      {
        method: "POST",
        headers: mutationHeaders,
        body: JSON.stringify({ input: { message: "hello" } }),
      },
    );
    const started = JSON.parse(startResponse.body) as { runId?: unknown };
    if (
      startResponse.status < 200 || startResponse.status >= 300 ||
      typeof started.runId !== "string" || started.runId.length === 0
    ) {
      throw new Error(
        `Workflow start failed (${startResponse.status}): ${startResponse.body}`,
      );
    }

    const detailUrl = new URL(`api/workflows/runs/${started.runId}`, devUrl);
    const pollingDeadline = Date.now() + 10_000;
    let runDetail:
      | {
        nodeStates?: Record<string, { status?: string; error?: unknown }>;
      }
      | undefined;
    while (Date.now() < pollingDeadline) {
      try {
        const response = await fetchWithTimeout(detailUrl, 5_000);
        if (response.status >= 200 && response.status < 300) {
          runDetail = JSON.parse(response.body);
          if (
            runDetail?.nodeStates?.["call-provider"]?.status === "failed"
          ) break;
        }
      } catch {
        // Poll again until the deadline.
      }
      await budgetedDelay(250, "the workflow run poll");
    }

    const node = runDetail?.nodeStates?.["call-provider"];
    if (node?.status !== "failed") {
      throw new Error(
        `Workflow did not reach terminal failure: ${JSON.stringify(runDetail)}`,
      );
    }
    if (
      typeof node.error !== "string" ||
      !node.error.includes("timed out after 2000ms")
    ) {
      throw new Error(
        `Workflow reported the wrong failure: ${JSON.stringify(node)}`,
      );
    }

    const health = await fetchWithTimeout(`${devUrl}api/npm-smoke`, 5_000);
    if (health.status < 200 || health.status >= 300) {
      throw new Error(`Server unhealthy after timeout: HTTP ${health.status}`);
    }
  } catch (error) {
    fail(
      `packed workflow timeout journey failed\n${
        error instanceof Error ? error.message : String(error)
      }`,
      server.log(),
    );
  }

  if (!server.log().includes("NPM_SMOKE_BLACK_HOLE_RECEIVED")) {
    fail(
      "packed workflow timed out before reaching the provider transport",
      server.log(),
    );
  }
}

async function checkBrowserClientBuild(workDir: string): Promise<void> {
  console.log("== packed browser exports and pages client build (#5165)");
  const { RUNS_OPERATION_FIXTURES } = await import(
    `${ROOT_DIR}/src/runs/contract/runs-fixtures.generated.ts`
  );
  await Deno.writeTextFile(
    `${workDir}/runs-browser-fixtures.json`,
    JSON.stringify(RUNS_OPERATION_FIXTURES),
  );
  const bundles = await runChecked("browser export bundles", "node", [
    `${ROOT_DIR}/scripts/test/npm-browser-exports-smoke.mjs`,
  ], { cwd: workDir, timeoutMs: 120_000 });

  console.log(bundles.stdout);
  // Keep the DOM implementation in the scripts dependency graph. This
  // orchestrator also runs with the core config, which has no npm imports.
  const realm = await runChecked(
    "browser Runs contract execution",
    Deno.execPath(),
    [
      "eval",
      `--config=${ROOT_DIR}/scripts/test.deno.json`,
      "--frozen",
      `import { JSDOM } from "jsdom";
const dom = new JSDOM("", { runScripts: "outside-only" });
try {
  dom.window.eval(await Deno.readTextFile(Deno.args[0]));
  console.log("Browser Runs contract execution OK: run, list, wait, input request, event history");
} finally {
  dom.window.close();
}`,
      `${workDir}/runs-contract-browser.js`,
    ],
    { cwd: workDir, timeoutMs: 120_000 },
  );
  console.log(realm.stdout);
  const fixture = `${workDir}/browser-client-build`;
  await writeFixtureTree({
    [`${fixture}/package.json`]: JSON.stringify({
      private: true,
      type: "module",
    }),
    [`${fixture}/veryfront.config.ts`]:
      `import { defineConfig } from "veryfront";
export default defineConfig({ router: "pages" });
`,
    [`${fixture}/components/SaveButton.tsx`]: `'use client';
import * as client from "veryfront/index.client";
import { Head } from "veryfront/head";
// Keep every value export live so adding a server-only export fails this build.
(globalThis as typeof globalThis & { browserExports?: typeof client }).browserExports = client;
export default function SaveButton() {
  return <><Head><title>Browser client build</title></Head><button onClick={() =>
    fetch('/api/save', { method: 'POST', headers: client.csrfMutationHeaders('/api/save') })
  }>Save</button></>;
}
`,
    [`${fixture}/pages/index.tsx`]:
      `import SaveButton from '../components/SaveButton';
export default function Home() { return <main><h1>Hello</h1><SaveButton /></main>; }
`,
  });
  const build = await runChecked("pages client production build", "node", [
    `${workDir}/node_modules/veryfront/bin/veryfront.js`,
    "build",
  ], {
    cwd: fixture,
    env: { VERYFRONT_NO_UPDATE_CHECK: "1" },
    timeoutMs: 300_000,
  });
  console.log(build.stdout);
}

async function checkManagedBroker(workDir: string): Promise<void> {
  console.log("== packed managed broker: process boundary and settlement");
  const fixtureDir = `${workDir}/managed-broker`;
  await Deno.mkdir(fixtureDir, { recursive: true });
  for (const name of ["journey.mjs", "executor.mjs", "project-hooks.mjs"]) {
    await Deno.copyFile(
      `${ROOT_DIR}/tests/e2e/agent/managed-broker/${name}`,
      `${fixtureDir}/${name}`,
    );
  }
  const result = await runChecked("managed broker journey", "node", [
    "--test",
    "--test-concurrency=1",
    `${fixtureDir}/journey.mjs`,
  ], {
    cwd: workDir,
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "",
      NODE_ENV: "production",
      VF_DISABLE_LRU_INTERVAL: "1",
      GITHUB_ACTIONS: Deno.env.get("GITHUB_ACTIONS") ?? "",
      RUNNER_OS: Deno.env.get("RUNNER_OS") ?? "",
    },
    timeoutMs: 480_000,
  });
  console.log(result.stdout);
}

async function runSmoke(workDir: string): Promise<void> {
  const shutdown = () => stopDevServer(activeServer);
  const signalHandlers = new Map<Deno.Signal, () => void>();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const handler = () => {
      shutdown()
        .then(() => Deno.remove(workDir, { recursive: true }))
        .catch(() => {})
        .finally(() => Deno.exit(1));
    };
    signalHandlers.set(signal, handler);
    Deno.addSignalListener(signal, handler);
  }

  try {
    const plan = await prepareArtifacts(workDir);
    if (plan.registryMode) {
      smokeFailureStatus = 21;
      const budgetMs = startSmokeBudget();
      console.log(
        `npm install smoke: budget ${Math.round(budgetMs / 60_000)} minutes.`,
      );
    }

    await runChecked("npm init", "npm", ["init", "-y"], {
      cwd: workDir,
      timeoutMs: 60_000,
    });
    await runChecked("npm pkg", "npm", ["pkg", "set", "type=module"], {
      cwd: workDir,
      timeoutMs: 60_000,
    });
    // Keep the scope closed through the later auth extension install too.
    await using registry = plan.releaseAssetOverrides
      ? startClosedRegistry()
      : null;
    if (plan.releaseAssetOverrides && registry) {
      await pinReleaseAssets(
        workDir,
        plan.releaseAssetOverrides,
        registry.addr.port,
      );
    }
    await npmInstall(workDir, plan, plan.rootInstallSpecs);
    if (plan.registryMode) {
      // This consumer tests the exact first-party release just published.
      // Retain Deno's default age guard for every other dependency.
      await Deno.writeTextFile(
        `${workDir}/deno.json`,
        JSON.stringify({
          minimumDependencyAge: {
            age: "P1D",
            exclude: plan.registryPackageNames?.filter((name) =>
              name === "veryfront" || name.startsWith("@veryfront/")
            ).map((name) => `npm:${name}`),
          },
        }),
      );
    }

    if (Deno.args.includes("--browser-only")) {
      await checkBrowserClientBuild(workDir);
      return;
    }

    if (Deno.args.includes("--managed-broker-only")) {
      await checkManagedBroker(workDir);
      return;
    }

    if (
      installedCredentialProbeProfile({
        args: Deno.args,
        githubActions: Deno.env.get("GITHUB_ACTIONS"),
        githubJob: Deno.env.get("GITHUB_JOB"),
      })
    ) {
      const result = await runInstalledCredentialProbes({
        githubActions: Deno.env.get("GITHUB_ACTIONS"),
        runnerOs: Deno.env.get("RUNNER_OS"),
        execute: async (fixture) => {
          const directory = await Deno.makeTempDir({
            dir: workDir,
            prefix: "credential-probe-",
          });
          return await withInstalledProbeCleanup(async () => {
            const path = `${directory}/${fixture}`;
            await Deno.copyFile(
              `${ROOT_DIR}/tests/integration/agent/fixtures/${fixture}`,
              path,
            );
            return await runChecked("installed credential boundary", "node", [
              path,
            ], {
              cwd: workDir,
              clearEnv: true,
              env: {
                PATH: Deno.env.get("PATH") ?? "",
                HOME: directory,
                TMPDIR: directory,
                NODE_ENV: "production",
                VF_DISABLE_LRU_INTERVAL: "1",
              },
              timeoutMs: 45_000,
            });
          }, () => Deno.remove(directory, { recursive: true }));
        },
      });
      console.log(JSON.stringify(result));
    }

    if (!plan.registryMode && Deno.env.get("VF_NPM_PACK_DIR")) {
      await checkMinimumRuntimes(workDir, plan.rootInstallSpecs);
    }

    await checkRootInstall(workDir);
    await checkOptionalPeer(workDir, plan.registryVersion);
    await checkExtensionVersions(workDir);
    await checkMissingExtension(workDir);
    await checkAuthExtensionLoads(workDir, plan);
    await checkBrokenTransitiveDependency(workDir);
    await checkScaffoldExport(workDir);
    await checkRunsSdkExport(workDir);
    await checkInitIntegrations(workDir);
    await checkNodeTypeScriptConfig(workDir);
    await checkBrowserClientBuild(workDir);

    await writeStarterFixtures(workDir);
    const devPort = Deno.env.get("VF_NPM_SSR_SMOKE_PORT") || "43119";
    const devUrl = `http://127.0.0.1:${devPort}/`;
    const devServer = startDevServer(workDir, devPort);
    const { csrfToken } = await checkStarterDevServer(devServer, devUrl);
    await checkWorkflowTimeout(devServer, devUrl, csrfToken);
    await checkStarterCdnMarkdown(devServer, devUrl);

    await shutdown();
    await checkManagedBroker(workDir);
    console.log("npm install smoke: all checks passed");
  } finally {
    for (const [signal, handler] of signalHandlers) {
      Deno.removeSignalListener(signal, handler);
    }
    await shutdown();
  }
}

async function main(): Promise<void> {
  const workDir = await Deno.makeTempDir({ prefix: "veryfront-npm-smoke-" });
  let exitCode = 0;
  try {
    await runSmoke(workDir);
  } catch (error) {
    if (error instanceof SmokeFailure) {
      if (error.devLog) {
        console.error(sanitizeDiagnostics(error.devLog));
      }
      console.error(`SMOKE FAIL: ${sanitizeDiagnostics(error.message)}`);
      exitCode = error.exitCode;
    } else {
      console.error(
        `SMOKE FAIL: ${
          sanitizeDiagnostics(
            error instanceof Error ? error.message : String(error),
          )
        }`,
      );
      exitCode = smokeFailureStatus;
    }
  } finally {
    // Exit only after cleanup: Deno.exit inside the catch would skip this
    // block and leave the temporary project behind on assertion failure.
    await Deno.remove(workDir, { recursive: true }).catch(() => {});
  }
  if (exitCode !== 0) Deno.exit(exitCode);
}

if (import.meta.main) {
  await main();
}
