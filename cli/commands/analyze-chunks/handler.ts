/**
 * Analyze chunks command handler
 */

import { defineSchema, lazySchema } from "veryfront/schemas";
import { cwd } from "veryfront/internal/platform";
import { analyzeChunksCommand } from "./command.ts";
import { showHeader } from "#cli/utils";
import { CommonArgs, createArgParser, parseArgsOrThrow } from "#cli/shared/args";
import type { ParsedArgs } from "#cli/shared/types";

const getAnalyzeChunksArgsSchema = defineSchema((v) =>
  v.object({
    projectDir: v.string().default(""),
    output: v.string().optional(),
  })
);

const AnalyzeChunksArgsSchema = lazySchema(getAnalyzeChunksArgsSchema);

export const parseAnalyzeChunksArgs = createArgParser(AnalyzeChunksArgsSchema, {
  projectDir: CommonArgs.projectDir,
  output: CommonArgs.output,
});

export async function handleAnalyzeChunksCommand(args: ParsedArgs): Promise<void> {
  showHeader();
  const data = parseArgsOrThrow(parseAnalyzeChunksArgs, "analyze-chunks", args);
  await analyzeChunksCommand({
    projectDir: data.projectDir || cwd(),
    output: data.output,
  });
}
