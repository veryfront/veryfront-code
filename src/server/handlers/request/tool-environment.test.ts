import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import "#veryfront/schemas/_test-setup.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { missingToolEnvironmentVariable } from "./tool-environment.ts";

describe("tool environment requirements", () => {
  const requiring = (name: string) =>
    tool({
      id: "check-env",
      description: "Read project settings",
      inputSchema: { type: "object", properties: {} },
      execute: () => Promise.resolve(null),
      env: [{ name: "OPTIONAL", required: false, secret: false }, {
        name,
        required: true,
        secret: false,
      }],
    });

  it("does not satisfy a project requirement with a host variable", () => {
    // The test runners set DENO_TESTING=1 on the host.
    const hostOnly = requiring("DENO_TESTING");
    assertEquals(
      missingToolEnvironmentVariable(hostOnly),
      "DENO_TESTING isn't set in the selected environment",
    );
    assertEquals(
      runWithProjectEnv({}, () => missingToolEnvironmentVariable(hostOnly)),
      "DENO_TESTING isn't set in the selected environment",
    );
  });

  it("requires a value in the active project and ignores optional variables", () => {
    const example = requiring("EXAMPLE_REQUIRED");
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
