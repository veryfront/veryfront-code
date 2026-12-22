import { assertEquals } from "#veryfront/testing/assert.ts";
import {
  createActiveSkillContextId,
  getActiveSkillSourceId,
  isActiveSkillContextId,
} from "#veryfront/skill/active-skill-context-id.ts";

Deno.test("active skill context ids strip and add the prefix once", () => {
  assertEquals(getActiveSkillSourceId("active_skill_context:active_skill_context:a"), "a");
  assertEquals(createActiveSkillContextId("active_skill_context:a"), "active_skill_context:a");
  assertEquals(isActiveSkillContextId("active_skill_context:a"), true);
  assertEquals(isActiveSkillContextId("a"), false);
});

Deno.test("active skill context ids ignore a patched String.prototype.slice", () => {
  const original = String.prototype.slice;
  String.prototype.slice = () => {
    throw new Error("patched slice");
  };
  try {
    assertEquals(getActiveSkillSourceId("active_skill_context:a"), "a");
  } finally {
    String.prototype.slice = original;
  }
});
