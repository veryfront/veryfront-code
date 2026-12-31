import { assertEquals, assertNotEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createCtx } from "../internal-agent-run.test-helpers.ts";
import {
  createIsolatedFallbackRender,
  isolatedFallbackWorkerIdentity,
} from "./isolated-fallback-render.ts";

describe("isolated fallback pages", () => {
  it("separates projects sharing a directory and generations of one release stream", () => {
    const ctx = {
      ...createCtx(),
      projectId: undefined,
      resolvedEnvironment: "production" as const,
      releaseId: "one",
    };
    const first = isolatedFallbackWorkerIdentity(ctx);
    assertEquals(first.workerScope, ctx.projectSlug);
    assertNotEquals(
      isolatedFallbackWorkerIdentity({ ...ctx, projectSlug: "second" }).workerScope,
      first.workerScope,
    );
    assertNotEquals(
      isolatedFallbackWorkerIdentity({ ...ctx, releaseId: "two" }).sourceGeneration,
      first.sourceGeneration,
    );
  });

  it("returns no fallback markup for an aborted request", async () => {
    const render = createIsolatedFallbackRender(
      new Request("https://example.com", { signal: AbortSignal.abort() }),
      createCtx(),
      { dependencySnapshot: { cacheKey: "off", dependencies: {} } },
    );
    assertEquals(await render("404.tsx", {}), null);
  });
});
