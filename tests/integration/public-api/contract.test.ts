/**
 * Behavior that projects rely on, exercised only through public entry points.
 *
 * Adding a test is always fine. Changing or deleting a released line is a
 * breaking change: `deno task public-api:check` refuses it until it is approved.
 * See "Change the public API" in CONTRIBUTING.md.
 */

import { assertEquals, assertRejects, assertThrows } from "veryfront/testing/assert";
import { describe, it } from "veryfront/testing/bdd";
import { apiNotFound, json, notFound, redirect, serverError } from "veryfront";
import { agent, getAgent } from "veryfront/agent";
import { schedule } from "veryfront/schedule";
import { defineSchema } from "veryfront/schemas";
import { tool } from "veryfront/tool";
import { createWorkflowClient, parallel, step, workflow } from "veryfront/workflow";

const double = tool({
  id: "double",
  description: "Double a number",
  inputSchema: defineSchema((v) =>
    v.object({
      value: v.number().nonnegative(),
      unit: v.enum(["ft", "in"]).default("ft"),
    })
  )(),
  execute: ({ value, unit }) => ({ value: value * 2, unit }),
});

describe("public API contract: route results", () => {
  it("returns JSON with status 200 unless a status is given", async () => {
    const ok = json({ a: 1 });
    assertEquals([ok.status, await ok.json()], [200, { a: 1 }]);
    assertEquals(json({ a: 1 }, 201).status, 201);
  });

  it("returns 404 and 500 responses", () => {
    assertEquals(apiNotFound().status, 404);
    assertEquals(serverError().status, 500);
  });

  it("describes a missing page and a temporary redirect", () => {
    assertEquals(notFound(), { notFound: true });
    assertEquals(redirect("/a"), { redirect: { destination: "/a", permanent: false } });
  });
});

describe("public API contract: tools", () => {
  it("applies schema defaults before it runs", async () => {
    assertEquals(await double.execute({ value: 2, unit: "ft" }), { value: 4, unit: "ft" });
    assertEquals(await double.execute({ value: 2 } as never), { value: 4, unit: "ft" });
  });

  it("refuses input that does not match the schema", async () => {
    await assertRejects(
      () => Promise.resolve(double.execute({ value: -1, unit: "ft" })),
      Error,
      "input validation failed",
    );
  });
});

describe("public API contract: workflows", () => {
  it("runs steps and returns their output by step id", async () => {
    const client = createWorkflowClient();
    try {
      client.register(workflow({
        id: "public-contract",
        steps: [
          step("first", { tool: double, input: { value: 1 } }),
          parallel("both", [
            step("left", { tool: double, input: { value: 2 } }),
            step("right", { tool: double, input: { value: 3 } }),
          ]),
        ],
      }));
      const run = await client.start("public-contract", {});
      assertEquals(await run.result(), {
        first: { value: 2, unit: "ft" },
        "both/left": { value: 4, unit: "ft" },
        "both/right": { value: 6, unit: "ft" },
      });
      assertEquals((await client.getRun(run.runId))?.status, "completed");
    } finally {
      await client.destroy();
    }
  });
});

describe("public API contract: agents and schedules", () => {
  it("finds a defined agent by id", () => {
    agent({ id: "public-contract-agent", system: "Help." });
    assertEquals(getAgent("public-contract-agent")?.id, "public-contract-agent");
    assertEquals(getAgent("public-contract-missing"), undefined);
  });

  it("requires a schedule id", () => {
    assertThrows(
      () =>
        schedule({
          id: "",
          cron: "0 9 * * 1-5",
          target: { kind: "workflow", id: "public-contract" },
        } as never),
      Error,
      "Schedule id is required",
    );
  });
});
