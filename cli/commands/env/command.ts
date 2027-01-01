import { type ApiConfig, createApiConfig, readVeryfrontApiProblem } from "veryfront/api";
import { createProjectsApi } from "veryfront/api/projects";
import { INVALID_ARGUMENT } from "veryfront/errors";
import { getStdinReader, isInteractive, type StdinReader } from "veryfront/internal/platform";

import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
import { CommonArgs, createArgParser } from "#cli/shared/args";
import {
  addApiTokenSourceHint,
  type ApiClient,
  createApiClient,
  formatApiError,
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
    search: v.string().min(1).optional(),
    private: v.boolean().optional(),
    public: v.boolean().optional(),
    sort: v.enum(["name", "updated"]).optional(),
    order: v.enum(["asc", "desc"]).optional(),
    projectReference: v.string().min(1).optional(),
    projectDir: v.string().optional(),
  }).refine(
    (value) => !(value.private && value.public),
    "Use either --private or --public, not both",
  )
);

export type EnvironmentListOptions = InferSchema<ReturnType<typeof getEnvironmentListArgsSchema>>;

export const parseEnvironmentListArgs = createArgParser(lazySchema(getEnvironmentListArgsSchema), {
  name: { keys: ["name"], type: "string" },
  search: { keys: ["search"], type: "string" },
  private: { keys: ["private"], type: "boolean" },
  public: { keys: ["public"], type: "boolean" },
  sort: { keys: ["sort"], type: "string" },
  order: { keys: ["order"], type: "string" },
  projectReference: CommonArgs.projectSlug,
  projectDir: CommonArgs.projectDir,
}, { rejectUnknown: true });

const getEnvironmentVariablesArgsSchema = defineSchema((v) =>
  v.object({
    environment: v.string().min(1),
    projectReference: v.string().min(1).optional(),
    projectDir: v.string().optional(),
    keys: v.string()
      .refine((keys) => keys.split(",").length <= 100, "Provide at most 100 keys")
      .refine((keys) => keys.split(",").some((key) => key.trim()), "Provide at least one key")
      .optional(),
    sort: v.enum(["key", "updated"]).optional(),
    search: v.string().min(1).optional(),
  }).refine(
    (args) => args.sort === undefined || args.keys === undefined,
    "Choose either --sort or --keys",
  ).refine(
    (args) => args.search === undefined || args.keys === undefined,
    "Choose either --search or --keys",
  )
);

export type EnvironmentVariablesOptions = InferSchema<
  ReturnType<typeof getEnvironmentVariablesArgsSchema>
>;

export const parseEnvironmentVariablesArgs = createArgParser(
  lazySchema(getEnvironmentVariablesArgsSchema),
  {
    environment: CommonArgs.env,
    projectReference: CommonArgs.projectSlug,
    projectDir: CommonArgs.projectDir,
    keys: { keys: ["keys"], type: "string" },
    search: { keys: ["search"], type: "string" },
    sort: { keys: ["sort"], type: "string" },
  },
  { rejectUnknown: true },
);

const ENVIRONMENT_VARIABLE_KEY = /^[A-Za-z_]\w*$/;

const getSetVariableArgsSchema = defineSchema((v) =>
  v.object({
    environment: v.string().min(1),
    projectReference: v.string().min(1).optional(),
    projectDir: v.string().optional(),
    key: v.string().regex(ENVIRONMENT_VARIABLE_KEY, "Provide a valid environment variable key"),
    value: v.string().optional(),
  })
);

type SetVariableOptions = InferSchema<ReturnType<typeof getSetVariableArgsSchema>>;

export const parseSetVariableArgs = createArgParser(lazySchema(getSetVariableArgsSchema), {
  environment: CommonArgs.env,
  projectReference: CommonArgs.projectSlug,
  projectDir: CommonArgs.projectDir,
  key: { keys: [], type: "string", positional: 2 },
  value: { keys: ["value"], type: "string", allowBlank: true },
}, { rejectUnknown: true });

/** A variable as the list serves it: masked, never carrying a value. */
export interface WireEnvironmentVariable {
  key: string;
  has_value: boolean;
  secret?: boolean;
  created_at?: string;
  updated_at?: string;
}

interface ListEnvironmentVariablesResponse {
  data: WireEnvironmentVariable[];
  page_info?: { next?: string | null };
}

type EnvironmentTokenControlPlane = Pick<
  DeployControlPlane,
  "getProject" | "createEnvironmentAccessToken"
>;

