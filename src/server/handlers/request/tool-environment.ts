import { getProjectEnv } from "#veryfront/server/project-env/storage.ts";
import type { Tool } from "#veryfront/tool/types.ts";

/** Check only the current project's request snapshot. Host variables never satisfy a project requirement. */
export function missingToolEnvironmentVariable(
  tool: Tool,
  environmentName?: string | null,
): string | undefined {
  for (const { name, required } of tool.env ?? []) {
    if (required && getProjectEnv(name) === undefined) {
      return `${name} isn't set in ${environmentName || "the selected environment"}`;
    }
  }
  return undefined;
}
