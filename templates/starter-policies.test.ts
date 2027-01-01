import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolApprovalDecision, ToolApprovalRequest } from "#veryfront/tool/approval.ts";
import editFile from "./files/coding-agent/tools/edit-file.ts";

const INPUT = { path: "README.md", search: "before", replace: "after" };

function project() {
  const calls: string[] = [];
  let content = "before";
  return {
    calls,
    read: () => content,
    context: {
      executePlatformTool: (name: string, input: Record<string, unknown>) => {
        calls.push(name);
        if (name === "veryfront__get_file") return Promise.resolve({ content });
        content = String(input.content);
        return Promise.resolve({ path: INPUT.path });
      },
    },
  };
}

describe("starter tool policies", () => {
  it("waits for a decision on each edit before accessing the project", async () => {
    assertEquals(editFile.approval?.approvers, [
      { kind: "role", role: "owner" },
      { kind: "role", role: "admin" },
    ]);
    const fixture = project();
    const requests: ToolApprovalRequest[] = [];
    let answer!: (decision: ToolApprovalDecision) => void;
    let asked!: () => void;
    let pending = new Promise<void>((resolve) => asked = resolve);
    const context = {
      ...fixture.context,
      requestToolApproval: (request: ToolApprovalRequest) => {
        requests.push(request);
        const decision = new Promise<ToolApprovalDecision>((resolve) => answer = resolve);
        asked();
        return decision;
      },
    };
    const first = editFile.execute(INPUT, context);
    await pending;
    assertEquals(fixture.calls, []);
    assertEquals(requests[0]!.policy.approvers, [
      { kind: "role", role: "owner" },
      { kind: "role", role: "admin" },
    ]);
    assertEquals(requests[0]!.input, INPUT);
    answer({ approved: true, outcome: "approved" });
    assertEquals(await first, { path: INPUT.path, success: true });
    assertEquals(fixture.read(), "after");

    fixture.calls.length = 0;
    pending = new Promise<void>((resolve) => asked = resolve);
    const second = editFile.execute({ ...INPUT, search: "after", replace: "next" }, context);
    await pending;
    assertEquals(requests.length, 2);
    assertEquals(fixture.calls, []);
    answer({ approved: false, outcome: "denied" });
    assertEquals((await second as { status: string }).status, "not_approved");
    assertEquals(fixture.read(), "after");
    assertEquals(fixture.calls, []);
  });

  it("requires a decision channel", async () => {
    const fixture = project();
    await assertRejects(
      () => editFile.execute(INPUT, fixture.context),
      Error,
      "no approval channel",
    );
    assertEquals(fixture.calls, []);
    assertEquals(fixture.read(), "before");
  });
});