export interface EnvironmentTokenDependencies {
  resolveConfig?: (projectDir?: string) => Promise<ResolvedConfig>;
  createControlPlane?: (config: ResolvedConfig) => EnvironmentTokenControlPlane;
}

export interface EnvironmentWriteDependencies {
  resolveConfig?: (projectDir?: string) => Promise<ResolvedConfig>;
  getStdinReader?: typeof getStdinReader;
  isInteractive?: typeof isInteractive;
  transport?: typeof fetch;
}

export interface EnvironmentListDependencies {
  resolveConfig?: (projectDir?: string) => Promise<ResolvedConfig>;
  createListClient?: (config: ResolvedConfig) => Pick<ApiClient, "get">;
}

export async function resolveEnvironmentTarget(
  options: Pick<EnvironmentListOptions, "projectReference" | "projectDir">,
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
  let isProtected: boolean | undefined;
  if (options.private) isProtected = true;
  else if (options.public) isProtected = false;
  const environments: WireEnvironment[] = [];
  for await (
    const environment of readEnvironments(
      client,
      projectReference,
      options.name,
      undefined,
      options.search,
      isProtected,
      options.sort,
      options.order,
    )
  ) {
    // Older APIs can ignore the name filter.
    if (options.name !== undefined && environment.name !== options.name) continue;
    if (isProtected !== undefined && environment.protected !== isProtected) continue;
    environments.push(environment);
  }
  return environments;
}

