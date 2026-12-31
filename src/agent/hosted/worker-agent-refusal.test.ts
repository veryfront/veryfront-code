import { assertEquals, assertStrictEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { Agent } from "../types.ts";
import {
  checkAgentCanStart,
  isWorkerAgentRefusal,
  markWorkerAgentRefusal,
  setAgentStartCheck,
} from "./worker-agent-refusal.ts";

const agent = () => ({ id: "agent" }) as unknown as Agent;

describe("agent/hosted/worker-agent-refusal", () => {
  it("marks only the errors it is given", () => {
    const refusal = new Error("cannot provide settings");
    assertStrictEquals(markWorkerAgentRefusal(refusal), refusal);
    assertEquals(isWorkerAgentRefusal(refusal), true);
    assertEquals(isWorkerAgentRefusal(new Error("cannot provide settings")), false);
    assertEquals(isWorkerAgentRefusal(null), false);
    assertEquals(isWorkerAgentRefusal("cannot provide settings"), false);
  });

  it("lets an agent without a start check start", () => {
    checkAgentCanStart(agent());
  });

  it("throws the refusal of the agent it was set for only", () => {
    const refused = agent(), other = agent();
    const refusal = markWorkerAgentRefusal(new Error("cannot provide settings"));
    setAgentStartCheck(refused, () => {
      throw refusal;
    });
    const thrown = assertThrows(
      () => checkAgentCanStart(refused),
      Error,
      "cannot provide settings",
    );
    assertStrictEquals(thrown, refusal);
    assertEquals(isWorkerAgentRefusal(thrown), true);
    checkAgentCanStart(other);
  });

  it("replaces an earlier start check", () => {
    const refused = agent();
    setAgentStartCheck(refused, () => {
      throw new Error("first");
    });
    setAgentStartCheck(refused, () => {});
    checkAgentCanStart(refused);
  });
});
