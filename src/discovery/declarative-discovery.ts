/**
 * Declarative Discovery
 *
 * Finds what a project declares in markdown. Nothing here imports a project
 * module, so it works without the host-execution capability that executable
 * discovery needs.
 *
 * @module discovery/declarative-discovery
 */

import { detectPlatform } from "#veryfront/platform/core-platform.ts";
import { runWithRegistryTransaction } from "#veryfront/registry/project-scoped-registry-manager.ts";
import { registerSkill, skillRegistry } from "#veryfront/skill/registry.ts";
import { agentLogger } from "#veryfront/utils";
import type { SkillDiscoveryTarget } from "./agent-scoped-capabilities.ts";
import { resolveDiscoveryDir } from "./discovery-utils.ts";
import {
  discoverRuntimeAgentMarkdownSkills,
  type SeenMarkdownAgents,
} from "./handlers/runtime-agent-markdown-handler.ts";
import { discoverSkills } from "./handlers/skill-handler.ts";
import type { DiscoveryConfig, FileDiscoveryContext } from "./types.ts";

const logger = agentLogger.component("discovery");

/** Where to look for a project's skills. */
export type ProjectSkillDiscoveryConfig = Pick<
  DiscoveryConfig,
  "baseDir" | "skillDirs" | "agentDirs" | "fsAdapter" | "verbose"
>;

/**
 * Replace the current scope's skills with those in the project's skill
 * directories. Clearing first drops skills that were deleted or renamed.
 */
export async function replaceProjectSkills(
  config: ProjectSkillDiscoveryConfig,
  result: SkillDiscoveryTarget,
  context: FileDiscoveryContext,
): Promise<void> {
  skillRegistry.clear();

  for (const dir of config.skillDirs ?? ["skills"]) {
    const { skills, errors } = await discoverSkills(
      resolveDiscoveryDir(config.baseDir, dir),
      context,
      config.verbose,
    );
    for (const [id, skill] of skills) {
      if (result.skills.has(id)) {
        logger.warn(`Duplicate skill "${id}" across discovery roots; keeping first registration`);
        continue;
      }
      registerSkill(id, skill);
      result.skills.set(id, skill);
    }
    result.errors.push(...errors);
  }
}

/**
 * Find and register a project's skills without running its code: the skill
 * directories, and the skills colocated with markdown agents.
 *
 * Only the skill registry changes, as one atomic generation for the current
 * project scope. Agents are neither registered nor returned. Agents defined in
 * code are not read, so they take no part in the duplicate id check: the skills
 * of a markdown agent that shares its id with one of them are registered.
 * Agents of different directories whose skills would take the same ids are
 * reported, and the first one keeps them.
 *
 * A file that cannot be parsed is reported in `errors` and does not hide the
 * others. A file or directory that cannot be read ends the discovery with a
 * `DiscoveryUnavailableError`, and the previous generation stays. Inside a
 * caller's own registry transaction, the caller must let that error end it.
 */
export async function discoverProjectSkills(
  config: ProjectSkillDiscoveryConfig,
): Promise<SkillDiscoveryTarget> {
  return await runWithRegistryTransaction(async () => {
    const context: FileDiscoveryContext = {
      platform: detectPlatform(),
      fsAdapter: config.fsAdapter,
      baseDir: config.baseDir,
      abortOnReadError: true,
    };
    const result: SkillDiscoveryTarget = { skills: new Map(), errors: [] };

    await replaceProjectSkills(config, result, context);

    const seen: SeenMarkdownAgents = { agentIds: new Set(), namespaceOwners: new Map() };
    for (const dir of config.agentDirs ?? ["agents"]) {
      await discoverRuntimeAgentMarkdownSkills(
        resolveDiscoveryDir(config.baseDir, dir),
        result,
        context,
        seen,
      );
    }
    return result;
  });
}