export async function resolveNamedEnvironment(
  client: Pick<ApiClient, "get">,
  projectReference: string,
  name: string,
): Promise<WireEnvironment> {
  // Older APIs can ignore the name filter, so the exact name is checked here.
  const matches: WireEnvironment[] = [];
  for await (
    const environment of readEnvironments(client, projectReference, name)
  ) {
    if (environment.name === name) matches.push(environment);
  }
  const quotedName = JSON.stringify(name);
  const [environment] = matches;
  if (!environment) {
    throw new Error(`Environment ${quotedName} not found in project ${projectReference}.`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Found ${matches.length} environments named ${quotedName}. Choose a unique environment name.`,
    );
  }
  return environment;
}

async function readVariableValue(reader: StdinReader): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  // Accept one line terminator from a pipe without trimming multiline values.
  const value = text.replace(/\r?\n$/, "");
  if (!value) {
    throw INVALID_ARGUMENT.create({ detail: "Provide a value with --value or standard input." });
  }
  return value;
}

export async function setEnvironmentVariable(
  options: SetVariableOptions,
  dependencies: EnvironmentWriteDependencies = {},
): Promise<{ key: string; environment_id: string }> {
  const { targetConfig, projectReference } = await resolveEnvironmentTarget(options, dependencies);
  const client = createApiClient(targetConfig, dependencies.transport);
  const environment = await resolveNamedEnvironment(
    client,
    projectReference,
    options.environment,
  );
  if (options.value === undefined && (dependencies.isInteractive ?? isInteractive)()) {
    throw INVALID_ARGUMENT.create({
      detail: "Provide a value with --value or pipe standard input.",
    });
  }
  const value = options.value ??
    await readVariableValue((dependencies.getStdinReader ?? getStdinReader)());
  try {
    await client.put(
      `/projects/${projectReference}/environments/${environment.id}/variables/${options.key}`,
      { value },
      { retryPolicy: "none" },
    );
  } catch (error) {
    // Drop the whole detail when it echoes the payload: replacement positions
    // can reveal short values, and JSON can escape multiline or quoted values.
    if (
      value && error instanceof Error &&
      [value, JSON.stringify(value).slice(1, -1)].some((form) => error.message.includes(form))
    ) {
      const status = "status" in error && typeof error.status === "number"
        ? error.status
        : undefined;
      const statusText = status ? ` (HTTP ${status})` : "";
      throw Object.assign(
        new Error(`Environment variable write failed${statusText}.`),
        { status },
      );
    }
    throw error;
  }
  return { key: options.key, environment_id: environment.id };
}

const getExistingVariableArgsSchema = defineSchema((v) =>
  v.object({
    environment: v.string().min(1),
    projectReference: v.string().min(1).optional(),
    projectDir: v.string().optional(),
    // Stored keys can predate the identifier rule, so only the new key is checked strictly.
    key: v.string().refine(
      (key) => key.trim().length > 0 && key !== "." && key !== "..",
      "Provide the existing variable key",
    ),
  })
);

type ExistingVariableOptions = InferSchema<ReturnType<typeof getExistingVariableArgsSchema>>;

const existingVariableArgs = {
  environment: CommonArgs.env,
  projectReference: CommonArgs.projectSlug,
  projectDir: CommonArgs.projectDir,
  key: { keys: [], type: "string" as const, positional: 2 },
};

export const parseGetVariableArgs = createArgParser(
  lazySchema(getExistingVariableArgsSchema),
  existingVariableArgs,
  { rejectUnknown: true },
);

// Only expose the REST mask and the documented metadata, even if the API adds fields.
const getMaskedVariableSchema = defineSchema((v) =>
  v.object({
    key: v.string(),
    has_value: v.boolean(),
    value: v.literal("********"),
    created_at: v.string().datetime().optional(),
    updated_at: v.string().datetime().optional(),
  }).strip()
);

type VariableDependencies = Pick<EnvironmentWriteDependencies, "resolveConfig" | "transport">;

async function resolveExistingVariable(
  options: ExistingVariableOptions,
  dependencies: VariableDependencies,
) {
  const { targetConfig, projectReference } = await resolveEnvironmentTarget(options, dependencies);
  const client = createApiClient(targetConfig, dependencies.transport);
  const environment = await resolveNamedEnvironment(
    client,
    projectReference,
    options.environment,
  );
  const path = `/projects/${projectReference}/environments/${environment.id}/variables/${
    encodeURIComponent(options.key)
  }`;
  return { client, path, environment };
}

export async function getEnvironmentVariable(
  options: ExistingVariableOptions,
  dependencies: VariableDependencies = {},
) {
  const { client, path } = await resolveExistingVariable(options, dependencies);
  const response = await client.get<unknown>(path);
  const result = getMaskedVariableSchema().safeParse(response);
  if (!result.success || result.data.key !== options.key) {
    throw new Error("Invalid masked environment variable response.");
  }
  return result.data;
}

const getRenameVariableArgsSchema = defineSchema((v) =>
  getExistingVariableArgsSchema().extend({
    newKey: v.string().regex(ENVIRONMENT_VARIABLE_KEY, "Provide a valid new variable key"),
  })
);

type RenameVariableOptions = InferSchema<ReturnType<typeof getRenameVariableArgsSchema>>;

export const parseRenameVariableArgs = createArgParser(lazySchema(getRenameVariableArgsSchema), {
  ...existingVariableArgs,
  newKey: { keys: [], type: "string", positional: 3 },
}, { rejectUnknown: true });

/** Renames one variable. Sends only the new key: the stored value is never read or sent. */
export async function renameEnvironmentVariable(
  options: RenameVariableOptions,
  dependencies: EnvironmentWriteDependencies = {},
): Promise<{ key: string; new_key: string; environment_id: string }> {
  const { client, path, environment } = await resolveExistingVariable(options, dependencies);
  // No retry: a lost success would make a second attempt report the old key as unknown.
  await client.patch(
    path,
    { new_key: options.newKey },
    { retryPolicy: "none" },
  );
  return { key: options.key, new_key: options.newKey, environment_id: environment.id };
}

export async function listEnvironmentVariables(
  options: EnvironmentVariablesOptions,
  dependencies: EnvironmentListDependencies = {},
): Promise<{ variables: WireEnvironmentVariable[]; missing?: string[] }> {
  const { targetConfig, projectReference } = await resolveEnvironmentTarget(options, dependencies);
  const client = (dependencies.createListClient ?? createApiClient)(targetConfig);

  const environment = await resolveNamedEnvironment(
    client,
    projectReference,
    options.environment,
  );

  if (options.keys !== undefined) {
    const response = await client.get<{ data: WireEnvironmentVariable[]; missing: string[] }>(
      `/projects/${projectReference}/environments/${environment.id}/variable-keys`,
      { keys: options.keys },
    );
    return { variables: response.data, missing: response.missing };
  }

  const search = options.search?.toLowerCase();
  const variables: WireEnvironmentVariable[] = [];
  let cursor: string | null | undefined;
  do {
    const params: Record<string, string> = { limit: "100" };
    if (cursor) params.cursor = cursor;
    if (options.sort === "updated") {
      params.sort_by = "updated_at";
      params.sort_order = "desc";
    }
    const response = await client.get<ListEnvironmentVariablesResponse>(
      `/projects/${projectReference}/environments/${environment.id}/variables`,
      params,
    );
    variables.push(
      ...response.data.filter((variable) =>
        search === undefined || variable.key.toLowerCase().includes(search)
      ),
    );
    cursor = response.page_info?.next;
  } while (cursor);
  return { variables };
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

const getEnvironmentRenameArgsSchema = defineSchema((v) =>
  v.object({
    environment: v.string().refine((name) => name.trim().length > 0, "Provide an environment name"),
    newName: v.string().refine((name) => name.trim().length > 0, "Provide a nonempty new name"),
    projectReference: v.string().min(1).optional(),
    projectDir: v.string().optional(),
  })
);

export type EnvironmentRenameOptions = InferSchema<
  ReturnType<typeof getEnvironmentRenameArgsSchema>
>;

export const parseEnvironmentRenameArgs = createArgParser(
  lazySchema(getEnvironmentRenameArgsSchema),
  {
    environment: { keys: [], type: "string", positional: 1 },
    newName: { keys: [], type: "string", positional: 2 },
    projectReference: CommonArgs.projectSlug,
    projectDir: CommonArgs.projectDir,
  },
  { rejectUnknown: true },
);

export interface EnvironmentRenameDependencies {
  resolveConfig?: (projectDir?: string) => Promise<ResolvedConfig>;
  createRenameClient?: (config: ResolvedConfig) => Pick<ApiClient, "get" | "patch">;
}

export async function renameEnvironment(
  options: EnvironmentRenameOptions,
  dependencies: EnvironmentRenameDependencies = {},
): Promise<WireEnvironment> {
  // Validate before config resolution even for direct callers.
  getEnvironmentRenameArgsSchema().parse(options);
  const { targetConfig, projectReference } = await resolveEnvironmentTarget(options, dependencies);
  const client = (dependencies.createRenameClient ?? createApiClient)(targetConfig);
  const matches: WireEnvironment[] = [];
  for await (const environment of readEnvironments(client, projectReference, options.environment)) {
    // Older APIs can ignore the exact-name filter.
    if (environment.name === options.environment) matches.push(environment);
  }
  const quotedName = JSON.stringify(options.environment);
  const [environment] = matches;
  if (!environment) {
    throw new Error(`Environment ${quotedName} not found in project ${projectReference}.`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Found ${matches.length} environments named ${quotedName} (IDs: ${
        matches.map((match) => match.id).join(", ")
      }). Choose a unique environment name.`,
    );
  }
  return client.patch<WireEnvironment>(
    `/projects/${projectReference}/environments/${environment.id}`,
    { name: options.newName },
  );
}

