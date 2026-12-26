import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { snapshotScopedStartupTools } from "./scoped-startup-tools.ts";

it("keeps missing startup preferences empty and ignores inherited scope names", () => {
  assertEquals(snapshotScopedStartupTools(undefined), undefined);
  assertEquals(snapshotScopedStartupTools({ allow: [] }), undefined);
  const scopes = Object.create({ project: ["inherited"] });
  scopes.account = ["read_account"];
  assertEquals(
    snapshotScopedStartupTools({ allow: [], optionalEagerToolsByScope: scopes }),
    { account: ["read_account"], project: [] },
  );
});
