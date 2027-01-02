/**
 * Agent skills.
 *
 * Public API for the agent skills system.
 * Skills are project-level capabilities defined as SKILL.md files
 * following the agentskills.io specification. `getSkill` and `getAllSkills`
 * read the local registry. To manage the skills of a hosted project, use the
 * skills operations of the Veryfront API.
 *
 * @module
 *
 * @example
 * ```ts
 * import { getSkill, registerSkill } from "veryfront/skill";
 *
 * registerSkill("review", {
 *   id: "review",
 *   metadata: { name: "review", description: "Review code" },
 *   rootPath: "/app/skills/review",
 * });
 * const skill = getSkill("review");
 * ```
 */
export { getAllSkills, getSkill, registerSkill } from "./index.ts";
export type { Skill, SkillContent, SkillMetadata, SkillSelector } from "./index.ts";
