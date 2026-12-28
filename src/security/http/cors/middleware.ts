import type { Context, MiddlewareHandler } from "#veryfront/middleware/core/index.ts";
import type { CORSConfig } from "./types.ts";
import { handleCORSPreflight, isPreflightRequest } from "./preflight.ts";
import { applyCORSHeaders } from "./headers.ts";
import { normalizeCORSConfig } from "./validators.ts";
import { createError, toError } from "#veryfront/errors";
import { getDefaultCORSMethods } from "./constants.ts";

/** Create CORS middleware. */
export function cors(config?: boolean | CORSConfig): MiddlewareHandler {
  const normalized = normalizeCORSConfig(config);
  if (!normalized.valid) {
    throw toError(
      createError({
        type: "config",
        message: `[CORS] Invalid configuration: ${normalized.error}`,
      }),
    );
  }
  const corsConfig = normalized.config;

  return async (
    c: Context,
    next: () => Promise<Response | undefined> | Response,
  ): Promise<Response | undefined> => {
    const request = c.request;

    if (isPreflightRequest(request)) {
      return handleCORSPreflight({ request, config: corsConfig });
    }

    const response = await next();
    if (!response) return undefined;

    return (await applyCORSHeaders({ request, response, config: corsConfig })) ?? response;
  };
}

export function corsSimple(origin: string = "*"): MiddlewareHandler {
  return cors({
    origin,
    credentials: false,
    methods: [...getDefaultCORSMethods()],
  });
}
