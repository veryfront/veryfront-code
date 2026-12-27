/**
 * From 1.0, beta extension contracts allow patch skew within a minor.
 * Keep 0.x and prereleases exact. A starter never requests an older patch.
 */
export function firstPartyVersions(version: string) {
  const release = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z.-]+)?$/
    .exec(version);
  if (!release || release[1] === "0") return { peer: version, starter: version };
  return { peer: `~${release[1]}.${release[2]}.0`, starter: `~${version}` };
}
