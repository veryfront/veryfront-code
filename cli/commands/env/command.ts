import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
import { CommonArgs, createArgParser } from "#cli/shared/args";
import {
  type ApiClient,
  createApiClient,
  resolveConfigWithAuth,
  type ResolvedConfig,
  resolveLinkedProjectConfigWithAuth,
} from "#cli/shared/config";
import { projectApiReference } from "#cli/shared/project-resolution";
import {
  createHttpDeployControlPlane,
  type DeployControlPlane,
  type EnvironmentAccessToken,
  readEnvironments,
  type WireEnvironment,
} from "../../shared/deployment/control-plane.ts";

const getEnvironmentTokenArgsSchema = defineSchema((v) =>
  v.object({
    environment: v.string().min(1),
    projectReference: v.string().min(1).optional(),
    projectDir: v.string().optional(),
  })
);

const EnvironmentTokenArgsSchema = lazySchema(getEnvironmentTokenArgsSchema);

export type EnvironmentTokenOptions = InferSchema<
  ReturnType<typeof getEnvironmentTokenArgsSchema>
>;

export const parseEnvironmentTokenArgs = createArgParser(EnvironmentTokenArgsSchema, {
  environment: CommonArgs.env,
  projectReference: CommonArgs.projectSlug,
  projectDir: CommonArgs.projectDir,
}, { rejectUnknown: true });

const getEnvironmentListArgsSchema = defineSchema((v) =>
  v.object({
    name: v.string().min(1).optional(),
    projectReference: v.string().min(1).optional(),
    projectDir: v.string().optional(),
  })
);

export type EnvironmentListOptions = InferSchema<ReturnType<typeof getEnvironmentListArgsSchema>>;

export const parseEnvironmentListArgs = createArgParser(lazySchema(getEnvironmentListArgsSchema), {
  name: { keys: ["name"], type: "string" },
  projectReference: CommonArgs.projectSlug,
  projectDir: CommonArgs.projectDir,
}, { rejectUnknown: true });

type EnvironmentTokenControlPlane = Pick<
  DeployControlPlane,
  "getProject" | "createEnvironmentAccessToken"
>;

export interface EnvironmentTokenDependencies {
  resolveConfig?: (projectDir?: string) => Promise<ResolvedConfig>;
  createControlPlane?: (config: ResolvedConfig) => EnvironmentTokenControlPlane;
}

export interface EnvironmentListDependencies {
  resolveConfig?: (projectDir?: string) => Promise<ResolvedConfig>;
  createListClient?: (config: ResolvedConfig) => Pick<ApiClient, "get">;
}

async function resolveEnvironmentTarget(
  options: EnvironmentListOptions,
  dependencies: Pick<EnvironmentTokenDependencies, "resolveConfig">,
) {
  // --project names the target itself. Without it the project must be linked
  // or configured: a slug guessed from the folder or package name stops here.
  const resolveConfig = dependencies.resolveConfig ??
    (options.projectReference
      ? resolveConfigWithAuth
      : (projectDir?: string) => resolveLinkedProjectConfigWithAuth(projectDir));
  const config = await resolveConfig(options.projectDir);
  const projectReference = options.projectReference ?? projectApiReference(config);
  const targetConfig = options.projectReference
    ? { ...config, projectId: undefined, projectSlug: projectReference }
    : config;
  return { targetConfig, projectReference };
}

export async function listEnvironments(
  options: EnvironmentListOptions,
  dependencies: EnvironmentListDependencies = {},
): Promise<WireEnvironment[]> {
  const { targetConfig, projectReference } = await resolveEnvironmentTarget(options, dependencies);
  const client = (dependencies.createListClient ?? createApiClient)(targetConfig);
  const environments: WireEnvironment[] = [];
  for await (const environment of readEnvironments(client, projectReference, options.name)) {
    // Older APIs can ignore the name filter.
    if (options.name !== undefined) {
      if (environment.name === options.name) return [environment];
      continue;
    }
    environments.push(environment);
  }
  return environments;
}

export async function mintEnvironmentAccessToken(
  options: EnvironmentTokenOptions,
  dependencies: EnvironmentTokenDependencies = {},
): Promise<EnvironmentAccessToken> {
  const createControlPlane = dependencies.createControlPlane ?? createHttpDeployControlPlane;
  const { targetConfig, projectReference } = await resolveEnvironmentTarget(options, dependencies);
  const controlPlane = createControlPlane(targetConfig);
  const project = await controlPlane.getProject(projectReference);

  return controlPlane.createEnvironmentAccessToken({
    projectId: project.id,
    environmentName: options.environment,
  });
}
