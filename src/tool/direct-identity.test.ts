import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  hasDirectToolIdentity,
  inheritDirectToolIdentity,
  markDirectToolIdentity,
} from "./direct-identity.ts";

it("direct call identity is private and crosses only explicit definition copies", () => {
  const original = markDirectToolIdentity({ id: "research_case" });
  assertEquals(hasDirectToolIdentity(original), true);
  assertEquals(hasDirectToolIdentity({ ...original }), false);
  assertEquals(hasDirectToolIdentity({ directIdentity: true }), false);
  assertEquals(
    hasDirectToolIdentity(inheritDirectToolIdentity(original, { name: original.id })),
    true,
  );
  assertEquals(hasDirectToolIdentity(inheritDirectToolIdentity({}, { name: original.id })), false);
});
