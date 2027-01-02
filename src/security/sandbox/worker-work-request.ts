import type { ProjectWorkEnvironment, ProjectWorkKind, RunWorkRequest } from "./worker-types.ts";
import {
  MAX_PROJECT_WORK_JSON_BYTES,
  MAX_WORKER_REQUEST_ID_CHARS,
  PROJECT_WORK_KINDS,
} from "./worker-types.ts";
import {
  byteLengthOf,
  type DataRecord,
  encodeUtf8,
  invalidWorkerRequest,
  readDataProperty,
  readOptionalDataProperty,
  requireRecordShape,
  requireString,
  snapshotOptionalString,
} from "./worker-request-validation.ts";
import {
  MAX_SAFE_INTEGER,
  snapshotConsoleLevelMask,
  snapshotPreparedWorkerModule,
  snapshotProjectEnv,
} from "./worker-request-fields.ts";
import {
  snapshotRequiredSourceIntegrationPolicy,
  snapshotWorkerSkillCatalogField,
} from "./worker-policy-catalog.ts";

const numberIsSafeInteger = Number.isSafeInteger;

function snapshotWorkEnvironment(value: unknown): ProjectWorkEnvironment {
  const record = requireRecordShape(
    value,
    [],
    ["projectId", "projectSlug", "environmentId"],
    "environment",
  );
  const read = (key: keyof ProjectWorkEnvironment): string | undefined =>
    snapshotOptionalString(record, key, MAX_WORKER_REQUEST_ID_CHARS);
  const projectId = read("projectId");
  const projectSlug = read("projectSlug");
  const environmentId = read("environmentId");
  return {
    ...(projectId === undefined ? {} : { projectId }),
    ...(projectSlug === undefined ? {} : { projectSlug }),
    ...(environmentId === undefined ? {} : { environmentId }),
  };
}

function snapshotWorkKind(value: unknown): ProjectWorkKind {
  for (let index = 0; index < PROJECT_WORK_KINDS.length; index++) {
    if (value === PROJECT_WORK_KINDS[index]) return PROJECT_WORK_KINDS[index]!;
  }
  return invalidWorkerRequest("kind");
}

export function snapshotRunWorkRequest(cloned: unknown, envelope: DataRecord): RunWorkRequest {
  const sourceIntegrationPolicy = snapshotRequiredSourceIntegrationPolicy(envelope);
  const request = requireRecordShape(
    cloned,
    ["type", "id", "kind", "module", "input", "timeoutMs", "sourceIntegrationPolicy"],
    ["projectEnv", "environment", "skills", "consoleLevelMask"],
    "payload",
  );
  const kind = snapshotWorkKind(readDataProperty(request, "kind"));
  const input = requireString(readDataProperty(request, "input"), "input", MAX_SAFE_INTEGER);
  if (byteLengthOf(encodeUtf8(input)) > MAX_PROJECT_WORK_JSON_BYTES) {
    return invalidWorkerRequest("input");
  }
  const timeoutMs = readDataProperty(request, "timeoutMs");
  if (typeof timeoutMs !== "number" || !numberIsSafeInteger(timeoutMs) || timeoutMs <= 0) {
    return invalidWorkerRequest("timeoutMs");
  }
  const projectEnv = readOptionalDataProperty(request, "projectEnv");
  const environment = readOptionalDataProperty(request, "environment");
  return {
    type: "run-work",
    id: requireString(readDataProperty(request, "id"), "id", MAX_WORKER_REQUEST_ID_CHARS, false),
    kind,
    module: snapshotPreparedWorkerModule(readDataProperty(request, "module")),
    input,
    timeoutMs,
    sourceIntegrationPolicy,
    projectEnv: snapshotProjectEnv(projectEnv.present ? projectEnv.value : undefined),
    ...(environment.present && environment.value !== undefined
      ? { environment: snapshotWorkEnvironment(environment.value) }
      : {}),
    ...snapshotWorkerSkillCatalogField(request),
    consoleLevelMask: snapshotConsoleLevelMask(request),
  };
}
