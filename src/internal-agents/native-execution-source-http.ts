import { verifyOperatorRunTerminalToken } from "#veryfront/agent/service/auth.ts";
import { terminalRoute } from "#veryfront/agent/conversation/terminal-route.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import {
  getVerifiedNativeExecutionSource,
  type VerifiedControlPlaneRequestClaims,
} from "./control-plane-auth.ts";
import { readBoundedJson } from "./recovery-http-response.ts";
import { MAX_RECOVERY_SOURCE_RESPONSE_BYTES } from "./recovery-source-manifest.ts";
import { createNativeRecoverySnapshotProvider } from "./native-recovery-snapshot-provider.ts";

import {
  assertNativeRequestProcessing,
  createNativeRequestInit,
} from "#veryfront/platform/compat/http/native-request-init.ts";

const NativeURL = URL;
const timeout = AbortSignal.timeout.bind(AbortSignal);
const encodePath = encodeURIComponent;

/** Capture the fixed operator API origin before authored configuration is evaluated. */
export function createNativeExecutionSourceReader(apiOrigin: string) {
  const origin = new NativeURL(apiOrigin);
  if (
    origin.protocol !== "https:" || origin.username || origin.password || origin.search ||
    origin.hash || (origin.pathname !== "/" && origin.pathname !== "")
  ) throw new Error("Native source reader requires a fixed API origin");
  const request = createVeryfrontApiOriginBoundOutboundFetch(origin.origin);
  return async (input: {
    claims: VerifiedControlPlaneRequestClaims;
    authToken: string;
    terminalToken: string;
    assertCurrent: () => Promise<void>;
  }) => {
    const source = getVerifiedNativeExecutionSource(input.claims);
    if (!source || !input.authToken || !input.terminalToken) {
      throw new Error("Native execution source authority is unavailable");
    }
    await input.assertCurrent();
    if (
      !await verifyOperatorRunTerminalToken({
        token: input.terminalToken,
        projectId: source.projectId,
        runId: input.claims.sub,
      })
    ) throw new Error("Native execution source terminal identity is invalid");
    const canonicalRunId = terminalRoute(input.terminalToken, input.claims.sub).id;
    const init = createNativeRequestInit(undefined, {
      method: "GET",
      headers: {
        authorization: `Bearer ${input.authToken}`,
        "x-veryfront-run-terminal-token": input.terminalToken,
      },
      signal: timeout(15_000),
      redirect: "error",
      cache: "no-store",
    });
    assertNativeRequestProcessing();
    const response = await request(
      new NativeURL(`/runs/${encodePath(canonicalRunId)}/runtime/execution-source`, origin),
      init,
    );
    const listing = await readBoundedJson(response, MAX_RECOVERY_SOURCE_RESPONSE_BYTES);
    await input.assertCurrent();
    if (getVerifiedNativeExecutionSource(input.claims) !== source) {
      throw new Error("Native execution source authority changed");
    }
    return createNativeRecoverySnapshotProvider(source, listing);
  };
}
