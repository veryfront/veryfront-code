import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

describe("hosted profile upload", () => {
  it("lets the server receive the profile request while Node validates the catalog", () => {
    const result = spawnSync("node", [
      "--import",
      fileURLToPath(new URL("../../node/resolver.mjs", import.meta.url)),
      fileURLToPath(new URL("./hosted-profile-upload.fixture.ts", import.meta.url)),
    ], { encoding: "utf8", timeout: 30_000 });
    assertEquals(result.status, 0, result.stderr);
    assertEquals(result.stdout.trim(), "received during validation");
  });
});
