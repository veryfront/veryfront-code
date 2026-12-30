import { getExtensionName } from "#veryfront/utils/path-utils.ts";
import type { IsolatedRenderSupportInput } from "./types.ts";

const PAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  "tsx",
  "jsx",
  "ts",
  "js",
  "md",
  "mdx",
]);

/** Any page that is neither a code module nor Markdown or MDX. */
export function pageTypeBlocker(input: IsolatedRenderSupportInput): string | undefined {
  return PAGE_EXTENSIONS.has(getExtensionName(input.pageInfo.entity.path))
    ? undefined
    : "this page's file type";
}

export function frontmatterLayoutBlocker(input: IsolatedRenderSupportInput): string | undefined {
  return input.layoutBundle ? "frontmatter layouts" : undefined;
}

/** The host compiles a layout's file, so one without a file is refused. */
export function layoutFileBlocker(input: IsolatedRenderSupportInput): string | undefined {
  return input.nestedLayouts.every((layout) =>
      layout.kind === "tsx" ? layout.componentPath : layout.path
    )
    ? undefined
    : "layouts without a file";
}
