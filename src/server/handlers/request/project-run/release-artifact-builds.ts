import {
  API_CLIENT_ERROR,
  getErrorMessage as errorMessage,
  INVALID_ARGUMENT,
} from "#veryfront/errors";
import type { HandlerContext } from "../../types.ts";
import type { ProjectRunExecuteRequest, ProjectRunExecuteResponse } from "./contract.ts";
import { getNumberConfig, getStringConfig } from "./own-config.ts";
import { getRuntimeApiToken, resolveRunApiBaseUrl } from "./run-credentials.ts";

const ReflectApply = Reflect.apply;
const RunStopTimeout = AbortSignal.timeout;
const RELEASE_ASSET_FAILURE_REPORT_TIMEOUT_MS = 5_000;

async function runWhileActive<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const result = await operation();
  signal.throwIfAborted();
  return result;
}

export async function executeReleaseAssetBuildRun(input: {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  req: Request;
  signal: AbortSignal;
  onExecutionOwned?: () => void;
}): Promise<ProjectRunExecuteResponse> {
  const startedAt = Date.now();
  const config = input.request.config ?? {};
  const projectReference = input.ctx.projectSlug ?? input.request.projectId;
  const releaseId = getStringConfig(config, ["release_id", "releaseId"]);
  const releaseVersion = getNumberConfig(config, ["release_version", "releaseVersion"]);
  const tempDir = await Deno.makeTempDir({ prefix: "veryfront-release-assets-" });

  try {
    input.signal.throwIfAborted();
    if (!releaseId || releaseVersion === undefined) {
      throw INVALID_ARGUMENT.create({
        detail: "Missing release_id or release_version for release asset build",
      });
    }

    const { VeryfrontApiClient } = await import(
      "#veryfront/platform/adapters/veryfront-api-client/client.ts"
    );
    const { runHostedReleaseAssetBuild } = await import(
      "#veryfront/release-assets/hosted-dependency-vendoring.ts"
    );
    const { transformToESM } = await import("#veryfront/transforms/esm-transform.ts");
    const { createCompileProjectCss } = await import(
      "#veryfront/release-assets/css-compile.ts"
    );

    const apiBaseUrl = resolveRunApiBaseUrl();
    const token = getRuntimeApiToken(input.req, input.ctx);
    if (!token) throw INVALID_ARGUMENT.create({ detail: "Missing project runtime API token" });

    const apiClient = new VeryfrontApiClient({
      apiBaseUrl,
      apiToken: token,
      projectSlug: projectReference,
      projectId: input.ctx.projectId,
    });
    apiClient.setProjectSlug(projectReference);

    const releaseVersionRef = releaseId;
    const releaseConfig = input.ctx.config;
    if (!releaseConfig) {
      throw INVALID_ARGUMENT.create({ detail: "Missing validated project config" });
    }

    // Production CSS compiler: compiles the project's Tailwind CSS in-runtime
    // via the pure `generateTailwindCSS` primitive (no distributed-cache /
    // candidate-contract machinery). Missing providers and compile errors
    // propagate to the executor, which records an explicit CSS gap.
    const compileProjectCss = createCompileProjectCss({
      projectScope: projectReference,
    });

    input.signal.throwIfAborted();
    input.onExecutionOwned?.();
    // Dependency mode comes from the hosted vendoring gate (default off:
    // source mode, no vendor). See release-assets/hosted-dependency-vendoring.ts.
    const result = await runHostedReleaseAssetBuild({
      projectReference,
      projectId: input.ctx.projectId ?? input.request.projectId,
      releaseId,
      releaseVersion,
      releaseVersionRef,
      adapter: input.ctx.adapter,
      transform: (source, sourceFile, projectDir, adapter, options) =>
        runWhileActive(input.signal, () =>
          transformToESM(source, sourceFile, projectDir, adapter, {
            projectId: options.projectId,
            dev: options.dev,
            ssr: options.ssr,
            studioEmbed: false,
            moduleServerUrl: options.moduleServerUrl,
            reactVersion: options.reactVersion,
            serverExternalPackages: releaseConfig.build?.serverExternalPackages,
            dependencyPinningCacheKey: options.dependencyPinningSnapshot?.cacheKey,
            dependencyPinningDependencies: options.dependencyPinningSnapshot?.dependencies,
            dependencyPinningConfiguredVersions: options.dependencyPinningSnapshot
              ?.configuredVersions,
            dependencyPinningSource: options.dependencyPinningSource,
          })),
      loadConfig: () => {
        input.signal.throwIfAborted();
        return Promise.resolve(releaseConfig);
      },
      client: {
        startReleaseAssetManifestBuild: (version) =>
          runWhileActive(
            input.signal,
            () => apiClient.startReleaseAssetManifestBuild(version, undefined, input.signal),
          ),
        listAllReleaseFiles: async (version) => {
          const files = await runWhileActive(
            input.signal,
            () => apiClient.listAllReleaseFiles(version, {}, input.signal),
          );
          return files.map((file) => {
            if (typeof file.content !== "string") {
              throw API_CLIENT_ERROR.create({
                detail: "Release file list omitted file content",
                status: 502,
              });
            }
            return { path: file.path, content: file.content };
          });
        },
        lookupReleaseAssets: async (version, contentHashes) => {
          const { stored_content_hashes } = await runWhileActive(
            input.signal,
            () => apiClient.lookupReleaseAssets(version, contentHashes, undefined, input.signal),
          );
          return stored_content_hashes;
        },
        writeReleaseAsset: (version, hash, contentType, bytes) =>
          runWhileActive(
            input.signal,
            () =>
              apiClient.writeReleaseAsset(
                version,
                hash,
                contentType,
                bytes,
                undefined,
                input.signal,
              ),
          ),
        writeReleaseAssetManifest: (version, manifest) =>
          runWhileActive(
            input.signal,
            () => apiClient.writeReleaseAssetManifest(version, manifest, undefined, input.signal),
          ),
        updateReleaseAssetManifestState: (version, state, error, manifestVersion) =>
          apiClient.updateReleaseAssetManifestState(
            version,
            state,
            error,
            undefined,
            ReflectApply(RunStopTimeout, AbortSignal, [RELEASE_ASSET_FAILURE_REPORT_TIMEOUT_MS]),
            manifestVersion,
          ),
        compileProjectCss: (...args) =>
          runWhileActive(input.signal, () => compileProjectCss(...args)),
      },
    }, tempDir);
    input.signal.throwIfAborted();

    return {
      success: result.success,
      result,
      error: result.error ?? null,
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  } catch (error) {
    input.signal.throwIfAborted();
    return {
      success: false,
      error: errorMessage(error),
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => undefined);
  }
}

export async function executeDependencyArtifactBuildRun(input: {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  req: Request;
  signal: AbortSignal;
  onExecutionOwned?: () => void;
}): Promise<ProjectRunExecuteResponse> {
  const startedAt = Date.now();
  try {
    input.signal.throwIfAborted();
    const {
      parseDependencyArtifactBuildTaskInput,
      runDependencyArtifactBuild,
    } = await import("#veryfront/release-assets/dependency-artifact-builder.ts");
    const taskInput = parseDependencyArtifactBuildTaskInput(input.request.config);
    const token = getRuntimeApiToken(input.req, input.ctx);
    if (!token) {
      throw INVALID_ARGUMENT.create({ detail: "Missing project runtime API token" });
    }

    const { VeryfrontApiClient } = await import(
      "#veryfront/platform/adapters/veryfront-api-client/client.ts"
    );
    const apiClient = new VeryfrontApiClient({
      apiBaseUrl: resolveRunApiBaseUrl(),
      apiToken: token,
      projectSlug: input.ctx.projectSlug,
      projectId: input.ctx.projectId,
    });
    input.signal.throwIfAborted();
    input.onExecutionOwned?.();
    const result = await runDependencyArtifactBuild(taskInput, {
      writeAsset: ({ artifactId, attemptCount, contentHash, contentType, bytes }) =>
        runWhileActive(input.signal, () =>
          apiClient.writeDependencyArtifactAsset(
            artifactId,
            attemptCount,
            contentHash,
            contentType,
            bytes,
            input.signal,
          )),
      createResult: ({ artifactId, attemptCount, result }) =>
        runWhileActive(input.signal, () =>
          apiClient.createDependencyArtifactBuildResult(
            artifactId,
            attemptCount,
            result,
            input.signal,
          )),
    }, { signal: input.signal });
    input.signal.throwIfAborted();

    return {
      success: result.success,
      result,
      ...(result.success ? {} : { error: result.failureCode }),
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  } catch (error) {
    input.signal.throwIfAborted();
    return {
      success: false,
      error: errorMessage(error),
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  }
}
