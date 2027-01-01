import type { OkfDocumentDiagnostic, OkfDocumentInspection } from "veryfront/knowledge";
import type { CanonicalKnowledgeIndexReceipt } from "./indexing.ts";
import type { PublishedFileReceipt } from "../files/command.ts";
export type KnowledgeIngestSkipReason =
  | "hidden_path"
  | "ignored_directory"
  | "unsupported_file_type";

export type KnowledgeIngestFailureReason =
  | "parser_error"
  | "upload_error"
  | "index_error"
  | "retire_error";

/** A part document a previous ingest published that this run no longer needs. */
export interface KnowledgeRetiredPartResult {
  /** Its position in the previous split, counted from 1. */
  part: number;
  remotePath: string;
}

export interface KnowledgeIngestFileResult {
  /** Absent when the platform built the index itself, because the login may not call models. */
  canonicalIndex?: CanonicalKnowledgeIndexReceipt;
  /**
   * The document's position in its source's split, counted from 1, and the
   * number of parts the source produced. A source that needs more chunks than
   * one atomic index request allows is ingested as several part documents, so
   * `ingested` holds one entry per part and `ingested_count` counts documents,
   * not requested sources. Both are absent for a source ingested as one document.
   */
  part?: number;
  partCount?: number;
  /**
   * The part documents an earlier ingest of this source published and this run
   * retired, because the source now needs fewer parts. Reported on the source's
   * last document, which is where the run established how many parts it needs.
   */
  retired?: KnowledgeRetiredPartResult[];
  source: string;
  localSourcePath: string;
  outputPath: string;
  remotePath: string;
  slug: string;
  sourceType: string;
  summary: string;
  stats: Record<string, unknown>;
  warnings: string[];
  documentKind?: "generated" | "okf_concept" | "okf_index" | "okf_log";
  okf?:
    & Pick<
      OkfDocumentInspection,
      "path" | "diagnostics" | "metadata" | "trust" | "lifecycle" | "sources"
    >
    & { envelope_conforms: boolean };
}

export interface KnowledgeIngestSkippedFileResult {
  source: string;
  localSourcePath: string | null;
  reason: KnowledgeIngestSkipReason;
  message: string;
}

export interface KnowledgeIngestFailedFileResult {
  published?: PublishedFileReceipt;
  diagnostics?: OkfDocumentDiagnostic[];
  source: string;
  localSourcePath: string;
  reason: KnowledgeIngestFailureReason;
  message: string;
}

export interface KnowledgeIngestSummary {
  requested_count: number;
  ingested_count: number;
  skipped_count: number;
  failed_count: number;
}

export interface KnowledgeIngestResultMetadata {
  requested_count: number;
  source_mode: "explicit_sources" | "path_prefix";
  knowledge_path: string;
  okf_bundle: boolean;
  pending_acceptance: string[];
}

export interface KnowledgeIngestRunResult {
  kind: "knowledge_ingest";
  version: 1;
  metadata: KnowledgeIngestResultMetadata;
  summary: KnowledgeIngestSummary;
  ingested: KnowledgeIngestFileResult[];
  skipped: KnowledgeIngestSkippedFileResult[];
  failed: KnowledgeIngestFailedFileResult[];
}

export function buildKnowledgeIngestRunResult(input: {
  requestedCount: number;
  sourceMode: KnowledgeIngestResultMetadata["source_mode"];
  knowledgePath: string;
  okfBundle?: boolean;
  ingested: KnowledgeIngestFileResult[];
  skipped?: KnowledgeIngestSkippedFileResult[];
  failed?: KnowledgeIngestFailedFileResult[];
}): KnowledgeIngestRunResult {
  const skipped = input.skipped ?? [];
  const failed = input.failed ?? [];

  return {
    kind: "knowledge_ingest",
    version: 1,
    metadata: {
      requested_count: input.requestedCount,
      source_mode: input.sourceMode,
      knowledge_path: input.knowledgePath,
      okf_bundle: input.okfBundle ?? false,
      pending_acceptance: input.okfBundle
        ? [
          "job_retry_idempotence",
          "derived_link_index",
          "provider_file_flow",
          "full_okf_import_export_roundtrip",
        ]
        : [],
    },
    summary: {
      requested_count: input.requestedCount,
      ingested_count: input.ingested.length,
      skipped_count: skipped.length,
      failed_count: failed.length,
    },
    ingested: input.ingested,
    skipped,
    failed,
  };
}
