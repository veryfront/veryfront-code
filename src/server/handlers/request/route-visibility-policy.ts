import type { HandlerContext } from "../types.ts";

/** Resolve whether a request is serving released production content. */
export function isProductionMode(ctx: HandlerContext): boolean {
  if (ctx.config?.fs?.veryfront?.productionMode === true) return true;
  return (ctx.resolvedEnvironment ?? ctx.requestContext?.mode) === "production";
}

/**
 * Keep dot-prefixed route segments out of released sites and hosted Previews.
 * Page names are matched without decoding, so an encoded dynamic value is not
 * a dot segment. Previews serve `.well-known` pages.
 */
export function shouldHideRoute(ctx: HandlerContext, slug: string): boolean {
  const released = isProductionMode(ctx);
  if (!released && ctx.isLocalProject === true) return false;
  return slug.split("/").some((segment) =>
    segment.startsWith(".") && (released || segment !== ".well-known")
  );
}

/**
 * Whether a requested page name is written as the page's own address. A name
 * with an empty, `.` or `..` segment is another spelling of a page, and
 * documents do not serve names that start with an underscore. One slash may
 * end the name. A URL can't hold an encoded dot segment, a tab or a line break.
 */
export function isPageAddress(slug: string): boolean {
  const name = slug.replace(/\/$/, "");
  if (name === "") return slug === "";
  return !name.startsWith("_") && !/[\\\t\n\r]/.test(name) &&
    name.split("/").every((segment) => segment !== "" && !/^(?:\.|%2e){1,2}$/i.test(segment));
}

/**
 * Whether a name in the path starts with a dot, however often it is encoded.
 * `.well-known` is public, as for static files.
 */
export function isHiddenPath(path: string): boolean {
  const decoded = path.replace(/%(?:25)*2e/gi, ".").replace(/%(?:25)*(?:2f|5c)/gi, "/");
  return decoded.split(/[\\/]/).some((name) => name.startsWith(".") && name !== ".well-known");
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

function pageDirectories(config: HandlerContext["config"]): string[][] {
  const { app = "app", pages = "pages" } = config?.directories ?? {};
  return [["app"], ["pages"], toProjectNames(app), toProjectNames(pages)];
}

/** Whether a project file is in a directory of its own for pages. */
export function isInPageDirectory(path: string, config: HandlerContext["config"]): boolean {
  const names = toProjectNames(path);
  return pageDirectories(config).some((directory) =>
    directory.length > 0 && directory.every((name, index) => name === names[index])
  );
}

/**
 * Whether a project file is a snippet: a `*.snippet.mdx` file outside the page
 * directories. An encoded character is refused, so that the name compared here is
 * the name that is read. Case is ignored, because some disks ignore it.
 */
export function isSnippetFile(path: string, config: HandlerContext["config"]): boolean {
  if (/%[0-9a-f]{2}/i.test(path) || path.split(/[\\/]/).includes("..")) return false;
  const names = toProjectNames(path);
  if (!names.at(-1)?.endsWith(".snippet.mdx")) return false;
  if (names.some((name) => name.startsWith("."))) return false;
  return !pageDirectories(config).some((directory) =>
    // Where the project directory holds the pages, `components` holds the snippets.
    directory.length === 0
      ? names[0] !== "components"
      : directory.every((name, index) => name === names[index])
  );
}
