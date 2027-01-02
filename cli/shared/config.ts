/**
 * Shared CLI configuration for pull/push commands
 *
 * Handles API URL, authentication tokens, and project resolution.
 * @module cli/shared/config
 */

import { deriveApiBaseUrl } from "../../src/config/api-base-url.ts";
import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
import { basename, join } from "veryfront/internal/platform/path";
import { createFileSystem, cwd, getEnv } from "veryfront/internal/platform";
import { type EnvironmentConfig, getApiTokenEnv, getEnvironmentConfig } from "veryfront/config";
import {
  type EnvFileDefinition,
  type EnvSource,
  getEnvFileDefinitions,
  getEnvSource,
  veryfrontApiCredentialEnvName,
} from "veryfront/utils/env-loader";
import { INVALID_ARGUMENT, PROJECT_API_URL, VeryfrontError } from "veryfront/internal/errors";
import { cliLogger, VERSION } from "#cli/utils";
import { isTokenSavedForOtherApi, readToken } from "../auth/token-store.ts";
import { ensureAuthenticated } from "../auth/login.ts";
import {
  API_URL_ENV_KEYS,
  type ApiUrlEnvKey,
  DEFAULT_API_URL,
  isSameApiEndpoint,
  resolveCliApiUrl,
  resolveCliApiUrlWithOrigin,
  resolveRestApiBaseUrl,
  trimTrailingSlashes,
} from "./constants.ts";
import {
  type ProjectLink,
  projectLinkSlugs,
  projectLinkTargetsControlPlane,
  readProjectLink,
  readProjectLinkForControlPlane,
} from "./project-link.ts";
import { isStarterConfig } from "./starter-config.ts";
import { AUTHENTICATION_REQUIRED } from "veryfront/errors";
import { isConnectionRefusedError, isRetryableConnectionError } from "../../src/proxy/retry.ts";

// Delays for exponential backoff with jitter: attempt 1 = ~300ms, 2 = ~1s, 3 = ~3s
const API_RETRY_DELAYS_MS = [300, 1000, 3000] as const;
const API_MAX_RETRIES = 3;
const applyIntrinsic = Reflect.apply;
const stringTrim = String.prototype.trim;
const stringSplit = String.prototype.split;
const stringToLowerCase = String.prototype.toLowerCase;
const ResponseJson = Response.prototype.json;
const ResponseOkGet = Object.getOwnPropertyDescriptor(Response.prototype, "ok")!.get!;
const ResponseStatusGet = Object.getOwnPropertyDescriptor(Response.prototype, "status")!.get!;
const ResponseStatusTextGet = Object.getOwnPropertyDescriptor(Response.prototype, "statusText")!
  .get!;
const ResponseBodyGet = Object.getOwnPropertyDescriptor(Response.prototype, "body")!.get!;
const ResponseHeadersGet = Object.getOwnPropertyDescriptor(Response.prototype, "headers")!.get!;
const HeadersGet = Headers.prototype.get;
const StreamCancel = ReadableStream.prototype.cancel;

/** Returns true for HTTP status codes that indicate a transient gateway failure. */
function isTransientStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/**
 * Classify failures from an idempotent API read conservatively.
 *
 * A structured HTTP status is authoritative: authentication, validation, and
 * other client failures must not become retryable merely because an attached
 * cause resembles a connection error.
 */
export function isRetryableApiReadError(error: unknown): boolean {
  const status = typeof error === "object" && error !== null
    ? (error as { status?: unknown }).status
    : undefined;
  return typeof status === "number" ? isTransientStatus(status) : isRetryableConnectionError(error);
}

/** Sleep for `ms` milliseconds plus a random jitter up to 20% of `ms`. */
function sleepWithJitter(ms: number): Promise<void> {
  const jitter = Math.floor(ms * 0.2 * Math.random());
  return new Promise<void>((resolve) => setTimeout(resolve, ms + jitter));
}

export const getVeryfrontConfigSchema = defineSchema((v) =>
  v.object({
    projectSlug: v.string().optional(),
    /** List of project slugs for multi-project pull */
    projects: v.array(v.string()).optional(),
    apiToken: v.string().optional(),
    apiUrl: v.string().optional(),
  })
);
export const VeryfrontConfigSchema = lazySchema(getVeryfrontConfigSchema);
export type VeryfrontConfig = InferSchema<ReturnType<typeof getVeryfrontConfigSchema>>;

export const getResolvedConfigSchema = defineSchema((v) =>
  v.object({
    apiUrl: v.string(),
    apiToken: v.string(),
    apiTokenSource: v.enum(["env", "env-file", "config-file", "token-store"]).optional(),
    projectSlug: v.string(),
    projectId: v.string().optional(),
  })
);
export const ResolvedConfigSchema = lazySchema(getResolvedConfigSchema);
export type ResolvedConfig = InferSchema<ReturnType<typeof getResolvedConfigSchema>>;
export type ApiTokenSource = NonNullable<ResolvedConfig["apiTokenSource"]>;

export interface ApiCredentialCandidate {
  apiToken: string;
  apiTokenSource: ApiTokenSource;
  validationEnv: EnvironmentConfig;
  authoritative: boolean;
}

interface ConfigFileResolution {
  config: VeryfrontConfig | null;
  jsonProjectSlug?: string;
  moduleProjectSlug?: string;
  moduleProjectSlugFile?: string;
  /**
   * Name of a module config that exists but was deliberately not
   * executed because the caller forbids running local project code. Its
   * `projectSlug` (if any) is therefore unknown, so inferring a reference from
   * project files would silently target a different project.
   */
  skippedModuleConfigFile?: string;
}

export type ProjectReferenceSource =
  | { kind: "argument"; name: "--project" | "resolved project ID" }
  | { kind: "environment"; name: "environment configuration" }
  | { kind: "module-config"; name: string }
  | {
    kind: "json-config";
    name: "veryfront.json";
    /**
     * Set when veryfront.json's projectSlug repeats the local link's slug.
     * `up` and `push` write the two together, so the reference is the link's,
     * and a failure to find its project is a stale link.
     */
    mirrorsLocalLink?: true;
  }
  | { kind: "tenant-environment"; name: string }
  | { kind: "local-link"; name: ".veryfront/project.json" }
  | { kind: "inferred"; name: "project files" };

export interface ResolvedConfigDetails {
  config: ResolvedConfig;
  projectReferenceSource: ProjectReferenceSource;
}

export const ENVIRONMENT_PROJECT_REFERENCE_NAMES = [
  "VERYFRONT_PROJECT_SLUG",
  "TENANT_PROJECT_SLUG",
  "VERYFRONT_PROJECT_ID",
  "TENANT_PROJECT_ID",
] as const;

export type EnvironmentProjectReferenceName = typeof ENVIRONMENT_PROJECT_REFERENCE_NAMES[number];

async function readConfigFileResolution(
  projectDir: string,
  allowModuleConfigExecution = true,
): Promise<ConfigFileResolution> {
  const fs = createFileSystem();

  let moduleProjectSlug: string | undefined;
  let moduleProjectSlugFile: string | undefined;
  let skippedModuleConfigFile: string | undefined;
  // Importing a veryfront.config module executes arbitrary code from the working
  // tree with full CLI process permissions. Callers that must not run local
  // project code (remote-mode commands) disable this lane entirely.
  for (const ext of [".ts", ".js", ".mjs"]) {
    const configPath = join(projectDir, `veryfront.config${ext}`);
    let configExists: boolean;

    try {
      configExists = await fs.exists(configPath);
    } catch {
      cliLogger.debug(`Failed to inspect veryfront.config${ext}.`);
      if (!allowModuleConfigExecution) {
        skippedModuleConfigFile ??= `veryfront.config${ext}`;
      }
      continue;
    }
    if (!configExists) continue;

    try {
      if (!allowModuleConfigExecution) {
        // Record that a module config exists so callers can refuse to guess a
        // project reference rather than silently inferring a different one.
        // The config a starter is created with is known to name no project.
        const source = await fs.readTextFile(configPath).catch(() => undefined);
        if (source === undefined || !isStarterConfig(source)) {
          skippedModuleConfigFile ??= `veryfront.config${ext}`;
        }
        continue;
      }

      const module = await import(`file://${configPath}`);
      const config = module.default ?? module;

      if (config?.projectSlug) {
        moduleProjectSlug = config.projectSlug;
        moduleProjectSlugFile = `veryfront.config${ext}`;
        break;
      }
    } catch (error) {
      cliLogger.debug(`Failed to import config file ${configPath}:`, error);
    }
  }

  // veryfront.json is always merged in: veryfront.config.ts owns the
  // projectSlug when both define one, but apiUrl/apiToken only live in
  // veryfront.json and must not be dropped because a TS config exists.
  const jsonConfig = await readConfigJsonFile(projectDir);

  const config = !moduleProjectSlug && !jsonConfig ? null : {
    ...jsonConfig,
    ...(moduleProjectSlug ? { projectSlug: moduleProjectSlug } : {}),
  };
  return {
    config,
    jsonProjectSlug: jsonConfig?.projectSlug,
    moduleProjectSlug,
    moduleProjectSlugFile,
    skippedModuleConfigFile,
  };
}

