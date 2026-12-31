/**
 * The `loading` and `error` components of an App Router page, found by path for
 * a render in the project worker. The host never loads them.
 *
 * @module rendering/orchestrator/isolated-app-router
 */

import type { VeryfrontConfig } from "#veryfront/config";
import { dirname, isAbsolute, join } from "#veryfront/compat/path";
import { COMPONENT_ERROR } from "#veryfront/errors";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { isCanonicalNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import { isInBackground } from "#veryfront/transforms/mdx/compiler/content-limit.ts";
import { collectAncestorDirs } from "../app-reserved.ts";
import { assertProjectFile } from "../page-resolution/project-containment.ts";
import { resolveRouterModeForPage } from "../router-detection.ts";

export interface AppRouterComponents {
  /** Shown while a part of the page suspends. */
  loadingPath?: string;
  /** Rendered in place of a page that throws. */
  errorPath?: string;
}

interface AppRouterPage {
  resolvedRouter?: "app" | "pages";
  pagePath: string;
  projectDir: string;
  adapter: RuntimeAdapter;
  config: VeryfrontConfig | undefined;
}

/** The nearest component of each kind; none for a page of the Pages Router. */
export async function findAppRouterComponents(page: AppRouterPage): Promise<AppRouterComponents> {
  const { config, pagePath, projectDir } = page;
  const router = page.resolvedRouter ??
    resolveRouterModeForPage(projectDir, pagePath, config ?? {});
  if (router !== "app") return {};
  const absolutePath = isAbsolute(pagePath) ? pagePath : join(projectDir, pagePath);
  const appRoot = join(projectDir, config?.directories?.app ?? "app");
  const directories = collectAncestorDirs(dirname(absolutePath), appRoot);
  const [loadingPath, errorPath] = await Promise.all([
    findNearest(page, directories, "loading"),
    findNearest(page, directories, "error"),
  ]);
  return { loadingPath, errorPath };
}

async function findNearest(
  { adapter, projectDir }: AppRouterPage,
  directories: readonly string[],
  name: "loading" | "error",
): Promise<string | undefined> {
  for (const directory of directories) {
    for (const extension of ["tsx", "jsx"]) {
      const path = join(directory, `${name}.${extension}`);
      try {
        if (isInBackground()) await assertProjectFile(adapter, projectDir, path);
        await adapter.fs.readFile(path);
        return path;
      } catch (error) {
        if (isCanonicalNotFoundError(error)) continue;
        throw COMPONENT_ERROR.create({
          detail: "Reserved component could not be read",
          cause: error,
          context: { component: name, phase: "server" },
        });
      }
    }
  }
  return undefined;
}
