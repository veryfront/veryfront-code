/**
 * Hosted release asset builds: dependency mode selection.
 *
 * Hosted builds publish source-mode manifests unless
 * `VERYFRONT_RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING=1`. With the gate on,
 * the build runs in immutable mode and needs a `ReleaseAssetHttpDependencyVendor`
 * registered as an extension contract. Without one the build fails with
 * `release-dependency-vendor-missing` before it begins, so nothing is uploaded
 * and no manifest is written.
 *
 * When an immutable build fails before it publishes anything, the same build
 * runs again in source mode, so a library that cannot be vendored does not
 * block a release. The two modes are never mixed in one manifest.
 *
 * @module release-assets/hosted-dependency-vendoring
 */

import { tryResolve } from "#veryfront/extensions/contracts.ts";
import { RELEASE_DEPENDENCY_VENDOR_MISSING } from "#veryfront/errors/error-registry/build.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { recordReleaseAssetBuild } from "#veryfront/observability/metrics/index.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import {
  parseDependencyPinningCohortConfig,
  resolveDependencyPinningCohort,
} from "#veryfront/transforms/esm/dependency-pinning-cohort.ts";
import { serverLogger } from "#veryfront/utils";
import {
  type ReleaseAssetBuildClient,
  type ReleaseAssetBuildInput,
  type ReleaseAssetBuildResult,
  type ReleaseAssetHttpDependencyVendor,
  runReleaseAssetBuild,
} from "./build-executor.ts";
import {
  RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT,
  RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG,
  RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_PROJECTS_ENV,
  RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ROLLOUT_PERCENT_ENV,
} from "./constants.ts";
import type { ReleaseAssetDependencyMode } from "./manifest-schema.ts";

const logger = serverLogger.component("release-asset-build");

const ObjectKeys = Object.keys;
const ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;

/** Failure code recorded when the build itself reports a failed result. */
const RELEASE_ASSET_BUILD_FAILED_CODE = "release-asset-build-failed";
/** Failure code recorded for an untyped error thrown around the build. */
const RELEASE_ASSET_BUILD_ERROR_CODE = "release-asset-build-error";

/** Dependency settings passed to `runReleaseAssetBuild` for a hosted build. */
export type HostedReleaseAssetDependencySelection =
  | { readonly dependencyMode: "source" }
  | {
    readonly dependencyMode: "immutable";
    readonly vendorHttpImports: ReleaseAssetHttpDependencyVendor;
  };

/**
 * Whether the hosted dependency vendoring gate is on for a project. Default off.
 * With the flag on, an unset percentage covers every project.
 */
export function isHostedDependencyVendoringEnabled(
  projectId: string,
  readEnv: (name: string) => string | undefined = getHostEnv,
): boolean {
  if (readEnv(RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG) !== "1") return false;
  return resolveDependencyPinningCohort(
    projectId,
    parseDependencyPinningCohortConfig({
      rolloutPercent: readEnv(RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ROLLOUT_PERCENT_ENV) ??
        "100",
      projectAllowlist: readEnv(RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_PROJECTS_ENV),
    }),
    "hosted-dependency-vendoring-rollout",
  );
}

/** Resolve the registered hosted dependency vendor, if any. */
export function resolveHostedDependencyVendor(): unknown {
  return tryResolve<unknown>(RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT);
}

/**
 * Select the dependency mode for a hosted build.
 *
 * Gate off: source mode, and the vendor is never resolved. Gate on: immutable
 * mode with the registered vendor, or a typed `release-dependency-vendor-missing`
 * error when no function is registered.
 */
export function selectHostedReleaseAssetDependencyMode(options: {
  enabled: boolean;
  resolveVendor: () => unknown;
}): HostedReleaseAssetDependencySelection {
  if (!options.enabled) return { dependencyMode: "source" };
  const vendor = options.resolveVendor();
  if (typeof vendor !== "function") {
    const detail =
      `${RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG}=1 selects immutable release dependencies, but no "${RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT}" extension is registered`;
    throw RELEASE_DEPENDENCY_VENDOR_MISSING.create({
      // The run response carries only the message, so it names the slug.
      message: `${RELEASE_DEPENDENCY_VENDOR_MISSING.slug}: ${detail}`,
      detail,
      context: {
        gate: RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG,
        contract: RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT,
      },
    });
  }
  return {
    dependencyMode: "immutable",
    vendorHttpImports: vendor as ReleaseAssetHttpDependencyVendor,
  };
}

/** Hosted build input: everything except the dependency settings this module picks. */
export type HostedReleaseAssetBuildInput = Omit<
  ReleaseAssetBuildInput,
  "dependencyMode" | "vendorHttpImports"
>;

/** Overridable collaborators, for tests. */
export interface HostedReleaseAssetBuildDeps {
  enabled?: boolean;
  resolveVendor?: () => unknown;
  run?: typeof runReleaseAssetBuild;
  now?: () => number;
  record?: typeof recordReleaseAssetBuild;
}

function countManifestDependencies(manifest: unknown): number {
  if (typeof manifest !== "object" || manifest === null) return 0;
  const descriptor = ReflectGetOwnPropertyDescriptor(manifest, "dependencies");
  const dependencies = descriptor && "value" in descriptor ? descriptor.value : undefined;
  if (typeof dependencies !== "object" || dependencies === null) return 0;
  return ObjectKeys(dependencies).length;
}

function failureCodeOf(error: unknown): string {
  return error instanceof VeryfrontError ? error.slug : RELEASE_ASSET_BUILD_ERROR_CODE;
}

