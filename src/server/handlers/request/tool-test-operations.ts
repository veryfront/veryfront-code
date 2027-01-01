import { defineSchema } from "#veryfront/schemas/index.ts";
import { resolveProjectExecution } from "#veryfront/security/project-execution.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import { getWorkerToolInputCheck } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";

export const toolTestOperationsSchema = defineSchema((v) =>
  v.array(v.string().max(128).regex(/^[a-zA-Z0-9_-]+__[a-zA-Z0-9_-]+$/)).max(1024)
);

/** Check the signed request before loading any project module. */
export function toolTestAdmissionError(
  ctx: unknown,
  admitted: readonly string[] | undefined,
  userId: string | undefined,
) {
  if (!admitted?.length) return;
  if (!userId?.trim()) return "Tool integration operations require a signed caller or run creator.";
  if (resolveProjectExecution(ctx, "agent") !== "runner") {
    return "Tool integration operations require an isolated project process.";
  }
}

/** Discovery can narrow the signed set but cannot add an operation or replace a worker with host code. */
export function toolTestDeclarationError(tool: Tool, admitted?: readonly string[]) {
  const declared = tool.delegatedIntegrationTools ?? [];
  if (!declared.length && !admitted?.length) return;
  const allowed = new Set(admitted);
  if (!declared.length || declared.some((name) => !allowed.has(name))) {
    return "Tool integration operations changed. Start a new test.";
  }
  if (!getWorkerToolInputCheck(tool)) {
    return "Tool integration operations require an isolated tool.";
  }
}
