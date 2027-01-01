import type { KnowledgeIngestFailedFileResult } from "#cli/commands/knowledge/result";
import { INVALID_ARGUMENT, RESOURCE_NOT_FOUND } from "#veryfront/errors";
import type { ProjectRunExecuteRequest } from "./contract.ts";
import { isRecord } from "./execute-request.ts";
import { getOwnDataProperty } from "./own-config.ts";
import type { RuntimeApiClient } from "./runtime-api-client.ts";

const TaskError = Error;
const ArrayIsArray = Array.isArray;

export function getStringArrayConfig(
  config: Record<string, unknown>,
  keys: readonly string[],
): string[] {
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const key = keys[keyIndex];
    if (key === undefined) continue;
    const value = getOwnDataProperty(config, key);
    if (ArrayIsArray(value)) {
      const strings: string[] = [];
      for (let valueIndex = 0; valueIndex < value.length; valueIndex++) {
        const item = value[valueIndex];
        if (typeof item === "string" && item.length > 0) strings[strings.length] = item;
      }
      return strings;
    }
  }

  return [];
}

export async function resolveUploadIdsToPaths(
  client: RuntimeApiClient,
  projectReference: string,
  uploadIds: string[],
): Promise<string[]> {
  const paths: string[] = [];
  for (const uploadId of uploadIds) {
    const upload = await client.get<{ path?: string }>(
      `/projects/${encodeURIComponent(projectReference)}/uploads/${encodeURIComponent(uploadId)}`,
    );
    if (!upload.path) {
      throw RESOURCE_NOT_FOUND.create({ detail: `Upload not found: ${uploadId}` });
    }
    paths.push(upload.path);
  }
  return paths;
}

export function resolveKnowledgeOutputDestination(
  request: ProjectRunExecuteRequest,
): { branchId: string } | undefined {
  if (request.runtimeTargetKind === "preview_branch") {
    if (!request.runtimeTargetBranchId) {
      throw INVALID_ARGUMENT.create({
        detail: "Knowledge ingest preview targets require runtimeTargetBranchId",
      });
    }
    return { branchId: request.runtimeTargetBranchId };
  }
  if (request.runtimeTargetKind === undefined || request.runtimeTargetKind === "main_branch") {
    return undefined;
  }
  throw INVALID_ARGUMENT.create({
    detail: "Knowledge ingest requires an explicit writable main_branch or preview_branch target",
  });
}

export function knowledgeIngestFailureMessage(
  failed: readonly Pick<KnowledgeIngestFailedFileResult, "reason" | "published">[],
  ingestedCount: number,
): string | null {
  const failedCount = failed.length;
  if (failedCount > 0) {
    if (failed.every((file) => file.reason === "index_error" && file.published?.path)) {
      return failedCount === 1
        ? "The document was saved to Knowledge, but indexing failed."
        : `${failedCount} documents were saved to Knowledge, but indexing failed.`;
    }
    return `${failedCount} knowledge source${failedCount === 1 ? "" : "s"} failed`;
  }
  if (ingestedCount === 0) return "No knowledge sources were ingested";
  return null;
}

export function validateCanonicalKnowledgeChecksum(
  checksum: string | null,
  selectedChecksum: unknown,
  computedChecksum: string,
): boolean {
  const legacyChecksum = checksum === null &&
    (selectedChecksum === null || selectedChecksum === undefined);
  if (
    !legacyChecksum &&
    (selectedChecksum !== checksum || computedChecksum !== checksum)
  ) {
    throw new TaskError("File read does not match the admitted canonical version.");
  }
  return legacyChecksum;
}

export function readCanonicalKnowledgeSelection(
  selected: unknown,
  fileId: string,
  versionId: string,
  path: string,
) {
  if (!isRecord(selected)) {
    throw new TaskError("File read does not match the admitted canonical version.");
  }
  const content = getOwnDataProperty(selected, "content");
  if (
    getOwnDataProperty(selected, "id") !== fileId ||
    getOwnDataProperty(selected, "version_id") !== versionId ||
    getOwnDataProperty(selected, "path") !== path ||
    typeof content !== "string"
  ) {
    throw new TaskError("File read does not match the admitted canonical version.");
  }
  const selectedChecksum = getOwnDataProperty(selected, "checksum");
  return { content, selectedChecksum };
}

export function parseCanonicalKnowledgeIndexInput(config: Record<string, unknown>) {
  const path = getOwnDataProperty(config, "file_path");
  const fileId = getOwnDataProperty(config, "file_id");
  const versionId = getOwnDataProperty(config, "expected_version_id");
  const checksum = getOwnDataProperty(config, "checksum");
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    typeof path !== "string" || path.length === 0 ||
    typeof fileId !== "string" || !uuid.test(fileId) ||
    typeof versionId !== "string" || !uuid.test(versionId) ||
    (checksum !== null &&
      (typeof checksum !== "string" || !/^[0-9a-f]{64}$/i.test(checksum)))
  ) {
    throw INVALID_ARGUMENT.create({
      detail:
        "Existing canonical indexing requires file_path, file_id, expected_version_id, and SHA-256 checksum (or explicit null for a legacy version).",
    });
  }
  return { path, fileId, versionId, checksum };
}