type ReleaseAssetBuildStart = Awaited<
  ReturnType<ReleaseAssetBuildClient["startReleaseAssetManifestBuild"]>
>;

/** What one attempt did through its client. */
interface HostedBuildAttempt {
  client: ReleaseAssetBuildClient;
  start?: ReleaseAssetBuildStart;
  publishStarted: boolean;
  publishedDependencyCount?: number;
}

/**
 * Wrap the build client for one attempt.
 *
 * `resumedStart` continues a build the API already acknowledged. With
 * `mayRetry`, a failure is not reported while a retry is still possible: the
 * API does not accept more work for a build that is reported as failed.
 */
function createHostedBuildAttempt(
  source: ReleaseAssetBuildClient,
  options: { resumedStart?: ReleaseAssetBuildStart; mayRetry: boolean },
): HostedBuildAttempt {
  const lookupReleaseAssets = source.lookupReleaseAssets?.bind(source);
  const attempt: HostedBuildAttempt = {
    start: options.resumedStart,
    publishStarted: false,
    client: {
      startReleaseAssetManifestBuild: async (version) =>
        attempt.start ??= await source.startReleaseAssetManifestBuild(version),
      listAllReleaseFiles: (version) => source.listAllReleaseFiles(version),
      // A lookup publishes nothing, so a source retry stays possible after it.
      ...(lookupReleaseAssets ? { lookupReleaseAssets } : {}),
      writeReleaseAsset: (version, hash, contentType, bytes) => {
        attempt.publishStarted = true;
        return source.writeReleaseAsset(version, hash, contentType, bytes);
      },
      writeReleaseAssetManifest: async (version, manifest) => {
        attempt.publishStarted = true;
        const acknowledgement = await source.writeReleaseAssetManifest(version, manifest);
        attempt.publishedDependencyCount = countManifestDependencies(manifest);
        return acknowledgement;
      },
      updateReleaseAssetManifestState: (version, state, error, manifestVersion) =>
        options.mayRetry && state === "failed" && canRetryInSourceMode(attempt)
          ? Promise.resolve(undefined)
          : source.updateReleaseAssetManifestState(version, state, error, manifestVersion),
      compileProjectCss: (candidates, stylesheet, cssOptions) =>
        source.compileProjectCss(candidates, stylesheet, cssOptions),
    },
  };
  return attempt;
}

/** Only an acknowledged build that has published nothing can run again. */
function canRetryInSourceMode(attempt: HostedBuildAttempt): boolean {
  return attempt.start !== undefined && !attempt.publishStarted;
}

/**
 * Run a hosted release asset build in the mode the gate selects, and record
 * mode, outcome, duration, dependency count, and failure code.
 *
 * An immutable build that fails before it publishes anything runs again in
 * source mode. The first attempt is recorded as `fallback`, not as a failure.
 *
 * Throws the typed `release-dependency-vendor-missing` error when the gate is
 * on and no vendor is registered; the build is not started in that case.
 */
export async function runHostedReleaseAssetBuild(
  input: HostedReleaseAssetBuildInput,
  tempDir: string,
  deps: HostedReleaseAssetBuildDeps = {},
): Promise<ReleaseAssetBuildResult> {
  const now = deps.now ?? Date.now;
  const record = deps.record ?? recordReleaseAssetBuild;
  const run = deps.run ?? runReleaseAssetBuild;
  const enabled = deps.enabled ?? isHostedDependencyVendoringEnabled(input.projectId);

  async function runAttempt(
    dependencyMode: ReleaseAssetDependencyMode,
    select: () => HostedReleaseAssetDependencySelection,
    resumedStart?: ReleaseAssetBuildStart,
  ): Promise<{
    result: ReleaseAssetBuildResult;
    attempt: HostedBuildAttempt;
    willRetry: boolean;
  }> {
    const startedAt = now();
    try {
      const selection = select();
      const attempt = createHostedBuildAttempt(input.client, {
        resumedStart,
        mayRetry: dependencyMode === "immutable",
      });
      const result = await run({ ...input, client: attempt.client, ...selection }, tempDir);
      const dependencyCount = attempt.publishedDependencyCount;
      const willRetry = !result.success && dependencyMode === "immutable" &&
        canRetryInSourceMode(attempt);
      const failureOutcome = willRetry ? "fallback" : "failure";
      record({
        dependencyMode,
        outcome: result.success ? "success" : failureOutcome,
        durationMs: now() - startedAt,
        ...(result.success && dependencyCount !== undefined ? { dependencyCount } : {}),
        ...(result.success || willRetry ? {} : { failureCode: RELEASE_ASSET_BUILD_FAILED_CODE }),
      });
      return { result, attempt, willRetry };
    } catch (error) {
      record({
        dependencyMode,
        outcome: "failure",
        durationMs: now() - startedAt,
        failureCode: failureCodeOf(error),
      });
      throw error;
    }
  }

  const { result, attempt, willRetry } = await runAttempt(
    enabled ? "immutable" : "source",
    () =>
      selectHostedReleaseAssetDependencyMode({
        enabled,
        resolveVendor: deps.resolveVendor ?? resolveHostedDependencyVendor,
      }),
  );
  if (!willRetry) return result;

  logger.warn("Immutable release build failed; building in source mode", {
    projectId: input.projectId,
    releaseId: input.releaseId,
    error: result.error,
  });
  const retry = await runAttempt("source", () => ({ dependencyMode: "source" }), attempt.start);
  return retry.result;
}
