import type { DedicatedRoutingMode } from "./dedicated-routing-policy.ts";
import type { ProxyContext } from "./handler.ts";
import { isFrameworkProfileDigest } from "./project-metadata-client.ts";
import { normalizeRendererOrigin } from "./renderer-router.ts";

export class FrameworkPoolUnavailable extends Error {
  constructor() {
    super("Framework runtime unavailable");
  }
}

function parsePools(value: string): Map<string, string> {
  const invalid = () => new TypeError("Invalid VERYFRONT_FRAMEWORK_POOLS configuration");
  if (value.length > 65_536) throw invalid();
  let pairs: unknown;
  try {
    pairs = JSON.parse(value);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(pairs) || !pairs.length) throw invalid();
  const pools = new Map<string, string>();
  const origins = new Set<string>();
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) throw invalid();
    const [digest, url] = pair;
    if (!isFrameworkProfileDigest(digest) || pools.has(digest)) throw invalid();
    const origin = normalizeRendererOrigin(url);
    if (origins.has(origin)) throw invalid();
    pools.set(digest, origin);
    origins.add(origin);
  }
  return pools;
}

/** Only the host supplies origins. A deployment selects one by its immutable profile. */
export function createFrameworkPools(
  value: string | undefined,
  mode: DedicatedRoutingMode,
  isolatedHttp: boolean,
) {
  const pools = value === undefined ? undefined : parsePools(value);
  if (pools && (mode !== "strict" || isolatedHttp)) {
    throw new TypeError(
      "Framework pools require strict dedicated routing without in-process HTTP isolation",
    );
  }
  return {
    enabled: !!pools,
    async resolve(
      context: Pick<ProxyContext, "frameworkProfileDigest" | "releaseId" | "environmentId">,
      lookupAssignment: (environmentId: string) => Promise<string | null>,
    ): Promise<string | undefined> {
      const { frameworkProfileDigest, environmentId, releaseId } = context;
      if (frameworkProfileDigest === undefined) return undefined;
      const origin = pools?.get(frameworkProfileDigest);
      if (!origin || !environmentId || !releaseId) throw new FrameworkPoolUnavailable();
      // The assignment API does not yet attest a dedicated server's profile.
      // Only a confirmed absence admits this release to a shared pool.
      const assigned = await lookupAssignment(environmentId).catch(() => {
        throw new FrameworkPoolUnavailable();
      });
      if (assigned !== null) throw new FrameworkPoolUnavailable();
      return origin;
    },
  };
}
