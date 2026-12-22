import { ensureBuiltinSchemaValidator } from "../../extensions/builtin-extensions.ts";
import { defineSchema } from "../../schemas/define.ts";
import { lazySchema } from "../../schemas/lazy.ts";

function parseBooleanFlag(value: string): boolean {
  return value === "true";
}

function splitAllowedOrigins(value: string): string[] {
  return value.split(",").map((origin) => origin.trim());
}

function buildVeryfrontMcpUrl(apiUrl: string): string {
  return `${apiUrl.replace(/(?<!\/)\/+$/, "")}/mcp`;
}

export type AgentServiceRegistrationMode = "auto" | "enabled" | "disabled";

/** Configuration used by agent service. */
export type AgentServiceConfig = {
  VERYFRONT_API_URL: string;
  VERYFRONT_PUBLIC_API_BASE_URL?: string;
  VERYFRONT_MCP_URL: string;
  VERYFRONT_API_TOKEN?: string;
  /**
   * The token file selector, when set. It makes the token file the credential,
   * so `VERYFRONT_API_KEY` is not read.
   */
  VERYFRONT_API_TOKEN_FILE?: string;
  VERYFRONT_PROJECT_ID?: string;
  VERYFRONT_AGENT_SERVICE_URL?: string;
  VERYFRONT_AGENT_SERVICE_KEY?: string;
  VERYFRONT_AGENT_SERVICE_CLIENT_ID?: string;
  VERYFRONT_AGENT_SERVICE_CLIENT_SECRET?: string;
  VERYFRONT_AGENT_SERVICE_REGISTRATION: AgentServiceRegistrationMode;
  VERYFRONT_AGENT_SERVICE_HEARTBEAT_INTERVAL_MS: number;
  VERYFRONT_AGENT_SERVICE_REGION?: string;
  VERYFRONT_MODEL_STREAM_FIRST_PROGRESS_TIMEOUT_MS?: number;
  VERYFRONT_MODEL_STREAM_SEMANTIC_IDLE_TIMEOUT_MS?: number;
  POD_NAME?: string;
  POD_UID?: string;
  POD_IP?: string;
  VERYFRONT_STUDIO_MCP_URL: string;
  VERYFRONT_ENABLE_DURABLE_INVOKE_AGENT: boolean;
  VERYFRONT_ENABLE_DURABLE_TASK: boolean;
  VERYFRONT_CONTEXT_COMPACTION_ENABLED: boolean;
  VERYFRONT_CONTEXT_COMPACTION_TOKEN_BUDGET: number;
  VERYFRONT_CONTEXT_COMPACTION_RESERVE_TOKENS: number;
  VERYFRONT_CONTEXT_COMPACTION_RECENT_TAIL_TOKENS: number;
  VERYFRONT_CONTEXT_COMPACTION_MINIMUM_RECENT_TURNS: number;
  VERYFRONT_CONTEXT_COMPACTION_MAX_SUMMARY_TOKENS: number;
  VERYFRONT_CONTEXT_COMPACTION_SUMMARY_INPUT_TOKENS: number;
  VERYFRONT_CONTEXT_COMPACTION_SUMMARY_MODEL?: string;
  NODE_ENV: "development" | "test" | "production";
  PORT: number;
  OAUTH_PUBLIC_KEY?: string;
  VERYFRONT_ALLOW_UNVERIFIED_SERVICE_JWT: boolean;
  SERVICE_ACCOUNT_VERYFRONT_SERVER_ID?: string;
  ALLOWED_ORIGINS: string[];
  OTEL_ENABLED: boolean;
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
};

/** Resolve inference egress from one parsed service-environment snapshot. */
export function resolveAgentServiceInferenceApiBaseUrl(
  config: Pick<AgentServiceConfig, "VERYFRONT_API_URL" | "VERYFRONT_PUBLIC_API_BASE_URL">,
): string {
  return config.VERYFRONT_PUBLIC_API_BASE_URL ?? config.VERYFRONT_API_URL;
}

/** A credential value, or undefined when it is unset or blank (empty or whitespace-only). */
const present = (value: string | undefined): string | undefined =>
  value?.trim() ? value : undefined;

/** Input payload for agent service config. */
export type AgentServiceConfigInput = Record<string, string | number | undefined>;

