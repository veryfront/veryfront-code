import "#veryfront/schemas/_test-setup.ts";
import { assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { VeryfrontError } from "#veryfront/errors";
import { validateBuildApprovals } from "#veryfront/discovery/approval-validation.ts";

describe("build approval discovery", () => {
  it("follows configured build discovery roots and disabled discovery", async () => {
    const projectDir = await makeTempDir();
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
