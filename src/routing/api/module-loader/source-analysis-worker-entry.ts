/**
 * Worker entry for API route source capability analysis.
 *
 * The analysis is synchronous CPU work that grows faster than the source, so
 * it runs here rather than on the server's request event loop. The parser is
 * part of this worker's initial module graph, and the source is only parsed,
 * never executed. The worker serves one request at a time; the host
 * stops it when a build exceeds its budget.
 *
 * @module
 */

import { BabelParseOnlyParser } from "@veryfront/ext-parser-babel/parser-only";
import { analyzeAndFindPatterns, analyzePatterns } from "./pattern-check.ts";
import { locateImportMetaSites } from "./source-capability-analyzer.ts";
import { openThreadMemory } from "./thread-memory.ts";
import { setStopFlag, setThreadMemory } from "./value-resolution.ts";
import type {
  MemoryLimitNotice,
  SourceAnalysisWorkerRequest,
  SourceAnalysisWorkerResponse,
} from "./source-analysis-pool.ts";

interface WorkerScope {
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  postMessage(value: SourceAnalysisWorkerResponse | MemoryLimitNotice): void;
}

const parser = new BabelParseOnlyParser();

function isWorkerScope(value: unknown): value is WorkerScope {
  const candidate = value as Partial<WorkerScope>;
  return typeof candidate.addEventListener === "function" &&
    typeof candidate.postMessage === "function";
}

function isRequest(value: unknown): value is SourceAnalysisWorkerRequest {
  if (typeof value !== "object" || value === null) return false;
  const request = value as Partial<SourceAnalysisWorkerRequest>;
  return typeof request.id === "number" && typeof request.source === "string" &&
    (request.commonJS === undefined || typeof request.commonJS === "boolean") &&
    (request.task === undefined || request.task === "import-meta" ||
      request.task === "patterns") &&
    (request.stop === undefined || request.stop instanceof Int32Array);
}

function serve(scope: WorkerScope): void {
  const memory = openThreadMemory();
  setThreadMemory(memory);
  if (memory === undefined) scope.postMessage({ memoryLimit: "unavailable" });
  scope.addEventListener("message", (event) => {
    const request = event.data;
    if (!isRequest(request)) return;
    setStopFlag(request.stop);
    const fail = (error: unknown): void =>
      scope.postMessage({
        id: request.id,
        ok: false,
        // The name only: a message could quote project source.
        error: error instanceof Error ? error.name : "Error",
      });
    if (request.task === "import-meta") {
      locateImportMetaSites(request.source, parser).then(
        (importMeta) => scope.postMessage({ id: request.id, ok: true, importMeta }),
        fail,
      );
      return;
    }
    const options = request.commonJS === undefined ? {} : { commonJS: request.commonJS };
    const analyze = request.task === "patterns" ? analyzePatterns : analyzeAndFindPatterns;
    analyze(request.source, options, parser).then(
      (analysis) => scope.postMessage({ id: request.id, ok: true, analysis }),
      fail,
    );
  });
}

if (isWorkerScope(globalThis)) serve(globalThis);
