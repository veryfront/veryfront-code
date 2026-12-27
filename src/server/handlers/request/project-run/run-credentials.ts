/**
 * The credential and API origin of requests the server makes for a run.
 *
 * @module server/handlers/request/project-run/run-credentials
 */

import {
  requireHostPrivateApiHttps,
  resolveHostOwnedSourceApiBaseUrl,
} from "#veryfront/config/host-api-base.ts";
import {
  INGRESS_API_TOKEN_HEADER,
  INGRESS_AUTHORIZATION_HEADER,
  readIngressCredential,
} from "#veryfront/security/http/ingress-credentials.ts";
import type { HandlerContext } from "../../types.ts";

// Captured before project code runs, which shares these globals.
const IntrinsicReflectApply = Reflect.apply;
const StringToLowerCase = String.prototype.toLowerCase;
const StringSlice = String.prototype.slice;

/**
 * The bearer token of the `Authorization` the control plane sent, which the
 * ingress seal took off this run route. Parsed with captured methods: the
 * value is a credential and project code may have patched `String.prototype`.
 */
function readSealedBearerToken(req: Request): string | undefined {
  const authorization = readIngressCredential(req, INGRESS_AUTHORIZATION_HEADER);
  if (authorization === null || authorization.length <= 7) return undefined;
  const scheme = IntrinsicReflectApply(
    StringToLowerCase,
    IntrinsicReflectApply(StringSlice, authorization, [0, 7]) as string,
    [],
  );
  if (scheme !== "bearer ") return undefined;
  return IntrinsicReflectApply(StringSlice, authorization, [7]) as string;
}

export function getRuntimeApiToken(req: Request, ctx: HandlerContext): string {
  return readIngressCredential(req, INGRESS_API_TOKEN_HEADER) ?? readSealedBearerToken(req) ??
    ctx.proxyToken ?? ctx.requestContext?.token ?? "";
}

/** API origin for requests made on behalf of a run: the one the host configured. */
export function resolveRunApiBaseUrl(): string {
  return requireHostPrivateApiHttps(resolveHostOwnedSourceApiBaseUrl());
}
