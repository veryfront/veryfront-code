import { isContentModulePath } from "#veryfront/routing/api/module-loader/isolated-page-entry.ts";
import { resolveAppComponentPath } from "../../layouts/utils/app-resolver.ts";
import { resolveRouterModeForPage } from "../../router-detection.ts";
import { isDotPath } from "../path-helpers.ts";
import type { IsolatedRenderSupportInput } from "./types.ts";

type AppComponentInput = Pick<
  IsolatedRenderSupportInput,
  "pageInfo" | "projectDir" | "adapter" | "config"
>;

/** The App component the host would put around the page: none for an App Router or a dot page. */
export async function findAppComponent(input: AppComponentInput): Promise<string | undefined> {
  const { adapter, config, pageInfo, projectDir } = input;
  const { path: filePath, slug = "" } = pageInfo.entity;
  const router = pageInfo.resolvedRouter ??
    resolveRouterModeForPage(projectDir, filePath, config ?? {});
  if (router === "app" || isDotPath({ slug, filePath, projectDir })) return undefined;
  return await resolveAppComponentPath(projectDir, adapter, config) ?? undefined;
}

/** The host compiles such a file unlike any other, so a worker's build could show another page. */
export function unsupportedAppComponent(appPath: string | undefined): string | undefined {
  return appPath && isContentModulePath(appPath)
    ? "an App component in Markdown or MDX"
    : undefined;
}

export async function appComponentBlocker(
  input: IsolatedRenderSupportInput,
): Promise<string | undefined> {
  return unsupportedAppComponent(await findAppComponent(input));
}
