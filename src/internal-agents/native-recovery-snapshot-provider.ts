import { defineSchema } from "#veryfront/schemas/index.ts";
import { createRecoverySourceManifest } from "./recovery-source-manifest.ts";
import { getNativeRecoverySourceSchema } from "./native-recovery-source.ts";
import { privateSha256Hex } from "#veryfront/security/private-sha256.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import { encodePrivateText } from "#veryfront/security/private-text.ts";
import { mapPrivateArray } from "#veryfront/security/private-array.ts";
import { Buffer } from "node:buffer";

const getListingSchema = defineSchema((v) =>
  v.object({
    source: getNativeRecoverySourceSchema(),
    files: v.array(
      v.object({
        path: v.string().min(1).max(1_024),
        entityType: v.enum(["page", "component", "function", "virtual_file"]),
        content: v.string(),
        contentHash: v.string().regex(/^[a-f0-9]{64}$/),
        byteSize: v.number().int().min(0).max(8 * 1024 * 1024),
        ordinal: v.number().int().min(0).max(9_999),
      }).strict(),
    ).max(10_000),
  }).strict()
);
const compare = Buffer.compare;
const bytes = Buffer.from;
const freeze = Object.freeze;
const invalid = () => new Error("Native execution snapshot does not match sealed source");

/**
 * Data-only immutable source provider. The caller must obtain both the expected
 * seal and listing through trusted native admission/transport; this function
 * grants no generation authority and has no mutable branch or filesystem fallback.
 */
export function createNativeRecoverySnapshotProvider(expected: unknown, rawListing: unknown) {
  const seal = getNativeRecoverySourceSchema().parse(expected);
  const listing = getListingSchema().parse(rawListing);
  const received = listing.source;
  if (
    received.projectId !== seal.projectId ||
    received.executionSnapshotId !== seal.executionSnapshotId ||
    received.manifestVersion !== seal.manifestVersion ||
    received.manifestHash !== seal.manifestHash ||
    received.fileCount !== seal.fileCount || received.totalBytes !== seal.totalBytes
  ) throw invalid();
  let previousPath: string | undefined;
  const files = mapPrivateArray(listing.files, (file, index) => {
    if (
      file.ordinal !== index || privateSha256Hex(file.content) !== file.contentHash ||
      privateByteLength(encodePrivateText(file.content)) !== file.byteSize ||
      (previousPath !== undefined &&
        compare(bytes(previousPath, "utf8"), bytes(file.path, "utf8")) >= 0)
    ) throw invalid();
    previousPath = file.path;
    return { path: file.path, entityType: file.entityType, content: file.content };
  });
  const manifest = createRecoverySourceManifest(files);
  if (
    manifest.version !== seal.manifestVersion || manifest.hash !== seal.manifestHash ||
    manifest.fileCount !== seal.fileCount || manifest.totalBytes !== seal.totalBytes
  ) throw invalid();
  const contents = createPrivateMap<string, string>();
  for (const file of files) contents.set(file.path, file.content);
  const paths = freeze(mapPrivateArray(files, (file) => file.path));
  return freeze({
    source: freeze(seal),
    paths,
    read(path: string): string {
      const content = contents.get(path);
      if (content === undefined) throw new Error("File is not a member of sealed execution source");
      return content;
    },
  });
}
