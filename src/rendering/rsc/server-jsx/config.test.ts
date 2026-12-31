import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { serverClientBoundaryCacheScope, serverClientBoundaryScope } from "./config.ts";

it("does not reuse references compiled before source filenames were retained", () => {
  const scope = serverClientBoundaryCacheScope("runtime", true);
  assertEquals(scope === "runtime:rsc-boundaries", false);
  assertEquals(serverClientBoundaryCacheScope(scope, true), scope);
  assertEquals(serverClientBoundaryCacheScope(scope, false), "runtime");
  const boundary = JSON.parse(serverClientBoundaryScope(undefined, "project"));
  assertEquals(boundary, ["source-filenames-v1", "project", "main"]);
});
