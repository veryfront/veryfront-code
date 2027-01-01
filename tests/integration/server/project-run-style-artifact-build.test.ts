import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/html/styles-builder/__tests__/css-processor-setup.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { HandlerContext } from "#veryfront/server/handlers/types.ts";
import { executeStyleArtifactBuildRun } from "#veryfront/server/handlers/request/project-run/style-artifact-build.ts";

function runBuild(files: { path: string; content: string }[], controller = new AbortController()) {
  const events: string[] = [];
  const updates: Record<string, unknown>[] = [];
  const ctx = {
    projectDir: "/project",
    projectSlug: "demo-project",
    projectId: "project-1",
    proxyToken: "test-token",
    adapter: { fs: { getUnderlyingAdapter: () => ({ getAllSourceFiles: () => files }) } },
  } as unknown as HandlerContext;

  const response = withMockFetch((_url, init) => {
    const body = JSON.parse(String(init?.body));
    updates.push(body);
    events.push(body.status);
    return Promise.resolve(Response.json({
      status: body.status,
      artifact_hash: body.artifact_hash,
      asset_path: body.asset_path,
      failure_reason: body.failure_reason,
      updated_at: "2026-07-08T00:00:00.000Z",
    }));
  }, () =>
    executeStyleArtifactBuildRun({
      request: {
        runId: "style-run",
        projectId: "project-1",
        target: "task:style-artifact-build",
        kind: "task",
        config: { branch: "main" },
      },
      ctx,
      req: new Request("https://example.test/execute"),
      signal: controller.signal,
      onExecutionOwned: () => events.push("owned"),
    }));
  return { response, events, updates };
}

describe("style artifact build", () => {
  it("takes ownership before publishing the artifact returned to the caller", async () => {
    const { response, events, updates } = runBuild([
      { path: "pages/index.tsx", content: 'export default () => <main className="p-4" />;' },
      { path: "globals.css", content: "@tailwind utilities;" },
    ]);
    const result = await response;
    assertEquals(result.success, true);
    assertEquals(events, ["owned", "ready"]);
    const update = updates[0]!;
    assertEquals(update.branch, "main");
    assertEquals(update.build_run_id, "style-run");
    assert(typeof update.artifact_hash === "string");
    assertEquals(update.asset_path, `/_vf/css/${update.artifact_hash}.css`);
    const artifact = result.result as Record<string, unknown>;
    assertEquals(artifact.artifactHash, update.artifact_hash);
    assertEquals(artifact.assetPath, update.asset_path);
  });

  it("reports an empty source set as failed before taking ownership", async () => {
    const { response, events, updates } = runBuild([]);
    const result = await response;
    assertEquals(result.success, false);
    assertStringIncludes(result.error!, "No project source files");
    assertEquals(events, ["failed"]);
    assertEquals(updates[0]!.failure_reason, result.error);
    assertEquals(updates[0]!.branch, "main");
  });

  it("propagates cancellation without taking ownership or publishing", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);
    const { response, events } = runBuild([], controller);
    assertStrictEquals(await assertRejects(() => response), reason);
    assertEquals(events, []);
  });
});
