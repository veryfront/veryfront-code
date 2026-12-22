import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";

it("checks only affected files in the Husky pre-push hook", async () => {
  const { code, stdout, stderr } = await new Deno.Command("bash", {
    cwd: new URL("../../../", import.meta.url),
    args: ["tests/integration/ci/pre-push.fixture.sh"],
  }).output();
  const decoder = new TextDecoder();
  assertEquals(code, 0, decoder.decode(stdout) + decoder.decode(stderr));
});
