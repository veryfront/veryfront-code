import type { CacheStrategy, ResponseBuilder } from "#veryfront/security";
import { isAuthGateEnabled } from "#veryfront/security/http/auth.ts";
import type { HandlerContext } from "../types.ts";

const middlewareRequests = new WeakSet<HandlerContext>();

/** The handler context belongs to one request, including its middleware chain. */
export function markMiddlewareRequest(ctx: HandlerContext): void {
  middlewareRequests.add(ctx);
}

export function usesPrivateAssets(ctx: HandlerContext): boolean {
  return middlewareRequests.has(ctx) || isAuthGateEnabled(ctx);
}

/** Keep the asset's lifetime and validators independent of its cache scope. */
export function applyAssetCache(
  builder: ResponseBuilder,
  ctx: HandlerContext,
  strategy: CacheStrategy,
): void {
  builder.withCache(strategy);
  const control = builder.headers.get("cache-control");
  if (control?.startsWith("public,") && usesPrivateAssets(ctx)) {
    builder.headers.set("cache-control", control.replace(/^public,/, "private,"));
  }
}
