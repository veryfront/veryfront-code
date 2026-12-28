import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  type DependencyArtifactSourceModule,
  materializeDependencyArtifactEntries,
} from "./dependency-artifact-graph.ts";

function fixture(reverse = false) {
  const sources = [
    [
      "https://esm.sh/a",
      'import { read } from "./b"; export let value = 0; export function increment() { value++; } export { read };',
    ],
    ["https://esm.sh/b", 'import { value } from "./a"; export function read() { return value; }'],
  ];
  if (reverse) sources.reverse();
  const modules = new Map<string, DependencyArtifactSourceModule>(
    sources.map(([id, code]) => [id!, {
      id: id!,
      code: code!,
      contentType: "text/javascript",
    }]),
  );
  return {
    modules,
    entryIds: reverse
      ? ["https://esm.sh/b", "https://esm.sh/a"]
      : ["https://esm.sh/a", "https://esm.sh/b"],
    maxAssetBytes: 1024 * 1024,
    resolveImport(specifier: string, parent: DependencyArtifactSourceModule) {
      return { kind: "module" as const, moduleId: new URL(specifier, parent.id).href };
    },
  };
}

describe("cyclic dependency artifact graph", () => {
  it("preserves shared live bindings across roots and ignores discovery order", async () => {
    const first = await materializeDependencyArtifactEntries(fixture());
    const second = await materializeDependencyArtifactEntries(fixture(true));
    const hashes = (graph: typeof first) => graph.assets.map((asset) => asset.contentHash).sort();
    assertEquals(hashes(first), hashes(second));
    const decoder = new TextDecoder();
    const urls = new Map<string, string>();
    // Assets are finalized children first, so every dependency URL is already known.
    for (const asset of first.assets) {
      let code = decoder.decode(asset.bytes);
      assertEquals(code.includes("esm.sh"), false);
      assertEquals(asset.sourceId.includes(".dependency-artifact-output"), false);
      for (const [hash, url] of urls) code = code.replaceAll(`/_vf/assets/${hash}.js`, url);
      urls.set(asset.contentHash, `data:text/javascript;base64,${btoa(code)}`);
    }
    const entry = (id: string) =>
      urls.get(first.assets.find((asset) => asset.sourceId === id)!.contentHash)!;
    const a = await import(entry("https://esm.sh/a"));
    const b = await import(entry("https://esm.sh/b"));
    a.increment();
    assertEquals(b.read(), 1);
    assertEquals(a.read(), 1);
  });

  it("keeps identities and outgoing state independent of the calling roots", async () => {
    const input = fixture();
    input.modules.set("https://esm.sh/shared", {
      id: "https://esm.sh/shared",
      code: "export const state = {};",
      contentType: "text/javascript",
    });
    input.modules.get("https://esm.sh/a")!.code += ' export { state } from "./shared";';
    input.modules.set("https://esm.sh/other", {
      id: "https://esm.sh/other",
      code: 'export * from "./a";',
      contentType: "text/javascript",
    });
    const alone = await materializeDependencyArtifactEntries({
      ...input,
      entryIds: ["https://esm.sh/a"],
    });
    const together = await materializeDependencyArtifactEntries({
      ...input,
      entryIds: ["https://esm.sh/a", "https://esm.sh/other", "https://esm.sh/shared"],
    });
    const byId = new Map(together.assets.map((asset) => [asset.sourceId, asset.contentHash]));
    for (const asset of alone.assets) assertEquals(asset.contentHash, byId.get(asset.sourceId));
    assertEquals(alone.assets.some((asset) => asset.sourceId === "https://esm.sh/shared"), true);
  });

  it("enforces the emitted asset and aggregate byte limits", async () => {
    await assertRejects(
      () => materializeDependencyArtifactEntries({ ...fixture(), maxAssetBytes: 1 }),
      Error,
      "exceeds the size limit",
    );
    await assertRejects(
      () => materializeDependencyArtifactEntries({ ...fixture(), maxTotalBytes: 1 }),
      Error,
      "exceeds the total size limit",
    );
  });

  it("does not bundle a cancelled graph", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await assertRejects(
      () => materializeDependencyArtifactEntries({ ...fixture(), signal: controller.signal }),
      Error,
      "cancelled",
    );
  });
});