const getAgentServiceConfigSchema = defineSchema<AgentServiceConfig>((v) => {
  const booleanFlagSchema = v.string().default("false").transform(parseBooleanFlag);
  const agentServiceRegistrationModeInputSchema = v
    .enum(["auto", "enabled", "disabled", "true", "false"] as const)
    .default("auto")
    .transform((value) => {
      if (value === "true") return "enabled";
      if (value === "false") return "disabled";
      return value as AgentServiceRegistrationMode;
    });

  return v.object({
    VERYFRONT_API_URL: v.string().url().default("https://api.veryfront.com"),
    VERYFRONT_PUBLIC_API_BASE_URL: v.string().url().optional(),
    // Blank (empty or whitespace-only) reads as unset, as the CLI and SDK read it: see `present` below.
    VERYFRONT_API_TOKEN: v.string().optional(),
    // The name Veryfront tells users to set; the token wins when both are set (see `env-loader`).
    VERYFRONT_API_KEY: v.string().optional(),
    // Read only to tell whether a token file is the credential: then the key never stands in for it.
    VERYFRONT_API_TOKEN_FILE: v.string().optional(),
    VERYFRONT_PROJECT_ID: v.string().min(1).optional(),
    VERYFRONT_AGENT_SERVICE_URL: v.string().url().optional(),
    VERYFRONT_AGENT_SERVICE_KEY: v.string().min(1).max(128).optional(),
    VERYFRONT_AGENT_SERVICE_CLIENT_ID: v.string().optional(),
    VERYFRONT_AGENT_SERVICE_CLIENT_SECRET: v.string().optional(),
    VERYFRONT_AGENT_SERVICE_REGISTRATION: agentServiceRegistrationModeInputSchema,
    VERYFRONT_AGENT_SERVICE_HEARTBEAT_INTERVAL_MS: v.coerce.number().positive().default(30_000),
    VERYFRONT_AGENT_SERVICE_REGION: v.string().min(1).max(128).optional(),
    VERYFRONT_MODEL_STREAM_FIRST_PROGRESS_TIMEOUT_MS: v.coerce.number().int().positive().max(
      300_000,
    ).optional(),
    VERYFRONT_MODEL_STREAM_SEMANTIC_IDLE_TIMEOUT_MS: v.coerce.number().int().positive().max(
      300_000,
    ).optional(),
    POD_NAME: v.string().min(1).max(128).optional(),
    POD_UID: v.string().min(1).max(128).optional(),
    POD_IP: v.string().min(1).max(128).optional(),
    NODE_ENV: v.enum(["development", "test", "production"] as const).default("development"),
    PORT: v.coerce.number().default(3001),
    OAUTH_PUBLIC_KEY: v.string().optional(),
    VERYFRONT_ALLOW_UNVERIFIED_SERVICE_JWT: booleanFlagSchema,
    SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: v.string().min(1).optional(),
    VERYFRONT_STUDIO_MCP_URL: v.string().default(""),
    VERYFRONT_ENABLE_DURABLE_INVOKE_AGENT: booleanFlagSchema,
    VERYFRONT_ENABLE_DURABLE_TASK: booleanFlagSchema,
    VERYFRONT_CONTEXT_COMPACTION_ENABLED: v.string().default("true").transform(parseBooleanFlag),
    VERYFRONT_CONTEXT_COMPACTION_TOKEN_BUDGET: v.coerce.number().int().positive().default(180_000),
    VERYFRONT_CONTEXT_COMPACTION_RESERVE_TOKENS: v.coerce.number().int().nonnegative().default(
      32_000,
    ),
    VERYFRONT_CONTEXT_COMPACTION_RECENT_TAIL_TOKENS: v.coerce.number().int().positive().default(
      40_000,
    ),
    VERYFRONT_CONTEXT_COMPACTION_MINIMUM_RECENT_TURNS: v.coerce.number().int().positive().default(
      2,
    ),
    VERYFRONT_CONTEXT_COMPACTION_MAX_SUMMARY_TOKENS: v.coerce.number().int().positive().default(
      8_000,
    ),
    VERYFRONT_CONTEXT_COMPACTION_SUMMARY_INPUT_TOKENS: v.coerce.number().int().positive().default(
      64_000,
    ),
    VERYFRONT_CONTEXT_COMPACTION_SUMMARY_MODEL: v.string().min(1).optional(),
    // One default entry: the dev server has a single printed origin, and the
    // former second entry was an alias of this same loopback origin.
    ALLOWED_ORIGINS: v.string().default("http://localhost:3000"),
    OTEL_ENABLED: booleanFlagSchema,
    OTEL_EXPORTER_OTLP_ENDPOINT: v.string().optional(),
  }).transform((env) => ({
    VERYFRONT_API_URL: env.VERYFRONT_API_URL,
    VERYFRONT_PUBLIC_API_BASE_URL: env.VERYFRONT_PUBLIC_API_BASE_URL,
    VERYFRONT_MCP_URL: buildVeryfrontMcpUrl(env.VERYFRONT_API_URL),
    // Token first, then the key; any token file selector (a blank one included) is the credential, so no key.
    VERYFRONT_API_TOKEN: present(env.VERYFRONT_API_TOKEN) ??
      (env.VERYFRONT_API_TOKEN_FILE === undefined ? present(env.VERYFRONT_API_KEY) : undefined),
    VERYFRONT_API_TOKEN_FILE: env.VERYFRONT_API_TOKEN_FILE,
    VERYFRONT_PROJECT_ID: env.VERYFRONT_PROJECT_ID,
    VERYFRONT_AGENT_SERVICE_URL: env.VERYFRONT_AGENT_SERVICE_URL,
    VERYFRONT_AGENT_SERVICE_KEY: env.VERYFRONT_AGENT_SERVICE_KEY,
    VERYFRONT_AGENT_SERVICE_CLIENT_ID: present(env.VERYFRONT_AGENT_SERVICE_CLIENT_ID),
    VERYFRONT_AGENT_SERVICE_CLIENT_SECRET: present(env.VERYFRONT_AGENT_SERVICE_CLIENT_SECRET),
    VERYFRONT_AGENT_SERVICE_REGISTRATION: env.VERYFRONT_AGENT_SERVICE_REGISTRATION,
    VERYFRONT_AGENT_SERVICE_HEARTBEAT_INTERVAL_MS:
      env.VERYFRONT_AGENT_SERVICE_HEARTBEAT_INTERVAL_MS,
    VERYFRONT_AGENT_SERVICE_REGION: env.VERYFRONT_AGENT_SERVICE_REGION,
    VERYFRONT_MODEL_STREAM_FIRST_PROGRESS_TIMEOUT_MS:
      env.VERYFRONT_MODEL_STREAM_FIRST_PROGRESS_TIMEOUT_MS,
    VERYFRONT_MODEL_STREAM_SEMANTIC_IDLE_TIMEOUT_MS:
      env.VERYFRONT_MODEL_STREAM_SEMANTIC_IDLE_TIMEOUT_MS,
    POD_NAME: env.POD_NAME,
    POD_UID: env.POD_UID,
    POD_IP: env.POD_IP,
    VERYFRONT_STUDIO_MCP_URL: env.VERYFRONT_STUDIO_MCP_URL,
    VERYFRONT_ENABLE_DURABLE_INVOKE_AGENT: env.VERYFRONT_ENABLE_DURABLE_INVOKE_AGENT,
    VERYFRONT_ENABLE_DURABLE_TASK: env.VERYFRONT_ENABLE_DURABLE_TASK,
    VERYFRONT_CONTEXT_COMPACTION_ENABLED: env.VERYFRONT_CONTEXT_COMPACTION_ENABLED,
    VERYFRONT_CONTEXT_COMPACTION_TOKEN_BUDGET: env.VERYFRONT_CONTEXT_COMPACTION_TOKEN_BUDGET,
    VERYFRONT_CONTEXT_COMPACTION_RESERVE_TOKENS: env.VERYFRONT_CONTEXT_COMPACTION_RESERVE_TOKENS,
    VERYFRONT_CONTEXT_COMPACTION_RECENT_TAIL_TOKENS:
      env.VERYFRONT_CONTEXT_COMPACTION_RECENT_TAIL_TOKENS,
    VERYFRONT_CONTEXT_COMPACTION_MINIMUM_RECENT_TURNS:
      env.VERYFRONT_CONTEXT_COMPACTION_MINIMUM_RECENT_TURNS,
    VERYFRONT_CONTEXT_COMPACTION_MAX_SUMMARY_TOKENS:
      env.VERYFRONT_CONTEXT_COMPACTION_MAX_SUMMARY_TOKENS,
    VERYFRONT_CONTEXT_COMPACTION_SUMMARY_INPUT_TOKENS:
      env.VERYFRONT_CONTEXT_COMPACTION_SUMMARY_INPUT_TOKENS,
    VERYFRONT_CONTEXT_COMPACTION_SUMMARY_MODEL: env.VERYFRONT_CONTEXT_COMPACTION_SUMMARY_MODEL,
    NODE_ENV: env.NODE_ENV,
    PORT: env.PORT,
    OAUTH_PUBLIC_KEY: env.OAUTH_PUBLIC_KEY,
    VERYFRONT_ALLOW_UNVERIFIED_SERVICE_JWT: env.VERYFRONT_ALLOW_UNVERIFIED_SERVICE_JWT,
    SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: env.SERVICE_ACCOUNT_VERYFRONT_SERVER_ID,
    ALLOWED_ORIGINS: splitAllowedOrigins(env.ALLOWED_ORIGINS),
    OTEL_ENABLED: env.OTEL_ENABLED,
    OTEL_EXPORTER_OTLP_ENDPOINT: env.OTEL_EXPORTER_OTLP_ENDPOINT,
  }));
});

/** Zod schema for agent service config. */
export const agentServiceConfigSchema = lazySchema(getAgentServiceConfigSchema);

/** Zod schema for hosted agent service config. */
export const hostedAgentServiceConfigSchema = agentServiceConfigSchema;
/** Configuration used by hosted agent service. */
export type HostedAgentServiceConfig = AgentServiceConfig;
/** Input payload for hosted agent service config. */
export type HostedAgentServiceConfigInput = AgentServiceConfigInput;

/** Configuration used by parse agent service. */
export function parseAgentServiceConfig(
  input: AgentServiceConfigInput,
): AgentServiceConfig {
  ensureBuiltinSchemaValidator();
  return agentServiceConfigSchema.parse(input);
}

/** Configuration used by parse hosted agent service. */
export function parseHostedAgentServiceConfig(
  input: HostedAgentServiceConfigInput,
): HostedAgentServiceConfig {
  return parseAgentServiceConfig(input);
}
