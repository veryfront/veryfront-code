/**
 * Collects a run's log lines, up to a fixed number and size.
 *
 * @module server/handlers/request/project-run/event-logger
 */

import type { Logger } from "#veryfront/utils";

const KNOWLEDGE_LOG_MAX_EVENTS = 1_000;

const KNOWLEDGE_LOG_MAX_BYTES = 256 * 1_024;

export const KNOWLEDGE_LOG_TRUNCATED_MESSAGE = "Knowledge ingest logs were truncated";

export type KnowledgeRuntimeProgressBridge = {
  record: (level: string, message: string, metadata?: Record<string, unknown>) => void;
  flush: () => Promise<void>;
};

export function createKnowledgeEventLogger(
  lines: string[],
  truncatedMessage = KNOWLEDGE_LOG_TRUNCATED_MESSAGE,
  progressBridge?: KnowledgeRuntimeProgressBridge,
): Logger {
  const encoder = new TextEncoder();
  const truncatedLine = JSON.stringify({ level: "warn", message: truncatedMessage });
  const truncatedLineBytes = encoder.encode(truncatedLine).byteLength;
  let eventCount = 0;
  let byteCount = 0;
  let truncated = false;

  const truncate = () => {
    if (truncated) return;
    truncated = true;
    const separatorBytes = lines.length > 0 ? 1 : 0;
    if (byteCount + separatorBytes + truncatedLineBytes <= KNOWLEDGE_LOG_MAX_BYTES) {
      lines.push(truncatedLine);
    }
  };
  const append = (level: string, message: string, metadata?: Record<string, unknown>) => {
    progressBridge?.record(level, message, metadata);
    if (truncated || eventCount >= KNOWLEDGE_LOG_MAX_EVENTS) {
      truncate();
      return;
    }

    const line = JSON.stringify({ level, message, ...(metadata ?? {}) });
    const lineBytes = encoder.encode(line).byteLength;
    const separatorBytes = lines.length > 0 ? 1 : 0;
    if (
      byteCount + separatorBytes + lineBytes + truncatedLineBytes + 1 >
        KNOWLEDGE_LOG_MAX_BYTES
    ) {
      truncate();
      return;
    }

    lines.push(line);
    eventCount += 1;
    byteCount += separatorBytes + lineBytes;
  };
  const logger: Logger = {
    info: (message: string, metadata?: Record<string, unknown>) =>
      append("info", message, metadata),
    warn: (message: string, metadata?: Record<string, unknown>) =>
      append("warn", message, metadata),
    error: (message: string, metadata?: Record<string, unknown>) =>
      append("error", message, metadata),
    debug: (message: string, metadata?: Record<string, unknown>) =>
      append("debug", message, metadata),
    async time<T>(_label: string, fn: () => Promise<T>): Promise<T> {
      return fn();
    },
    child: () => logger,
    component: () => logger,
  };
  return logger;
}
