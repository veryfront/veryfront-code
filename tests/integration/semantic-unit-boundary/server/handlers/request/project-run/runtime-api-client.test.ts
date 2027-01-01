import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { HandlerContext } from "#veryfront/server/handlers/types.ts";
import { createRuntimeApiClient } from "#veryfront/server/handlers/request/project-run/runtime-api-client.ts";

const req = new Request("https://example.test/execute");

async function withInheritedProperty<T>(
  key: string,
  descriptor: PropertyDescriptor,
  callback: () => Promise<T>,
): Promise<T> {
  Object.defineProperty(Object.prototype, key, { ...descriptor, configurable: true });
  try {
    return await callback();
  } finally {
    delete (Object.prototype as Record<string, unknown>)[key];
  }
}

// These tests replace the global fetch and patch Object.prototype, as project
// code may, so they live outside the hermetic unit lane.
describe("runtime API client requests", () => {
  it("sends the runtime token and reads the JSON result", async () => {
    const seen: { url: string; authorization: string | null }[] = [];
    const result = await withMockFetch((url, init) => {
      seen.push({
        url: String(url),
        authorization: new Headers(init?.headers).get("Authorization"),
      });
      return Promise.resolve(Response.json({ ok: true }));
    }, () =>
      createRuntimeApiClient(req, { proxyToken: "test-token" } as HandlerContext)
        .get<{ ok: boolean }>("/projects/project-1/runs", { limit: "1" }));

    assertEquals(result, { ok: true });
    assertEquals(seen.length, 1);
    assertEquals(new URL(seen[0]!.url).pathname.endsWith("/projects/project-1/runs"), true);
    assertEquals(new URL(seen[0]!.url).searchParams.get("limit"), "1");
    assertEquals(seen[0]!.authorization, "Bearer test-token");
  });

  it("reports a failed request as an API client error", async () => {
    await withMockFetch(
      () => Promise.resolve(new Response("nope", { status: 500 })),
      async () => {
        await assertRejects(
          () =>
            createRuntimeApiClient(req, { proxyToken: "test-token" } as HandlerContext)
              .get("/projects/project-1/runs"),
          Error,
          "Veryfront API request failed: 500",
        );
      },
    );
  });

  for (
    const [name, authority, expected] of [
      ["sends the writer credential when it admits a child run", {
        canonicalWriterAuthority: true,
        retainedWriterToken: "writer-token",
        retainedChildWriterAuthority: true,
      }, "writer-token"],
      ["withholds the writer credential from a child run it does not admit", {
        canonicalWriterAuthority: true,
        retainedWriterToken: "writer-token",
      }, null],
      ["withholds a writer credential the client has no authority to carry", {
        retainedWriterToken: "writer-token",
        retainedChildWriterAuthority: true,
      }, null],
    ] as const
  ) {
    it(name, async () => {
      const headers: Headers[] = [];
      await withMockFetch((_url, init) => {
        headers.push(new Headers(init?.headers));
        return Promise.resolve(Response.json({ id: "child-run" }));
      }, () =>
        createRuntimeApiClient(
          req,
          { proxyToken: "test-token" } as HandlerContext,
          undefined,
          authority,
        ).post("/runs", { kind: "task" }));
      assertEquals(headers.length, 1);
      assertEquals(headers[0]!.get("X-Veryfront-Run-Event-Token"), expected);
    });
  }

  it("authenticates with a retained bearer token instead of the request token", async () => {
    const authorization: (string | null)[] = [];
    await withMockFetch(
      (_url, init) => {
        authorization.push(new Headers(init?.headers).get("Authorization"));
        return Promise.resolve(new Response(null, { status: 204 }));
      },
      () =>
        createRuntimeApiClient(req, { proxyToken: "test-token" } as HandlerContext, undefined, {
          retainedBearerToken: "event-token",
        }).delete("/projects/project-1/runs/run-1"),
    );
    assertEquals(authorization, ["Bearer event-token"]);
  });
  for (
    const [name, key, value, expected] of [
      ["ignores an inherited bearer token", "retainedBearerToken", "inherited-token", {
        authorization: "Bearer test-token",
        writer: "writer-token",
        body: '{"kind":"task"}',
      }],
      ["ignores inherited child-run writer authority", "retainedChildWriterAuthority", true, {
        authorization: "Bearer test-token",
        writer: null,
        body: '{"kind":"task"}',
      }],
      ["ignores an inherited wire body", "retainedWireBody", '{"kind":"inherited"}', {
        authorization: "Bearer test-token",
        writer: null,
        body: '{"kind":"task"}',
      }],
      ["ignores an inherited raw request", "raw", {
        bytes: new Uint8Array([1]),
        headers: { Authorization: "Bearer inherited-token" },
      }, {
        authorization: "Bearer test-token",
        writer: null,
        body: '{"kind":"task"}',
      }],
    ] as const
  ) {
    it(name, async () => {
      const seen: { authorization: string | null; writer: string | null; body: string }[] = [];
      const authority = key === "retainedBearerToken"
        ? {
          canonicalWriterAuthority: true,
          retainedWriterToken: "writer-token",
          retainedChildWriterAuthority: true,
        }
        : { canonicalWriterAuthority: true, retainedWriterToken: "writer-token" };
      await withInheritedProperty(key, { value }, () =>
        withMockFetch(async (_url, init) => {
          const headers = new Headers(init?.headers);
          seen.push({
            authorization: headers.get("Authorization"),
            writer: headers.get("X-Veryfront-Run-Event-Token"),
            body: await new Response(init?.body).text(),
          });
          return Response.json({ id: "child-run" });
        }, () =>
          createRuntimeApiClient(
            req,
            { proxyToken: "test-token" } as HandlerContext,
            undefined,
            authority,
          ).post("/runs", { kind: "task" })));
      assertEquals(seen, [expected]);
    });
  }

  it("never calls an inherited getter with the credential options", async () => {
    const receivers: unknown[] = [];
    await withInheritedProperty("retainedBearerToken", {
      get() {
        receivers.push(this);
        return undefined;
      },
    }, () =>
      withMockFetch(
        () => Promise.resolve(new Response(null, { status: 204 })),
        () =>
          createRuntimeApiClient(req, { proxyToken: "test-token" } as HandlerContext, undefined, {
            canonicalWriterAuthority: true,
            retainedWriterToken: "writer-token",
          }).delete("/projects/project-1/runs/run-1"),
      ));
    assertEquals(receivers, []);
  });
});
