import {
  API_CLIENT_ERROR,
  getErrorMessage as errorMessage,
  INVALID_ARGUMENT,
} from "#veryfront/errors";
import type { VeryfrontApiClient } from "#veryfront/platform/adapters/veryfront-api-client/client.ts";
import { primordialArrayMap } from "#veryfront/platform/compat/primordials/array.ts";
import type { HandlerContext } from "../../types.ts";
import type { ProjectRunExecuteRequest, ProjectRunExecuteResponse } from "./contract.ts";
import { getStringConfig } from "./own-config.ts";
import { getRuntimeApiToken, resolveRunApiBaseUrl } from "./run-credentials.ts";
import {
  findReleaseStyleConfigSource,
  getStyleArtifactSourceProvider,
  readStylesheetFromAdapter,
  resolveStyleArtifactBuildSelector,
  resolveStyleArtifactSourceFiles,
  type StyleArtifactBuildSelector,
  type StyleArtifactSourceFile,
} from "./style-artifact-inputs.ts";

export async function executeStyleArtifactBuildRun(input: {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  req: Request;
  signal: AbortSignal;
  onExecutionOwned?: () => void;
}): Promise<ProjectRunExecuteResponse> {
  const startedAt = Date.now();
  const config = input.request.config ?? {};
  const projectReference = input.ctx.projectSlug ?? input.request.projectId;
  let apiClient: VeryfrontApiClient | null = null;
  let selector: StyleArtifactBuildSelector | null = null;
  let styleProfileHash: string | null = null;

  try {
    input.signal.throwIfAborted();
    const { VeryfrontApiClient } = await import(
      "#veryfront/platform/adapters/veryfront-api-client/client.ts"
    );
    const {
      buildPreparedCSSArtifactFromFiles,
      collectLocalProjectSourceFiles,
      findStylesheetFromFiles,
      readLocalProjectStylesheet,
    } = await import("#veryfront/html/styles-builder/css-pregeneration.ts");
    const { resolveStyleContentVersion } = await import(
      "#veryfront/html/styles-builder/content-version.ts"
    );
    const { createStyleScopeProfile } = await import(
      "#veryfront/html/styles-builder/style-scope-profile.ts"
    );

    const token = getRuntimeApiToken(input.req, input.ctx);
    if (!token) throw INVALID_ARGUMENT.create({ detail: "Missing project runtime API token" });

    apiClient = new VeryfrontApiClient({
      apiBaseUrl: resolveRunApiBaseUrl(),
      apiToken: token,
      projectSlug: projectReference,
      projectId: input.ctx.projectId,
    });
    apiClient.setProjectSlug(projectReference);

    selector = resolveStyleArtifactBuildSelector(config, input.ctx);
    const requestedStyleProfileHash = getStringConfig(config, [
      "style_profile_hash",
      "styleProfileHash",
    ]);
    styleProfileHash = requestedStyleProfileHash ?? null;
    let styleConfig = input.ctx.config;
    let releaseFiles: StyleArtifactSourceFile[] | undefined;
    if (selector.releaseId) {
      const listedFiles = await apiClient.listAllReleaseFiles(selector.releaseId, {}, input.signal);
      releaseFiles = primordialArrayMap(listedFiles, (file) => {
        if (typeof file.content !== "string") {
          throw API_CLIENT_ERROR.create({
            detail: "Release file list omitted file content",
            status: 502,
          });
        }
        return { path: file.path, content: file.content };
      });
      const { VERYFRONT_CONFIG_FILES } = await import("#veryfront/config/config-files.ts");
      const { evaluateHostedConfigSource } = await import("#veryfront/config/loader.ts");
      const source = findReleaseStyleConfigSource(releaseFiles, VERYFRONT_CONFIG_FILES);
      styleConfig = await evaluateHostedConfigSource({
        cacheKey: `release-style:${projectReference}:${selector.releaseId}`,
        source,
        environmentName: "release",
        environment: {},
        signal: input.signal,
      });
    }
    const styleProfile = createStyleScopeProfile(styleConfig);
    styleProfileHash ??= styleProfile.hash;

    if (requestedStyleProfileHash && requestedStyleProfileHash !== styleProfile.hash) {
      throw INVALID_ARGUMENT.create({
        detail:
          `Style profile hash mismatch: expected ${requestedStyleProfileHash}, got ${styleProfile.hash}`,
      });
    }

    const { files, contentContext } = releaseFiles
      ? {
        files: releaseFiles,
        contentContext: {
          sourceType: "release" as const,
          projectSlug: projectReference,
          releaseId: selector.releaseId,
        },
      }
      : await resolveStyleArtifactSourceFiles(
        input.ctx,
        styleProfile,
        collectLocalProjectSourceFiles,
      );
    input.signal.throwIfAborted();
    if (files.length === 0) {
      throw INVALID_ARGUMENT.create({
        detail: "No project source files were available to build the style artifact",
      });
    }

    const stylesheetPath = styleConfig?.tailwind?.stylesheet;
    let stylesheet = findStylesheetFromFiles(files, stylesheetPath);
    if (!releaseFiles) {
      stylesheet ??= getStyleArtifactSourceProvider(input.ctx)
        ? await readStylesheetFromAdapter(input.ctx, stylesheetPath)
        : await readLocalProjectStylesheet(input.ctx.projectDir, stylesheetPath);
    }
    input.signal.throwIfAborted();
    input.onExecutionOwned?.();
    const result = await buildPreparedCSSArtifactFromFiles({
      projectSlug: projectReference,
      projectVersion: resolveStyleContentVersion(contentContext, {
        branch: selector.branch,
        environmentName: selector.environmentName,
        releaseId: selector.releaseId,
      }),
      projectDir: input.ctx.projectDir,
      files,
      styleProfile,
      stylesheet,
      stylesheetPath,
      minify: true,
      environment: "preview",
      buildMode: "production",
    });
    input.signal.throwIfAborted();

    await apiClient.styleArtifacts.update(
      {
        ...selector,
        styleProfileHash,
        status: "ready",
        artifactHash: result.hash,
        assetPath: `/_vf/css/${result.hash}.css`,
        contentType: "text/css; charset=utf-8",
        buildRunId: input.request.runId,
      },
      undefined,
      input.signal,
    );
    input.signal.throwIfAborted();

    return {
      success: true,
      result: {
        state: "ready",
        artifactHash: result.hash,
        assetPath: `/_vf/css/${result.hash}.css`,
        candidateCount: result.candidateCount,
        fromCache: result.fromCache,
      },
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  } catch (error) {
    if (input.signal.aborted) throw input.signal.reason;
    if (apiClient && selector && styleProfileHash) {
      await apiClient.styleArtifacts.update(
        {
          ...selector,
          styleProfileHash,
          status: "failed",
          buildRunId: input.request.runId,
          failureReason: errorMessage(error),
        },
        undefined,
        input.signal,
      ).catch(() => undefined);
      input.signal.throwIfAborted();
    }

    return {
      success: false,
      error: errorMessage(error),
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  }
}
