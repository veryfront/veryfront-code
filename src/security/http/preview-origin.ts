import { getOperatorStudioOrigin } from "./studio-operator-origin.ts";
import { resolveTrustedStudioOrigin } from "./studio-origin-policy.ts";

/** Browsers supply a serialized origin. Native WebSocket clients may omit it. */
export function acceptsPreviewOrigin(origin: string | null, site: string | null): boolean {
  return origin === null || origin === site || origin === getOperatorStudioOrigin() ||
    resolveTrustedStudioOrigin(origin) === origin;
}
