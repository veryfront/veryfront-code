import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
import { type EnvironmentConfig, getEnvironmentConfig } from "veryfront/config";
import { cwd } from "veryfront/internal/platform";
import { INVALID_ARGUMENT } from "veryfront/errors";
import { CommonArgs, createArgParser } from "#cli/shared/args";
import { createApiClient, resolveConfigForProjectRelink } from "#cli/shared/config";
import { PROJECT_LINK_RELATIVE_PATH } from "../../shared/project-link.ts";
import {
  isLocalLinkReference,
  type ProjectTargetRef,
  shouldPersistProjectLink,
} from "../../shared/project-resolution.ts";
import { linkProjectDirectory, type ProjectLinkFiles } from "../../shared/project-relink.ts";
import { lookupSignedInAccount } from "../../shared/signed-in-account.ts";

export const getLinkArgsSchema = defineSchema((v) =>
  v.object({
    projectSlug: v.string().optional(),
    projectDir: v.string().optional(),
  })
);

export const LinkArgsSchema = lazySchema(getLinkArgsSchema);

export type LinkOptions = InferSchema<ReturnType<typeof getLinkArgsSchema>>;

export const parseLinkArgs = createArgParser(LinkArgsSchema, {
  projectSlug: { ...CommonArgs.projectSlug, positional: 0 },
  projectDir: CommonArgs.projectDir,
}, { rejectUnknown: true });

/** What `linkCommand` reads and writes; production uses the real config, API and files. */
export interface LinkDependencies {
  /** Resolves credentials and the current project reference. */
  resolveConfig?: typeof resolveConfigForProjectRelink;
  /** The link files in the project directory. */
  files?: ProjectLinkFiles;
}

export interface LinkResult {
  projectId: string;
  projectSlug: string;
  linkFile: string;
}

/**
 * Link a directory to an existing project the signed-in account can see.
 *
 * The link is only one of the places a project reference can come from, and
 * the lowest-precedence one. When this directory already names its project
 * elsewhere (`veryfront.json`, `veryfront.config.ts`, the environment), a new
 * link would change nothing the next command reads, so the command refuses
 * and names that source instead of reporting a link that has no effect. The
 * exception is a `veryfront.json` slug that `up` or `push` wrote with the
 * link: it moves to the new project together with the link.
 */
export async function linkCommand(
  options: Partial<LinkOptions> = {},
  env: EnvironmentConfig = getEnvironmentConfig(),
  transport: typeof fetch = fetch,
  dependencies: LinkDependencies = {},
): Promise<LinkResult> {
  const { resolveConfig = resolveConfigForProjectRelink, files } = dependencies;
  const { projectDir = cwd() } = options;
  const reference = options.projectSlug?.trim();
  if (!reference) {
    throw INVALID_ARGUMENT.create({
      detail: "Pass the slug of the project to link, for example veryfront link my-app.",
      context: { command: "link" },
    });
  }

  // A link recorded for another control plane is read rather than refused:
  // replacing it is what that refusal tells the user to do.
  const { config, projectReferenceSource } = await resolveConfig(
    projectDir,
    env,
    { transport },
  );
  if (
    !shouldPersistProjectLink(projectReferenceSource) &&
    !isLocalLinkReference(projectReferenceSource)
  ) {
    throw INVALID_ARGUMENT.create({
      detail: `This directory's project comes from ${projectReferenceSource.name}, which ` +
        `takes precedence over ${PROJECT_LINK_RELATIVE_PATH}, so a link would not change which ` +
        `project commands use. Change or remove the project reference in ${projectReferenceSource.name} instead.`,
      context: { command: "link", source: projectReferenceSource.kind },
    });
  }

  const account = await lookupSignedInAccount(config, transport);
  const project: ProjectTargetRef = await linkProjectDirectory({
    projectDir,
    apiUrl: config.apiUrl,
    client: createApiClient(config, transport),
    reference,
    ...(account ? { accountId: account.id } : {}),
    ...(files ? { files } : {}),
  });
  return { projectId: project.id, projectSlug: project.slug, linkFile: PROJECT_LINK_RELATIVE_PATH };
}
