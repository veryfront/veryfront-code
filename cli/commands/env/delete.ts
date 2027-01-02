import { isInteractive as isStdinTerminal } from "#cli/process-lifecycle";
import { CommonArgs, createArgParser } from "#cli/shared/args";
import { type ApiClient, createApiClient, type ResolvedConfig } from "#cli/shared/config";
import { isInteractive } from "../../shared/interactive.ts";
import { cliLogger, confirmPrompt } from "#cli/utils";
import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
import { API_CLIENT_ERROR, INVALID_ARGUMENT, RESOURCE_NOT_FOUND } from "veryfront/internal/errors";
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
      }? Its deployments, domains and variables are removed with it. A dedicated server running only this environment may also be permanently deleted.`,
      false,
    );
    if (!confirmed) {
      cliLogger.info("Delete cancelled.");
      return;
    }
  }
  const result = await client.delete<
    { deleted_servers?: { id: string | null; short_id: string | null }[] }
  >(
    `/projects/${encodedProjectReference}/environments/${encodeURIComponent(environment.id)}`,
  );
  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope("env", {
      action: "delete",
      environment: { id: environment.id, name: environment.name },
      ...(result?.deleted_servers === undefined ? {} : { deleted_servers: result.deleted_servers }),
    }));
    return;
  }
  console.log(`Deleted environment ${JSON.stringify(environment.name)} (${environment.id}).`);
  for (const server of result?.deleted_servers ?? []) {
    const label = server.id ? `server ${server.short_id ?? server.id}` : "a server";
    console.log(`Also deleted ${label}.`);
  }
}

const getEnvironmentVariableDeleteArgsSchema = defineSchema((v) =>
  v.object({
    environment: v.string().min(1),
    key: v.string().min(1).refine(
      (key) => key !== "." && key !== "..",
      "Variable key must not be a URL dot segment",
    ),
    projectReference: v.string().min(1).optional(),
    projectDir: v.string().optional(),
    yes: v.boolean().default(false),
  })
);

export const parseEnvironmentVariableDeleteArgs = createArgParser(
  lazySchema(getEnvironmentVariableDeleteArgsSchema),
  {
    environment: CommonArgs.env,
    key: { keys: [], type: "string", positional: 2 },
    projectReference: CommonArgs.projectSlug,
    projectDir: CommonArgs.projectDir,
    yes: { keys: ["yes", "y"], type: "boolean" },
  },
  { rejectUnknown: true },
);

export async function deleteEnvironmentVariable(
  options: InferSchema<ReturnType<typeof getEnvironmentVariableDeleteArgsSchema>>,
  dependencies: EnvironmentDeleteDependencies = {},
): Promise<void> {
  if (!options.yes) {
    if (isJsonMode() || !isInteractive() || !(dependencies.isTerminal ?? isStdinTerminal)()) {
      throw INVALID_ARGUMENT.create({ detail: "Pass --yes to confirm variable deletion." });
    }
    const confirmed = await (dependencies.confirm ?? confirmPrompt)(
      `Delete variable ${JSON.stringify(options.key)} from environment ${
        JSON.stringify(options.environment)
      }?`,
      false,
    );
    if (!confirmed) {
      cliLogger.info("Delete cancelled.");
      return;
    }
  }
  const { targetConfig, projectReference } = await resolveEnvironmentTarget(options, dependencies);
  const client = (dependencies.createDeleteClient ?? createApiClient)(targetConfig);
  const encodedProjectReference = encodeURIComponent(projectReference);
  const environment = await resolveNamedEnvironment(
    client,
    encodedProjectReference,
    options.environment,
  );
  let result: { ok: boolean };
  try {
    result = await client.delete<{ ok: boolean }>(
      `/projects/${encodedProjectReference}/environments/${
        encodeURIComponent(environment.id)
      }/variables/${encodeURIComponent(options.key)}`,
    );
  } catch (error) {
    if (error instanceof Error && (error as Error & { status?: number }).status === 404) {
      throw RESOURCE_NOT_FOUND.create({
        detail: `Variable ${JSON.stringify(options.key)} is not set in environment ${
          JSON.stringify(options.environment)
        }.`,
      });
    }
    throw error;
  }
  if (result?.ok !== true) {
    throw API_CLIENT_ERROR.create({ detail: "The API did not confirm variable deletion." });
  }
  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope("env", {
      action: "delete",
      key: options.key,
      environment: options.environment,
      ok: true,
    }));
    return;
  }
  console.log(
    `Deleted variable ${JSON.stringify(options.key)} from environment ${
      JSON.stringify(options.environment)
    }.`,
  );
}