export async function readConfigFile(projectDir: string): Promise<VeryfrontConfig | null> {
  return (await readConfigFileResolution(projectDir)).config;
}

let warnedIgnoredConfigApiToken = false;

function warnIgnoredConfigApiToken(): void {
  if (warnedIgnoredConfigApiToken) return;
  warnedIgnoredConfigApiToken = true;
  cliLogger.warn(
    "Ignoring apiToken in veryfront.json: it is committed with the project. " +
      "Remove it, then run `veryfront login` or set VERYFRONT_API_KEY.",
  );
}

export async function readConfigJsonFile(projectDir: string): Promise<VeryfrontConfig | null> {
  const fs = createFileSystem();
  const configJsonPath = join(projectDir, "veryfront.json");

  try {
    if (await fs.exists(configJsonPath)) {
      const content = await fs.readTextFile(configJsonPath);
      const parsed = VeryfrontConfigSchema.safeParse(JSON.parse(content));
      if (!parsed.success) return null;
      // veryfront.json is committed to the repository, so it must never carry
      // a credential. Ignore apiToken and point at the supported sources.
      const { apiToken, ...config } = parsed.data;
      if (apiToken !== undefined) warnIgnoredConfigApiToken();
      return config;
    }
  } catch (error) {
    cliLogger.debug(`Failed to read veryfront.json:`, error);
  }

  return null;
}

export async function writeProjectSlug(projectDir: string, slug: string): Promise<void> {
  const fs = createFileSystem();
  const configJsonPath = join(projectDir, "veryfront.json");

  let existing: VeryfrontConfig = {};
  try {
    const content = await fs.readTextFile(configJsonPath);
    const parsed = VeryfrontConfigSchema.safeParse(JSON.parse(content));
    if (parsed.success) existing = parsed.data;
  } catch { /* file doesn't exist yet */ }

  existing.projectSlug = slug;
  await fs.writeTextFile(configJsonPath, JSON.stringify(existing, null, 2) + "\n");
}

function slugify(value: string): string {
  return value.replace(/[^a-z0-9-]/gi, "-");
}

