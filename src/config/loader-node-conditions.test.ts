import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  __getNodeConfigBundleConditionsForTests,
  __getNodeConfigPackageConditionsForTests,
} from "./loader-node-conditions.ts";

describe("Node config package conditions", () => {
  it("activates module-sync on Node releases that support synchronous ESM", () => {
    assertEquals(
      __getNodeConfigPackageConditionsForTests([], undefined, "import", true),
      ["node", "import", "module-sync", "node-addons"],
    );
    assertEquals(
      __getNodeConfigBundleConditionsForTests([], undefined, true),
      ["node", "module-sync", "node-addons"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests([], undefined, "import", false),
      ["node", "import", "node-addons"],
    );
  });

  it("adds user-supplied Node export conditions to config bundlers", () => {
    assertEquals(
      __getNodeConfigPackageConditionsForTests(
        ["--conditions=development", "-C", "testing", "--conditions", "development"],
        '--conditions="feature flag" -C=ignored -Cignored',
      ),
      ["node", "import", "node-addons", "feature flag", "development", "testing"],
    );
    assertEquals(
      __getNodeConfigBundleConditionsForTests(
        ["--conditions=import", "--conditions=development"],
        undefined,
      ),
      ["node", "node-addons", "import", "development"],
    );
  });

  it("matches Node option backslash parsing for export conditions", () => {
    assertEquals(
      __getNodeConfigPackageConditionsForTests(
        [],
        String.raw`--conditions=a\b --conditions='c\d' --conditions="e\f"`,
      ),
      ["node", "import", "node-addons", String.raw`a\b`, String.raw`c\d`, "ef"],
    );
  });

  it("matches Node's option precedence for the node-addons condition", () => {
    assertEquals(
      __getNodeConfigPackageConditionsForTests(["--no-addons"], undefined),
      ["node", "import"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests(["--no-addons=true"], undefined),
      ["node", "import"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests(["--no-addons=false"], undefined),
      ["node", "import"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests(["--addons=false"], undefined),
      ["node", "import", "node-addons"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests(["--addons=true"], undefined),
      ["node", "import", "node-addons"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests([], "--trace-warnings --no-addons"),
      ["node", "import"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests([], '"--no-addons"'),
      ["node", "import"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests([], "--conditions=--no-addons"),
      ["node", "import", "node-addons", "--no-addons"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests(["--addons"], "--no-addons"),
      ["node", "import", "node-addons"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests(["--no-addons"], "--addons"),
      ["node", "import"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests(["--no-addons", "--addons"], undefined),
      ["node", "import", "node-addons"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests([], "--no-addons=false --addons=false"),
      ["node", "import", "node-addons"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests([], "--addons=false --no-addons=false"),
      ["node", "import"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests(
        ["--addons=false"],
        "--no-addons=false",
      ),
      ["node", "import", "node-addons"],
    );
    assertEquals(
      __getNodeConfigPackageConditionsForTests(
        ["--conditions=development"],
        undefined,
        "require",
      ),
      ["node", "require", "node-addons", "development"],
    );
  });
});
