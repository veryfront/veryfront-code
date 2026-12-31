import { CONFIG_INVALID } from "#veryfront/errors";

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

const objectKeys = Object.keys;
const isArray = Array.isArray;

function readSettings(value: unknown, path: string, known: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || isArray(value)) {
    throw CONFIG_INVALID.create({ detail: `Agent "${path}" must be an object.` });
  }
  const keys = objectKeys(value);
  for (let index = 0; index < keys.length; index++) {
    if (keys[index] !== known) {
      throw CONFIG_INVALID.create({
        detail: `Agent "${path}" has an unknown setting "${keys[index]}". Use "${known}".`,
      });
    }
  }
  return value as Record<string, unknown>;
}

/**
 * Check an authored `security` value and return a copy of it. A setting that is
 * misspelled or has the wrong type is an error: ignoring it would leave
 * streamed answers unmasked for an author who asked for masking.
 */
export function parseAgentSecurityConfig(
  security: unknown,
): false | AgentSecurityConfig | undefined {
  if (security === undefined || security === false) return security;
  if (security === null || typeof security !== "object" || isArray(security)) {
    throw CONFIG_INVALID.create({
      detail:
        'Agent "security" must be false or an object such as { output: { filterStreamedPII: true } }.',
    });
  }
  const { output } = readSettings(security, "security", "output");
  if (output === undefined) return {};
  const { filterStreamedPII } = readSettings(output, "security.output", "filterStreamedPII");
  if (filterStreamedPII === undefined) return { output: {} };
  if (typeof filterStreamedPII !== "boolean") {
    throw CONFIG_INVALID.create({
      detail: 'Agent "security.output.filterStreamedPII" must be true or false.',
    });
  }
  return { output: { filterStreamedPII } };
}

/** Whether streamed answers are masked. Off unless the agent switches it on. */
export function filtersStreamedPII(security: unknown): boolean {
  const parsed = parseAgentSecurityConfig(security);
  return parsed ? parsed.output?.filterStreamedPII === true : false;
}
