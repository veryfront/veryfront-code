import { cliLogger } from "#cli/utils";
import { printJson } from "../../shared/json-output.ts";
import type { KnowledgeIngestRunResult } from "./result.ts";

/**
 * Print the result of a `knowledge ingest` run and return the exit code that the run calls for.
 *
 * Any failed source fails the command, including when other sources were ingested:
 * the printed result says which, and the exit code says the run needs attention.
 * A skipped source does not change the exit code.
 */
export function reportKnowledgeIngestRunResult(
  runResult: KnowledgeIngestRunResult,
  options: { json: boolean; quiet: boolean },
): number {
  const exitCode = runResult.summary.failed_count > 0 ? 1 : 0;

  if (options.json) {
    printJson(runResult);
    return exitCode;
  }
  if (options.quiet) return exitCode;

  for (const result of runResult.ingested) {
    cliLogger.info(`Ingested ${result.source} -> ${result.remotePath}`);
    cliLogger.info(`  ${result.summary}`);
    const needed = result.partCount ?? 1;
    for (const retired of result.retired ?? []) {
      cliLogger.info(
        `  Retired ${retired.remotePath} (source now needs ${needed} part${
          needed === 1 ? "" : "s"
        })`,
      );
    }
  }

  for (const skipped of runResult.skipped) {
    cliLogger.warn(`Skipped ${skipped.source}`);
    cliLogger.warn(`  ${skipped.message}`);
  }

  for (const failure of runResult.failed) {
    cliLogger.error(`Failed ${failure.source}`);
    cliLogger.error(`  ${failure.message}`);
    if (failure.published) {
      cliLogger.error(`  ${failure.published.path} was written before this step failed.`);
    }
  }

  return exitCode;
}
