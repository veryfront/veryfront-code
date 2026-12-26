import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertInstanceOf, assertRejects } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { VeryfrontError } from "veryfront/errors";
import { writeTextFile } from "#veryfront/compat/fs.ts";
import { buildCommand } from "./command.ts";
import { withTestContext } from "../../../tests/_helpers/context.ts";

describe("cli build", () => {
  it("rejects missing approvers before building pages", async () => {
    await withTestContext("build-invalid-approval", async ({ projectDir }) => {
      await Deno.mkdir(`${projectDir}/tools`, { recursive: true });
      await writeTextFile(
        `${projectDir}/tools/payment.ts`,
        `import { tool } from "veryfront/tool";
        export default tool({ id: "transfer", approval: {}, execute: () => ({}) });`,
      );
      await assertRejects(
        () => buildCommand({ projectDir, dryRun: true }),
        VeryfrontError,
        'Tool "transfer" approval names no approvers. There is no default approver: name who may approve, for example approvers: [role("admin")]',
      );
    });
  });

  it("rejects a Markdown agent rule without approvers before building pages", async () => {
    await withTestContext("build-invalid-markdown-approval", async ({ projectDir }) => {
      await Deno.mkdir(`${projectDir}/agents`, { recursive: true });
      await writeTextFile(
        `${projectDir}/agents/pay.md`,
        "---\nname: Pay\ndescription: d\ntool-approval:\n  - tools: [transfer]\n---\nPay things.",
      );
      await assertRejects(
        () => buildCommand({ projectDir, dryRun: true }),
        VeryfrontError,
        'agents/pay.md: Agent "pay" toolApproval[0] names no approvers',
      );
    });
  });

  it("exits with error on invalid config when main", async () => {
    await withTestContext("build-invalid-config", async (context) => {
      await writeTextFile(
        `${context.projectDir}/veryfront.config.js`,
        `export default { security: { cors: { origin: 123 } } };`,
      );

      const error = await assertRejects(() =>
        buildCommand({ projectDir: context.projectDir, dryRun: true } as any)
      );

      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "config-validation-failed");
      assertEquals(
        error.message.includes("Invalid veryfront.config at security.cors"),
        true,
      );
    });
  });
});
