import { decodeCompactId } from "./compact-id.ts";

/** Overflow preview labels carry two full 128-bit IDs, each in 25 base36 digits.
 * The third dash cannot start a sanitized branch in a legacy slug--branch label.
 */
export function previewBranchIds(domain: {
  environment: string | null;
  slug: string | null;
  branch: string | null;
}): { projectId: string; branchId: string } | undefined {
  if (domain.environment !== "preview" || domain.slug?.toLowerCase() !== "vfp") return;
  const match = /^-([a-z0-9]{25})-([a-z0-9]{25})$/i.exec(domain.branch ?? "");
  if (!match) return;
  const projectId = decodeCompactId(match[1]!);
  const branchId = decodeCompactId(match[2]!);
  return projectId && branchId ? { projectId, branchId } : undefined;
}
