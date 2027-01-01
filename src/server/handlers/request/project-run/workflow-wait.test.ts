import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  childRunDependencies,
  describeWorkflowWait,
  hasDueWait,
  isStaleDecision,
  type PendingWorkflowWaits,
} from "./workflow-wait.ts";

describe("workflow wait boundaries", () => {
  it("uses a delay for the earliest deadline without publishing its event name", async () => {
    const parked: PendingWorkflowWaits = {
      approvals: [{ id: "a", nodeId: "review", expiresAt: new Date(200) }],
      eventWaits: [
        { nodeId: "timer", waitKind: "delay", eventName: "internal", expiresAt: new Date(100) },
        { nodeId: "signal", waitKind: "event", eventName: "ready" },
      ],
      childRunWaits: [],
    };
    const report = await describeWorkflowWait(parked);
    assertEquals(report.events, ["ready"]);
    assertEquals(report.resume_at, new Date(100).toISOString());
    assertEquals(hasDueWait(parked, 100), false);
    assertEquals(hasDueWait(parked, 101), true);
  });

  it("accepts a parallel event after approval but rejects a later wait for the same event", async () => {
    const event = { id: "first", nodeId: "signal", waitKind: "event", eventName: "ready" };
    const parked = { approvals: [], eventWaits: [event], childRunWaits: [] };
    const { wait_id } = await describeWorkflowWait({
      ...parked,
      approvals: [{ id: "a", nodeId: "review" }],
    });
    assertExists(wait_id);
    const resume = { type: "event" as const, name: "ready", wait_id };
    assertEquals(await isStaleDecision(resume, parked), false);
    const later = { ...parked, eventWaits: [{ ...event, id: "second" }] };
    assertEquals(await isStaleDecision(resume, later), true);
  });

  it("distinguishes successive waits on the same child run", async () => {
    const child = { nodeId: "join", runIds: ["child"], waitInstanceId: "first" };
    const parked = { approvals: [], eventWaits: [], childRunWaits: [child] };
    assertEquals(childRunDependencies(parked), [
      { kind: "run", run_id: "child", correlation: { kind: "workflow_node", id: "join" } },
    ]);
    const { wait_id } = await describeWorkflowWait(parked);
    assertExists(wait_id);
    const later = { ...parked, childRunWaits: [{ ...child, waitInstanceId: "second" }] };
    assertEquals(await isStaleDecision({ type: "child_run", wait_id }, later), true);
  });
});
