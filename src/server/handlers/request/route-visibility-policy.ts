import type { HandlerContext } from "../types.ts";

/** Resolve whether a request is serving released production content. */
export function isProductionMode(ctx: HandlerContext): boolean {
  if (ctx.config?.fs?.veryfront?.productionMode === true) return true;
  return (ctx.resolvedEnvironment ?? ctx.requestContext?.mode) === "production";
}

/** Keep dot-prefixed route segments out of released sites and hosted Previews. */
export function shouldHideRoute(ctx: HandlerContext, slug: string): boolean {
  if (isProductionMode(ctx)) {
    return isHiddenPath(slug) || slug.split("/").some((segment) => segment.startsWith("."));
  }
  return ctx.isLocalProject !== true && isHiddenPath(slug);
}

/**
 * Whether a name in the path starts with a dot, however often it is encoded.
 * `.well-known` is public, as for static files.
 */
export function isHiddenPath(path: string): boolean {
  const decoded = path.replace(/%(?:25)*2e/gi, ".").replace(/%(?:25)*(?:2f|5c)/gi, "/");
  return decoded.split(/[\\/]/).some((name) => name.startsWith(".") && name !== ".well-known");
}
