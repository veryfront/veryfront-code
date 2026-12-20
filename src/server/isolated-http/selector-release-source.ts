import {
  createInstalledSelectorCheck,
  type InstalledSelectorEvidence,
} from "./installed-agent-selector.ts";
import { isDeepStrictEqual } from "node:util";
import { snapshotOwnDataRecords } from "#veryfront/security/own-data-record.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { MAX_RECOVERY_SOURCE_RESPONSE_BYTES } from "#veryfront/internal-agents/recovery-source-manifest.ts";
import { verifyNativeReleaseFiles } from "#veryfront/internal-agents/verify-native-release-files.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { privateJsonParse } from "#veryfront/security/private-json.ts";
import { privateSha256Hex } from "#veryfront/security/private-sha256.ts";
import {
  assertNativeRequestProcessing,
  createNativeRequestInit,
} from "#veryfront/platform/compat/http/native-request-init.ts";
import { readResponseBytesPrefix } from "#veryfront/utils/response-body.ts";
import { awaitAbortable } from "#veryfront/utils/abort.ts";

const getBinding = defineSchema((v) =>
  v.object({
    projectId: v.string().uuid(),
    releaseId: v.string().uuid(),
    entrypoint: v.string().min(1).max(1024),
    manifestHash: v.string().regex(/^[0-9a-f]{64}$/),
    entrypointHash: v.string().regex(/^[0-9a-f]{64}$/),
  }).strict()
);

/**
 * @internal Host only. Supply the original dispatch's source credential and
 * independently verified release pins. Never fall back to the current release
 * or to the invocation credential. Source bytes alone confer no authority.
 */
export function createSelectorReleaseReader(apiOrigin: string, transport?: typeof fetch) {
  const origin = new URL(apiOrigin);
  if (
    origin.protocol !== "https:" || origin.username || origin.password ||
    origin.href !== origin.origin + "/"
  ) {
    throw new TypeError("Expected a fixed HTTPS API origin");
  }
  const request = transport ?? createVeryfrontApiOriginBoundOutboundFetch(origin.origin);
  return async (
    pinned: {
      projectId: string;
      releaseId: string;
      entrypoint: string;
      manifestHash: string;
      entrypointHash: string;
    },
    sourceAuthToken: string,
    signal: AbortSignal,
  ) => {
    let response: Response | undefined;
    try {
      signal.throwIfAborted();
      const binding = getBinding().parse(pinned);
      if (
        typeof sourceAuthToken !== "string" || sourceAuthToken.length > 16384 ||
        !/^[\x21-\x7e]+$/.test(sourceAuthToken)
      ) throw new Error();
      const url = new URL(
        `/projects/${binding.projectId}/releases/${binding.releaseId}/source-manifest?representation=native`,
        origin,
      );
      const budget = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      const init = createNativeRequestInit(undefined, {
        method: "GET",
        redirect: "error",
        cache: "no-store",
        headers: { authorization: `Bearer ${sourceAuthToken}` },
        signal: budget,
      });
      assertNativeRequestProcessing();
      response = await awaitAbortable(request(url, init), budget);
      if (response.status !== 200 || response.redirected) throw new Error();
      const { bytes, truncated } = await readResponseBytesPrefix(
        response,
        MAX_RECOVERY_SOURCE_RESPONSE_BYTES,
        budget,
      );
      if (truncated) throw new Error();
      const manifest = privateJsonParse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      const files = verifyNativeReleaseFiles(manifest, binding, binding.manifestHash);
      const file = files.find((f) => f.path === binding.entrypoint);
      if (
        !file || typeof file.content !== "string" || !file.content.isWellFormed() ||
        new TextEncoder().encode(file.content).length > 4 * 1024 * 1024 ||
        privateSha256Hex(file.content) !== binding.entrypointHash
      ) throw new Error();
      budget.throwIfAborted();
      return { source: file.content, sourceSha256: binding.entrypointHash };
    } catch {
      if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
      throw new Error("Selector release source unavailable");
    }
  };
}

type Selection = Parameters<InstalledSelectorEvidence["read"]>[0];

/** Resolve only independently authenticated dispatch and executor image evidence.
 * The deployment must verify both SDK imports. No run credentials are passed to it.
 */
export interface InstalledSelectorPins {
  readonly sdkRevision: string;
  resolvePins(selection: Selection, signal: AbortSignal): Promise<{
    selection: Selection;
    sdkRevision: string;
    exportName: "default";
    manifestHash: string;
    entrypointHash: string;
  }>;
}

/** Keep the source credential in a request-local closure, even for concurrent installations. */
export function createPinnedSelectorCheck(
  apiOrigin: string,
  pins: InstalledSelectorPins,
  transport?: typeof fetch,
) {
  const { sdkRevision, resolvePins } = pins;
  if (
    typeof resolvePins !== "function" || typeof sdkRevision !== "string" ||
    !/^[a-f0-9]{40}$/.test(sdkRevision) || "read" in pins
  ) throw new TypeError("Invalid selector release pins");
  const readSource = createSelectorReleaseReader(apiOrigin, transport);
  return (sourceAuthToken: string | undefined) => {
    if (!sourceAuthToken) throw new TypeError("Selector release source unavailable");
    return createInstalledSelectorCheck({
      sdkRevision,
      async read(selection, signal) {
        const expected = snapshotOwnDataRecords(selection);
        const result = await resolvePins(selection, signal);
        const {
          selection: selected,
          sdkRevision: revision,
          exportName,
          manifestHash,
          entrypointHash,
        } = result;
        if (
          revision !== sdkRevision || exportName !== "default" ||
          !isDeepStrictEqual(expected, snapshotOwnDataRecords(selected)) ||
          !isDeepStrictEqual(expected, snapshotOwnDataRecords(selection))
        ) throw new TypeError("Selector release mismatch");
        const { projectId, releaseId } = selection.configuration;
        const data = await readSource(
          { projectId, releaseId, entrypoint: selection.entrypoint, manifestHash, entrypointHash },
          sourceAuthToken,
          signal,
        );
        return { selection, sdkRevision, exportName, ...data };
      },
    });
  };
}
