import { assertEquals } from "#veryfront/testing/assert.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import "#veryfront/schemas/_test-setup.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { missingToolEnvironmentVariable } from "./tool-environment.ts";

describe("tool environment requirements", () => {
  const example = tool({
    id: "check-env",
    description: "Read project settings",
    inputSchema: { type: "object", properties: {} },
    execute: () => Promise.resolve(null),
    env: [{ name: "OPTIONAL", required: false, secret: false }, {
      name: "EXAMPLE_REQUIRED",
      required: true,
      secret: false,
    }],
  });

  it("does not satisfy a project requirement with a host variable", async () => {
    await withEnv({ EXAMPLE_REQUIRED: "host-value" }, () => {
      assertEquals(
        missingToolEnvironmentVariable(example),
        "EXAMPLE_REQUIRED isn't set in the selected environment",
      );
      assertEquals(
        runWithProjectEnv({}, () => missingToolEnvironmentVariable(example)),
        "EXAMPLE_REQUIRED isn't set in the selected environment",
      );
      return Promise.resolve();
    });
  });

  it("requires a value in the active project and ignores optional variables", () => {
    assertEquals(
      missingToolEnvironmentVariable(example),
      "EXAMPLE_REQUIRED isn't set in the selected environment",
    );
    runWithProjectEnv({ EXAMPLE_REQUIRED: "project" }, () => {
      assertEquals(missingToolEnvironmentVariable(example), undefined);
      const incomplete: Record<string, string>[] = [{}, { EXAMPLE_REQUIRED: "" }];
      for (const vars of incomplete) {
        assertEquals(
          runWithProjectEnv(vars, () => missingToolEnvironmentVariable(example, "preview")),
          "EXAMPLE_REQUIRED isn't set in preview",
        );
      }
      assertEquals(missingToolEnvironmentVariable(example), undefined);
    });
  });
});
