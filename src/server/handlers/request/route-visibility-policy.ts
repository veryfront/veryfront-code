import type { HandlerContext } from "../types.ts";

/** Resolve whether a request is serving released production content. */
export function isProductionMode(ctx: HandlerContext): boolean {
  if (ctx.config?.fs?.veryfront?.productionMode === true) return true;
  return (ctx.resolvedEnvironment ?? ctx.requestContext?.mode) === "production";
}

/** Keep dot-prefixed route segments out of released rendering surfaces. */
export function shouldHideRouteInProduction(
  ctx: HandlerContext,
  slug: string,
): boolean {
  return isProductionMode(ctx) &&
    slug.split("/").some((segment) => segment.startsWith("."));
}

/**
 * Whether a name in the path starts with a dot, however often it is encoded.
 * `.well-known` is public, as for static files.
 */
export function isHiddenPath(path: string): boolean {
  const decoded = path.replace(/%(?:25)*2e/gi, ".").replace(/%(?:25)*(?:2f|5c)/gi, "/");
  return decoded.split(/[\\/]/).some((name) => name.startsWith(".") && name !== ".well-known");
}

/** Decode a path until nothing in it is encoded. */
function decodeFully(path: string): string | null {
  try {
    for (let decoded = decodeURIComponent(path); decoded !== path;) {
      path = decoded;
      decoded = decodeURIComponent(path);
    }
    return path;
  } catch {
    return null;
  }
}

/** The names of a project path from the project directory, which `@/` names too. */
function toProjectNames(path: string): string[] {
  const names: string[] = [];
  for (const name of path.toLowerCase().split(/[\\/]/)) {
    if (name === "..") names.pop();
    else if (!["", ".", "@"].includes(name)) names.push(name);
  }
  return names;
}

/** Whether a project file is a snippet: a `*.snippet.mdx` file outside the page directories. */
export function isSnippetFile(path: string, config: HandlerContext["config"]): boolean {
  const decoded = decodeFully(path);
  if (decoded === null || decoded.split(/[\\/]/).includes("..")) return false;
  const names = toProjectNames(decoded);
  if (!names.at(-1)?.endsWith(".snippet.mdx")) return false;
  const { app = "app", pages = "pages" } = config?.directories ?? {};
  // A page directory that is the project directory holds the snippets too.
  return ![["app"], ["pages"], toProjectNames(app), toProjectNames(pages)].some((directory) =>
    directory.length > 0 && directory.every((name, index) => name === names[index])
  );
}
