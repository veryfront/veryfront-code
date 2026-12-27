import type { ToolCall } from "../types.ts";
import {
  TOOL_SEARCH_TOOL_NAME,
  type ToolInventoryPage,
  type ToolMetadataSearchResult,
  type ToolNamesLoadResult,
  type ToolSearchResult,
} from "./tool-exposure.ts";

type SearchResult =
  | ToolSearchResult
  | ToolNamesLoadResult
  | ToolMetadataSearchResult
  | ToolInventoryPage;

// Discovery, schema inspection and execution can legitimately take several
// steps. Count only searches after execution, when nothing new was offered.
export function rediscoveredTool(result: SearchResult): string | undefined {
  if (
    result.miss || result.loadedCount !== 0 || result.matches.length !== 1 ||
    "nextCursor" in result ||
    ("remaining" in result && result.remaining) ||
    ("notLoaded" in result && result.notLoaded?.length) ||
    ("notFound" in result && result.notFound.length)
  ) return undefined;
  const match = result.matches[0]!;
  return match.status === "available" ? match.name : undefined;
}

// Track only single-call steps in this execution. A parallel batch, error,
// recovery gap or different search breaks the sequence. Do not infer a loop
// from caller-provided history or inspect arbitrary tool outputs.
export function createRepeatedToolDiscoveryGuard() {
  let lastStep = -1;
  let completedTool: string | undefined;
  let repeats = 0;
  return {
    recordStep(
      step: number,
      call: Pick<ToolCall, "name" | "status"> | undefined,
      searchMatch?: string,
    ) {
      if (
        lastStep + 1 === step && completedTool !== undefined &&
        call?.status === "completed" && call.name === TOOL_SEARCH_TOOL_NAME &&
        searchMatch === completedTool
      ) {
        repeats++;
      } else {
        completedTool = call?.status === "completed" && call.name !== TOOL_SEARCH_TOOL_NAME
          ? call.name
          : undefined;
        repeats = 0;
      }
      lastStep = step;
    },
    shouldAnswer(step: number) {
      return lastStep + 1 === step && repeats >= 3;
    },
  };
}
