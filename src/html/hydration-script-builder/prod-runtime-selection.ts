import { join, resolve } from "#veryfront/compat/path/index.ts";
import { RENDER_ERROR } from "#veryfront/errors";
import { getProdHydrationModulePath } from "./prod-scripts.ts";
import { isVersionedProdHydrationModulePath, PROD_HYDRATION_MODULE_PATH } from "./prod-path.ts";

export interface ProdHydrationModuleSelectionOptions {
  fs: {
    readDir(path: string): AsyncIterable<{ name: string; isFile: boolean }>;
  };
  projectDir: string;
  buildOutDir?: string;
  releaseId?: string;
}

/** Whether the release ID names an immutable artifact set rather than local source serving. */
export function hasImmutableReleaseHydrationRuntime(
  releaseId: string | undefined,
): releaseId is string {
  return releaseId !== undefined && releaseId.length > 0 && releaseId !== "standalone-dev";
}

/** List the paths of the browser runtimes that a release brings with it. */
export async function* listReleaseRuntimes(
  { fs, projectDir, buildOutDir }: ProdHydrationModuleSelectionOptions,
): AsyncGenerator<string> {
  const outDir = buildOutDir?.length ? buildOutDir : "dist";
  const folder = join(resolve(projectDir, outDir), "_veryfront");
  for await (const entry of fs.readDir(folder)) {
    const path = `/_veryfront/${entry.name}`;
    if (entry.isFile && isVersionedProdHydrationModulePath(path)) yield path;
  }
}

/**
 * Select the hydration runtime owned by the rendered artifact set.
 *
 * Non-release renders use the serving runtime. Release renders discover the
 * single content-addressed runtime baked into that immutable release.
 * Releases without any versioned runtime fall back to the serving runtime at
 * its unversioned rollout-stable path: hosted release file trees carry no
 * build output at all (the API-backed fs lists the absent dist directory as
 * empty), so failing closed here takes down every hosted release render, and
 * a content-addressed fallback URL 404s on peer pods mid-rollout. Only
 * ambiguity — multiple versioned runtimes — and uninspectable release
 * artifacts fail closed.
 */
export async function resolveProdHydrationModulePath(
  options: ProdHydrationModuleSelectionOptions,
): Promise<string> {
  if (!hasImmutableReleaseHydrationRuntime(options.releaseId)) {
    return getProdHydrationModulePath();
  }

  let selectedPath: string | null = null;
  let hasMultipleRuntimes = false;

  try {
    for await (const candidate of listReleaseRuntimes(options)) {
      if (selectedPath !== null) {
        hasMultipleRuntimes = true;
        break;
      }
      selectedPath = candidate;
    }
  } catch {
    throw RENDER_ERROR.create({
      detail: "Release hydration runtime could not be inspected",
    });
  }

  if (hasMultipleRuntimes) {
    throw RENDER_ERROR.create({
      detail: "Release contains multiple versioned hydration runtimes",
    });
  }

  // Every pod serves its own runtime bytes at the unversioned path, so this
  // URL stays valid while mixed-version pods answer during a rolling deploy;
  // the pod-specific content-addressed path would 404 on peers.
  return selectedPath ?? PROD_HYDRATION_MODULE_PATH;
}
