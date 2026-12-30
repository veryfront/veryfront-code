/**
 * The second source check, for modules that take values out with patterns.
 *
 * It analyzes the module once more with its patterns written as property
 * reads. It runs only for a module the first check accepts, and all it can do
 * is refuse one more: when it reaches a limit or fails, the first check's
 * answer stands.
 *
 * @module
 */

import type { ASTNode } from "#veryfront/extensions/parser/index.ts";
import { hasTrackedPattern, hideTemporaryNames, writePatternsAsReads } from "./pattern-reads.ts";
import {
  analyzeRewrittenSource,
  analyzeSourceCapabilities,
  getParser,
  type ParseOnlyParser,
  type SourceCapabilityAnalysis,
  type SourceParseOptions,
} from "./source-capability-analyzer.ts";

/** Far below the first check's limit: this check may be skipped, not slow. */
const MAX_PATTERN_CHECK_STEPS = 10_000_000;

/** A failure here must not replace the first check's answer: the second one looks again. */
function mayHavePattern(program: ASTNode): boolean {
  try {
    return hasTrackedPattern(program);
  } catch {
    return true;
  }
}

/** The first check, unchanged, that also looks for patterns in what it parsed. */
export async function analyzeAndFindPatterns(
  source: string,
  options: SourceParseOptions,
  suppliedParser?: ParseOnlyParser,
): Promise<SourceCapabilityAnalysis | null> {
  let parser: ParseOnlyParser;
  try {
    parser = suppliedParser ?? await getParser();
  } catch {
    // The caller asks why there is no analysis.
    return null;
  }
  let parsed: ASTNode | undefined;
  const analysis = await analyzeSourceCapabilities(source, options, {
    parse: async (request) => parsed = await parser.parse(request),
  });
  if (analysis === null) return null;
  const refused = analysis.hasDynamicCodeGeneration && !analysis.onlyReadsVariableKeys;
  return { ...analysis, hasPatterns: !refused && parsed !== undefined && mayHavePattern(parsed) };
}

/**
 * Analyze the module with its patterns written as reads. Null says that there
 * is nothing to add: no such pattern, or a limit was reached.
 */
export async function analyzePatterns(
  source: string,
  options: SourceParseOptions,
  parser?: ParseOnlyParser,
): Promise<SourceCapabilityAnalysis | null> {
  let changed = false;
  const analysis = await analyzeRewrittenSource(
    source,
    options,
    (program) => {
      changed = hasTrackedPattern(program);
      if (changed) writePatternsAsReads(program);
    },
    MAX_PATTERN_CHECK_STEPS,
    parser,
  );
  if (!changed || analysis === null || analysis.tooComplex === true) return null;
  const read = analysis.unresolvedComputedRead;
  return read === undefined ? analysis : {
    ...analysis,
    unresolvedComputedRead: { ...read, expression: hideTemporaryNames(read.expression) },
  };
}
