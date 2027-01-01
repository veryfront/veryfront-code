import type {
  AgentRunEventSink,
  AgentRunRuntimeEventRecordedEvent,
} from "#veryfront/runtime/model-call-context.ts";
import type { KnowledgeRuntimeProgressBridge } from "./event-logger.ts";
import { getOwnDataProperty } from "./own-config.ts";

const NumberIsFinite = Number.isFinite;
const MathTrunc = Math.trunc;
const KNOWLEDGE_PROGRESS_RUNTIME = "veryfront";
const KNOWLEDGE_PROGRESS_EVENT_KIND = "knowledge_ingest_progress";

type KnowledgeRuntimeProgressValue = {
  version: 1;
  phase: string;
  source_ordinal: number;
  source_count: number;
  source_type: string;
  progress: {
    unit: string;
    current: number;
    total?: number;
  };
};

const KNOWLEDGE_RUNTIME_PROGRESS_PHASES = new Set([
  "file_processing",
  "parser_started_pre_call",
  "pdf_page_completed",
  "ppt_slide_completed",
  "document_file_completed",
  "file_completed",
  "file_failed",
]);
const KNOWLEDGE_RUNTIME_PROGRESS_SOURCE_TYPES = new Set([
  "pdf",
  "pptx",
  "docx",
  "markdown",
  "json",
  "text",
  "html",
  "csv",
  "unknown",
]);
const KNOWLEDGE_RUNTIME_PROGRESS_UNITS = new Set(["file", "page", "slide"]);
const KNOWLEDGE_RUNTIME_PARSER_PROGRESS_PHASES = new Set([
  "pdf_page_completed",
  "ppt_slide_completed",
  "document_file_completed",
]);

function readKnowledgeProgressString(
  metadata: Record<string, unknown>,
  key: string,
  allowed: Set<string>,
): string | undefined {
  const value = getOwnDataProperty(metadata, key);
  if (typeof value !== "string") return undefined;
  return allowed.has(value) ? value : undefined;
}

function readKnowledgeProgressInteger(
  metadata: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = getOwnDataProperty(metadata, key);
  if (typeof value !== "number" || !NumberIsFinite(value) || MathTrunc(value) !== value) {
    return undefined;
  }
  return value > 0 ? value : undefined;
}

function readKnowledgeRuntimeProgressValue(
  metadata: Record<string, unknown> | undefined,
): KnowledgeRuntimeProgressValue | undefined {
  if (metadata === undefined) return undefined;
  const phase = readKnowledgeProgressString(
    metadata,
    "phase",
    KNOWLEDGE_RUNTIME_PROGRESS_PHASES,
  );
  const sourceOrdinal = readKnowledgeProgressInteger(metadata, "source_ordinal") ??
    readKnowledgeProgressInteger(metadata, "progress_current");
  const sourceCount = readKnowledgeProgressInteger(metadata, "source_count") ??
    readKnowledgeProgressInteger(metadata, "progress_total");
  const sourceType = readKnowledgeProgressString(
    metadata,
    "source_type",
    KNOWLEDGE_RUNTIME_PROGRESS_SOURCE_TYPES,
  ) ?? "unknown";
  if (phase === undefined || sourceOrdinal === undefined || sourceCount === undefined) {
    return undefined;
  }

  const progressUnit = readKnowledgeProgressString(
    metadata,
    "progress_unit",
    KNOWLEDGE_RUNTIME_PROGRESS_UNITS,
  ) ?? "file";
  const progressCurrent = readKnowledgeProgressInteger(metadata, "progress_current") ??
    sourceOrdinal;
  const progressTotal = readKnowledgeProgressInteger(metadata, "progress_total");
  return {
    version: 1,
    phase,
    source_ordinal: sourceOrdinal,
    source_count: sourceCount,
    source_type: sourceType,
    progress: {
      unit: progressUnit,
      current: progressCurrent,
      ...(progressTotal === undefined ? {} : { total: progressTotal }),
    },
  };
}

export function createKnowledgeProgressWriter(
  sink: AgentRunEventSink,
): KnowledgeRuntimeProgressBridge {
  const pending: Promise<void>[] = [];
  const emittedParserProgress = new Set<string>();
  let firstFailure: unknown;

  const queue = (event: AgentRunRuntimeEventRecordedEvent) => {
    if (firstFailure !== undefined) throw firstFailure;
    try {
      const result = sink(event);
      if (result && typeof result === "object" && "then" in result) {
        const pendingResult = Promise.resolve(result).then(() => undefined);
        pendingResult.catch((error) => {
          firstFailure ??= error;
        });
        pending.push(pendingResult);
      }
    } catch (error) {
      firstFailure ??= error;
      throw error;
    }
  };

  return {
    record: (_level, _message, metadata) => {
      const value = readKnowledgeRuntimeProgressValue(metadata);
      if (value === undefined) return;

      if (KNOWLEDGE_RUNTIME_PARSER_PROGRESS_PHASES.has(value.phase)) {
        const key = `${value.source_ordinal}:${value.phase}`;
        const parserProgressSeen = emittedParserProgress.has(key);
        const parserProgressComplete = value.progress.total !== undefined &&
          value.progress.current >= value.progress.total;
        if (parserProgressSeen && !parserProgressComplete) return;
        emittedParserProgress.add(key);
      }

      queue({
        type: "RUNTIME_EVENT_RECORDED",
        runtime: KNOWLEDGE_PROGRESS_RUNTIME,
        kind: KNOWLEDGE_PROGRESS_EVENT_KIND,
        value,
      });
    },
    async flush() {
      await Promise.allSettled(pending);
      if (firstFailure !== undefined) throw firstFailure;
    },
  };
}
