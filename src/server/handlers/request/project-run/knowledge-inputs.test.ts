import { VeryfrontError } from "#veryfront/errors";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ProjectRunExecuteRequest } from "./contract.ts";
import {
  getStringArrayConfig,
  knowledgeIngestFailureMessage,
  parseCanonicalKnowledgeIndexInput,
  readCanonicalKnowledgeSelection,
  resolveKnowledgeOutputDestination,
  resolveUploadIdsToPaths,
  validateCanonicalKnowledgeChecksum,
} from "./knowledge-inputs.ts";
import type { RuntimeApiClient } from "./runtime-api-client.ts";

const fileId = "00000000-0000-4000-8000-000000000001";
const versionId = "00000000-0000-4000-8000-000000000002";
const path = "knowledge/document.md";
const checksum = "a".repeat(64);
const canonicalConfig = {
  file_path: path,
  file_id: fileId,
  expected_version_id: versionId,
  checksum,
};

const request: ProjectRunExecuteRequest = {
  runId: "run",
  projectId: "project",
  kind: "task",
  target: "task:knowledge-ingest",
};

describe("knowledge inputs", () => {
  it("reads the first own array and keeps nonempty string entries", () => {
    const keys = ["paths", "upload_paths"];
    assertEquals(getStringArrayConfig({ paths: ["", 1, "a"], upload_paths: ["b"] }, keys), ["a"]);
    assertEquals(getStringArrayConfig({ paths: [], upload_paths: ["b"] }, keys), []);
    assertEquals(getStringArrayConfig({ paths: "no", upload_paths: ["b"] }, keys), ["b"]);
    assertEquals(getStringArrayConfig(Object.create({ paths: ["inherited"] }), keys), []);
    assertEquals(getStringArrayConfig({}, keys), []);
  });

  it("resolves upload IDs in order and reports a missing upload", async () => {
    const calls: string[] = [];
    const client = {
      get: (route: string) => {
        calls.push(route);
        return Promise.resolve(route.endsWith("missing") ? {} : { path: route });
      },
    } as RuntimeApiClient;
    const routes = ["/projects/a%2Fb/uploads/one", "/projects/a%2Fb/uploads/two%2Fthree"];
    assertEquals(await resolveUploadIdsToPaths(client, "a/b", ["one", "two/three"]), routes);
    assertEquals(calls, routes);
    await assertRejects(
      () => resolveUploadIdsToPaths(client, "a/b", ["missing"]),
      VeryfrontError,
      "Upload not found: missing",
    );
  });

  it("resolves writable branch destinations", () => {
    assertEquals(resolveKnowledgeOutputDestination(request), undefined);
    assertEquals(
      resolveKnowledgeOutputDestination({ ...request, runtimeTargetKind: "main_branch" }),
      undefined,
    );
    assertEquals(
      resolveKnowledgeOutputDestination({
        ...request,
        runtimeTargetKind: "preview_branch",
        runtimeTargetBranchId: "branch",
      }),
      { branchId: "branch" },
    );
    assertThrows(
      () => resolveKnowledgeOutputDestination({ ...request, runtimeTargetKind: "preview_branch" }),
      VeryfrontError,
      "require runtimeTargetBranchId",
    );
    assertThrows(
      () => resolveKnowledgeOutputDestination({ ...request, runtimeTargetKind: "environment" }),
      VeryfrontError,
      "explicit writable",
    );
  });

  it("reports empty and failed ingest results", () => {
    assertEquals(knowledgeIngestFailureMessage([], 0), "No knowledge sources were ingested");
    assertEquals(
      knowledgeIngestFailureMessage([{ reason: "parser_error" }], 2),
      "1 knowledge source failed",
    );
    assertEquals(
      knowledgeIngestFailureMessage([{ reason: "upload_error" }, { reason: "parser_error" }], 0),
      "2 knowledge sources failed",
    );
    assertEquals(knowledgeIngestFailureMessage([], 2), null);
  });

  it("confirms publication only when every failed source reached indexing with a receipt", () => {
    const saved = { reason: "index_error", published: { path: "knowledge/report.md" } } as const;
    assertEquals(
      knowledgeIngestFailureMessage([saved], 0),
      "The document was saved to Knowledge, but indexing failed.",
    );
    assertEquals(
      knowledgeIngestFailureMessage([saved, saved], 1),
      "2 documents were saved to Knowledge, but indexing failed.",
    );
    assertEquals(
      knowledgeIngestFailureMessage([saved, { reason: "upload_error" }], 0),
      "2 knowledge sources failed",
    );
    assertEquals(
      knowledgeIngestFailureMessage([{ reason: "index_error" }], 0),
      "1 knowledge source failed",
    );
    assertEquals(
      knowledgeIngestFailureMessage([{ ...saved, reason: "retire_error" }], 0),
      "1 knowledge source failed",
    );
  });

  it("reads a canonical selection or an explicitly legacy version", () => {
    assertEquals(parseCanonicalKnowledgeIndexInput(canonicalConfig), {
      path,
      fileId,
      versionId,
      checksum,
    });
    assertEquals(parseCanonicalKnowledgeIndexInput({ ...canonicalConfig, checksum: null }), {
      path,
      fileId,
      versionId,
      checksum: null,
    });
    for (
      const invalid of [
        { file_path: "" },
        { file_id: "invalid" },
        { expected_version_id: "invalid" },
        { checksum: undefined },
        { checksum: "invalid" },
      ]
    ) {
      assertThrows(
        () => parseCanonicalKnowledgeIndexInput({ ...canonicalConfig, ...invalid }),
        VeryfrontError,
        "Existing canonical indexing requires",
      );
    }
  });

  it("checks returned file identity and content", () => {
    const selected = { id: fileId, version_id: versionId, path, content: "text", checksum };
    assertEquals(readCanonicalKnowledgeSelection(selected, fileId, versionId, path), {
      content: "text",
      selectedChecksum: checksum,
    });
    for (
      const invalid of [null, { ...selected, id: versionId }, { ...selected, version_id: fileId }, {
        ...selected,
        path: "other.md",
      }, { ...selected, content: null }]
    ) {
      assertThrows(
        () => readCanonicalKnowledgeSelection(invalid, fileId, versionId, path),
        Error,
        "does not match the admitted canonical version",
      );
    }
  });

  it("verifies selected and computed checksums and accepts legacy nulls", () => {
    assertEquals(validateCanonicalKnowledgeChecksum(checksum, checksum, checksum), false);
    assertEquals(validateCanonicalKnowledgeChecksum(null, null, checksum), true);
    assertEquals(validateCanonicalKnowledgeChecksum(null, undefined, checksum), true);
    assertThrows(
      () => validateCanonicalKnowledgeChecksum(checksum, "other", checksum),
      Error,
      "does not match the admitted canonical version",
    );
    assertThrows(
      () => validateCanonicalKnowledgeChecksum(checksum, checksum, "other"),
      Error,
      "does not match the admitted canonical version",
    );
    assertThrows(
      () => validateCanonicalKnowledgeChecksum(null, checksum, checksum),
      Error,
      "does not match the admitted canonical version",
    );
  });
});
