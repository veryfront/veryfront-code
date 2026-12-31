import { CONFIG_INVALID } from "#veryfront/errors";
import { tryGetCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { agentLogger } from "#veryfront/utils/logger/index.ts";
import { getRequestContext } from "#veryfront/utils/logger/request-context.ts";

/** Default protections an agent can adjust. */
export interface AgentSecurityConfig {
  /** Output settings. */
  output?: {
    /**
     * Mask personal data in streamed answers before they are delivered and saved.
     * Complete answers from `generate()` are masked either way. Reasoning text
     * is never masked.
     *
     * With `true`, sub-agents that run inside this agent (`delegates`,
     * `invoke_agent`, agents used as tools) are masked too. A sub-agent can turn
     * this off for itself with `false`. A hosted run cannot read that from a saved
     * agent's code, and `security: false` has no effect in Markdown frontmatter, so
     * those sub-agents are masked. Older frameworks running a separate project run need their own setting.
     * A compatibility warning names those sub-agents.
     *
     * @default false
     */
    filterStreamedPII?: boolean;
  };
}

type SecuritySetting = false | AgentSecurityConfig | undefined;

const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const isArray = Array.isArray;
const MAX_REPORTED_KEYS = 5;
const MAX_REMEMBERED_WARNINGS = 1_000;
/** Runtimes are often rebuilt per request, so remember what was reported. */
const reportedWarnings = new Set<string>();

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !isArray(value);
}

/** An object literal, unlike a Map or a class instance. */
function isPlainObject(value: Record<string, unknown>): boolean {
  const prototype = getPrototypeOf(value);
  return prototype === null || getPrototypeOf(prototype) === null;
}

function unknownKeys(value: Record<string, unknown>, path: string, known: string): string[] {
  return objectKeys(value).filter((key) => key !== known)
    .slice(0, MAX_REPORTED_KEYS).map((key) => `${path}.${key.slice(0, 64)}`);
}

/**
 * Read the one known setting of an object and report everything else as ignored.
 * An inherited setting or a Map entry has no effect, so it is reported as well.
 */
function readSetting(
  container: Record<string, unknown>,
  path: string,
  key: string,
): { setting: PropertyDescriptor | undefined; ignored: string[] } {
  const ignored = unknownKeys(container, path, key);
  const setting = getOwnPropertyDescriptor(container, key);
  if (setting) return { setting, ignored };
  if (key in container) ignored.push(`${path}.${key}`);
  else if (!isPlainObject(container) && ignored.length === 0) ignored.push(path);
  return { setting, ignored };
}

/**
 * Read an authored `security` value.
 *
 * Only `false` and `output.filterStreamedPII` have a meaning. Any other value
 * keeps the default protections and is listed in `ignored`, so that agents that
 * already set one keep running. A wrong type for `filterStreamedPII` is an
 * error: ignoring it would leave answers unmasked for an author who asked for
 * masking.
 */
export function readAgentSecurityConfig(
  security: unknown,
): { config: SecuritySetting; ignored: string[] } {
  if (security === undefined || security === false) return { config: security, ignored: [] };
  if (!isObject(security)) return { config: undefined, ignored: ["security"] };
  const { setting, ignored } = readSetting(security, "security", "output");
  if (!setting) return { config: undefined, ignored };
  // A getter is not read: it could answer differently the next time.
  const isValue = objectHasOwn(setting, "value");
  if (!isValue || !isObject(setting.value)) {
    return { config: undefined, ignored: [...ignored, "security.output"] };
  }
  const output = readOutputConfig(setting.value);
  return { config: output.config, ignored: [...ignored, ...output.ignored] };
}

function readOutputConfig(
  output: Record<string, unknown>,
): { config: AgentSecurityConfig | undefined; ignored: string[] } {
  const { setting, ignored } = readSetting(output, "security.output", "filterStreamedPII");
  if (!setting) return { config: undefined, ignored };
  const filterStreamedPII: unknown = setting.value;
  if (objectHasOwn(setting, "value") && filterStreamedPII === undefined) {
    return { config: undefined, ignored: [...ignored, "security.output.filterStreamedPII"] };
  }
  if (typeof filterStreamedPII !== "boolean") {
    throw CONFIG_INVALID.create({
      detail: 'Agent "security.output.filterStreamedPII" must be true or false.',
    });
  }
  return { config: { output: { filterStreamedPII } }, ignored };
}

function activeProject(): string | undefined {
  const request = getRequestContext();
  return request?.projectId ?? request?.projectSlug ?? tryGetCacheKeyContext()?.projectId;
}

/** Whether streamed answers are masked, or `undefined` if the agent does not set it. */
export function readStreamMasking(
  security: SecuritySetting,
): boolean | undefined {
  return security === false ? false : security?.output?.filterStreamedPII;
}

/**
 * The `security` of a sub-agent. Without its own streaming setting it takes over
 * masking from the agent that starts it, and nothing else.
 */
export function withCallerStreamMasking(
  own: AgentSecurityConfig | undefined,
  caller: AgentSecurityConfig | undefined,
): AgentSecurityConfig | undefined {
  return readStreamMasking(own) === undefined && readStreamMasking(caller) === true
    ? { output: { filterStreamedPII: true } }
    : own;
}

/** Log a warning about an agent once per project. */
export function warnAboutAgentSecurityOnce(
  agentId: string,
  detail: string,
  projectId: string | undefined = activeProject(),
): void {
  const warning = `Agent "${agentId}" ${detail}`;
  const key = JSON.stringify([projectId ?? null, warning]);
  if (reportedWarnings.has(key)) return;
  if (reportedWarnings.size >= MAX_REMEMBERED_WARNINGS) reportedWarnings.clear();
  reportedWarnings.add(key);
  agentLogger.warn(warning, projectId === undefined ? undefined : { project_id: projectId });
}

/**
 * Normalize an authored `security` value and warn once about ignored settings.
 * The normalized value carries none of them, so later stages stay silent.
 */
export function normalizeAgentSecurityConfig(
  security: unknown,
  agentId: string,
  projectId?: string,
): false | AgentSecurityConfig | undefined {
  const { config, ignored } = readAgentSecurityConfig(security);
  if (ignored.length > 0) {
    warnAboutAgentSecurityOnce(
      agentId,
      `has security settings that have no effect: ${ignored.join(", ")}. ` +
        "To mask streamed answers, set security.output.filterStreamedPII to true.",
      projectId,
    );
  }
  return config;
}
