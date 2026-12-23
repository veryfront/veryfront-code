import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HandlerContext } from "../../types.ts";
import { readServedSourceSnapshot, recordServedPreviewSnapshot } from "./served-source-snapshot.ts";

function context(
  options: {
    production?: boolean;
    fingerprint?: () => Promise<string | undefined>;
  } = {},
): HandlerContext {
  return {
    resolvedEnvironment: options.production ? "production" : "preview",
    adapter: {
      fs: options.fingerprint ? { getSourceSnapshotFingerprint: options.fingerprint } : {},
    },
  } as unknown as HandlerContext;
}

async function headerFor(ctx: HandlerContext): Promise<string | null> {
  return (await readServedSourceSnapshot(ctx)) ?? null;
}

describe("readServedSourceSnapshot", () => {
  it("names the source snapshot a preview page was rendered from", async () => {
    const ctx = context({ fingerprint: () => Promise.resolve("abc123") });

    assertEquals(await headerFor(ctx), "veryfront-source-snapshot-multiset-v1:abc123");
  });

  it("never names a snapshot on a production response", async () => {
    let asked = false;
    const ctx = context({
      production: true,
      fingerprint: () => {
        asked = true;
        return Promise.resolve("abc123");
      },
    });

    assertEquals(await headerFor(ctx), null);
    assertEquals(asked, false);
  });

  it("leaves the page untouched without a fingerprint or when computing one fails", async () => {
    assertEquals(await headerFor(context()), null);
    assertEquals(await headerFor(context({ fingerprint: () => Promise.resolve(undefined) })), null);
    assertEquals(
      await headerFor(context({ fingerprint: () => Promise.reject(new Error("changed")) })),
      null,
    );
    // A custom adapter's digest that is not a header-safe hex string.
    assertEquals(await headerFor(context({ fingerprint: () => Promise.resolve("a\nb") })), null);
  });
});

describe("Preview freshness response telemetry", () => {
  it("records the served snapshot and source scope without request credentials", async () => {
    const records: Record<string, unknown>[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => {
      records.push(entry as unknown as Record<string, unknown>);
    });
    try {
      const ctx = context({ fingerprint: () => Promise.resolve("abc123") });
      ctx.projectSlug = "test-project";
      const value = await readServedSourceSnapshot(ctx);
      assertEquals(value, "veryfront-source-snapshot-multiset-v1:abc123");
      const event = records.find((entry) =>
        JSON.stringify(entry).includes('"previewFreshnessEvent":"snapshot_observed"')
      );
      assertEquals(event !== undefined, true, "Preview must emit source observation evidence");
    } finally {
      unsubscribe();
    }
  });
});

describe("Preview served response evidence", () => {
  it("emits the final response event separately from an uncommitted observation", () => {
    const records: Record<string, unknown>[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => {
      if (entry.context?.previewFreshnessEvent) records.push(entry.context);
    });
    try {
      const ctx = context();
      ctx.projectSlug = "test-project";
      recordServedPreviewSnapshot(ctx, "veryfront-source-snapshot-multiset-v1:abc123");
      recordServedPreviewSnapshot(ctx, undefined);
      const prod = context({ production: true });
      prod.projectSlug = "test-project";
      recordServedPreviewSnapshot(prod, "veryfront-source-snapshot-multiset-v1:abc123");
      assertEquals(records.length, 1);
      const [served] = records;
      assertExists(served);
      assertEquals(served.previewFreshnessEvent, "response_served");
      assertEquals(served.sourceSnapshot, "veryfront-source-snapshot-multiset-v1:abc123");
    } finally {
      unsubscribe();
    }
  });
});

describe("Preview served response scope", () => {
  function sourceIdFor(identity: string | undefined, requestBranch?: string): unknown {
    const ctx = {
      resolvedEnvironment: "preview",
      projectSlug: "test-project",
      requestContext: requestBranch ? { branch: requestBranch } : undefined,
      adapter: { fs: identity === undefined ? {} : { getSourceSnapshotIdentity: () => identity } },
    } as unknown as HandlerContext;
    let sourceId: unknown;
    const unsubscribe = __subscribeLogRecordEmitter((entry) => {
      if (entry.context?.previewFreshnessEvent) sourceId = entry.context.sourceId;
    });
    try {
      recordServedPreviewSnapshot(ctx, "veryfront-source-snapshot-multiset-v1:abc123");
    } finally {
      unsubscribe();
    }
    return sourceId;
  }

  it("scopes a response to the adapter's configured branch when the request names none", () => {
    const configured = sourceIdFor("branch:test-project:staging");
    assertEquals(configured, sourceIdFor("branch:test-project:staging", "staging"));
    assertEquals(configured !== sourceIdFor(undefined), true);
  });

  it("keeps the request branch when the adapter cannot name its context", () => {
    assertEquals(sourceIdFor(undefined, "feature"), sourceIdFor("branch:test-project:feature"));
  });
});
