import "#veryfront/schemas/_test-setup.ts";
import { assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import { validateBuildApprovals, validateSourceApprovals } from "./approval-validation.ts";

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

  it("follows configured build discovery roots and disabled discovery", async () => {
    const projectDir = await Deno.makeTempDir();
    try {
      await Deno.mkdir(`${projectDir}/custom`);
      await Deno.writeTextFile(
        `${projectDir}/custom/pay.ts`,
        'import { tool } from "veryfront/tool"; export default tool({ approval: {} });',
      );
      const paths = ["custom"];
      await validateBuildApprovals(projectDir, {
        ai: { tools: { discovery: { enabled: false, paths } } },
      });
      await assertRejects(
        () => validateBuildApprovals(projectDir, { ai: { tools: { discovery: { paths } } } }),
        VeryfrontError,
        'Tool "pay" approval names no approvers',
      );
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });
});
