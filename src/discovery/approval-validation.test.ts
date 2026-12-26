import "#veryfront/schemas/_test-setup.ts";
import { assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import { validateSourceApprovals } from "./approval-validation.ts";

function check(content: string) {
  return validateSourceApprovals([{ path: "tools/pay-invoice.ts", content }]);
}

describe("source approval validation", () => {
  it("reports the discovered tool id and fix without importing the module", async () => {
    await assertRejects(
      () =>
        check(`
      import { tool as define } from "veryfront/tool";
      throw new Error("never execute project source");
      const approval = { summary: "Pay" } as const;
      export default define({ approval, execute() {} });
    `),
      VeryfrontError,
      'Tool "payInvoice" approval names no approvers. There is no default approver: name who may approve, for example approvers: [role("admin")]',
    );
  });

  it("checks named and namespace imports, empty lists and each agent rule", async () => {
    await assertRejects(
      () =>
        check(`
      import * as vf from "veryfront/tool";
      export default vf.dynamicTool({ id: "pay", "approval": { approvers: [] } });
    `),
      VeryfrontError,
      'Tool "pay" approval names no approvers',
    );
    await assertRejects(
      () =>
        check(`
      import { agent } from "veryfront/agent";
      const rules = [{ tools: ["a"], approvers: people }, { destructive: true }];
      export default agent({ id: "payments", toolApproval: rules });
    `),
      VeryfrontError,
      'Agent "payments" toolApproval[1] names no approvers',
    );
  });

  it("rejects an explicitly undefined list but respects a local binding", async () => {
    await assertRejects(
      () =>
        check(`import { tool } from "veryfront/tool";
        export default tool({ approval: { approvers: undefined } });`),
      VeryfrontError,
      'Tool "payInvoice" approval names no approvers',
    );
    await check(`import { tool } from "veryfront/tool";
      export function make(undefined) { return tool({ approval: { approvers: undefined } }); }`);
  });

  it("leaves computed policies to runtime and respects local bindings", async () => {
    await check(`
      import { tool, role } from "veryfront/tool";
      import { agent } from "veryfront/agent";
      import { tool as other } from "another-sdk";
      export const a = tool({ approval: { approvers: [role("admin")] } });
      export const b = tool({ approval: async () => ({ approvers: people }) });
      export const c = tool({ approval: { ...policy, summary: "Pay" } });
      export const d = agent({ toolApproval: [{ tools: ["x"], approvers }] });
      export const e = tool({ approval: { [key]: people } });
      export const f = other({ approval: {} });
      export function local(tool) { return tool({ approval: {} }); }
      // tool({ approval: {} })
    `);
  });

  it("leaves duplicate bindings to the compiler and checks the next source", async () => {
    await assertRejects(
      () =>
        validateSourceApprovals([
          {
            path: "broken.ts",
            content: 'import { tool } from "veryfront/tool"; function tool() {} // approval',
          },
          {
            path: "examples/demo.ts",
            content:
              'import { tool } from "veryfront/tool"; export const x = () => tool({ id: `pay`, approval: {} });',
          },
        ]),
      VeryfrontError,
      'examples/demo.ts: Tool "pay" approval names no approvers',
    );
  });

  it("checks directory agents by id and accepts a named Markdown approver", async () => {
    const path = "agents/send-money/AGENT.md";
    const content = "---\nname: Pay\ndescription: d\ntoolApproval:\n  - tools: [transfer]\n";
    await validateSourceApprovals([{
      path,
      content: content + "    approvers: [{kind: role, role: admin}]\n---\nPay things.",
    }]);
    await assertRejects(
      () =>
        validateSourceApprovals([{
          path,
          content: content + "    approvers: []\n---\nPay things.",
        }]),
      VeryfrontError,
      'agents/send-money/AGENT.md: Agent "send-money" toolApproval[0] names no approvers',
    );
  });
});
