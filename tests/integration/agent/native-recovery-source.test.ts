import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { join } from "node:path";
import {
  captureNativeRecoveryBootCustody,
  getNativeRecoverySourceSchema,
} from "#veryfront/internal-agents/native-recovery-source.ts";

const projectId = "10000000-0000-4000-8000-000000000001";
const installationId = "10000000-0000-4000-8000-000000000002";
const canonicalRunId = "10000000-0000-4000-8000-000000000003";
const source = {
  kind: "execution_snapshot",
  projectId,
  executionSnapshotId: "10000000-0000-4000-8000-000000000004",
  manifestVersion: 1,
  manifestHash: "a".repeat(64),
  fileCount: 2,
  totalBytes: 10,
};

describe("private native recovery source custody", () => {
  it("rejects mutable sources, invalid manifests and mixed release fields", () => {
    const schema = getNativeRecoverySourceSchema();
    assertEquals(schema.parse(source), source);
    for (
      const invalid of [
        { ...source, branch: "main" },
        { ...source, releaseId: canonicalRunId },
        { ...source, kind: "branch" },
        { ...source, manifestHash: "guess" },
        { ...source, manifestVersion: 2 },
        { ...source, fileCount: 10_001 },
        { ...source, totalBytes: 64 * 1024 * 1024 + 1 },
      ]
    ) assertThrows(() => schema.parse(invalid));
  });

  it("captures fixed boot identity and rejects path or project substitution", async () => {
    const root = await Deno.realPath(await makeTempDir());
    try {
      const boot = { projectId, installationId, durableDirectory: root };
      const custody = captureNativeRecoveryBootCustody(boot);
      boot.durableDirectory = "/tmp/borrowed";
      const binding = { projectId, installationId, canonicalRunId, source };
      assertEquals(custody.bind(binding).directory, join(root, canonicalRunId));
      assertThrows(() => custody.bind({ ...binding, durableDirectory: "/tmp/borrowed" }));
      assertThrows(() => custody.bind({ ...binding, installationId: canonicalRunId }));
      assertThrows(() => custody.bind({ ...binding, projectId: canonicalRunId }));
      assertThrows(() =>
        custody.bind({ ...binding, source: { ...source, projectId: canonicalRunId } })
      );
      assertThrows(() => custody.bind({ ...binding, canonicalRunId: "../escape" }));
      assertThrows(() =>
        captureNativeRecoveryBootCustody({ ...boot, durableDirectory: "relative" })
      );
      assertThrows(() =>
        captureNativeRecoveryBootCustody({ ...boot, durableDirectory: join(root, "missing") })
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("rejects symlink roots and a replaced mounted directory", async () => {
    const root = await Deno.realPath(await makeTempDir());
    const original = `${root}-original`;
    const link = `${root}-link`;
    try {
      await Deno.symlink(root, link);
      assertThrows(() =>
        captureNativeRecoveryBootCustody({ projectId, installationId, durableDirectory: link })
      );
      const custody = captureNativeRecoveryBootCustody({
        projectId,
        installationId,
        durableDirectory: root,
      });
      await Deno.rename(root, original);
      await Deno.mkdir(root);
      assertThrows(() => custody.bind({ projectId, installationId, canonicalRunId, source }));
    } finally {
      await Deno.remove(link);
      await Deno.remove(root, { recursive: true });
      await Deno.remove(original, { recursive: true });
    }
  });
});
