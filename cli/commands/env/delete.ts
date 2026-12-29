import { isInteractive as isStdinTerminal } from "#cli/process-lifecycle";
import { CommonArgs, createArgParser } from "#cli/shared/args";
import { type ApiClient, createApiClient, type ResolvedConfig } from "#cli/shared/config";
import { isInteractive } from "../../shared/interactive.ts";
import { cliLogger, confirmPrompt } from "#cli/utils";
import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
import { INVALID_ARGUMENT } from "veryfront/errors";
import { createSuccessEnvelope, isJsonMode, outputJson } from "../../shared/json-output.ts";
import { resolveEnvironmentTarget, resolveNamedEnvironment } from "./command.ts";

const getEnvironmentDeleteArgsSchema = defineSchema((v) =>
  v.object({
    name: v.string().min(1),
    projectReference: v.string().min(1).optional(),
    projectDir: v.string().optional(),
    yes: v.boolean().default(false),
  })
);

type EnvironmentDeleteOptions = InferSchema<ReturnType<typeof getEnvironmentDeleteArgsSchema>>;

export const parseEnvironmentDeleteArgs = createArgParser(
  lazySchema(getEnvironmentDeleteArgsSchema),
  {
    name: { keys: [], type: "string", positional: 1 },
    projectReference: CommonArgs.projectSlug,
    projectDir: CommonArgs.projectDir,
    yes: { keys: ["yes", "y"], type: "boolean" },
  },
  { rejectUnknown: true },
);

export interface EnvironmentDeleteDependencies {
  resolveConfig?: (projectDir?: string) => Promise<ResolvedConfig>;
  createDeleteClient?: (config: ResolvedConfig) => Pick<ApiClient, "get" | "delete">;
  isTerminal?: () => boolean;
  confirm?: typeof confirmPrompt;
}

export async function deleteEnvironment(
  options: EnvironmentDeleteOptions,
  dependencies: EnvironmentDeleteDependencies = {},
): Promise<void> {
  if (
    !options.yes &&
    (isJsonMode() || !isInteractive() || !(dependencies.isTerminal ?? isStdinTerminal)())
  ) {
    throw INVALID_ARGUMENT.create({ detail: "Pass --yes to confirm environment deletion." });
  }
  const { targetConfig, projectReference } = await resolveEnvironmentTarget(options, dependencies);
  const client = (dependencies.createDeleteClient ?? createApiClient)(targetConfig);
  const encodedProjectReference = encodeURIComponent(projectReference);
  const environment = await resolveNamedEnvironment(client, encodedProjectReference, options.name);
  if (!options.yes) {
    const confirmed = await (dependencies.confirm ?? confirmPrompt)(
      `Delete environment ${JSON.stringify(environment.name)} (${environment.id}) in project ${
        JSON.stringify(projectReference)
      }? Its deployments, domains and variables are removed with it.`,
      false,
    );
    if (!confirmed) {
      cliLogger.info("Delete cancelled.");
      return;
    }
  }
  await client.delete(
    `/projects/${encodedProjectReference}/environments/${encodeURIComponent(environment.id)}`,
  );
  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope("env", {
      action: "delete",
      environment: { id: environment.id, name: environment.name },
    }));
    return;
  }
  console.log(`Deleted environment ${JSON.stringify(environment.name)} (${environment.id}).`);
}
