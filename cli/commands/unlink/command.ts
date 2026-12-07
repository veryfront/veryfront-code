import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
import { cwd } from "veryfront/platform";
import { CommonArgs, createArgParser } from "#cli/shared/args";
import {
  InvalidProjectLinkError,
  PROJECT_LINK_RELATIVE_PATH,
  readProjectLink,
} from "../../shared/project-link.ts";
import {
  type ProjectLinkFiles,
  unlinkProjectDirectory,
  unlinkUnreadableProjectLink,
} from "../../shared/project-relink.ts";

export const getUnlinkArgsSchema = defineSchema((v) =>
  v.object({
    projectDir: v.string().optional(),
  })
);

export const UnlinkArgsSchema = lazySchema(getUnlinkArgsSchema);

export type UnlinkOptions = InferSchema<ReturnType<typeof getUnlinkArgsSchema>>;

export const parseUnlinkArgs = createArgParser(UnlinkArgsSchema, {
  projectDir: CommonArgs.projectDir,
}, { rejectUnknown: true });

/** What `unlinkCommand` reads and writes; production uses the real link files. */
export interface UnlinkDependencies {
  files?: ProjectLinkFiles;
}

export interface UnlinkResult {
  /** False when the directory had no link to remove. */
  unlinked: boolean;
  /** The project the removed link named. */
  projectId?: string;
  projectSlug?: string;
  linkFile: string;
  /**
   * The project veryfront.json still names after the unlink. The push receipt
   * is kept while it does, and commands keep using that project.
   */
  keptProjectSlug?: string;
}

/**
 * Remove this directory's project link and the veryfront.json slug written
 * with it. The push receipt goes too, unless veryfront.json still names a
 * project (one the link did not write, or any project when the link cannot be
 * read): the receipt then stays with that reference, so commands that resolve
 * it keep their check against overwriting source this directory never pushed.
 * Nothing on the control plane changes, so no sign-in is needed: this is how a
 * directory whose linked project is gone, or belongs to another account,
 * starts over.
 */
export async function unlinkCommand(
  options: Partial<UnlinkOptions> = {},
  dependencies: UnlinkDependencies = {},
): Promise<UnlinkResult> {
  const { projectDir = cwd() } = options;
  const readLink = dependencies.files?.readLink ?? readProjectLink;
  let link;
  try {
    link = await readLink(projectDir);
  } catch (error) {
    if (!(error instanceof InvalidProjectLinkError)) throw error;
    const outcome = await unlinkUnreadableProjectLink(projectDir, dependencies.files);
    return {
      unlinked: true,
      linkFile: PROJECT_LINK_RELATIVE_PATH,
      ...keptReference(outcome.keptProjectSlug),
    };
  }
  if (!link) return { unlinked: false, linkFile: PROJECT_LINK_RELATIVE_PATH };

  const outcome = await unlinkProjectDirectory(projectDir, dependencies.files);
  return {
    unlinked: true,
    projectId: link.projectId,
    projectSlug: link.projectSlug,
    linkFile: PROJECT_LINK_RELATIVE_PATH,
    ...keptReference(outcome.keptProjectSlug),
  };
}

function keptReference(slug: string | null): { keptProjectSlug?: string } {
  return slug === null ? {} : { keptProjectSlug: slug };
}
