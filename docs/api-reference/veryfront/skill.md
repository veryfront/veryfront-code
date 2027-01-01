---
title: "veryfront/skill"
description: "Agent skills. Public API for the agent skills system. Skills are project-level capabilities defined as SKILL.md files following the agentskills.io specification. `getSkill` and `getAllSkills` read the local registry. To manage the skills of a hosted project, use the skills operations of the Veryfront API."
order: 39
status: stable
---

## Import

```ts
import { getAllSkills, getSkill, registerSkill } from "veryfront/skill";
```

## Examples

```ts
import { getSkill, registerSkill } from "veryfront/skill";

registerSkill("review", {
  id: "review",
  metadata: { name: "review", description: "Review code" },
  rootPath: "/app/skills/review",
});
const skill = getSkill("review");
```

## Exports

### Functions

| Name            | Description | Source                                                                                |
| --------------- | ----------- | ------------------------------------------------------------------------------------- |
| `getAllSkills`  |             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/skill/registry.ts) |
| `getSkill`      |             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/skill/registry.ts) |
| `registerSkill` |             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/skill/registry.ts) |

### Types

| Name            | Description                                    | Source                                                                                |
| --------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------- |
| `Skill`         | Registered skill instance                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/skill/types.ts)    |
| `SkillContent`  | Full skill content returned by load_skill tool | [source](https://github.com/veryfront/veryfront-code/blob/main/src/skill/types.ts)    |
| `SkillMetadata` | Parsed frontmatter metadata from SKILL.md      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/skill/types.ts)    |
| `SkillSelector` |                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/skill/selector.ts) |
