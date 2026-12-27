import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  incidentRequest,
  nextPageCursor,
} from "../../../templates/integrations/sentry/files/lib/sentry-client.ts";

describe("Sentry scaffold incident transport", () => {
  it("ships incident tools in the packaged scaffold", async () => {
    const manifest = JSON.parse(
      await Deno.readTextFile(new URL("../../../templates/manifest.json", import.meta.url)),
    );
    const files = manifest.templates?.["integration:sentry"]?.files ??
      manifest["integration:sentry"]?.files;
    for (
      const id of [
        "update-issue",
        "add-comment",
        "list-comments",
        "list-activity",
        "list-events",
        "get-event",
        "list-suspect-commits",
        "list-tag-values",
        "list-releases",
        "get-release",
        "search-events",
      ]
    ) {
      assertEquals(typeof files?.[`tools/${id}.ts`], "string", `Missing scaffold ${id}`);
    }
  });
  it("encodes release versions and preserves repeated filters and false values", async () => {
    const previous = Deno.env.get("SENTRY_AUTH_TOKEN");
    Deno.env.set("SENTRY_AUTH_TOKEN", "fixture-only-token");
    try {
      await withMockFetch((url, init) => {
        const request = new URL(String(url));
        assertEquals(request.pathname, "/api/0/organizations/example/releases/app%2F1%2B2/");
        assertEquals(request.searchParams.getAll("environment"), ["staging", "test"]);
        assertEquals(request.searchParams.get("full"), "false");
        assertEquals(init?.method, "GET");
        return Promise.resolve(Response.json({ version: "app/1+2" }));
      }, async () => {
        assertEquals(
          await incidentRequest(["organizations", "example", "releases", "app/1+2"], {
            environment: ["staging", "test"],
            full: false,
            cursor: undefined,
          }),
          { version: "app/1+2" },
        );
      });
    } finally {
      if (previous === undefined) Deno.env.delete("SENTRY_AUTH_TOKEN");
      else Deno.env.set("SENTRY_AUTH_TOKEN", previous);
    }
  });

  it("sends only supplied update values and surfaces provider failures", async () => {
    const previous = Deno.env.get("SENTRY_AUTH_TOKEN");
    Deno.env.set("SENTRY_AUTH_TOKEN", "fixture-only-token");
    try {
      await withMockFetch((_url, init) => {
        assertEquals(init?.method, "PUT");
        assertEquals(JSON.parse(init?.body as string), { hasSeen: false, priority: "high" });
        return Promise.resolve(Response.json({ detail: "Invalid assignment" }, { status: 400 }));
      }, async () => {
        await assertRejects(
          () =>
            incidentRequest(["organizations", "example", "issues", "123"], {}, "PUT", {
              hasSeen: false,
              priority: "high",
              assignedTo: undefined,
            }),
          Error,
          "Invalid assignment",
        );
      });
    } finally {
      if (previous === undefined) Deno.env.delete("SENTRY_AUTH_TOKEN");
      else Deno.env.set("SENTRY_AUTH_TOKEN", previous);
    }
  });

  it("returns the next cursor only while Sentry reports more results", async () => {
    const previous = Deno.env.get("SENTRY_AUTH_TOKEN");
    Deno.env.set("SENTRY_AUTH_TOKEN", "fixture-only-token");
    const link = (results: boolean) =>
      '<https://sentry.io/api/0/x/?&cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", ' +
      `<https://sentry.io/api/0/x/?&cursor=0:2:0>; rel="next"; results="${results}"; cursor="0:2:0"`;
    let results = true;
    try {
      await withMockFetch((url) => {
        const request = new URL(String(url));
        assertEquals(request.searchParams.get("per_page"), "2");
        return Promise.resolve(Response.json([{ id: "a" }], { headers: { Link: link(results) } }));
      }, async () => {
        const path = ["organizations", "example", "issues", "123", "events"];
        assertEquals(await incidentRequest(path, { per_page: 2 }), {
          data: [{ id: "a" }],
          cursor: "0:2:0",
        });
        results = false;
        assertEquals(await incidentRequest(path, { per_page: 2 }), [{ id: "a" }]);
      });
    } finally {
      if (previous === undefined) Deno.env.delete("SENTRY_AUTH_TOKEN");
      else Deno.env.set("SENTRY_AUTH_TOKEN", previous);
    }
    assertEquals(nextPageCursor(null), undefined);
  });

  it("rejects empty and relative path segments before any request", async () => {
    let calls = 0;
    await withMockFetch(() => {
      calls++;
      return Promise.resolve(Response.json({}));
    }, async () => {
      for (const issueId of ["", ".", ".."]) {
        await assertRejects(
          () => incidentRequest(["organizations", "example", "issues", issueId], {}, "PUT", {}),
          Error,
          "single path segment",
        );
      }
    });
    assertEquals(calls, 0);
  });

  it("leaves write tools under destructive approval rules", async () => {
    for (const name of ["add-comment", "resolve-issue", "update-issue"]) {
      const source = await Deno.readTextFile(
        new URL(`../../../templates/integrations/sentry/files/tools/${name}.ts`, import.meta.url),
      );
      assertEquals(source.includes("destructiveHint"), false, name);
      assertEquals(source.includes("readOnlyHint: false"), true, name);
    }
  });

  it("adds the next cursor to object-shaped search results", async () => {
    const previous = Deno.env.get("SENTRY_AUTH_TOKEN");
    Deno.env.set("SENTRY_AUTH_TOKEN", "fixture-only-token");
    const link =
      '<https://sentry.io/api/0/x/?&cursor=0:2:0>; rel="next"; results="true"; cursor="0:2:0"';
    let body: Record<string, unknown> = { data: [{ id: "a" }], meta: { fields: {} } };
    try {
      await withMockFetch(
        () => Promise.resolve(Response.json(body, { headers: { Link: link } })),
        async () => {
          const path = ["organizations", "example", "events"];
          assertEquals(await incidentRequest(path), {
            data: [{ id: "a" }],
            meta: { fields: {} },
            cursor: "0:2:0",
          });
          body = { data: [], cursor: "own" };
          assertEquals(await incidentRequest(path), { data: [], cursor: "own" });
        },
      );
    } finally {
      if (previous === undefined) Deno.env.delete("SENTRY_AUTH_TOKEN");
      else Deno.env.set("SENTRY_AUTH_TOKEN", previous);
    }
  });

  it("sends an explicit dataset from the event search tool", async () => {
    const source = await Deno.readTextFile(
      new URL(
        "../../../templates/integrations/sentry/files/tools/search-events.ts",
        import.meta.url,
      ),
    );
    assertEquals(source.includes('dataset: input.dataset ?? "errors"'), true);
  });

  it("sends the page size as per_page from every paginated tool", async () => {
    for (
      const id of [
        "list-comments",
        "list-events",
        "list-releases",
        "list-tag-values",
        "search-events",
      ]
    ) {
      const source = await Deno.readTextFile(
        new URL(`../../../templates/integrations/sentry/files/tools/${id}.ts`, import.meta.url),
      );
      assertEquals(source.includes("per_page: input.limit"), true, id);
      assertEquals(source.includes(" limit: input.limit"), false, id);
    }
    // Sentry returns issue activity in one unpaged response.
    const activity = await Deno.readTextFile(
      new URL(
        "../../../templates/integrations/sentry/files/tools/list-activity.ts",
        import.meta.url,
      ),
    );
    assertEquals(/cursor|limit|per_page/.test(activity), false);
  });
});
