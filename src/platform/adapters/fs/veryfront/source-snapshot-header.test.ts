import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertNotEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { clearAllPendingInvalidations } from "./invalidation-state.ts";
import { computeSourceSnapshotHeaderValue, type SourceSnapshotFile } from "./adapter.ts";
import { createAdapter } from "./adapter.test-helpers.ts";
import {
  formatSourceSnapshotHeaderValue,
  SOURCE_SNAPSHOT_ALGORITHM,
} from "./source-snapshot-header.ts";

const FILES: SourceSnapshotFile[] = [
  {
    path: "pages/index.tsx",
    id: "file-1",
    version_id: "version-1",
    content: "export default () => 'hello'",
    type: "page",
    size: 29,
    updated_at: "2026-12-20T10:00:00.000Z",
  },
  {
    path: "veryfront.config.ts",
    id: "file-2",
    version_id: "version-2",
    content: "export default {}",
    type: "config",
    size: 17,
    updated_at: "2026-12-20T10:00:01.000Z",
  },
];

async function rendererHeaderValue(files: SourceSnapshotFile[]): Promise<string | undefined> {
  const adapter = createAdapter();
  const client = (adapter as unknown as { client: Record<string, unknown> }).client;
  client.initialize = () => Promise.resolve();
  client.getProjectSlug = () => "test-project";
  client.getProjectId = () => "project-123";
  client.getCachedProject = () => ({ provider: "veryfront", layout: "default" });
  client.listAllFiles = () => Promise.resolve(files.map((file) => ({ ...file })));
  await adapter.initialize();
  const fingerprint = await adapter.getSourceSnapshotFingerprint();
  return fingerprint === undefined ? undefined : formatSourceSnapshotHeaderValue(fingerprint);
}

describe("computeSourceSnapshotHeaderValue", () => {
  afterEach(() => clearAllPendingInvalidations());

  it("matches the fingerprint the renderer serves for the same file list", async () => {
    const expected = await computeSourceSnapshotHeaderValue([...FILES].reverse());

    assertEquals(await rendererHeaderValue(FILES), expected);
    assertEquals(expected?.startsWith(`${SOURCE_SNAPSHOT_ALGORITHM}:`), true);
  });

  it("changes when any file's content changes", async () => {
    const changed = FILES.map((file, index) =>
      index === 0 ? { ...file, content: "export default () => 'bye'" } : file
    );

    assertNotEquals(
      await computeSourceSnapshotHeaderValue(changed),
      await computeSourceSnapshotHeaderValue(FILES),
    );
  });

  it("has no value for a list with a repeated path", async () => {
    assertEquals(await computeSourceSnapshotHeaderValue([FILES[0]!, FILES[0]!]), undefined);
  });
});
