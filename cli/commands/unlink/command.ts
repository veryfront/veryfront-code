import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
import { cwd } from "veryfront/platform";
import { CommonArgs, createArgParser } from "#cli/shared/args";
import { PROJECT_LINK_RELATIVE_PATH, readProjectLink } from "../../shared/project-link.ts";
import { type ProjectLinkFiles, unlinkProjectDirectory } from "../../shared/project-relink.ts";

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
}

/**
 * Remove this directory's project link, the veryfront.json slug written with
 * it, and the push receipt for that project. Nothing on the control plane
 * changes, so no sign-in is needed: this is how a directory whose linked
 * project is gone, or belongs to another account, starts over.
 */
export async function unlinkCommand(
  options: Partial<UnlinkOptions> = {},
  dependencies: UnlinkDependencies = {},
): Promise<UnlinkResult> {
  const { projectDir = cwd() } = options;
  const readLink = dependencies.files?.readLink ?? readProjectLink;
  const link = await readLink(projectDir);
  if (!link) return { unlinked: false, linkFile: PROJECT_LINK_RELATIVE_PATH };

  await unlinkProjectDirectory(projectDir, dependencies.files);
  return {
    unlinked: true,
    projectId: link.projectId,
    projectSlug: link.projectSlug,
    linkFile: PROJECT_LINK_RELATIVE_PATH,
  };
}
