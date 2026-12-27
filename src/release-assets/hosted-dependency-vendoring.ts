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
 * @module release-assets/hosted-dependency-vendoring
 */

import { tryResolve } from "#veryfront/extensions/contracts.ts";
import { RELEASE_DEPENDENCY_VENDOR_MISSING } from "#veryfront/errors/error-registry/build.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { recordReleaseAssetBuild } from "#veryfront/observability/metrics/index.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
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
} from "./constants.ts";
import type { ReleaseAssetDependencyMode } from "./manifest-schema.ts";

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

/** Whether the hosted dependency vendoring gate is on. Default off. */
export function isHostedDependencyVendoringEnabled(
  readEnv: (name: string) => string | undefined = getHostEnv,
): boolean {
  return readEnv(RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG) === "1";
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

/**
 * Run a hosted release asset build in the mode the gate selects, and record
 * mode, outcome, duration, dependency count, and failure code.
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
  const startedAt = now();
  const enabled = deps.enabled ?? isHostedDependencyVendoringEnabled();
  let dependencyMode: ReleaseAssetDependencyMode = enabled ? "immutable" : "source";
  try {
    const selection = selectHostedReleaseAssetDependencyMode({
      enabled,
      resolveVendor: deps.resolveVendor ?? resolveHostedDependencyVendor,
    });
    dependencyMode = selection.dependencyMode;

    let publishedDependencyCount: number | undefined;
    const source = input.client;
    const client: ReleaseAssetBuildClient = {
      beginReleaseAssetManifestBuild: (version) => source.beginReleaseAssetManifestBuild(version),
      listAllReleaseFiles: (version) => source.listAllReleaseFiles(version),
      uploadReleaseAsset: (version, hash, contentType, bytes) =>
        source.uploadReleaseAsset(version, hash, contentType, bytes),
      putReleaseAssetManifest: async (version, manifest) => {
        const acknowledgement = await source.putReleaseAssetManifest(version, manifest);
        publishedDependencyCount = countManifestDependencies(manifest);
        return acknowledgement;
      },
      reportReleaseAssetManifestState: (version, state, error, manifestVersion) =>
        source.reportReleaseAssetManifestState(version, state, error, manifestVersion),
      compileProjectCss: (candidates, stylesheet, options) =>
        source.compileProjectCss(candidates, stylesheet, options),
    };

    const result = await (deps.run ?? runReleaseAssetBuild)(
      { ...input, client, ...selection },
      tempDir,
    );
    record({
      dependencyMode,
      outcome: result.success ? "success" : "failure",
      durationMs: now() - startedAt,
      ...(result.success && publishedDependencyCount !== undefined
        ? { dependencyCount: publishedDependencyCount }
        : {}),
      ...(result.success ? {} : { failureCode: RELEASE_ASSET_BUILD_FAILED_CODE }),
    });
    return result;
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
