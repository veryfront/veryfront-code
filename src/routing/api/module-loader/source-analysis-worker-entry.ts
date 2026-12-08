/**
 * Worker entry for API route source capability analysis.
 *
 * The analysis is synchronous CPU work that grows faster than the source, so
 * it runs here rather than on the server's request event loop. The parser is
 * part of this worker's initial module graph, so a Deno worker created with
 * `permissions: "none"` never needs a dynamic import. The worker serves one
 * request at a time; the host terminates it when a build exceeds its budget.
 *
 * @module
 */

import { BabelParseOnlyParser } from "@veryfront/ext-parser-babel/parser-only";
import { analyzeSourceCapabilities } from "./source-capability-analyzer.ts";
import type {
  SourceAnalysisWorkerRequest,
  SourceAnalysisWorkerResponse,
} from "./source-analysis-pool.ts";

interface WorkerScope {
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  postMessage(value: SourceAnalysisWorkerResponse): void;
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
    (request.commonJS === undefined || typeof request.commonJS === "boolean");
}

function serve(scope: WorkerScope): void {
  scope.addEventListener("message", (event) => {
    const request = event.data;
    if (!isRequest(request)) return;
    const options = request.commonJS === undefined ? {} : { commonJS: request.commonJS };
    analyzeSourceCapabilities(request.source, options, parser).then(
      (analysis) => scope.postMessage({ id: request.id, ok: true, analysis }),
      (error: unknown) =>
        scope.postMessage({
          id: request.id,
          ok: false,
          // The name only: a message could quote project source.
          error: error instanceof Error ? error.name : "Error",
        }),
    );
  });
}

if (isWorkerScope(globalThis)) serve(globalThis);
