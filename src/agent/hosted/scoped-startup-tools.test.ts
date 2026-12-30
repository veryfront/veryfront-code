import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { snapshotBroadToolLoading, snapshotScopedStartupTools } from "./scoped-startup-tools.ts";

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

it("uses only an explicit own discovery preference", () => {
  assertEquals(snapshotBroadToolLoading(undefined), undefined);
  const policy = Object.create({ broadToolLoading: "proxy" });
  policy.allow = [];
  assertEquals(snapshotBroadToolLoading(policy), undefined);
  assertEquals(snapshotBroadToolLoading({ allow: [], broadToolLoading: "deferred" }), "deferred");
});
