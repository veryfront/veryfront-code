import { INVALID_ARGUMENT } from "veryfront/errors";
import { cliLogger, exitProcessAfterOutput } from "#cli/utils";
import { createSuccessEnvelope, isJsonMode, outputJson } from "../shared/json-output.ts";
import type { SourceTriggerDiscoveryError } from "veryfront/trigger";

export async function readJsonFile(path: string, label: string): Promise<unknown> {
  let content: string;
  try {
    content = await Deno.readTextFile(path);
  } catch (error) {
    // Only a missing file is a usage mistake; permission or I/O failures on an
    // existing file are runtime errors and must keep exit code 1.
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    throw INVALID_ARGUMENT.create({ detail: `Invalid ${label}: ${error.message}`, cause: error });
  }
  try {
    return JSON.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw INVALID_ARGUMENT.create({ detail: `Invalid ${label}: ${message}`, cause: error });
  }
}

export async function outputTriggerList<T>(input: {
  command: string;
  items: T[];
  errors: SourceTriggerDiscoveryError[];
  formatItem: (item: T) => string;
}): Promise<void> {
  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope(input.command, {
      items: input.items,
      errors: input.errors,
    }));
    if (input.errors.length > 0) return exitProcessAfterOutput(1);
    return;
  }

  if (input.items.length === 0) {
    cliLogger.info(`No ${input.command} found.`);
  } else {
    for (const item of input.items) {
      cliLogger.info(input.formatItem(item));
    }
  }

  if (input.errors.length > 0) {
    cliLogger.error("");
    cliLogger.error(`${input.errors.length} ${input.command} file failed to load:`);
    for (const error of input.errors) {
      cliLogger.error(`  - ${error.sourcePath}: ${error.message}`);
    }
    return exitProcessAfterOutput(1);
  }
}

export async function outputTriggerRun(input: {
  command: string;
  triggerId: string;
  target: { kind: string; id: string };
  output?: unknown;
  durationMs: number;
}): Promise<void> {
  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope(input.command, input));
    return;
  }

  cliLogger.info(
    `${input.command} "${input.triggerId}" ran ${input.target.kind} "${input.target.id}" in ${input.durationMs}ms`,
  );
  if (input.output !== undefined) {
    cliLogger.info(JSON.stringify(input.output, null, 2));
  }
}
