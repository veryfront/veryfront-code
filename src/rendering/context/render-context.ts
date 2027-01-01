import { isLayoutDocumentsEnabled } from "../layout-documents-setting.ts";
import { getPageFileListVariant } from "#veryfront/release-assets/page-file-lists-setting.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import type { HandlerContext } from "#veryfront/types";
import type { EnrichedContext } from "#veryfront/server/context/enriched-context.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import {
  buildRenderCacheKey,
  buildRenderCachePrefix,
  computeContentSourceId,
  parseRenderCacheKey,
} from "#veryfront/cache/keys.ts";
import { getReadyManifestForRender } from "#veryfront/release-assets/manifest-cache.ts";
import { unnamedEnvironment } from "../ssr-isolation-gate.ts";

export type RenderEnvironment = "preview" | "production";

/**
 * The two independent mode vocabularies a render carries.
 *
 * `compileMode` is the compile vocabulary. It selects minification, tree
 * shaking, sourcemaps and the SSR transform budget. It is derived from whether
 * the project runs on a local filesystem, so a hosted render is always
 * `"production"`.
 *
 * `environment` is the request vocabulary. It selects preview-only
 * instrumentation such as the Studio Navigator node positions. It comes from
 * the already-validated request mode and is never derived from a Host header,
 * a query parameter, or anything else a client controls.
 *
 * A hosted preview render is `{ compileMode: "production", environment:
 * "preview" }`, so neither field can be derived from the other. Passing one
 * where the other is expected is a bug: keep them in this pair.
 */
export interface RenderModes {
  compileMode: "development" | "production";
  environment: RenderEnvironment;
}

/** Read the render mode pair off a {@link RenderContext}. */
export function renderModesOf(ctx: RenderContext): RenderModes {
  return { compileMode: ctx.mode, environment: ctx.environment };
}

export interface RenderContext {
  projectId: string;
  projectSlug: string;
  projectDir: string;
  config: VeryfrontConfig;
  mode: "development" | "production";
  /** Whether browser-facing local filesystem module URLs are trusted. */
  isLocalProject?: boolean;
  /** Narrow host-owned capability for project-code execution. */
  allowHostProjectCodeExecution?: boolean;
  adapter: RuntimeAdapter;
  cachePrefix: string;
  environment: RenderEnvironment;
  /** Content source identifier for cache isolation (e.g., "release-abc123", "preview-main", "local-main") */
  contentSourceId: string;
  branch?: string | null;
  releaseId?: string;
  proxyToken?: string;
  moduleServerUrl?: string;
  port?: number;
  nonce?: string;
}

export interface CreateRenderContextOptions {
  port?: number;
  moduleServerUrl?: string;
  nonce?: string;
}

export function createRenderContext(
  ctx: HandlerContext,
  options?: CreateRenderContextOptions,
): RenderContext {
  if (ctx.enriched) return createRenderContextFromEnriched(ctx.enriched, options);

  if (!ctx.config) {
    throw INVALID_ARGUMENT.create({ detail: "RenderContext requires config to be pre-loaded" });
  }
  if (!ctx.adapter) throw INVALID_ARGUMENT.create({ detail: "RenderContext requires adapter" });
  if (!ctx.projectSlug && !ctx.projectId) {
    throw INVALID_ARGUMENT.create({ detail: "RenderContext requires projectSlug or projectId" });
  }

  const projectId = ctx.projectId ?? ctx.projectSlug!;
  const environment: RenderEnvironment = ctx.requestContext?.mode ??
    unnamedEnvironment(projectId, ctx.resolvedEnvironment);
  const branch = ctx.requestContext?.branch ?? null;
  const projectSlug = ctx.projectSlug ?? ctx.projectId!;
  const isLocal = !!ctx.isLocalProject;

  const contentSourceId = computeContentSourceId(
    isLocal,
    environment,
    branch,
    ctx.releaseId,
  );

  const releaseKey = getReleaseKey(isLocal, environment, branch, ctx.releaseId);
  const readyManifest = getReadyManifestForRender(ctx.releaseId);
  // isLocal, not environment, decides the compile mode, so it has to reach the
  // cache prefix: a local development server and a hosted preview server agree
  // on every other prefix field.
  const mode: RenderContext["mode"] = isLocal ? "development" : "production";
  const cachePrefix = buildRenderCachePrefix(
    projectId,
    environment,
    releaseKey,
    mode,
    readyManifest?.manifestVersion,
    isLayoutDocumentsEnabled(),
    getPageFileListVariant(projectId),
  );

  return {
    projectId,
    projectSlug,
    projectDir: ctx.projectDir,
    config: ctx.config,
    mode,
    isLocalProject: isLocal,
    allowHostProjectCodeExecution: isLocal ||
      ctx.allowHostProjectCodeExecution === true,
    adapter: ctx.adapter,
    cachePrefix,
    environment,
    contentSourceId,
    branch,
    releaseId: ctx.releaseId,
    proxyToken: ctx.proxyToken,
    moduleServerUrl: options?.moduleServerUrl ?? ctx.moduleServerUrl,
    port: options?.port,
    nonce: options?.nonce,
  };
}

function getReleaseKey(
  isLocal: boolean,
  environment: RenderEnvironment,
  branch: string | null,
  releaseId?: string,
): string {
  if (isLocal) return branch ?? "main";
  if (environment === "production") {
    if (!releaseId) {
      throw INVALID_ARGUMENT.create({
        detail: "Production requires releaseId for cache isolation",
      });
    }
    return releaseId;
  }
  return branch ?? "main";
}

export function createRenderContextFromEnriched(
  enriched: EnrichedContext,
  options?: CreateRenderContextOptions,
): RenderContext {
  if (!enriched.config) {
    throw INVALID_ARGUMENT.create({ detail: "EnrichedContext is missing required config" });
  }
  if (!enriched.adapter) {
    throw INVALID_ARGUMENT.create({ detail: "EnrichedContext is missing required adapter" });
  }
  if (!enriched.contentSourceId) {
    throw INVALID_ARGUMENT.create({
      detail: "EnrichedContext is missing required contentSourceId",
    });
  }

  return {
    projectId: enriched.projectId,
    projectSlug: enriched.projectSlug,
    projectDir: enriched.projectDir,
    config: enriched.config,
    mode: enriched.mode,
    isLocalProject: enriched.isLocalProject,
    allowHostProjectCodeExecution: enriched.isLocalProject ||
      enriched.allowHostProjectCodeExecution === true,
    adapter: enriched.adapter,
    cachePrefix: enriched.cachePrefix,
    environment: enriched.environment,
    contentSourceId: enriched.contentSourceId,
    branch: enriched.branch,
    releaseId: enriched.releaseId,
    proxyToken: enriched.token ?? undefined,
    moduleServerUrl: options?.moduleServerUrl ?? enriched.moduleServerUrl,
    port: options?.port,
    nonce: options?.nonce ?? enriched.nonce,
  };
}

export function createCacheKey(ctx: RenderContext, contentKey: string): string {
  return buildRenderCacheKey(ctx.cachePrefix, contentKey);
}

export const parseCacheKey = parseRenderCacheKey;

export function isSameTenant(a: RenderContext, b: RenderContext): boolean {
  return a.cachePrefix === b.cachePrefix;
}
