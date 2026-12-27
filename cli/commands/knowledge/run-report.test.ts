import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  buildKnowledgeIngestRunResult,
  type KnowledgeIngestFailedFileResult,
  type KnowledgeIngestFileResult,
  type KnowledgeIngestRunResult,
  type KnowledgeIngestSkippedFileResult,
} from "./result.ts";
import { reportKnowledgeIngestRunResult } from "./run-report.ts";

const INGESTED: KnowledgeIngestFileResult = {
  source: "notes.md",
  localSourcePath: "notes.md",
  outputPath: "out/notes.md",
  remotePath: "knowledge/notes.md",
  slug: "notes",
  sourceType: "markdown",
  summary: "A short document.",
  stats: {},
  warnings: [],
};

const SKIPPED: KnowledgeIngestSkippedFileResult = {
  source: "archive.bin",
  localSourcePath: "archive.bin",
  reason: "unsupported_file_type",
  message: "The file type is not supported.",
};

const FAILED: KnowledgeIngestFailedFileResult = {
  source: "report.md",
  localSourcePath: "report.md",
  reason: "upload_error",
  message: "The upload did not complete.",
};

function runResult(input: {
  ingested?: KnowledgeIngestFileResult[];
  skipped?: KnowledgeIngestSkippedFileResult[];
  failed?: KnowledgeIngestFailedFileResult[];
}): KnowledgeIngestRunResult {
  const ingested = input.ingested ?? [];
  const skipped = input.skipped ?? [];
  const failed = input.failed ?? [];
  return buildKnowledgeIngestRunResult({
    requestedCount: ingested.length + skipped.length + failed.length,
    sourceMode: "explicit_sources",
    knowledgePath: "knowledge",
    ingested,
    skipped,
    failed,
  });
}

/** Reports the result with the console replaced, and returns what was printed. */
function report(
  result: KnowledgeIngestRunResult,
  options: { json: boolean; quiet: boolean },
): { exitCode: number; stdout: string; output: string } {
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };
  const stdout: string[] = [];
  const stderr: string[] = [];
  const toStdout = (...args: unknown[]) => void stdout.push(args.map(String).join(" "));
  const toStderr = (...args: unknown[]) => void stderr.push(args.map(String).join(" "));
  console.log = toStdout;
  console.info = toStdout;
  console.warn = toStderr;
  console.error = toStderr;
  try {
    const exitCode = reportKnowledgeIngestRunResult(result, options);
    return { exitCode, stdout: stdout.join("\n"), output: [...stdout, ...stderr].join("\n") };
  } finally {
    Object.assign(console, original);
  }
}

describe("reportKnowledgeIngestRunResult", () => {
  it("returns 0 and names each ingested and skipped source", () => {
    const run = report(runResult({ ingested: [INGESTED], skipped: [SKIPPED] }), {
      json: false,
      quiet: false,
    });

    assertEquals(run.exitCode, 0);
    assertStringIncludes(run.output, "Ingested notes.md -> knowledge/notes.md");
    assertStringIncludes(run.output, "A short document.");
    assertStringIncludes(run.output, "Skipped archive.bin");
    assertStringIncludes(run.output, "The file type is not supported.");
  });

  it("returns 1 when a source failed, including when another source was ingested", () => {
    const run = report(runResult({ ingested: [INGESTED], failed: [FAILED] }), {
      json: false,
      quiet: false,
    });

    assertEquals(run.exitCode, 1);
    assertStringIncludes(run.output, "Ingested notes.md -> knowledge/notes.md");
    assertStringIncludes(run.output, "Failed report.md");
    assertStringIncludes(run.output, "The upload did not complete.");
    assertEquals(run.output.includes("was written before this step failed."), false);
  });

  it("names each part retired because the source needs fewer of them", () => {
    const run = report(
      runResult({
        ingested: [{
          ...INGESTED,
          part: 2,
          partCount: 2,
          retired: [{ part: 3, remotePath: "knowledge/notes-part-3.md" }],
        }],
      }),
      { json: false, quiet: false },
    );

    assertEquals(run.exitCode, 0);
    assertStringIncludes(
      run.output,
      "Retired knowledge/notes-part-3.md (source now needs 2 parts)",
    );
  });

  it("says one part for a source back within the chunk cap", () => {
    // A source that indexes as one document again reports no part position of
    // its own, so the count the line names comes from the absent partCount.
    const run = report(
      runResult({
        ingested: [{
          ...INGESTED,
          retired: [{ part: 2, remotePath: "knowledge/notes-part-2.md" }],
        }],
      }),
      { json: false, quiet: false },
    );

    assertStringIncludes(
      run.output,
      "Retired knowledge/notes-part-2.md (source now needs 1 part)",
    );
  });

  it("names the document that was written before a later step failed", () => {
    const run = report(
      runResult({
        failed: [{
          ...FAILED,
          reason: "index_error",
          published: { path: "knowledge/report.md" },
        }],
      }),
      { json: false, quiet: false },
    );

    assertEquals(run.exitCode, 1);
    assertStringIncludes(
      run.output,
      "knowledge/report.md was written before this step failed.",
    );
  });

  it("prints the run result as the only document on stdout in JSON mode", () => {
    const result = runResult({ ingested: [INGESTED], failed: [FAILED] });
    const run = report(result, { json: true, quiet: false });

    assertEquals(run.exitCode, 1);
    assertEquals(JSON.parse(run.stdout), result);
    assertEquals(run.output, run.stdout);
  });

  it("prints nothing in quiet mode and still returns the exit code", () => {
    const failed = report(runResult({ failed: [FAILED] }), { json: false, quiet: true });
    const ingested = report(runResult({ ingested: [INGESTED] }), { json: false, quiet: true });

    assertEquals(failed, { exitCode: 1, stdout: "", output: "" });
    assertEquals(ingested, { exitCode: 0, stdout: "", output: "" });
  });
});
