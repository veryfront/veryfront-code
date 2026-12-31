import { CONFIG_INVALID } from "#veryfront/errors";
import { agentLogger } from "#veryfront/utils/logger/index.ts";

/** Default protections an agent can adjust. */
export interface AgentSecurityConfig {
  /** Output settings. */
  output?: {
    /**
     * Mask personal data in streamed answers before they are delivered and saved.
     * Complete answers from `generate()` are masked either way.
     *
     * @default false
     */
    filterStreamedPII?: boolean;
  };
}

const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const isArray = Array.isArray;
const MAX_REPORTED_KEYS = 5;
const MAX_REMEMBERED_WARNINGS = 1_000;
/** Runtimes are often rebuilt per request, so remember what was reported. */
const reportedWarnings = new Set<string>();

function isSettings(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !isArray(value);
}

function unknownKeys(value: Record<string, unknown>, path: string, known: string): string[] {
  return objectKeys(value).filter((key) => key !== known)
    .slice(0, MAX_REPORTED_KEYS).map((key) => `${path}.${key.slice(0, 64)}`);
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
): { config: false | AgentSecurityConfig | undefined; ignored: string[] } {
  if (security === undefined || security === false) return { config: security, ignored: [] };
  if (!isSettings(security)) return { config: undefined, ignored: ["security"] };
  const ignored = unknownKeys(security, "security", "output");
  const output = objectHasOwn(security, "output") ? security.output : undefined;
  if (output === undefined) return { config: undefined, ignored };
  if (!isSettings(output)) return { config: undefined, ignored: [...ignored, "security.output"] };
  ignored.push(...unknownKeys(output, "security.output", "filterStreamedPII"));
  const filterStreamedPII = objectHasOwn(output, "filterStreamedPII")
    ? output.filterStreamedPII
    : undefined;
  if (filterStreamedPII === undefined) return { config: undefined, ignored };
  if (typeof filterStreamedPII !== "boolean") {
    throw CONFIG_INVALID.create({
      detail: 'Agent "security.output.filterStreamedPII" must be true or false.',
    });
  }
  return { config: { output: { filterStreamedPII } }, ignored };
}

/**
 * Normalize an authored `security` value and warn once about ignored settings.
 * The normalized value carries none of them, so later stages stay silent.
 */
export function normalizeAgentSecurityConfig(
  security: unknown,
  agentId: string,
): false | AgentSecurityConfig | undefined {
  const { config, ignored } = readAgentSecurityConfig(security);
  if (ignored.length > 0) {
    const warning =
      `Agent "${agentId}" has security settings that have no effect: ${ignored.join(", ")}. ` +
      "To mask streamed answers, set security.output.filterStreamedPII to true.";
    if (!reportedWarnings.has(warning)) {
      if (reportedWarnings.size >= MAX_REMEMBERED_WARNINGS) reportedWarnings.clear();
      reportedWarnings.add(warning);
      agentLogger.warn(warning);
    }
  }
  return config;
}
