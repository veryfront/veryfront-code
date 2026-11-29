import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { createVeryfrontHandler } from "#veryfront/server/runtime-handler/index.ts";
import { requestTracker } from "#veryfront/server/runtime-handler/request-tracker.ts";
const config = { fs: { veryfront: { proxyMode: true } } } as VeryfrontConfig;
describe("pre-project-load run broker routing", () => {
  afterAll(() => requestTracker.shutdown());
  for (const refusal of [false, true]) {
    it(`terminates signed execution before project discovery (broker refusal ${refusal})`, async () => {
      const previous = Deno.env.get("VERYFRONT_TRUST_FORWARDED_HEADERS");
      Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
      const adapter = createMockAdapter();
      let calls = 0, closes = 0;
      adapter.fs.readTextFile = () => {
        throw new Error("Tenant source must not load");
      };
      const handler = createVeryfrontHandler("/project-run-broker", adapter, {
        projectDir: "/project-run-broker",
        config,
        projectRuns: {
          handle(_request, context) {
            calls++;
            assertEquals(context.projectId, "project-id");
            if (refusal) throw new Error("private broker failure");
            return Promise.resolve(Response.json({ success: true }));
          },
          close() {
            closes++;
            return Promise.resolve();
          },
        },
      });
      try {
        const response = await handler(
          new Request("https://project.example.test/api/control-plane/runs/run-test/execute", {
            method: "POST",
            headers: {
              "x-project-slug": "project",
              "x-project-id": "project-id",
              "x-token": "synthetic-token",
            },
            body: "{}",
          }),
        );
        assertEquals(response.status, refusal ? 503 : 200);
        assertEquals(calls, 1);
        if (refusal) assertEquals(await response.json(), { errorCode: "BROKER_UNAVAILABLE" });
        else await response.body?.cancel();
        await handler.close();
        await handler.close();
        assertEquals(closes, 1);
      } finally {
        await handler.close();
        if (previous === undefined) Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
        else Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", previous);
      }
    });
  }
  it("refuses untrusted canonical identity before the broker is called", async () => {
    const previous = Deno.env.get("VERYFRONT_TRUST_FORWARDED_HEADERS");
    Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
    let calls = 0;
    const handler = createVeryfrontHandler("/project-run-broker", createMockAdapter(), {
      projectDir: "/project-run-broker",
      config,
      projectRuns: {
        handle() {
          calls++;
          return Promise.resolve(new Response());
        },
        close: () => Promise.resolve(),
      },
    });
    try {
      const response = await handler(
        new Request("https://project.example.test/api/control-plane/runs/run-test/execute", {
          method: "POST",
          headers: {
            "x-project-slug": "project",
            "x-project-id": "project-id",
            "x-token": "synthetic-token",
          },
          body: "{}",
        }),
      );
      assertEquals(response.status, 502);
      assertEquals(calls, 0);
      await response.body?.cancel();
    } finally {
      await handler.close();
      if (previous === undefined) Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
      else Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", previous);
    }
  });
  it("routes run-only signed metadata before project identity or configuration loading", async () => {
    const adapter = createMockAdapter();
    let metadata = 0, executes = 0;
    adapter.fs.readTextFile = () => {
      throw new Error("No tenant reads");
    };
    const handler = createVeryfrontHandler("/project-run-broker", adapter, {
      projectDir: "/project-run-broker",
      config,
      projectRuns: {
        capabilities: {
          handle: () => {
            metadata++;
            return Promise.resolve(Response.json({ project_run_execution: true }));
          },
        },
        handle: () => {
          executes++;
          return Promise.resolve(new Response());
        },
        close: () => Promise.resolve(),
      },
    });
    try {
      const response = await handler(
        new Request("https://project.test/api/control-plane/runtime/capabilities", {
          method: "POST",
          body: "{}",
        }),
      );
      assertEquals(response.status, 200);
      assertEquals(metadata, 1);
      assertEquals(executes, 0);
      await response.body?.cancel();
    } finally {
      await handler.close();
    }
  });
  it("does not accept host execution or nonproxy configuration", () => {
    for (
      const change of [{ allowHostProjectCodeExecution: true }, { config: {} as VeryfrontConfig }]
    ) {
      assertThrows(() =>
        createVeryfrontHandler("/project-run-broker", createMockAdapter(), {
          projectDir: "/project-run-broker",
          config,
          ...change,
          projectRuns: {
            handle: () => Promise.resolve(new Response()),
            close: () => Promise.resolve(),
          },
        })
      );
    }
  });
});
