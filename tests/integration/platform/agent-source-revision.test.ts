import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertNotEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { createAdapter } from "#veryfront/platform/adapters/fs/veryfront/adapter.test-helpers.ts";
import { resetSourceContentStore } from "#veryfront/platform/adapters/fs/veryfront/source-content-store.ts";

const checks = [
  "agent-source-config-start",
  "agent-source-config",
  "agent-source-config-identity",
  "agent-source-runtime-start",
  "agent-source-runtime-config-identity",
  "agent-source-credential-handoff",
  "agent-source-discovery-identity",
];

function reader(token: string) {
  const adapter = createAdapter({
    veryfront: {
      apiBaseUrl: "https://api.example.com",
      projectSlug: "test-project",
      apiToken: token,
      cache: { enabled: true },
    },
  });
  const { client } = adapter as unknown as {
    client: {
      initialize: () => Promise<void>;
      getFile: (path: string) => Promise<{ path: string; content: string }>;
      getProjectId: () => string;
      getCachedProject: () => { provider: string; layout: string };
    };
  };
  client.getFile = (path) => Promise.resolve({ path, content: "patched" });
  client.initialize = () => Promise.resolve();
  client.getProjectId = () => "project-123";
  client.getCachedProject = () => ({ provider: "veryfront", layout: "default" });
  adapter.setContentContext({ sourceType: "branch", projectSlug: "test-project", branch: "main" });
  return adapter;
}

function notModified(etag: string, invalidTag?: "missing" | "strong") {
  if (invalidTag === "missing") return new Response(null, { status: 304 });
  return new Response(null, {
    status: 304,
    headers: { etag: invalidTag === "strong" ? etag.slice(2) : etag },
  });
}

function branch(count: number) {
  const state = {
    listings: 0,
    validations: 0,
    changed: false,
    inconsistent: false,
    denied: false,
    invalidTag: undefined as "missing" | "strong" | undefined,
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const params = new URL(request.url).searchParams;
    const start = Number(params.get("cursor"));
    const end = Math.min(count, start + Number(params.get("limit")));
    const version = state.changed || (state.inconsistent && start > 0) ? "b" : "a";
    const etag = 'W/"vf-source-v1-' + version.repeat(64) + '"';
    if (state.denied) return new Response(null, { status: 403 });
    if (request.headers.get("if-none-match") === etag) {
      state.validations++;
      return notModified(etag, state.invalidTag);
    }
    if (start === 0) state.listings++;
    const data = [];
    for (let index = start; index < end; index++) {
      data.push({
        id: String(index),
        version_id: String(index),
        path: state.changed && index === count - 1 ? "new.ts" : `agent-${index}.ts`,
        type: "file",
        size: 0,
        updated_at: "2026-10-02T00:00:00.000Z",
        checksum: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        ...(params.has("fields") ? {} : { content: "" }),
      });
    }
    return await Promise.resolve(Response.json({
      data,
      page_info: { self: null, first: null, next: end < count ? String(end) : null, prev: null },
    }, { headers: { etag } }));
  };
  return { state, fetch };
}

describe("agent source revision checks", () => {
  beforeEach(() => resetSourceContentStore());
  afterEach(() => resetSourceContentStore());

  it("lists 1,830 unchanged files once per credential while checking all seven boundaries", async () => {
    const { state, fetch } = branch(1830);
    await withMockFetch(fetch, async () => {
      for (
        const [token, reasons] of [
          ["config", checks.slice(0, 5)],
          ["runtime", checks.slice(5)],
        ] as const
      ) {
        const adapter = reader(token);
        try {
          await adapter.initialize();
          const generation = adapter.getSourceSnapshotVersion();
          for (const reason of reasons) {
            await adapter.ensureSourceSnapshotFresh(reason, { maxAgeMs: 0 });
            assertEquals(adapter.getSourceSnapshotVersion(), generation);
          }
        } finally {
          adapter.dispose();
        }
      }
    });
    assertEquals(state.listings, 2);
    assertEquals(state.validations, 7);
  });

  for (const reason of checks) {
    it(`detects a rename at ${reason} after an unchanged check`, async () => {
      const { state, fetch } = branch(2);
      const adapter = reader("config");
      try {
        await withMockFetch(fetch, async () => {
          await adapter.initialize();
          const before = await adapter.getSourceSnapshotFingerprint();
          await adapter.ensureSourceSnapshotFresh(reason, { maxAgeMs: 0 });
          state.changed = true;
          await adapter.ensureSourceSnapshotFresh(reason, { maxAgeMs: 0 });
          assertNotEquals(await adapter.getSourceSnapshotFingerprint(), before);
          assertEquals(state.validations, 1);
          assertEquals(state.listings, 2);
        });
      } finally {
        adapter.dispose();
      }
    });
  }

  for (const invalidTag of ["missing", "strong"] as const) {
    it(`lists unconditionally once after a 304 with a ${invalidTag} tag`, async () => {
      const { state, fetch } = branch(2);
      const adapter = reader("config");
      try {
        await withMockFetch(fetch, async () => {
          await adapter.initialize();
          state.invalidTag = invalidTag;
          await adapter.ensureSourceSnapshotFresh(checks[0], { maxAgeMs: 0 });
          assertEquals(state.validations, 1);
          assertEquals(state.listings, 2);
        });
      } finally {
        adapter.dispose();
      }
    });
  }

  it("drops the validator after a reserved-data patch without a version bump", async () => {
    const { state, fetch } = branch(2);
    const adapter = reader("runtime");
    try {
      await withMockFetch(fetch, async () => {
        await adapter.initialize();
        const version = adapter.getSourceSnapshotVersion();
        const before = await adapter.getSourceSnapshotFingerprint();
        await adapter.refreshReservedDataPaths(["knowledge/churn/note.md"]);
        assertEquals(adapter.getSourceSnapshotVersion(), version);
        assertNotEquals(await adapter.getSourceSnapshotFingerprint(), before);
        await adapter.ensureSourceSnapshotFresh(checks[0], { maxAgeMs: 0 });
        assertEquals(state.validations, 0);
        assertEquals(state.listings, 2);
        assertEquals(await adapter.getSourceSnapshotFingerprint(), before);
      });
    } finally {
      adapter.dispose();
    }
  });

  it("does not validate a listing assembled across revisions", async () => {
    const { state, fetch } = branch(101);
    state.inconsistent = true;
    const adapter = reader("runtime");
    try {
      await withMockFetch(fetch, async () => {
        await adapter.initialize();
        state.inconsistent = false;
        await adapter.ensureSourceSnapshotFresh(checks[0], { maxAgeMs: 0 });
        assertEquals(state.listings, 2);
        assertEquals(state.validations, 0);
        state.denied = true;
        await assertRejects(() => adapter.ensureSourceSnapshotFresh(checks[1], { maxAgeMs: 0 }));
      });
    } finally {
      adapter.dispose();
    }
  });
});
