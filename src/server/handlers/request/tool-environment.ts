import { getEnv } from "#veryfront/platform/compat/process/env.ts";
import { isProjectEnvActive } from "#veryfront/server/project-env/storage.ts";
import type { Tool } from "#veryfront/tool/types.ts";

/** Check only the current project's request snapshot. Host variables never satisfy a project requirement. */
export function missingToolEnvironmentVariable(
  tool: Tool,
  environmentName?: string | null,
): string | undefined {
  for (const { name, required } of tool.env ?? []) {
    if (required && (!isProjectEnvActive() || !getEnv(name))) {
      return `${name} isn't set in ${environmentName || "the selected environment"}`;
    }
  }
  return undefined;
}
