import { getExtensionName } from "#veryfront/utils/path-utils.ts";
import type { IsolatedRenderSupportInput } from "./types.ts";

export function scriptPageBlocker(input: IsolatedRenderSupportInput): string | undefined {
  const extension = getExtensionName(input.pageInfo.entity.path);
  return extension === "ts" || extension === "js" ? "script pages" : undefined;
}
