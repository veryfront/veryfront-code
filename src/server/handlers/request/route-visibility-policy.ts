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
 * Whether a requested page name is written as the page's own address. A name
 * with an empty, `.` or `..` segment is another spelling of a page, and
 * documents do not serve names that start with an underscore. One slash may
 * end the name.
 */
export function isPageAddress(slug: string): boolean {
  const name = slug.replace(/\/$/, "");
  if (name === "") return slug === "";
  return !name.startsWith("_") && !name.includes("\\") &&
    name.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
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

/** Whether a project file is a snippet: Markdown or MDX that is not a page. */
export function isSnippetFile(path: string, config: HandlerContext["config"]): boolean {
  const toNames = (value: string) =>
    value.toLowerCase().split(/[\\/]/).filter((name) => name !== "" && name !== ".");
  const names = toNames(decodeFully(path) ?? "");
  const { app = "app", pages = "pages" } = config?.directories ?? {};
  return /\.mdx?$/.test(names.at(-1) ?? "") && !names.includes("..") &&
    !["app", "pages", app, pages].some((directory) =>
      toNames(directory).every((name, index) => name === names[index])
    );
}
