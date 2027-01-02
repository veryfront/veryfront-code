import {
  concatPrivateArrays,
  filterPrivateArray,
  pushPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { shouldHideProjectToolAfterAgentWriteSuccess } from "./step-request.ts";
import {
  createToolSearchDefinition,
  TOOL_SEARCH_TOOL_NAME,
  type ToolExposurePlan,
} from "./tool-exposure.ts";
import type { FrameworkToolSearchResult } from "./framework-tool-search.ts";

const agentWriteArraySort = Array.prototype.sort;
const agentWriteApply = Reflect.apply;

export function didReloadProjectAgentWriteTool(result: FrameworkToolSearchResult): boolean {
  if (result.loadedCount === 0) return false;
  return somePrivateArray(
    result.matches as readonly { name: string; status: string }[],
    (match) => match.status === "loaded" && shouldHideProjectToolAfterAgentWriteSuccess(match.name),
  );
}

function compareToolNames(left: { name: string }, right: { name: string }): number {
  if (left.name < right.name) return -1;
  return left.name > right.name ? 1 : 0;
}

export function applyAgentWriteFinalResponseGuard(
  plan: ToolExposurePlan,
  options: { reloadable: boolean },
): ToolExposurePlan {
  const keep = (tool: { name: string }) => !shouldHideProjectToolAfterAgentWriteSuccess(tool.name);
  for (const toolName of plan.loadedToolNames) {
    if (shouldHideProjectToolAfterAgentWriteSuccess(toolName)) {
      plan.loadedToolNames.delete(toolName);
    }
  }
  if (options.reloadable) {
    const guardedTools = filterPrivateArray(plan.authorized, (tool) => !keep(tool));
    const visible = filterPrivateArray(plan.visible, keep);
    const deferredByName = createPrivateMap<string, ToolExposurePlan["deferred"][number]>();
    const deferredTools = concatPrivateArrays(plan.deferred, guardedTools);
    for (let index = 0; index < deferredTools.length; index++) {
      const tool = deferredTools[index]!;
      deferredByName.set(tool.name, tool);
    }
    if (
      guardedTools.length > 0 &&
      !somePrivateArray(visible, (tool) => tool.name === TOOL_SEARCH_TOOL_NAME)
    ) {
      pushPrivateArray(visible, createToolSearchDefinition());
    }
    return {
      ...plan,
      bootstrapToolNames: createPrivateSet(
        [...(plan.bootstrapToolNames ?? [])].filter((name) =>
          !shouldHideProjectToolAfterAgentWriteSuccess(name)
        ),
      ),
      visible: agentWriteApply(agentWriteArraySort, visible, [compareToolNames]),
      deferred: agentWriteApply(agentWriteArraySort, [...deferredByName.values()], [
        compareToolNames,
      ]),
    };
  }
  return {
    ...plan,
    authorized: filterPrivateArray(plan.authorized, keep),
    visible: filterPrivateArray(plan.visible, keep),
    deferred: filterPrivateArray(plan.deferred, keep),
  };
}
