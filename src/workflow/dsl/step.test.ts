import "#veryfront/schemas/_test-setup.ts";
/**
 * Step DSL Tests
 */

import { VeryfrontError } from "#veryfront/errors";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { agentStep, step, toolStep } from "./step.ts";
import type { StepNodeConfig } from "../types.ts";

function getConfig(node: { config: unknown }): StepNodeConfig {
  return node.config as StepNodeConfig;
}

describe("step()", () => {
  it("should create an agent step", () => {
    const node = step("research", {
      agent: "researcher",
      input: "Research AI safety",
    });

    assertEquals(node.id, "research");
    assertEquals(node.config.type, "step");

    const config = getConfig(node);
    assertEquals(config.agent, "researcher");
    assertEquals(config.input, "Research AI safety");
  });

  it("should create a tool step", () => {
    const node = step("fetch-data", {
      tool: "dataFetcher",
      input: { url: "https://api.example.com" },
    });

    assertEquals(node.id, "fetch-data");
    assertEquals(node.config.type, "step");

    const config = getConfig(node);
    assertEquals(config.tool, "dataFetcher");
    assertEquals(config.input, { url: "https://api.example.com" });
  });

  it("should default checkpoint to true for agent steps", () => {
    assertEquals(step("agent-step", { agent: "test-agent" }).config.checkpoint, true);
  });

  it("should default checkpoint to false for tool steps", () => {
    assertEquals(step("tool-step", { tool: "test-tool" }).config.checkpoint, false);
  });

  it("should allow explicit checkpoint setting", () => {
    assertEquals(step("explicit", { agent: "test", checkpoint: false }).config.checkpoint, false);
  });

  it("keeps the outputSchema of an agent step, and adds none of its own", () => {
    const outputSchema = { type: "object" } as const;
    assertEquals(
      getConfig(step("a", { agent: "writer", outputSchema })).outputSchema,
      outputSchema,
    );
    assertEquals(getConfig(agentStep("a", "writer", { outputSchema })).outputSchema, outputSchema);
    assertEquals("outputSchema" in step("a", { agent: "writer" }).config, false);
  });

  it("refuses an outputSchema on a tool step", () => {
    const options = { outputSchema: { type: "object" } } as const;
    for (
      const define of [
        () => step("post", { tool: "post", ...options }),
        // @ts-expect-error -- the type refuses it too
        () => toolStep("post", "post", options),
      ]
    ) {
      assertThrows(
        define,
        VeryfrontError,
        "Step \"post\" runs a tool, and only an agent step can have an 'outputSchema'",
      );
    }
  });

  it("should include retry config", () => {
    const node = step("with-retry", {
      agent: "test",
      retry: { maxAttempts: 5, initialDelay: 1000 },
    });

    assertEquals(node.config.retry?.maxAttempts, 5);
    assertEquals(node.config.retry?.initialDelay, 1000);
  });

  it("should include timeout", () => {
    assertEquals(step("with-timeout", { agent: "test", timeout: "5m" }).config.timeout, "5m");
  });

  it("should support dynamic input function", () => {
    const node = step("dynamic", {
      agent: "test",
      input: (ctx) => ctx["previous"],
    });

    assertEquals(typeof getConfig(node).input, "function");
  });

  it("should reject a step with neither agent nor tool", () => {
    assertThrows(
      () => step("bad", {}),
      VeryfrontError,
      "must specify either 'agent' or 'tool'",
      "a step with neither agent nor tool must fail at build time, not at run time",
    );
  });

  it("should reject a step specifying both agent and tool", () => {
    assertThrows(
      () => step("bad", { agent: "a", tool: "t" }),
      VeryfrontError,
      "cannot specify both 'agent' and 'tool'",
      "an ambiguous agent+tool step must be rejected rather than resolved by executor precedence",
    );
  });
});

describe("agentStep()", () => {
  it("should be a convenience wrapper for agent steps", () => {
    const node = agentStep("research", "researcher", {
      input: "Research topic",
      timeout: "10m",
    });

    assertEquals(node.id, "research");

    const config = getConfig(node);
    assertEquals(config.agent, "researcher");
    assertEquals(config.input, "Research topic");
    assertEquals(config.timeout, "10m");
  });

  it("should work with just agent ID", () => {
    const node = agentStep("simple", "my-agent");

    assertEquals(node.id, "simple");
    assertEquals(getConfig(node).agent, "my-agent");
  });
});

describe("toolStep()", () => {
  it("should be a convenience wrapper for tool steps", () => {
    const node = toolStep("fetch", "dataFetcher", {
      input: { url: "https://example.com" },
    });

    assertEquals(node.id, "fetch");

    const config = getConfig(node);
    assertEquals(config.tool, "dataFetcher");
    assertEquals(config.input, { url: "https://example.com" });
  });
});
