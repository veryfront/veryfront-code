/**
 * Skill Discovery Handler
 *
 * Discovers skills from SKILL.md files in project directories.
 * This is a parallel discovery path — it does NOT implement DiscoveryHandler<T>
 * (which expects TypeScript import()). Instead, it operates on markdown files.
 */

import { exists, readDir, readTextFile } from "#veryfront/platform/compat/fs.ts";
import { join } from "#veryfront/compat/path";
import { agentLogger } from "#veryfront/utils";
import { ensureError } from "#veryfront/errors";
import { parseSkillFrontmatter, validateSkillFileMetadata } from "#veryfront/skill/parser.ts";
import { SKILL_MD_FILENAME } from "#veryfront/skill/types.ts";
import type { Skill } from "#veryfront/skill";
import { projectPathExists, readProjectSource } from "../file-discovery.ts";
import { DiscoveryUnavailableError, type FileDiscoveryContext } from "../types.ts";

const logger = agentLogger.component("skill-discovery");

interface SkillDiscoveryError {
  file: string;
  error: Error;
}

interface SkillDiscoveryResult {
  skills: Map<string, Skill>;
  errors: SkillDiscoveryError[];
}

/** Without an adapter, a lenient lookup uses the runtime's own filesystem layer. */
async function skillPathExists(path: string, context: FileDiscoveryContext): Promise<boolean> {
  if (context.fsAdapter || context.abortOnReadError) return await projectPathExists(path, context);
  return await exists(path);
}

/**
 * Discover skills from a directory.
 *
 * Scans for subdirectories containing SKILL.md files and parses them
 * into Skill objects. Uses fsAdapter when available (for VFS/cloud),
 * falling back to compat layer functions.
 */
export async function discoverSkills(
  dir: string,
  context: FileDiscoveryContext,
  verbose?: boolean,
): Promise<SkillDiscoveryResult> {
  const skills = new Map<string, Skill>();
  const errors: SkillDiscoveryError[] = [];
  const { fsAdapter } = context;

  // Check if directory exists
  const dirExists = await skillPathExists(dir, context);

  if (!dirExists) {
    if (verbose) {
      logger.info(`Skills directory does not exist: ${dir}`);
    }
    return { skills, errors };
  }

  // Iterate subdirectories
  const entries = await readProjectSource(
    context,
    () => Array.fromAsync(fsAdapter ? fsAdapter.readDir(dir) : readDir(dir)),
  );

  for (const entry of entries) {
    if (!entry.isDirectory) continue;

    const skillDir = join(dir, entry.name);
    const skillMdPath = join(skillDir, SKILL_MD_FILENAME);

    try {
      // Check if SKILL.md exists
      const mdExists = await skillPathExists(skillMdPath, context);

      if (!mdExists) {
        if (verbose) {
          logger.info(`Skipping ${entry.name}: no ${SKILL_MD_FILENAME}`);
        }
        continue;
      }

      // Read SKILL.md content
      const content = await readProjectSource(
        context,
        () => fsAdapter ? fsAdapter.readFile(skillMdPath) : readTextFile(skillMdPath),
      );

      // Parse frontmatter
      const parsed = await parseSkillFrontmatter(content);

      // Validate metadata (directory name as fallback for skill name)
      const metadata = validateSkillFileMetadata(parsed.frontmatter, entry.name);

      // The directory is the canonical identity; legacy/display-style names
      // are preserved only as display metadata.
      const skillId = entry.name;

      // Check for duplicate IDs (first wins)
      if (skills.has(skillId)) {
        logger.warn(`Duplicate skill "${skillId}" — keeping first registration`);
        continue;
      }

      const skill: Skill = {
        id: skillId,
        metadata,
        rootPath: skillDir,
        ...(fsAdapter && { fsAdapter }),
      };

      skills.set(skillId, skill);

      if (verbose) {
        logger.info(`Discovered skill: ${skillId}`);
      }
    } catch (error) {
      if (error instanceof DiscoveryUnavailableError) throw error;
      errors.push({ file: skillMdPath, error: ensureError(error) });

      if (verbose) {
        logger.error(`Error loading skill from ${entry.name}:`, error);
      }
    }
  }

  return { skills, errors };
}
