import { computeSourceDigest, type SourceFile } from "../deployment-provenance.ts";
import {
  adoptedPackageJsonPins,
  type DependencyPreimage,
  pinsRequiringConsent,
} from "../../commands/push/dependency-pins.ts";

/** Recover uploaded bytes only for a proven, range-preserving API pin write. */
export async function pushedBranchDigest(
  files: SourceFile[],
  uploadedPackageJson?: string,
  preimages: readonly DependencyPreimage[] = [],
): Promise<string> {
  const manifests = files.filter((file) => file.path === "package.json");
  const manifest = manifests.length === 1 ? manifests[0] : undefined;
  if (manifest && uploadedPackageJson !== undefined && manifest.content !== uploadedPackageJson) {
    const pins = adoptedPackageJsonPins(uploadedPackageJson, manifest.content, preimages);
    if (pins.length > 0 && pinsRequiringConsent(pins).length === 0) {
      return await computeSourceDigest(
        files.map((file) => file === manifest ? { ...file, content: uploadedPackageJson } : file),
      );
    }
  }
  return await computeSourceDigest(files);
}