const getEnvironmentCreateArgsSchema = defineSchema((v) =>
  v.object({
    name: v.string().min(1).refine((name) => name.trim().length > 0, "Provide an environment name"),
    projectReference: v.string().min(1).optional(),
    projectDir: v.string().optional(),
  })
);

export const parseEnvironmentCreateArgs = createArgParser(
  lazySchema(getEnvironmentCreateArgsSchema),
  {
    name: { keys: [], type: "string", positional: 1 },
    projectReference: CommonArgs.projectSlug,
    projectDir: CommonArgs.projectDir,
  },
  { rejectUnknown: true },
);

export interface EnvironmentCreateDependencies {
  resolveConfig?: EnvironmentTokenDependencies["resolveConfig"];
  createApiConfig?: (config: ResolvedConfig) => ApiConfig;
}

export async function createEnvironment(
  options: InferSchema<ReturnType<typeof getEnvironmentCreateArgsSchema>>,
  dependencies: EnvironmentCreateDependencies = {},
) {
  const { targetConfig, projectReference } = await resolveEnvironmentTarget(options, dependencies);
  const config = dependencies.createApiConfig?.(targetConfig) ??
    createApiConfig({ apiUrl: targetConfig.apiUrl, authToken: targetConfig.apiToken });
  // Generate once per invocation so any replay of this request keeps the same key.
  const idempotencyKey = `env-create:${crypto.randomUUID()}`;
  const api = createProjectsApi({
    transport: {
      request(path, init) {
        const headers = new Headers(init?.headers);
        headers.set("Idempotency-Key", idempotencyKey);
        return config.transport.request(path, { ...init, headers });
      },
    },
  });
  try {
    return await api.createEnvironment({
      path: { project_reference: projectReference },
      body: { name: options.name },
    });
  } catch (error) {
    const problem = readVeryfrontApiProblem(error);
    if (!problem) throw error;
    throw new Error(
      addApiTokenSourceHint(
        formatApiError(problem, "Could not create environment"),
        problem.status,
        targetConfig.apiTokenSource,
      ),
      { cause: error },
    );
  }
}
