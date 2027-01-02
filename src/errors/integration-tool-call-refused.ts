import { defineError } from "./types.ts";

/**
 * An integration call of a workflow tool step that was refused, or was sent and
 * did not return a result. It is not part of the public error registry, but it
 * keeps its identity between the server and a project worker.
 */
export const INTEGRATION_TOOL_CALL_REFUSED = defineError({
  slug: "integration-tool-call-refused",
  category: "RUNTIME",
  status: 422,
  title: "Integration tool call refused",
  suggestion:
    "Check that the integration is connected and the project may use the tool, then retry the run",
});
