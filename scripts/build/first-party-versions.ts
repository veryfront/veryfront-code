/**
 * Extension contracts are beta. Patches within a minor are interchangeable
 * in both directions. New projects should never start below the CLI patch.
 * A prerelease is tested only with its own cohort.
 */
export function firstPartyVersions(version: string) {
  const release =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z.-]+)?$/
      .exec(version);
  if (!release) return { peer: version, starter: version };
  return { peer: `~${release[1]}.${release[2]}.0`, starter: `~${version}` };
}
