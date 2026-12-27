import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parse } from "#std/yaml/parse";

const root = new URL("../../../", import.meta.url);
const configPath = ".github/codeql/config.yml";

describe("CodeQL extraction scope", () => {
  for (
    const [file, job] of [["codeql.yml", "analyze"], [
      "ci-public-pool.yml",
      "codeql",
    ]]
  ) {
    it(`uses the shared scope and full query suite in ${file}`, async () => {
      const workflow = parse(
        await Deno.readTextFile(new URL(`.github/workflows/${file}`, root)),
      ) as {
        jobs: Record<
          string,
          { steps: { uses?: string; with?: Record<string, unknown> }[] }
        >;
      };
      const init = workflow.jobs[job].steps.find((step) =>
        step.uses?.startsWith("github/codeql-action/init@")
      );
      assertExists(init);
      assertEquals(init.with?.["config-file"], `./${configPath}`);
      assertEquals(init.with?.queries, "security-and-quality");
      assertEquals(init.with?.languages, "javascript-typescript");
    });
  }

  it("excludes only test files and generated metadata copies, keeping generators and inputs present", async () => {
    const config = parse(await Deno.readTextFile(new URL(configPath, root)));
    assertEquals(config, {
      name: "Veryfront source analysis",
      "paths-ignore": [
        "**/*.test.*",
        "tests/**",
        "src/integrations/_data.ts",
        "templates/manifest.json",
        "templates/manifest.generated.ts",
      ],
    });
    const deno = JSON.parse(
      await Deno.readTextFile(new URL("deno.json", root)),
    );
    assertEquals(
      deno.tasks["generate:manifests:check"].includes(
        "scripts/build/generate-integrations-module.ts --check",
      ),
      true,
    );
    // Existence does not prove extraction: connector.json is not scanned.
    // The generator freshness check protects the excluded connector data.
    for (
      const path of [
        "scripts/build/generate-integrations-module.ts",
        "scripts/build/generate-templates-manifest.ts",
        "templates/integrations",
        "templates/files",
      ]
    ) {
      await Deno.stat(new URL(path, root));
    }
  });
});
