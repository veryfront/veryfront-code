import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { incidentRequest } from "../../../templates/integrations/sentry/files/lib/sentry-client.ts";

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
});
