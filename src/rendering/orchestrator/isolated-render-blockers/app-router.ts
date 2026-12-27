import { resolveRouterModeForPage } from "../../router-detection.ts";
import type { IsolatedRenderSupportInput } from "./types.ts";

export function appRouterBlocker(input: IsolatedRenderSupportInput): string | undefined {
  const mode = resolveRouterModeForPage(
    input.projectDir,
    input.pageInfo.entity.path,
    input.config ?? {},
  );
  return mode === "app" ? "App Router pages" : undefined;
}