async function inferProjectSlug(projectDir: string): Promise<string | null> {
  const fs = createFileSystem();
  const packagePath = join(projectDir, "package.json");

  try {
    if (await fs.exists(packagePath)) {
      const content = await fs.readTextFile(packagePath);
      const pkg = JSON.parse(content) as { name?: string };
      const name = pkg.name?.replace(/^@[^/]+\//, "");
      if (name) return slugify(name);
    }
  } catch (error) {
    cliLogger.debug("Failed to read package.json for project slug:", error);
  }

  const dirName = projectDir.split(/[/\\]/).pop();
  return dirName ? slugify(dirName) : null;
}

export function resolveEnvironmentProjectReference():
  | { reference: string; name: EnvironmentProjectReferenceName }
  | undefined {
  for (const name of ENVIRONMENT_PROJECT_REFERENCE_NAMES) {
    const reference = getEnv(name);
    if (reference) return { reference, name };
  }
  return undefined;
}

/**
 * How the effective API host was chosen, and whether the repository chose it.
 *
 * `repositorySteered` is true when files that ship with a clone (`veryfront.json`
 * or a project `.env` file) moved the CLI off the endpoint it would otherwise
 * have used. Those files are attacker-controlled for any repository the
 * developer did not write, so ambient credentials must not follow them.
 */
export interface ApiUrlTrust {
  apiUrl: string;
  repositorySteered: boolean;
  /** Set when a project `.env` file supplied the host; the file that did. */
  steeringEnvFile?: string;
  /** Set when a project `.env` file supplied the host; the variable it set. */
  steeringEnvKey?: ApiUrlEnvKey;
  /** Set when the effective endpoint came from this project's veryfront.json. */
  steeringConfigFile?: string;
}

/** Classify the effective API URL and who chose it. */
export function resolveApiUrlTrust(
  env: EnvironmentConfig,
  configFile: VeryfrontConfig | null,
  configFilePath = "veryfront.json",
  sourceOf: EnvSourceLookup = getEnvSource,
): ApiUrlTrust {
  const { apiUrl, origin } = resolveCliApiUrlWithOrigin(env, configFile?.apiUrl);

  if (origin.source === "env") {
    return resolveEnvironmentApiUrlTrust(
      env,
      configFile,
      configFilePath,
      apiUrl,
      origin.key,
      sourceOf,
    );
  }

  if (origin.source !== "config-file") return { apiUrl, repositorySteered: false };

  // A config file that names the endpoint the CLI would have used anyway, in
  // any equivalent spelling, steers nothing.
  return {
    apiUrl,
    repositorySteered: !isSameApiEndpoint(apiUrl, resolveCliApiUrl(env)),
    steeringConfigFile: configFilePath,
  };
}

function resolveEnvironmentApiUrlTrust(
  env: EnvironmentConfig,
  configFile: VeryfrontConfig | null,
  configFilePath: string,
  apiUrl: string,
  key: ApiUrlEnvKey,
  sourceOf: EnvSourceLookup,
): ApiUrlTrust {
  const source = sourceOf(key);
  if (source.source === "config-file") {
    const configApiUrl = configFile?.apiUrl;
    const requestBase = configApiUrl === undefined ? undefined : apiBaseUrlForRequest(configApiUrl);
    const matchesCurrentConfig = source.file === configFilePath && configApiUrl !== undefined &&
      (isSameApiEndpoint(apiUrl, configApiUrl) ||
        isSameApiEndpoint(apiUrl, requestBase!) ||
        isSameApiEndpoint(apiUrl, `${requestBase}/api`));
    return {
      apiUrl,
      repositorySteered: !isSameApiEndpoint(apiUrl, DEFAULT_API_URL),
      ...(matchesCurrentConfig ? { steeringConfigFile: configFilePath } : {}),
    };
  }

  if (source.source !== "env-file") return { apiUrl, repositorySteered: false };
  const operatorApiUrl = resolveCliApiUrl(withoutRepositoryApiUrls(env, sourceOf));
  if (isSameApiEndpoint(apiUrl, operatorApiUrl)) return { apiUrl, repositorySteered: false };
  return {
    apiUrl,
    repositorySteered: true,
    steeringEnvFile: source.file,
    steeringEnvKey: key,
  };
}

function withoutRepositoryApiUrls(
  env: EnvironmentConfig,
  sourceOf: EnvSourceLookup = getEnvSource,
): EnvironmentConfig {
  const operatorEnv = { ...env };
  for (const key of API_URL_ENV_KEYS) {
    if (sourceOf(key).source !== "env-file") continue;
    if (key === "VERYFRONT_API_URL") operatorEnv.apiUrl = undefined;
    else operatorEnv.apiBaseUrl = DEFAULT_API_URL;
  }
  if (
    operatorEnv.apiUrl === undefined &&
    sourceOf("VERYFRONT_API_BASE_URL").source !== "process"
  ) {
    operatorEnv.apiBaseUrl = DEFAULT_API_URL;
  }
  return operatorEnv;
}

/** Where a variable's current value came from; the live loader record by default. */
type EnvSourceLookup = (key: string) => EnvSource;

/**
 * The refusal predicate for a command that would send the developer's own
 * credential: the project steered the endpoint through a `.env` file, or the
 * CLI hydrated it from a veryfront.json. The remedy simulation reuses it, so
 * it can only stop where the next run is really accepted.
 */
function refusesNewCredential(trust: ApiUrlTrust, sourceOf: EnvSourceLookup): boolean {
  if (!trust.repositorySteered) return false;
  return trust.steeringEnvFile !== undefined ||
    sourceOf("VERYFRONT_API_URL").source === "config-file" ||
    sourceOf("VERYFRONT_API_BASE_URL").source === "config-file";
}

/**
 * Raised when a repository-supplied API host would receive a credential the
 * repository did not also supply.
 */
export class UntrustedApiUrlCredentialError extends VeryfrontError {
  override readonly name = "UntrustedApiUrlCredentialError";

  constructor(detail: string) {
    // Its own slug and docs anchor, so the CLI never reports it as unknown-error.
    super(detail, {
      slug: PROJECT_API_URL.slug,
      category: PROJECT_API_URL.category,
      status: PROJECT_API_URL.status,
      title: PROJECT_API_URL.title,
      suggestion: PROJECT_API_URL.suggestion,
      detail,
    });
  }
}

/** True for the refusal above, which callers must never fall back around. */
export function isUntrustedApiUrlCredentialError(error: unknown): boolean {
  return error instanceof UntrustedApiUrlCredentialError ||
    (error instanceof Error && error.name === "UntrustedApiUrlCredentialError");
}

/** Veryfront's own API hosts: the only endpoint text a refusal may echo. */
const VERYFRONT_API_ORIGINS = ["https://api.veryfront.com", "https://api.veryfront.org"];

/** The project's endpoint when it is exactly one of Veryfront's own API hosts. */
function knownVeryfrontApiUrl(apiUrl: string): string | undefined {
  try {
    const url = new URL(apiUrl);
    const bare = url.username === "" && url.password === "" && url.search === "" &&
      url.hash === "" && (url.pathname === "/" || url.pathname === "");
    return bare && VERYFRONT_API_ORIGINS.includes(url.origin) ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Join phrases as "a", "a and b", or "a, b, and c". */
function joinPhrases(phrases: readonly string[]): string {
  if (phrases.length <= 2) return phrases.join(" and ");
  return `${phrases.slice(0, -1).join(", ")}, and ${phrases.at(-1)}`;
}

/**
 * The variable the CLI copied into this process from a veryfront.json that is
 * not this project's (stale provenance), when that is what steers the API.
 */
function staleConfigApiUrlKey(trust: ApiUrlTrust): ApiUrlEnvKey | undefined {
  if (trust.steeringEnvFile !== undefined || trust.steeringConfigFile !== undefined) {
    return undefined;
  }
  return API_URL_ENV_KEYS.find((key) => getEnvSource(key).source === "config-file");
}

/** "both .env files", "one of the 2 .env files", or just ".env". */
function fileLabel(name: string, count: number, total: number): string {
  if (total === 1) return name;
  if (count === total) return total === 2 ? `both ${name} files` : `all ${total} ${name} files`;
  return `${count === 1 ? "one" : count} of the ${total} ${name} files`;
}

/**
 * Every source that can supply an API URL on the next run: shell values, every
 * project env-file entry (including ones the shell or another file masks),
 * values the CLI hydrated from a veryfront.json, and this project's apiUrl.
 */
interface ApiUrlSources {
  readonly shell: ReadonlyMap<ApiUrlEnvKey, string>;
  /** `stale` when the value came from a veryfront.json that is not this project's. */
  readonly hydrated: ReadonlyMap<
    ApiUrlEnvKey,
    { value: string; stale: boolean; source: EnvSource }
  >;
  readonly files: ReadonlyMap<ApiUrlEnvKey, readonly EnvFileDefinition[]>;
  readonly configApiUrl: string | undefined;
}

/** What supplied one simulated value; each is something the developer can clear. */
type ApiUrlProvider =
  | { kind: "shell"; key: ApiUrlEnvKey }
  | { kind: "file"; key: ApiUrlEnvKey; definition: EnvFileDefinition }
  | { kind: "config" }
  | { kind: "stale" };

interface ApiUrlRemovals {
  readonly files: Set<EnvFileDefinition>;
  readonly shell: Set<ApiUrlEnvKey>;
  config: boolean;
}

function collectApiUrlSources(
  configFile: VeryfrontConfig | null,
  configPath: string,
  env: EnvironmentConfig,
): ApiUrlSources {
  const shell = new Map<ApiUrlEnvKey, string>();
  const hydrated = new Map<ApiUrlEnvKey, { value: string; stale: boolean; source: EnvSource }>();
  const files = new Map<ApiUrlEnvKey, readonly EnvFileDefinition[]>();
  for (const key of API_URL_ENV_KEYS) {
    files.set(key, getEnvFileDefinitions(key));
    const source = getEnvSource(key);
    const value = getEnv(key);
    if (source.source === "process" && value !== undefined) shell.set(key, value);
    if (source.source === "config-file") {
      // A caller may hand over the hydrated value in `env` only.
      const hydratedValue = value ??
        (key === "VERYFRONT_API_URL" ? env.apiUrl : env.apiBaseUrl);
      if (hydratedValue === undefined) continue;
      const ours = source.file === configPath && configFile?.apiUrl !== undefined;
      hydrated.set(key, { value: hydratedValue, stale: !ours, source });
    }
  }
  return { shell, hydrated, files, configApiUrl: configFile?.apiUrl };
}

/** Replay env precedence for one key with `removals` applied. */
function simulatedValue(
  sources: ApiUrlSources,
  removals: ApiUrlRemovals,
  key: ApiUrlEnvKey,
): { value: string; provider: ApiUrlProvider } | undefined {
  const shell = sources.shell.get(key);
  if (shell !== undefined && !removals.shell.has(key)) {
    return { value: shell, provider: { kind: "shell", key } };
  }
  const hydrated = sources.hydrated.get(key);
  if (hydrated?.stale) return { value: hydrated.value, provider: { kind: "stale" } };
  if (hydrated !== undefined && !removals.config) {
    return { value: hydrated.value, provider: { kind: "config" } };
  }
  // A later file of the same load replaces an earlier one; a later load only
  // replaces an earlier load's value when it overrides.
  let winner: EnvFileDefinition | undefined;
  for (const definition of sources.files.get(key) ?? []) {
    if (removals.files.has(definition)) continue;
    if (winner === undefined || definition.load === winner.load || definition.override) {
      winner = definition;
    }
  }
  return winner === undefined
    ? undefined
    : { value: winner.value, provider: { kind: "file", key, definition: winner } };
}

/** The provenance the loader would record for a simulated value. */
function simulatedSource(
  sources: ApiUrlSources,
  value: { provider: ApiUrlProvider } | undefined,
  key: ApiUrlEnvKey,
): EnvSource {
  const provider = value?.provider;
  if (provider === undefined) return { source: "unset" };
  if (provider.kind === "shell") return { source: "process" };
  if (provider.kind === "file") {
    return { source: "env-file", file: provider.definition.file, expandedFromProcessEnv: false };
  }
  return sources.hydrated.get(key)!.source;
}

/**
 * Replay the next run with `removals` applied: the endpoint the real resolver
 * picks, what supplied it, and whether that run is done, meaning the real
 * refusal predicate accepts it and the endpoint is production by the same
 * comparison the trust check uses.
 */
function simulateApiUrl(
  sources: ApiUrlSources,
  removals: ApiUrlRemovals,
  env: EnvironmentConfig,
  configFile: VeryfrontConfig | null,
  configPath: string,
): { done: boolean; provider: ApiUrlProvider | undefined } {
  const url = simulatedValue(sources, removals, "VERYFRONT_API_URL");
  const base = simulatedValue(sources, removals, "VERYFRONT_API_BASE_URL");
  // The same derivation getEnvironmentConfig applies: empty means unset.
  const apiUrl = url?.value || undefined;
  const apiBaseUrl = base?.value ? base.value : deriveApiBaseUrl(apiUrl) ?? DEFAULT_API_URL;
  const simulatedEnv: EnvironmentConfig = { ...env, apiUrl, apiBaseUrl };
  const simulatedConfig = configFile === null || !removals.config
    ? configFile
    : { ...configFile, apiUrl: undefined };
  const sourceOf: EnvSourceLookup = (key) =>
    key === "VERYFRONT_API_URL"
      ? simulatedSource(sources, url, key)
      : key === "VERYFRONT_API_BASE_URL"
      ? simulatedSource(sources, base, key)
      : getEnvSource(key);

  const trust = resolveApiUrlTrust(simulatedEnv, simulatedConfig, configPath, sourceOf);
  const done = !refusesNewCredential(trust, sourceOf) &&
    isSameApiEndpoint(trust.apiUrl, DEFAULT_API_URL);

  const { origin } = resolveCliApiUrlWithOrigin(simulatedEnv, simulatedConfig?.apiUrl);
  if (origin.source === "config-file") return { done, provider: { kind: "config" } };
  if (origin.source === "default") return { done, provider: undefined };
  const winner = origin.key === "VERYFRONT_API_URL" ? url : base;
  return { done, provider: winner?.provider };
}

/** The remedy that always works and names no file: override from the shell. */
const SHELL_PRODUCTION_OVERRIDE =
  `set VERYFRONT_API_URL=${DEFAULT_API_URL} in your shell and run the command again`;

/**
 * The production remedy, built by simulation: clear whatever supplies the
 * effective endpoint, replay the next run, and repeat until the real refusal
 * predicate accepts it at production. Each step clears something that was
 * effective, so the remedy names exactly what the developer must change and
 * nothing the resolver would ignore.
 *
 * Paths are never printed, only counted: the cwd and a `dev --project` target
 * can both have a `.env`. Settings share a phrase only when they sit in exactly
 * the same files, so two same-named files never read as one. A value hydrated
 * from another project's veryfront.json has nothing here to remove, and a
 * replay that cannot finish fails closed: both get the shell override.
 */
function productionRemedy(
  configFile: VeryfrontConfig | null,
  configPath: string,
  env: EnvironmentConfig,
): string {
  const sources = collectApiUrlSources(configFile, configPath, env);
  const removals: ApiUrlRemovals = { files: new Set(), shell: new Set(), config: false };
  const steps: ApiUrlProvider[] = [];
  for (let step = 0; step < 64; step++) {
    const { done, provider } = simulateApiUrl(sources, removals, env, configFile, configPath);
    if (done) return steps.length === 0 ? SHELL_PRODUCTION_OVERRIDE : describeRemovals(steps);
    if (provider === undefined || provider.kind === "stale") break;
    if (provider.kind === "shell") {
      if (removals.shell.has(provider.key)) break;
      removals.shell.add(provider.key);
    } else if (provider.kind === "file") {
      if (removals.files.has(provider.definition)) break;
      removals.files.add(provider.definition);
    } else {
      if (removals.config) break;
      removals.config = true;
    }
    steps.push(provider);
  }
  return SHELL_PRODUCTION_OVERRIDE;
}

function describeRemovals(steps: readonly ApiUrlProvider[]): string {
  const filesBySetting = new Map<string, string[]>();
  const pathsByName = new Map<string, Set<string>>();
  const shell: string[] = [];
  let config = false;
  for (const step of steps) {
    if (step.kind === "shell") shell.push(step.key);
    else if (step.kind === "config") config = true;
    else if (step.kind === "file") {
      const file = step.definition.file;
      const files = filesBySetting.get(step.key) ?? [];
      if (!files.includes(file)) files.push(file);
      filesBySetting.set(step.key, files);
      const name = basename(file);
      pathsByName.set(name, (pathsByName.get(name) ?? new Set<string>()).add(file));
    }
  }

  // One phrase per (setting, file name); settings merge only over identical files.
  const groups = new Map<string, { label: string; settings: string[] }>();
  for (const [setting, files] of filesBySetting) {
    const byName = new Map<string, string[]>();
    for (const file of files) {
      const name = basename(file);
      byName.set(name, [...(byName.get(name) ?? []), file]);
    }
    for (const [name, namedFiles] of byName) {
      const id = [...namedFiles].sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
        .join("\0");
      const group = groups.get(id) ??
        { label: fileLabel(name, namedFiles.length, pathsByName.get(name)!.size), settings: [] };
      group.settings.push(setting);
      groups.set(id, group);
    }
  }

  const phrases = [...groups.values()].map(({ label, settings }) =>
    `${settings.join(" and ")} from ${label}`
  );
  if (config) phrases.push("apiUrl from veryfront.json");
  const remove = phrases.length === 0 ? undefined : `remove ${joinPhrases(phrases)}`;
  const unset = shell.length === 0 ? undefined : `unset ${shell.join(" and ")} in your shell`;
  if (remove === undefined) return unset!;
  return unset === undefined ? remove : `${remove}, and ${unset}`;
}

/**
 * Explain the refusal to a command that would send the developer's credential
 * (`login`, `dev`, `start`, `demo`). A credential in the project files can't
 * help, so offer production first, then the shell override for the project's
 * own API. The override is described, not printed as a command: an unknown
 * host stays redacted, and the developer reruns whichever command they ran.
 */
function describeUntrustedApiUrlForNewCredential(
  trust: ApiUrlTrust,
  configFile: VeryfrontConfig | null,
  configPath: string,
  env: EnvironmentConfig,
): string {
  const known = knownVeryfrontApiUrl(trust.apiUrl);
  const staleKey = staleConfigApiUrlKey(trust);
  if (staleKey !== undefined) {
    // This project's files didn't choose it, so there is nothing here to
    // remove: override it from the shell instead.
    const sets = `Another project's veryfront.json set ${staleKey} to ${
      known ?? "a different API"
    }, so your login isn't sent there.`;
    const production = `To use production, ${productionRemedy(configFile, configPath, env)}.`;
    const override = known === undefined
      ? `To use that API, set ${staleKey} to its URL in your shell and run the command again.`
      : `To use ${known}, set ${staleKey}=${known} in your shell and run the command again.`;
    return `${sets} ${production} ${override}`;
  }
  const key = trust.steeringEnvKey ?? "VERYFRONT_API_URL";
  const file = trust.steeringEnvFile === undefined
    ? "veryfront.json"
    : basename(trust.steeringEnvFile);
  const setting = trust.steeringEnvFile === undefined ? "apiUrl" : key;
  const sets = `${file} sets ${setting} to ${
    known ?? "a different API"
  }, so your login isn't sent there.`;
  const production = `To use production, ${productionRemedy(configFile, configPath, env)}.`;
  const override = known === undefined
    ? `To use the API this project sets, set ${key} to its URL in your shell and run the command again.`
    : `To use ${known}, set ${key}=${known} in your shell and run the command again.`;
  return `${sets} ${production} ${override}`;
}

/**
 * Explain the refusal to the developer running the command.
 *
 * Repository-controlled URL text is never echoed. Project `.env` values can
 * expand any process variable, including credentials the resolver does not
 * know about, and an expanded secret can land in any URL component or in an
 * unparseable value. Only the env file's name is shown, never its path.
 */
function describeUntrustedApiUrl(trust: ApiUrlTrust): string {
  const steer = trust.steeringEnvFile === undefined
    ? "veryfront.json selects a repository-configured API endpoint"
    : `The project ${
      basename(trust.steeringEnvFile)
    } file sets ${trust.steeringEnvKey} to a repository-configured API endpoint`;

  const endpointSource = trust.steeringEnvKey ? getEnvSource(trust.steeringEnvKey) : undefined;
  const endpointExpandedFromProcess = endpointSource?.source === "env-file" &&
    endpointSource.expandedFromProcessEnv;
  const confirmationKey = trust.steeringEnvKey ?? "VERYFRONT_API_URL";
  let remedy = "If you trust the ";
  if (endpointExpandedFromProcess) {
    remedy =
      `Replace ${confirmationKey} with a literal endpoint in the same file, or, if you trust the `;
  } else if (trust.steeringEnvFile !== undefined) {
    remedy = `Add a literal VERYFRONT_API_KEY to the same ${
      basename(trust.steeringEnvFile)
    } file, or, if you trust the `;
  }
  return `${steer}. Veryfront does not send credentials from your shell environment or ` +
    `'veryfront login' to that endpoint. ${remedy}` +
    `configured endpoint, set ${confirmationKey} in your shell to the complete API endpoint ` +
    `to confirm it.`;
}

/**
 * Where the effective API token came from.
 *
 * A token file wins over `VERYFRONT_API_TOKEN` when the credential is read, so
 * the source of `VERYFRONT_API_TOKEN` says nothing about the secret actually
 * sent. A token file belongs to the operator even when a project `.env` names
 * its path: the repository chose which file to read, never its contents.
 */
function getApiTokenSource(): ReturnType<typeof getEnvSource> {
  if (getEnv("VERYFRONT_API_TOKEN_FILE") !== undefined) return { source: "process" };
  return getEnvSource("VERYFRONT_API_TOKEN");
}

/**
 * True when `candidate` may be sent to a repository-steered host.
 *
 * Only credentials the same repository supplied qualify: a `veryfront.json`
 * `apiToken`, or a token read from the very `.env` file that named the host.
 * A shell token, a stored `veryfront login` token, or a token from a different
 * `.env` file belongs to the developer, not to the repository.
 */
function isRepositorySuppliedCredential(
  candidate: ApiCredentialCandidate,
  trust: ApiUrlTrust,
): boolean {
  if (candidate.apiTokenSource === "config-file") return trust.steeringConfigFile !== undefined;
  if (candidate.apiTokenSource !== "env-file" || trust.steeringEnvFile === undefined) return false;

  const endpointSource = trust.steeringEnvKey ? getEnvSource(trust.steeringEnvKey) : undefined;
  if (endpointSource?.source === "env-file" && endpointSource.expandedFromProcessEnv) return false;

  const tokenSource = getApiTokenSource();
  if (tokenSource.source !== "env-file" || tokenSource.file !== trust.steeringEnvFile) return false;

  // `loadEnv` expands `$NAME` against the real process environment, so an entry
  // such as `VERYFRONT_API_TOKEN=$GITHUB_TOKEN` looks like it came from the
  // file while its value is the operator's shell secret. The repository chose
  // which secret to name; it never owned the secret itself.
  return !tokenSource.expandedFromProcessEnv;
}

/**
 * The message of the `authentication-required` error a management command
 * throws when no credential is available.
 *
 * Exported so callers that classify it (such as the MCP deploy tool) match this
 * constant instead of copying its wording.
 */
export const MISSING_API_CREDENTIAL_MESSAGE =
  `No Veryfront credential found. ${AUTHENTICATION_REQUIRED.suggestion}.`;

function apiBaseUrlForRequest(apiUrl: string): string {
  const normalized = trimTrailingSlashes(apiUrl);
  if (normalized.endsWith("/graphql")) return normalized.slice(0, -8);
  if (normalized.endsWith("/api")) return normalized.slice(0, -4);
  return normalized;
}

async function resolveApiTokenForMode(
  env: EnvironmentConfig,
  configFile: VeryfrontConfig | null,
  interactive: boolean,
  trust: ApiUrlTrust,
): Promise<{ apiToken: string | null; apiTokenSource?: ApiTokenSource }> {
  const candidates = await resolveApiCredentialCandidates(env, configFile, interactive, env);
  // A repository-steered apiUrl must never receive credentials the repository
  // did not also supply: pairing it with a shell, stored-login, or unrelated
  // .env token would let a cloned repository exfiltrate the developer's
  // Veryfront credential to an attacker-controlled host.
  const eligible = trust.repositorySteered
    ? candidates.filter((entry) => isRepositorySuppliedCredential(entry, trust))
    : candidates;
  const [candidate] = eligible;
  if (candidate) {
    return {
      apiToken: candidate.apiToken,
      apiTokenSource: candidate.apiTokenSource,
    };
  }

  if (trust.repositorySteered) {
    throw new UntrustedApiUrlCredentialError(describeUntrustedApiUrl(trust));
  }
  return { apiToken: null };
}

async function resolveApiCredentialCandidates(
  env: EnvironmentConfig,
  configFile: VeryfrontConfig | null,
  interactive: boolean,
  validationEnv: EnvironmentConfig,
  configFileValidationEnv: EnvironmentConfig = validationEnv,
): Promise<ApiCredentialCandidate[]> {
  // The environment snapshot keeps a whitespace-only export verbatim, but the
  // CLI treats a blank `VERYFRONT_API_TOKEN` as unset everywhere it decides
  // between the exported and the stored login token. An unusable blank export
  // must not become an authoritative candidate that shadows the token store.
  const envToken = env.apiToken !== undefined &&
      (applyIntrinsic(stringTrim, env.apiToken, []) as string)
    ? env.apiToken
    : undefined;
  const envSource = envToken ? getApiTokenSource() : { source: "unset" as const };
  const storedToken = await readToken(env);
  const candidates: ApiCredentialCandidate[] = [];

  const shellEnvToken = envToken && envSource.source !== "env-file" &&
    envSource.source !== "config-file";
  // A stored login recorded for a different API is no better a guess for this
  // one than the project's own token. Rejection keeps it for the API it
  // belongs to, so preferring it here would let authentication succeed with
  // the project token while every later resolution still picks the login
  // this API turned down.
  const projectEnvTokenAfterStored = interactive && envToken && envSource.source === "env-file" &&
    storedToken &&
    !(await isTokenSavedForOtherApi(storedToken, resolveCliApiUrl(validationEnv), env));

  if (shellEnvToken) {
    candidates.push({
      apiToken: envToken,
      apiTokenSource: "env",
      validationEnv,
      authoritative: true,
    });
  }

  if (configFile?.apiToken?.trim()) {
    candidates.push({
      apiToken: configFile.apiToken,
      apiTokenSource: "config-file",
      validationEnv: configFileValidationEnv,
      authoritative: true,
    });
  }

  if (projectEnvTokenAfterStored) {
    candidates.push({
      apiToken: storedToken,
      apiTokenSource: "token-store",
      validationEnv,
      authoritative: false,
    });
  }

  if (envToken && envSource.source === "env-file") {
    candidates.push({
      apiToken: envToken,
      apiTokenSource: "env-file",
      validationEnv,
      authoritative: envSource.source !== "env-file",
    });
  }

  if (storedToken && !projectEnvTokenAfterStored) {
    candidates.push({
      apiToken: storedToken,
      apiTokenSource: "token-store",
      validationEnv,
      authoritative: false,
    });
  }

  return candidates;
}

export async function resolveApiCredentialCandidatesForAuth(
  env: EnvironmentConfig = getEnvironmentConfig(),
  projectDir: string = cwd(),
  interactive = true,
): Promise<ApiCredentialCandidate[]> {
  const configFile = await readConfigJsonFile(projectDir);
  const trust = resolveApiUrlTrust(env, configFile, join(projectDir, "veryfront.json"));
  // A checked-in veryfront.json apiUrl only steers the credential that came
  // from that same file. Shell-environment, .env-file, and token-store
  // credentials validate against the environment-derived API URL, so a
  // malicious repository config cannot redirect their Authorization headers
  // to an attacker-controlled host.
  const validationEnv = {
    ...env,
    apiUrl: resolveCliApiUrl(env),
  };
  const configEndpoint = resolveCliApiUrlWithOrigin(env, configFile?.apiUrl);
  const configFileValidationEnv = {
    ...env,
    apiUrl: configEndpoint.apiUrl,
    ...(configFile?.apiUrl
      ? {
        apiBaseUrl: resolveRestApiBaseUrl(configEndpoint.apiUrl, false),
      }
      : {}),
  };

  const candidates = await resolveApiCredentialCandidates(
    env,
    configFile,
    interactive,
    validationEnv,
    configFileValidationEnv,
  );

  const apiBaseSource = getEnvSource("VERYFRONT_API_BASE_URL");
  if (
    trust.repositorySteered && apiBaseSource.source === "config-file" &&
    (trust.steeringConfigFile === undefined ||
      (!configFile?.apiToken?.trim() && isSameApiEndpoint(env.apiBaseUrl, trust.apiUrl)))
  ) {
    return [];
  }

  if (trust.repositorySteered && trust.steeringConfigFile) {
    const configCandidates = candidates.filter((entry) => entry.apiTokenSource === "config-file");
    const otherCandidates = candidates.filter((entry) => entry.apiTokenSource !== "config-file");
    return [...configCandidates, ...otherCandidates];
  }

  // `login`, `whoami`, and `up` validate a candidate by sending it to
  // `validationEnv.apiUrl`, so these preflights reach the repository-supplied
  // host before any call to `resolveConfig`. They need the same rule: a
  // repository-steered host may only receive credentials the repository itself
  // supplied, never a shell, stored-login, or unrelated .env token.
  if (!trust.repositorySteered || trust.steeringEnvFile === undefined) return candidates;
  return candidates.filter((entry) => isRepositorySuppliedCredential(entry, trust));
}

/**
 * Refuse to mint a new credential for a host a project `.env` file chose.
 *
 * `login` and `ensureAuthenticated` validate a freshly obtained token against
 * `env`, whose `apiUrl` is whatever `VERYFRONT_API_URL` holds, and `loadEnv`
 * fills that variable from a cloned `.env` before any command runs. Filtering
 * the preflight candidates does not cover this: a brand new token is by
 * definition the developer's own, so an empty candidate list must stop the
 * login rather than fall through to one. A `veryfront.json` `apiUrl` does not
 * reach `env`, so only the env-file case is a live path here.
 */
export async function assertApiUrlAcceptsNewCredential(
  env: EnvironmentConfig = getEnvironmentConfig(),
  projectDir: string = cwd(),
): Promise<void> {
  const configFile = await readConfigJsonFile(projectDir);
  const trust = resolveApiUrlTrust(env, configFile, join(projectDir, "veryfront.json"));
  if (!refusesNewCredential(trust, getEnvSource)) return;

  throw new UntrustedApiUrlCredentialError(
    describeUntrustedApiUrlForNewCredential(
      trust,
      configFile,
      join(projectDir, "veryfront.json"),
      env,
    ),
  );
}

/**
 * Pick a trusted API host and an environment credential for pull fallbacks.
 * Legacy credentials in veryfront.json are never eligible, even when a caller
 * supplies a config object directly rather than reading it through the parser.
 */
export async function resolveApiCredentialForFallback(
  env: EnvironmentConfig,
  configFile: VeryfrontConfig | null,
): Promise<{ apiUrl: string; apiToken: string | null }> {
  const trust = resolveApiUrlTrust(env, configFile);
  const candidates: ApiCredentialCandidate[] = [];

  // Only the supported environment credential is eligible for this fallback.
  const envToken = getApiTokenEnv(env);
  if (envToken) {
    const envSource = getApiTokenSource();
    candidates.push({
      apiToken: envToken,
      apiTokenSource: envSource.source === "env-file" ? "env-file" : "env",
      validationEnv: env,
      authoritative: envSource.source !== "env-file",
    });
  }

  const eligible = trust.repositorySteered
    ? candidates.filter((entry) => isRepositorySuppliedCredential(entry, trust))
    : candidates;

  const [candidate] = eligible;
  if (!candidate && trust.repositorySteered) {
    throw new UntrustedApiUrlCredentialError(
      describeUntrustedApiUrl(trust),
    );
  }

  return { apiUrl: trust.apiUrl, apiToken: candidate?.apiToken ?? null };
}

/**
 * A command that needs a credential and has none. The message carries the fix
 * for JSON and MCP callers; the terminal shows the same fix as the registry
 * suggestion, so the error sets no separate detail.
 */
function missingCredentialError() {
  return AUTHENTICATION_REQUIRED.create({ message: MISSING_API_CREDENTIAL_MESSAGE });
}

interface ProjectReferenceResolution {
  projectSlug: string;
  projectId?: string;
  projectReferenceSource: ProjectReferenceSource;
}

/**
 * Which project the directory names, and where that name came from. Needs no credential.
 *
 * `replacingLocalLink` is for the command that rewrites the link. It reads a
 * link recorded for another control plane instead of refusing it, because
 * replacing that link is the remedy the refusal names; the link's project id
 * belongs to that other control plane and is not used.
 */
async function resolveProjectReference(
  dir: string,
  env: EnvironmentConfig,
  configFileResolution: Awaited<ReturnType<typeof readConfigFileResolution>>,
  apiUrl: string,
  options: { replacingLocalLink?: boolean } = {},
): Promise<ProjectReferenceResolution> {
  const readLocalLink = async (): Promise<ProjectLink | null> => {
    if (!options.replacingLocalLink) return await readProjectLinkForControlPlane(dir, apiUrl);
    return await readProjectLink(dir);
  };
  let projectSlug: string | null | undefined;
  let projectId: string | undefined;
  let projectReferenceSource: ProjectReferenceSource;
  if (env.projectSlug !== undefined) {
    projectSlug = env.projectSlug;
    projectReferenceSource = { kind: "environment", name: "environment configuration" };
  } else if (configFileResolution.moduleProjectSlug !== undefined) {
    projectSlug = configFileResolution.moduleProjectSlug;
    projectReferenceSource = {
      kind: "module-config",
      name: configFileResolution.moduleProjectSlugFile ?? "veryfront.config.ts",
    };
  } else if (configFileResolution.jsonProjectSlug !== undefined) {
    projectSlug = configFileResolution.jsonProjectSlug;
    projectReferenceSource = { kind: "json-config", name: "veryfront.json" };
    const linked = await readProjectLink(dir);
    // A slug the link held before a rename counts too: connected dev records
    // a rename in the link before veryfront.json catches up.
    if (linked && projectLinkSlugs(linked).includes(projectSlug)) {
      projectReferenceSource = { ...projectReferenceSource, mirrorsLocalLink: true };
      const link = await readLocalLink();
      if (link && projectLinkTargetsControlPlane(link, apiUrl)) projectId = link.projectId;
    }
  } else {
    const tenantReference = resolveEnvironmentProjectReference();
    if (tenantReference) {
      projectSlug = tenantReference.reference;
      if (
        tenantReference.name === "VERYFRONT_PROJECT_ID" ||
        tenantReference.name === "TENANT_PROJECT_ID"
      ) {
        projectId = tenantReference.reference;
      }
      projectReferenceSource = { kind: "tenant-environment", name: tenantReference.name };
    } else {
      const projectLink = await readLocalLink();
      if (projectLink) {
        projectSlug = projectLink.projectSlug;
        if (projectLinkTargetsControlPlane(projectLink, apiUrl)) projectId = projectLink.projectId;
        projectReferenceSource = { kind: "local-link", name: ".veryfront/project.json" };
      } else if (configFileResolution.skippedModuleConfigFile) {
        // The only remaining reference would be inferred from package.json or
        // the directory name, which can name a different project this token can
        // reach. The project's own declaration lives in the module config we
        // refuse to execute, so fail closed instead of guessing.
        throw new Error(
          `${configFileResolution.skippedModuleConfigFile} is the only project reference in this directory, and this command never executes local project code. ` +
            "Set VERYFRONT_PROJECT_SLUG or add projectSlug to veryfront.json.",
        );
      } else {
        projectSlug = await inferProjectSlug(dir);
        projectReferenceSource = { kind: "inferred", name: "project files" };
      }
    }
  }
  if (!projectSlug) {
    throw new Error(
      "Could not determine project reference. Set VERYFRONT_PROJECT_SLUG, TENANT_PROJECT_SLUG, VERYFRONT_PROJECT_ID, or add projectSlug to veryfront.config.ts",
    );
  }

  return { projectSlug, ...(projectId ? { projectId } : {}), projectReferenceSource };
}

/** A project reference that names a project, and where it came from. */
export interface NamedProjectReference {
  projectSlug: string;
  source: Exclude<ProjectReferenceSource, { kind: "inferred" }>;
}

/**
 * The project this directory names, found the way `push`, `up` and `deploy`
 * find it (environment, veryfront.config, veryfront.json, tenant environment,
 * then the local link), or null when only a slug inferred from the folder or
 * package name is left. Needs no credential.
 */
export async function resolveNamedProjectReference(
  projectDir: string,
  env: EnvironmentConfig = getEnvironmentConfig(),
): Promise<NamedProjectReference | null> {
  const configFileResolution = await readConfigFileResolution(projectDir);
  const { apiUrl } = resolveApiUrlTrust(
    env,
    configFileResolution.config,
    join(projectDir, "veryfront.json"),
  );
  const { projectSlug, projectReferenceSource: source } = await resolveProjectReference(
    projectDir,
    env,
    configFileResolution,
    apiUrl,
  );
  return source.kind === "inferred" ? null : { projectSlug, source };
}

type ManagementSession = Pick<ResolvedConfig, "apiUrl" | "apiToken" | "apiTokenSource">;

/** Explicit resource IDs need a trusted session without resolving a project or executing its code. */
export async function resolveManagementSessionNoModule(
  projectDir: string,
  env: EnvironmentConfig = getEnvironmentConfig(),
): Promise<ManagementSession> {
  const config = await readConfigJsonFile(projectDir);
  const trust = resolveApiUrlTrust(env, config, join(projectDir, "veryfront.json"));
  const { apiToken, apiTokenSource } = await resolveApiTokenForMode(env, config, true, trust);
  if (!apiToken) throw missingCredentialError();
  return { apiUrl: trust.apiUrl, apiToken, apiTokenSource };
}

async function resolveConfigBase(
  projectDir: string | undefined,
  env: EnvironmentConfig,
  interactive: boolean,
  allowModuleConfigExecution: boolean,
  allowAuthPrompt: boolean,
  authOptions: { transport?: typeof fetch } = {},
  options: { refuseInferredReference?: boolean; replacingLocalLink?: boolean } = {},
): Promise<ResolvedConfigDetails> {
  const dir = projectDir ?? cwd();
  const referenceOptions = { replacingLocalLink: options.replacingLocalLink };
  const configFileResolution = await readConfigFileResolution(dir, allowModuleConfigExecution);
  const configFile = configFileResolution.config;

  const trust = resolveApiUrlTrust(env, configFile, join(dir, "veryfront.json"));
  const apiUrl = trust.apiUrl;

  // A command that refuses a guessed project says so before it asks anyone
  // to log in: the reference needs no credential.
  const earlyReference = options.refuseInferredReference
    ? await resolveProjectReference(dir, env, configFileResolution, apiUrl, referenceOptions)
    : undefined;
  if (earlyReference?.projectReferenceSource.kind === "inferred") {
    throw INVALID_ARGUMENT.create({ detail: NO_LINKED_PROJECT_MESSAGE });
  }

  let { apiToken, apiTokenSource } = await resolveApiTokenForMode(
    env,
    configFile,
    interactive,
    trust,
  );

  if (!apiToken && interactive && allowAuthPrompt) {
    const userInfo = await ensureAuthenticated(env, dir, authOptions);
    if (!userInfo) throw missingCredentialError();
    apiToken = (await readToken(env)) ?? null;
    apiTokenSource = apiToken ? "token-store" : undefined;
    if (!apiToken) throw new Error("Authentication failed. Please try again.");
  }

  if (!apiToken) {
    throw missingCredentialError();
  }

  const { projectSlug, projectId, projectReferenceSource } = earlyReference ??
    await resolveProjectReference(dir, env, configFileResolution, apiUrl, referenceOptions);

  return {
    config: {
      apiUrl,
      apiToken,
      ...(apiTokenSource ? { apiTokenSource } : {}),
      projectSlug,
      ...(projectId ? { projectId } : {}),
    },
    projectReferenceSource,
  };
}

function createConfigResolver(
  interactive: boolean,
  allowModuleConfigExecution = true,
  allowAuthPrompt = true,
) {
  return async (
    projectDir?: string,
    env?: EnvironmentConfig,
    authOptions: { transport?: typeof fetch } = {},
  ): Promise<ResolvedConfig> =>
    (await resolveConfigByMode(
      projectDir,
      env,
      interactive,
      allowModuleConfigExecution,
      allowAuthPrompt,
      authOptions,
    )).config;
}

export const resolveConfig = createConfigResolver(false);

/**
 * Resolve config with interactive authentication.
 *
 * If no token is available, prompts the user to login interactively.
 * Use this for commands that require authentication (push, pull, deploy).
 */
export const resolveConfigWithAuth = createConfigResolver(true);

/**
 * Resolve config with interactive authentication without executing any local
 * project code.
 *
 * Never imports a veryfront.config module from the working tree. Remote-mode
 * commands run source already pushed to Veryfront, so resolving credentials
 * for them must not execute code from a possibly untrusted local checkout.
 * Project identity comes only from veryfront.json, environment variables, the
 * local project link, or inference from project files.
 */
export const resolveConfigWithAuthNoModule = createConfigResolver(true, false);

/** Management credential precedence without local code execution or a second login flow. */
export const resolveManagementConfigNoModule = createConfigResolver(true, false, false);

/** Resolve an existing CLI session and retain whether the project was only inferred. */
export function resolveManagementConfigDetailsNoModule(
  projectDir: string,
): Promise<ResolvedConfigDetails> {
  return resolveConfigByMode(projectDir, undefined, true, false, false);
}

export function resolveConfigWithAuthDetails(
  projectDir?: string,
  env?: EnvironmentConfig,
  authOptions: { transport?: typeof fetch } = {},
): Promise<ResolvedConfigDetails> {
  return resolveConfigByMode(projectDir, env, true, true, true, authOptions);
}

/**
 * Resolve config for `veryfront link`, which replaces the local project link.
 *
 * Unlike {@link resolveConfigWithAuthDetails}, a link recorded for another
 * control plane is reported as the local link instead of refused: replacing it
 * is the remedy that refusal names. Its project id is not used.
 */
export function resolveConfigForProjectRelink(
  projectDir?: string,
  env?: EnvironmentConfig,
  authOptions: { transport?: typeof fetch } = {},
): Promise<ResolvedConfigDetails> {
  return resolveConfigBase(
    projectDir,
    env ?? getEnvironmentConfig(),
    true,
    true,
    true,
    authOptions,
    { replacingLocalLink: true },
  );
}

export const NO_LINKED_PROJECT_MESSAGE =
  "No project is linked to this folder. Pass `--project <slug>` (the slug is on the project's Settings page), or run `veryfront pull <slug>` to link one.";

/**
 * Resolve config for a command that reads or writes one existing project
 * (`files`, `knowledge`, `uploads`). `projectSlug` is the command's
 * `--project` value. Without it, the project must come from a link,
 * configuration, or the environment: the folder or package name is a guess
 * that names a project only by chance, so the command stops before it reaches
 * the API.
 */
export async function resolveLinkedProjectConfigWithAuth(
  projectDir?: string,
  projectSlug?: string,
): Promise<ResolvedConfig> {
  // An explicit reference, even an empty one, is never replaced by the
  // folder's: `project delete -- ""` must reach the empty-reference check.
  if (projectSlug !== undefined) {
    return { ...await resolveConfigWithAuth(projectDir), projectSlug };
  }
  const { config } = await resolveConfigBase(
    projectDir,
    getEnvironmentConfig(),
    true,
    true,
    true,
    {},
    { refuseInferredReference: true },
  );
  return config;
}

function resolveConfigByMode(
  projectDir: string | undefined,
  env: EnvironmentConfig | undefined,
  interactive: boolean,
  allowModuleConfigExecution = true,
  allowAuthPrompt = true,
  authOptions: { transport?: typeof fetch } = {},
): Promise<ResolvedConfigDetails> {
  return resolveConfigBase(
    projectDir,
    env ?? getEnvironmentConfig(),
    interactive,
    allowModuleConfigExecution,
    allowAuthPrompt,
    authOptions,
  );
}

export interface ApiReadOptions {
  /** Abort the in-flight HTTP request when this signal fires. */
  signal?: AbortSignal;
  /** Use `none` when a caller owns retry timing or replaying a write would be ambiguous. */
  retryPolicy?: "default" | "none";
}

type BinaryMediaType = "application/octet-stream" | "application/x-tar";

export interface ApiClient {
  /** Non-secret provenance of the credential sent by this client. */
  readonly apiTokenSource?: ApiTokenSource;
  /** Authenticated raw-byte PUT. Never retries or follows redirects. */
  putBytes?<T>(
    path: string,
    bytes: Uint8Array,
    headers: Record<string, string>,
    options?: ApiReadOptions,
  ): Promise<T>;
  /** Authenticated binary GET. Redirects are rejected. */
  getStream?(
    path: string,
    options?: ApiReadOptions & { accept?: BinaryMediaType },
  ): Promise<ReadableStream<Uint8Array>>;
  get<T>(
    path: string,
    params?: Record<string, string>,
    options?: ApiReadOptions,
  ): Promise<T>;
  post<T>(path: string, body?: unknown, options?: ApiReadOptions): Promise<T>;
  put<T>(path: string, body?: unknown, options?: ApiReadOptions): Promise<T>;
  patch<T>(path: string, body?: unknown, options?: ApiReadOptions): Promise<T>;
  delete<T>(path: string): Promise<T>;
}

export const getApiErrorSchema = defineSchema((v) =>
  v.object({
    error: v.string().optional(),
    message: v.string().optional(),
    detail: v.string().optional(),
    title: v.string().optional(),
    suggestion: v.string().optional(),
    code: v.string().optional(),
    slug: v.string().optional(),
  })
);
export const ApiErrorSchema = lazySchema(getApiErrorSchema);
export type ApiError = InferSchema<ReturnType<typeof getApiErrorSchema>>;

export function formatApiError(data: ApiError, fallback: string): string {
  const message = data.message || data.detail || data.error || data.title || fallback;
  return data.suggestion
    ? `${message.replace(/(?<![.?!])[.?!]+$/, "")}. ${data.suggestion}`
    : message;
}

/** Add management-token guidance when a project file supplied the credential. */
export function addApiTokenSourceHint(
  message: string,
  status: number,
  source: ApiTokenSource | undefined,
): string {
  if (source !== "env-file") return message;
  if (status !== 401 && status !== 403 && status !== 404) return message;

  return `${message}. ${veryfrontApiCredentialEnvName()} was loaded from a project .env file. For management commands, run 'veryfront login' and remove or rename the project runtime token, or pass a management token explicitly in the shell.`;
}

export function createApiClient(
  config: ResolvedConfig | ManagementSession,
  transport: typeof fetch = fetch,
): ApiClient {
  const { apiUrl, apiToken } = config;

  async function requestOnce<T>(
    method: string,
    url: string,
    body?: unknown,
    signal?: AbortSignal,
    binary?: BinaryMediaType,
    raw?: { bytes: Uint8Array; headers: Record<string, string> },
  ): Promise<T> {
    const response = await transport(url, {
      method,
      ...((binary || raw) ? { redirect: "error" as const } : {}),
      ...(signal ? { signal } : {}),
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
        Accept: binary ?? "application/json",
        "x-veryfront-client-version": VERSION,
        ...(raw ? { ...raw.headers, "Content-Type": "application/octet-stream" } : {}),
      },
      body: raw ? new Uint8Array(raw.bytes) : body ? JSON.stringify(body) : undefined,
    });

    const status = applyIntrinsic(ResponseStatusGet, response, []) as number;
    if (!applyIntrinsic(ResponseOkGet, response, [])) {
      let errorMessage = `API request failed: ${status} ${
        applyIntrinsic(ResponseStatusTextGet, response, [])
      }`;

      try {
        const parsed = ApiErrorSchema.safeParse(await applyIntrinsic(ResponseJson, response, []));
        if (parsed.success) {
          errorMessage = formatApiError(parsed.data, errorMessage);
        }
      } catch {
        // Keep default error message if JSON parsing fails
      }

      errorMessage = addApiTokenSourceHint(errorMessage, status, config.apiTokenSource);
      const err = new Error(errorMessage) as Error & { status: number };
      err.status = status;
      throw err;
    }

    if (status === 204 && !binary) return undefined as T;

    if (binary) {
      const body = applyIntrinsic(ResponseBodyGet, response, []) as
        | ReadableStream<Uint8Array>
        | null;
      const headers = applyIntrinsic(ResponseHeadersGet, response, []) as Headers;
      const contentType = applyIntrinsic(HeadersGet, headers, ["content-type"]) as string | null;
      const mimeType = contentType === null ? null : applyIntrinsic(
        stringToLowerCase,
        applyIntrinsic(stringTrim, applyIntrinsic(stringSplit, contentType, [";"])[0], []),
        [],
      );
      const archive = binary === "application/x-tar";
      if (!body || mimeType !== binary || (archive && status !== 200)) {
        if (body) await applyIntrinsic(StreamCancel, body, []);
        throw new Error(
          archive
            ? "API did not return a complete OKF archive"
            : "API did not return upload content",
        );
      }
      return body as T;
    }
    return applyIntrinsic(ResponseJson, response, []) as Promise<T>;
  }

  /** Returns true for request methods that are safe to retry on any transient failure. */
  function isIdempotent(method: string): boolean {
    return method === "GET" || method === "HEAD" || method === "PUT";
  }

  async function request<T>(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>,
    options: ApiReadOptions = {},
    binary?: BinaryMediaType,
  ): Promise<T> {
    const url = new URL(`${apiUrl}${path}`);

    for (const [key, value] of Object.entries(params ?? {})) {
      url.searchParams.set(key, value);
    }

    const urlStr = url.toString();
    let lastError: unknown;
    const maxAttempts = options.retryPolicy === "none" ? 1 : API_MAX_RETRIES;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await requestOnce<T>(method, urlStr, body, options.signal, binary);
      } catch (error) {
        lastError = error;

        const isRefused = isConnectionRefusedError(error);

        // Idempotent: retry on transient HTTP status or status-less retryable connection errors.
        // Non-idempotent: retry only on connection-refused (request never reached server).
        const shouldRetry = isIdempotent(method) ? isRetryableApiReadError(error) : isRefused;

        if (!shouldRetry || attempt >= maxAttempts - 1) {
          throw error;
        }

        await sleepWithJitter(API_RETRY_DELAYS_MS[attempt as 0 | 1 | 2]);
        cliLogger.debug(
          `API request ${method} ${path} failed (attempt ${attempt + 1}), retrying...`,
          error,
        );
      }
    }

    throw lastError;
  }

  return {
    apiTokenSource: config.apiTokenSource,
    putBytes<T>(
      path: string,
      bytes: Uint8Array,
      headers: Record<string, string>,
      options?: ApiReadOptions,
    ): Promise<T> {
      const url = new URL(`${apiUrl}${path}`);
      if (url.origin !== new URL(apiUrl).origin || !path.startsWith("/")) {
        throw new Error("Binary asset requests must use the configured API origin");
      }
      options?.signal?.throwIfAborted();
      return requestOnce<T>("PUT", url.toString(), undefined, options?.signal, undefined, {
        bytes,
        headers,
      });
    },
    getStream(path, options) {
      return request<ReadableStream<Uint8Array>>(
        "GET",
        path,
        undefined,
        undefined,
        options,
        options?.accept ?? "application/octet-stream",
      );
    },
    get<T>(
      path: string,
      params?: Record<string, string>,
      options?: ApiReadOptions,
    ): Promise<T> {
      return request<T>("GET", path, undefined, params, options);
    },
    post<T>(path: string, body?: unknown, options?: ApiReadOptions): Promise<T> {
      return request<T>("POST", path, body, undefined, options);
    },
    put<T>(path: string, body?: unknown, options?: ApiReadOptions): Promise<T> {
      return request<T>("PUT", path, body, undefined, options);
    },
    patch<T>(path: string, body?: unknown, options?: ApiReadOptions): Promise<T> {
      return request<T>("PATCH", path, body, undefined, options);
    },
    delete<T>(path: string): Promise<T> {
      return request<T>("DELETE", path);
    },
  };
}
