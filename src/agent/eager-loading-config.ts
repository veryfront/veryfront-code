import { CONFIG_INVALID } from "#veryfront/errors";

/**
 * Authored eager-loading fields and the deprecated startup fields they replace.
 * The runtime reads only the startup fields, so every entry point resolves the
 * authored fields through {@link normalizeEagerLoadingConfig} first.
 */
export type EagerLoadingConfigFields = {
  eagerSkills?: unknown;
  eagerTools?: unknown;
  optionalEagerTools?: unknown;
  bootstrapSkill?: unknown;
  bootstrapTools?: unknown;
  optionalBootstrapTools?: unknown;
};

/** Maximum number of skills `eagerSkills` accepts. */
export const MAX_EAGER_SKILLS = 1;

const EAGER_FIELD_NAMES = ["eagerSkills", "eagerTools", "optionalEagerTools"] as const;

function sameStringList(left: unknown, right: unknown): boolean {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Resolve `eagerSkills` to the single startup skill the runtime loads. An empty
 * list selects no startup skill. More than one skill is rejected rather than
 * dropped, because the runtime loads exactly one skill root before the first
 * model call.
 */
function resolveEagerSkill(eagerSkills: unknown): string | undefined {
  if (!Array.isArray(eagerSkills)) {
    throw CONFIG_INVALID.create({ detail: "eagerSkills must be an array of skill IDs" });
  }
  if (eagerSkills.length > MAX_EAGER_SKILLS) {
    throw CONFIG_INVALID.create({ detail: "eagerSkills accepts at most one skill ID" });
  }
  if (eagerSkills.length === 0) return undefined;
  const skillId: unknown = eagerSkills[0];
  if (typeof skillId !== "string" || skillId.length === 0) {
    throw CONFIG_INVALID.create({ detail: "eagerSkills must be an array of skill IDs" });
  }
  return skillId;
}

function resolveToolList(
  eagerField: "eagerTools" | "optionalEagerTools",
  legacyField: "bootstrapTools" | "optionalBootstrapTools",
  eagerValue: unknown,
  legacyValue: unknown,
): unknown {
  if (eagerValue === undefined) return legacyValue;
  if (!Array.isArray(eagerValue)) {
    throw CONFIG_INVALID.create({ detail: `${eagerField} must be an array of tool names` });
  }
  if (legacyValue !== undefined && !sameStringList(eagerValue, legacyValue)) {
    throw CONFIG_INVALID.create({
      detail: `Set only one of ${eagerField} or the deprecated ${legacyField}`,
    });
  }
  return eagerValue;
}

/**
 * Resolve `eagerSkills`, `eagerTools` and `optionalEagerTools` to the startup
 * fields the runtime reads, and remove the authored eager fields.
 *
 * The eager fields are removed so that later copies of the config cannot
 * restore a startup selection that a `tools: false` selector or an internal
 * runtime step cleared. A config that sets none of them is returned unchanged.
 * Setting a field and its deprecated alias to different values is rejected.
 */
export function normalizeEagerLoadingConfig<T extends EagerLoadingConfigFields>(config: T): T {
  if (
    config.eagerSkills === undefined && config.eagerTools === undefined &&
    config.optionalEagerTools === undefined
  ) {
    return config;
  }

  let bootstrapSkill = config.bootstrapSkill;
  if (config.eagerSkills !== undefined) {
    const eagerSkill = resolveEagerSkill(config.eagerSkills);
    if (bootstrapSkill !== undefined && bootstrapSkill !== eagerSkill) {
      throw CONFIG_INVALID.create({
        detail: "Set only one of eagerSkills or the deprecated bootstrapSkill",
      });
    }
    bootstrapSkill = eagerSkill;
  }
  const bootstrapTools = resolveToolList(
    "eagerTools",
    "bootstrapTools",
    config.eagerTools,
    config.bootstrapTools,
  );
  const optionalBootstrapTools = resolveToolList(
    "optionalEagerTools",
    "optionalBootstrapTools",
    config.optionalEagerTools,
    config.optionalBootstrapTools,
  );

  const normalized: T = { ...config };
  if (Object.getPrototypeOf(config) === null) Object.setPrototypeOf(normalized, null);
  const fields: EagerLoadingConfigFields = normalized;
  for (const field of EAGER_FIELD_NAMES) delete fields[field];
  setOrDelete(fields, "bootstrapSkill", bootstrapSkill);
  setOrDelete(fields, "bootstrapTools", bootstrapTools);
  setOrDelete(fields, "optionalBootstrapTools", optionalBootstrapTools);
  return normalized;
}

function setOrDelete(
  fields: EagerLoadingConfigFields,
  field: "bootstrapSkill" | "bootstrapTools" | "optionalBootstrapTools",
  value: unknown,
): void {
  if (value === undefined) delete fields[field];
  else fields[field] = value;
}
