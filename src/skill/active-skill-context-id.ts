import { privateTextSlice } from "#veryfront/security/private-text.ts";

const ACTIVE_SKILL_CONTEXT_ID_PREFIX = "active_skill_context:";

/**
 * @internal True for the id of a reduced copy that compaction made to keep the active skill.
 * Such a copy is plain history and must never count as trusted history.
 * Compares characters directly, so patched string methods cannot change the answer.
 */
export function isActiveSkillContextId(id: string): boolean {
  for (let index = 0; index < ACTIVE_SKILL_CONTEXT_ID_PREFIX.length; index++) {
    if (id[index] !== ACTIVE_SKILL_CONTEXT_ID_PREFIX[index]) return false;
  }
  return true;
}

/** @internal The id of the stored message that a reduced copy came from. */
export function getActiveSkillSourceId(id: string): string {
  let sourceId = id;
  while (isActiveSkillContextId(sourceId)) {
    sourceId = privateTextSlice(sourceId, ACTIVE_SKILL_CONTEXT_ID_PREFIX.length);
  }
  return sourceId;
}

/** @internal The id for a reduced copy. The prefix is never added twice. */
export function createActiveSkillContextId(id: string): string {
  return `${ACTIVE_SKILL_CONTEXT_ID_PREFIX}${getActiveSkillSourceId(id)}`;
}
