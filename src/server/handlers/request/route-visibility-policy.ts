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
