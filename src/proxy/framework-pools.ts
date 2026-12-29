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

interface DedicatedAssignment {
  shortId: string;
  targetUrl: string;
}

function dedicatedOrigin({ shortId, targetUrl }: DedicatedAssignment, digest: string): string {
  // Ordinary allocations use ten-digit uint32 IDs. Reserved installations
  // have a separate admission protocol and cannot use this endpoint.
  const namespace = `veryfront-server-${shortId}`;
  if (
    !/^[1-9]\d{9}$/.test(shortId) || Number(shortId) > 4_294_967_295 ||
    targetUrl !== `http://${namespace}.${namespace}.svc.cluster.local`
  ) throw new FrameworkPoolUnavailable();

  // Match the Operator's Service label, including all leading zeroes. Only
  // replicas verified for this profile can receive traffic through it.
  const name = BigInt("0x" + digest.slice(7)).toString(36).padStart(50, "0");
  return `http://fw-${name}.${namespace}.svc.cluster.local`;
}

/** The host supplies the qualified profiles and their shared origins. */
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
      lookupAssignment: (environmentId: string) => Promise<DedicatedAssignment | null>,
    ): Promise<string | undefined> {
      const { frameworkProfileDigest, environmentId, releaseId } = context;
      if (frameworkProfileDigest === undefined) return undefined;
      const origin = pools?.get(frameworkProfileDigest);
      if (!origin || !environmentId || !releaseId) throw new FrameworkPoolUnavailable();
      // Only a confirmed absence admits this release to a shared pool.
      const assigned = await lookupAssignment(environmentId).catch(() => {
        throw new FrameworkPoolUnavailable();
      });
      return assigned === null ? origin : dedicatedOrigin(assigned, frameworkProfileDigest);
    },
  };
}
