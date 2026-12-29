import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createRecoverySourceManifest } from "#veryfront/internal-agents/recovery-source-manifest.ts";
import { createNativeRecoverySnapshotProvider } from "#veryfront/internal-agents/native-recovery-snapshot-provider.ts";
import { privateSha256Hex } from "#veryfront/security/private-sha256.ts";
const projectId = "10000000-0000-4000-8000-000000000001";
function fixture() {
  const files = [{ path: "agents/owned.ts", entityType: "function", content: "original agent ✓" }];
  const digest = createRecoverySourceManifest(files);
  const source = {
    kind: "execution_snapshot",
    projectId,
    executionSnapshotId: "10000000-0000-4000-8000-000000000002",
    manifestVersion: digest.version,
    manifestHash: digest.hash,
    fileCount: digest.fileCount,
    totalBytes: digest.totalBytes,
  };
  return {
    source,
    files: files.map((file, ordinal) => ({
      ...file,
      ordinal,
      contentHash: privateSha256Hex(file.content),
      byteSize: new TextEncoder().encode(file.content).length,
    })),
  };
}
function firstFile(listing: ReturnType<typeof fixture>) {
  const file = listing.files.at(0);
  if (!file) throw new Error("Missing fixture file");
  return file;
}
describe("native sealed snapshot provider", () => {
  it("reads captured original agent bytes without mutable or filesystem fallback", () => {
    const listing = fixture();
    assertEquals(
      listing.source.manifestHash,
      "4e621314d69fe7d2f8c55fdb81c4865436b8b469e41f7bdfd6007b2fa5cac9fa",
    );
    const provider = createNativeRecoverySnapshotProvider(listing.source, listing);
    const first = listing.files.at(0);
    if (!first) throw new Error("Missing fixture file");
    first.content = "changed branch";
    assertEquals(provider.read("agents/owned.ts"), "original agent ✓");
    assertThrows(() => provider.read("agents/another.ts"));
    assertThrows(() => provider.read("/etc/passwd"));
    assertThrows(() => provider.read("../agents/owned.ts"));
  });
  it("rejects wrong scope, changed bytes, membership and metadata before exposing source", () => {
    for (
      const mutate of [
        (x: ReturnType<typeof fixture>) => {
          x.source.projectId = x.source.executionSnapshotId;
        },
        (x: ReturnType<typeof fixture>) => {
          firstFile(x).content = "tampered";
        },
        (x: ReturnType<typeof fixture>) => {
          firstFile(x).path = "agents/borrowed.ts";
        },
        (x: ReturnType<typeof fixture>) => {
          firstFile(x).ordinal = 1;
        },
        (x: ReturnType<typeof fixture>) => {
          firstFile(x).byteSize++;
        },
        (x: ReturnType<typeof fixture>) => {
          x.files.push({ ...firstFile(x), ordinal: 1 });
        },
        (x: ReturnType<typeof fixture>) => {
          x.source.fileCount++;
        },
      ]
    ) {
      const original = fixture();
      const changed = fixture();
      mutate(changed);
      assertThrows(() => createNativeRecoverySnapshotProvider(original.source, changed));
    }
  });
});
