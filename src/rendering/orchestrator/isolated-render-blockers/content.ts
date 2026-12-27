import { getExtensionName } from "#veryfront/utils/path-utils.ts";
import type { IsolatedRenderSupportInput } from "./types.ts";

const CODE_EXTENSIONS: ReadonlySet<string> = new Set(["tsx", "jsx", "ts", "js"]);

/** Any page that is not a code module, so an unknown extension is refused too. */
export function contentPageBlocker(input: IsolatedRenderSupportInput): string | undefined {
  return CODE_EXTENSIONS.has(getExtensionName(input.pageInfo.entity.path))
    ? undefined
    : "MDX and Markdown pages";
}

export function frontmatterLayoutBlocker(input: IsolatedRenderSupportInput): string | undefined {
  return input.layoutBundle ? "frontmatter layouts" : undefined;
}

export function contentLayoutBlocker(input: IsolatedRenderSupportInput): string | undefined {
  return input.nestedLayouts.some((layout) => layout.kind !== "tsx" || !layout.componentPath)
    ? "MDX layouts"
    : undefined;
}
