import "#veryfront/schemas/_test-setup.ts";
import { createNativeRecoverySnapshotProvider } from "#veryfront/internal-agents/native-recovery-snapshot-provider.ts";
import { createRecoverySourceManifest } from "#veryfront/internal-agents/recovery-source-manifest.ts";
import { privateSha256Hex } from "#veryfront/security/private-sha256.ts";
import { createNativeSnapshotFileSystem } from "#veryfront/internal-agents/native-snapshot-filesystem.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { createProjectDiscoveryConfig, discoverAll } from "#veryfront/discovery";
import { importModule } from "#veryfront/discovery/transpiler.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { stop } from "veryfront/extensions/bundler";

function snapshot(value: string, omitDependency = false, entry?: string, dependency?: string) {
  const files = [
    {
      path: "agents/owned.ts",
      entityType: "function",
      content: entry ?? 'export { value } from "../tools/value.ts";',
    },
    {
      path: "tools/value.ts",
      entityType: "function",
      content: dependency ?? `export const value = ${JSON.stringify(value)};`,
    },
  ];
  if (omitDependency) files.splice(1, 1);
  const digest = createRecoverySourceManifest(files);
  const source = {
    kind: "execution_snapshot",
    projectId: "10000000-0000-4000-8000-000000000001",
    executionSnapshotId: crypto.randomUUID(),
    manifestVersion: 1,
    manifestHash: digest.hash,
    fileCount: digest.fileCount,
    totalBytes: digest.totalBytes,
  };
  const provider = createNativeRecoverySnapshotProvider(source, {
    source,
    files: files.map((file, ordinal) => ({
      ...file,
      ordinal,
      contentHash: privateSha256Hex(file.content),
      byteSize: new TextEncoder().encode(file.content).length,
    })),
  });
  const adapter = createMockAdapter();
  const writeTarget = adapter.fs;
  return {
    source,
    adapter: { ...adapter, fs: createNativeSnapshotFileSystem(provider, "/project") },
    writeTarget,
  };
}

describe("snapshot source composition with normal discovery transpiler", () => {
  afterAll(() => stop());
  it("keeps execution source read-only while retaining a separate mutable write target", async () => {
    const selected = snapshot("original");
    await assertRejects(() => selected.adapter.fs.writeFile("/project/tools/value.ts", "changed"));
    await selected.writeTarget.writeFile("/project/tools/value.ts", "persisted target mutation");
    assertEquals(
      await selected.writeTarget.readFile("/project/tools/value.ts"),
      "persisted target mutation",
    );
    assertEquals(
      await selected.adapter.fs.readFile("/project/tools/value.ts"),
      'export const value = "original";',
    );
    await assertRejects(() => selected.adapter.fs.readFile("/etc/passwd"));
    const entries = [];
    for await (const entry of selected.adapter.fs.readDir("/project")) entries.push(entry.name);
    assertEquals(entries, ["agents", "tools"]);
    const readWithin = selected.adapter.fs.readFileBytesWithinLimit;
    if (!readWithin) throw new Error("Exact bounded source read missing");
    await assertRejects(() => readWithin("/project/tools/value.ts", 1), RangeError);
    assertEquals(
      new TextDecoder().decode(await readWithin("/project/tools/value.ts", 100)),
      'export const value = "original";',
    );
  });
  it("refuses host, network, unknown framework and deferred dependencies before evaluation", async () => {
    for (
      const entry of [
        'export { value } from "https://example.invalid/mutable.ts";',
        'export { value } from "npm:some-package@1.0.0";',
        'export { value } from "veryfront/arbitrary-subpath";',
        'export { value } from "/tmp/host-mutable.ts";',
        'const selected = "../tools/value.ts"; export const value = () => import(selected);',
        'export const value = () => require("../tools/value.ts");',
      ]
    ) {
      const selected = snapshot("unreachable", false, entry);
      await assertRejects(() =>
        importModule("/project/agents/owned.ts", {
          platform: "deno",
          baseDir: "/project",
          fsAdapter: selected.adapter.fs,
          cacheNamespace: selected.source.executionSnapshotId,
          allowHostProjectCodeExecution: true,
        })
      );
    }
    const transitive = snapshot(
      "unreachable",
      false,
      undefined,
      'const selected = "https://example.invalid/mutable.ts"; export const value = () => import(selected);',
    );
    await assertRejects(() =>
      importModule("/project/agents/owned.ts", {
        platform: "deno",
        baseDir: "/project",
        fsAdapter: transitive.adapter.fs,
        cacheNamespace: transitive.source.executionSnapshotId,
        allowHostProjectCodeExecution: true,
      })
    );
    const selected = snapshot(
      "framework",
      false,
      'import { tool } from "veryfront/tool"; export const value = typeof tool;',
    );
    assertEquals(
      await importModule("/project/agents/owned.ts", {
        platform: "deno",
        baseDir: "/project",
        fsAdapter: selected.adapter.fs,
        cacheNamespace: selected.source.executionSnapshotId,
        allowHostProjectCodeExecution: true,
      }),
      { value: "function" },
    );
  });
  it("discovers a genuine normal agent from captured source and transitive instructions", async () => {
    const selected = snapshot(
      "immutable instructions",
      false,
      'import { agent } from "veryfront/agent"; import { value } from "../tools/value.ts"; export default agent({id:"snapshot-agent",model:"test/model",system:value,skills:false});',
    );
    const result = await discoverAll(createProjectDiscoveryConfig({
      projectDir: "/project",
      fsAdapter: selected.adapter.fs,
      cacheNamespace: selected.source.executionSnapshotId,
      allowHostProjectCodeExecution: true,
    }));
    assertEquals(result.errors, []);
    assertEquals([...result.agents.keys()], ["snapshot-agent"]);
    assertEquals(result.agents.get("snapshot-agent")?.id, "snapshot-agent");
  });
  it("loads actual transitive imports with isolated snapshot cache namespaces", async () => {
    const first = snapshot("original");
    const second = snapshot("replacement-source");
    const load = (selected: ReturnType<typeof snapshot>) =>
      importModule("/project/agents/owned.ts", {
        platform: "deno",
        baseDir: "/project",
        fsAdapter: selected.adapter.fs,
        cacheNamespace: `${selected.source.projectId}:snapshot:${selected.source.manifestHash}`,
        allowHostProjectCodeExecution: true,
      });
    assertEquals(await load(first), { value: "original" });
    assertEquals(await load(second), { value: "replacement-source" });
    assertEquals(await load(first), { value: "original" });
    await assertRejects(() => load(snapshot("missing", true)));
    await assertRejects(() =>
      importModule("/project/agents/borrowed.ts", {
        platform: "deno",
        baseDir: "/project",
        fsAdapter: first.adapter.fs,
        cacheNamespace: first.source.manifestHash,
        allowHostProjectCodeExecution: true,
      })
    );
  });
});
