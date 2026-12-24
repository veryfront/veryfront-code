/** Overflow preview labels carry two full 128-bit IDs, each in 25 base36 digits.
 * The third dash cannot start a sanitized branch in a legacy slug--branch label.
 */
function decodeId(digits: string): string | undefined {
  let n = 0n;
  for (const digit of digits) n = n * 36n + BigInt(parseInt(digit, 36));
  const hex = BigInt.prototype.toString.call(n, 16).padStart(32, "0");
  if (hex.length !== 32) return undefined;
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)]
    .join("-");
}

export function previewBranchIds(domain: {
  environment: string | null;
  slug: string | null;
  branch: string | null;
}): { projectId: string; branchId: string } | undefined {
  if (domain.environment !== "preview" || domain.slug?.toLowerCase() !== "vfp") return;
  const match = /^-([a-z0-9]{25})-([a-z0-9]{25})$/i.exec(domain.branch ?? "");
  if (!match) return;
  const projectId = decodeId(match[1]!);
  const branchId = decodeId(match[2]!);
  return projectId && branchId ? { projectId, branchId } : undefined;
}
