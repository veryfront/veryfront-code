import { snapshotRuntimeConfigurationReference } from "#veryfront/agent/runtime/runtime-configuration-reference.ts";
import { INPUT_VALIDATION_FAILED } from "#veryfront/errors";

/** Validate signed-envelope data; this does not authorize a runtime or install configuration. */
export function parseProjectRunConfiguration(value: unknown, source: {
  projectId: string;
  canonicalRunId?: string;
  executionAttemptId?: string;
  runtimeTargetKind?: string;
  runtimeTargetEnvironmentId?: string | null;
  runtimeTargetBranchId?: string | null;
}) {
  if (value === undefined) return undefined;
  try {
    const reference = snapshotRuntimeConfigurationReference(value);
    if (
      !source.canonicalRunId || !source.executionAttemptId ||
      source.projectId !== reference.projectId ||
      source.runtimeTargetKind !== "environment" ||
      source.runtimeTargetEnvironmentId !== reference.environmentId ||
      source.runtimeTargetBranchId != null
    ) throw new TypeError("Captured run source mismatch");
    return reference;
  } catch {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid captured project run configuration" });
  }
}

export function parseDispatchUuid(
  value: unknown,
  field: "canonicalRunId" | "executionAttemptId" | "runCreatedByUserId",
): string | undefined {
  if (
    value !== undefined &&
    (typeof value !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
  ) {
    throw INPUT_VALIDATION_FAILED.create({ detail: `Invalid ${field}` });
  }
  return value;
}
