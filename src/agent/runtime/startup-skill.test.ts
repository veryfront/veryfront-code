import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas";
import { tool, type ToolDefinition } from "#veryfront/tool";
import {
  isFrameworkSkillBootstrapExecution,
  markFrameworkSkillLoader,
} from "#veryfront/skill/loader-provenance.ts";
import { AgentLoopSkillState } from "./agent-loop-skill-state.ts";
import {
  hasTrustedPlatformPolicyToolResultPart,
  markTrustedPlatformPolicyToolDefinition,
} from "./skill-policy-enforcement.ts";
import { isToolResultPart } from "./tool-result-continuation.ts";
import { executeStartupSkill } from "./startup-skill.ts";

function fixture(failure?: "observer" | "start" | "execute" | "validation" | "result") {
  const events: string[] = [];
  const error = new Error("startup fixture failure");
  const result = { skillId: "startup", instructions: "# Startup" };
  const definition = markTrustedPlatformPolicyToolDefinition<ToolDefinition>({
    name: "load_skill",
    description: "Load the startup skill",
    parameters: { type: "object", properties: {} },
  });
  const loader = markFrameworkSkillLoader(
    tool({
      description: definition.description,
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => Promise.resolve(result),
    }),
    "flat",
  );
  const input: Parameters<typeof executeStartupSkill>[0] = {
    agentId: "startup-fixture",
    skillId: "startup",
    authorized: [definition],
    messages: [{ id: "input", role: "user", parts: [] }],
    toolCalls: [],
    skillState: AgentLoopSkillState.hydrate([], undefined),
    persistMessage: (message) => {
      events.push(`persist:${message.role}`);
      assertStrictEquals(input.messages.at(-1), message);
      return Promise.resolve();
    },
    resolveLoader: (name) => {
      assertEquals(name, "load_skill");
      return loader;
    },
    onToolCall: (call) => {
      events.push("observer");
      assertStrictEquals(input.toolCalls[0], call);
      assertEquals(call.status, "executing");
      if (failure === "observer") throw error;
    },
    recoveryStart: () => {
      events.push("start");
      return failure === "start" ? Promise.reject(error) : Promise.resolve();
    },
    recoveryResult: () => {
      events.push("result");
      assertEquals(
        input.skillState.activeSkillId,
        input.toolCalls[0]?.status === "completed" ? "startup" : undefined,
      );
      return failure === "result" ? Promise.reject(error) : Promise.resolve();
    },
    execute: (name, id, args, admitted) => {
      events.push("execute");
      assertEquals(name, definition.name);
      assertEquals(args, { skillId: "startup" });
      assertEquals(admitted.start, 1);
      assertEquals(admitted.calls, [{ toolCallId: id, toolName: name, input: args }]);
      assertEquals(isFrameworkSkillBootstrapExecution(loader.execute), true);
      if (failure === "execute") return Promise.reject(error);
      return Promise.resolve(failure === "validation" ? { skillId: "other" } : result);
    },
  };
  return { input, events, error, result, loader };
}

describe("startup skill execution", () => {
  it("persists the admitted call before execution and the trusted result before recovery", async () => {
    const f = fixture();
    await executeStartupSkill(f.input);
    assertEquals(f.events, [
      "persist:assistant",
      "observer",
      "start",
      "execute",
      "persist:tool",
      "result",
    ]);
    const call = f.input.toolCalls[0]!;
    assertEquals(call.status, "completed");
    assertStrictEquals(call.result, f.result);
    const part = f.input.messages.at(-1)!.parts[0]!;
    assertEquals(isToolResultPart(part) && hasTrustedPlatformPolicyToolResultPart(part), true);
    assertEquals(isFrameworkSkillBootstrapExecution(f.loader.execute), false);
  });

  it("settles observer, recovery-start and execution failures before rethrowing", async () => {
    for (const failure of ["observer", "start", "execute"] as const) {
      const f = fixture(failure);
      assertStrictEquals(await assertRejects(() => executeStartupSkill(f.input)), f.error);
      assertEquals(f.input.toolCalls[0]!.status, "error");
      assertEquals(f.input.toolCalls[0]!.error, "Startup skill preparation failed");
      assertEquals(f.events.slice(-2), ["persist:tool", "result"]);
      const part = f.input.messages.at(-1)!.parts[0]!;
      assertEquals(isToolResultPart(part) && part.result, {
        error: "Startup skill preparation failed",
      });
      assertEquals(isToolResultPart(part) && hasTrustedPlatformPolicyToolResultPart(part), false);
      assertEquals(isFrameworkSkillBootstrapExecution(f.loader.execute), false);
    }
  });

  it("records invalid loader results as failures and preserves completed calls on recovery failure", async () => {
    const invalid = fixture("validation");
    await assertRejects(() => executeStartupSkill(invalid.input), Error, "authorized skill loader");
    assertEquals(invalid.input.toolCalls[0]!.status, "error");
    assertEquals(invalid.events.slice(-2), ["persist:tool", "result"]);
    const completed = fixture("result");
    assertStrictEquals(
      await assertRejects(() => executeStartupSkill(completed.input)),
      completed.error,
    );
    assertEquals(completed.input.toolCalls[0]!.status, "completed");
    assertEquals(completed.input.messages.length, 3);
  });

  it("requires both a trusted definition and a factory loader before persisting", async () => {
    for (const kind of ["definition", "loader"] as const) {
      const f = fixture();
      if (kind === "definition") f.input.authorized = [{ ...f.input.authorized[0]! }];
      else f.input.resolveLoader = () => ({});
      await assertRejects(
        () => executeStartupSkill(f.input),
        Error,
        "authorized framework skill loader",
      );
      assertEquals(f.events, []);
      assertEquals(f.input.messages.length, 1);
      assertEquals(f.input.toolCalls, []);
    }
  });
});
