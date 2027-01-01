import type {
  EvalAnswerGroundednessMetricOptions,
  EvalKnowledgeCitationMetricOptions,
  EvalKnowledgeExpectedSource,
  EvalKnowledgeMrrMetricOptions,
  EvalKnowledgeRetrievalMetricOptions,
  EvalMetric,
  EvalMetricContext,
  EvalMetricFamily,
  EvalMetricResult,
  EvalMetricThreshold,
  EvalRecord,
  EvalSeverity,
  EvalToolCallCountOptions,
  EvalToolCallMatchOptions,
} from "./types.ts";
import { formatEvalMetricLabel } from "./metric-labels.ts";
import {
  allowReasonExport,
  countReasonItems,
  describeThresholdMiss,
  formatReasonNumber,
  formatReasonValue,
  isNegatedThreshold,
  joinReasons,
  listReasonNames,
  type MetricReason,
  mustBeAbsent,
  NO_CITATIONS_REASON,
  plainReason,
  quoteReasonText,
} from "./metric-reasons.ts";
import {
  describeCalledToolFound,
  describeFailedTools,
  describeNotCalledToolFound,
  describeToolCallCountFound,
  evaluateCalledTool,
  evaluateNotCalledTool,
  evaluateToolCallCount,
  findEvalToolCalls,
  isEvalToolFailed,
  validateEvalToolCallCountOptions,
  validateEvalToolCallMatchOptions,
} from "./tool-behavior.ts";
import {
  assertFiniteEvalNumber,
  createEvalValidationError,
  isEvalRecord,
  normalizeEvalString,
} from "./validation.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";

/**
 * An evaluator's result before its threshold applies. `missReason` becomes the explanation only
 * when the result fails and has no explanation of its own. `foundReason` takes its place when the
 * check held but its threshold requires that it does not. Neither reaches a report.
 */
type EvaluatedMetricResult = EvalMetricResult & {
  missReason?: MetricReason;
  foundReason?: MetricReason;
};

type MetricEvaluator = (
  record: EvalRecord,
  context?: EvalMetricContext,
) => EvaluatedMetricResult | Promise<EvaluatedMetricResult>;

type UngradedMetric = Omit<EvalMetric, "gate" | "soft" | "budget" | "evaluate"> & {
  evaluate(record: EvalRecord, context?: EvalMetricContext): Promise<EvaluatedMetricResult>;
};

type KnowledgeEntry = {
  source: string;
  sourceCandidates: string[];
  contentCandidates: string[];
  evidenceCandidates: string[];
};

type CitationEntry = {
  source: string;
  sourceCandidates: string[];
  textCandidates: string[];
};

type CitationReferenceSet = {
  expected?: EvalKnowledgeExpectedSource[];
  expectedFrom?: string;
  retrieved: KnowledgeEntry[];
};

type JudgeRubricInput = {
  rubric: string;
  judge?: (input: {
    rubric: string;
    input: unknown;
    output: Record<string, unknown>;
    reference?: unknown;
    metadata: Record<string, unknown>;
    /** Aborts when the eval record exceeds its time limit. */
    signal?: AbortSignal;
  }) => Promise<{ score: number; pass?: boolean; explanation?: string }>;
};

const DEFAULT_KNOWLEDGE_TOOL = "veryfront__search_knowledge";
const LEGACY_KNOWLEDGE_TOOL = "search_knowledge";
const DEFAULT_EXPECTED_KNOWLEDGE_PATH = "metadata.expectedKnowledge";
const DEFAULT_GROUNDEDNESS_RUBRIC =
  "Rate whether the answer is grounded in the retrieved evidence and avoids unsupported claims.";
const KNOWLEDGE_COLLECTION_KEYS = ["data", "matches", "results", "items", "chunks", "documents"];
const CITATION_COLLECTION_KEYS = ["citations", "sources", "references"];
const KNOWLEDGE_SOURCE_KEYS = [
  "path",
  "source",
  "id",
  "title",
  "name",
  "document_code",
  "documentCode",
  "url",
  "href",
];
const CITATION_TEXT_KEYS = ["text", "quote", "marker", "label", "content", "snippet", "excerpt"];
const KNOWLEDGE_CONTENT_KEYS = [
  "content",
  "text",
  "text_excerpt",
  "textExcerpt",
  "snippet",
  "excerpt",
  "chunk",
  "body",
  "verification_quote",
  "verificationQuote",
];
const KNOWLEDGE_MATCHED_FIELD_KEYS = ["matched_fields", "matchedFields"];
const KNOWLEDGE_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "with",
  "this",
  "from",
  "shall",
  "must",
  "will",
  "have",
  "been",
  "being",
  "their",
  "which",
  "into",
  "also",
  "each",
  "they",
  "such",
  "should",
  "would",
  "could",
]);

function getOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (output && typeof output === "object") {
    const record = output as Record<string, unknown>;
    if (typeof record.text === "string") return record.text;
    if (typeof record.output === "string") return record.output;
  }
  return stableStringify(output);
}

const INVALID_JSON_TEXT = Symbol("invalid-json-text");

function getOutputJson(output: unknown): { fromText: boolean; value: unknown } {
  if (output && typeof output === "object") {
    const record = output as Record<string, unknown>;
    if (Object.hasOwn(record, "json")) return { fromText: false, value: record.json };
    if (Object.hasOwn(record, "text") && typeof record.text === "string") {
      return { fromText: true, value: parseJsonText(record.text) };
    }
  }
  return { fromText: false, value: output };
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return INVALID_JSON_TEXT;
  }
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (!value || typeof value !== "object") return value;
  const sorted = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value).sort(compareStrings)) {
    sorted[key] = sortJsonValue((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getPathValue(value: unknown, path: string): unknown {
  return path.split(".").filter(Boolean).reduce<unknown>((current, segment) => {
    if (!isRecord(current)) return undefined;
    return current[segment];
  }, value);
}

function normalizeComparable(value: string): string {
  return value.trim().toLowerCase().replaceAll("\\", "/").replace(/^\.\//, "");
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    const normalized = normalizeComparable(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(value);
  }
  return unique;
}

function collectStringField(record: Record<string, unknown>, key: string): string[] {
  const value = record[key];
  return typeof value === "string" && value.trim() ? [value] : [];
}

function collectLeafStrings(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value] : [];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (Array.isArray(value)) return value.flatMap(collectLeafStrings);
  if (!isRecord(value)) return [];
  return Object.values(value).flatMap(collectLeafStrings);
}

function collectFrontmatterValues(value: unknown): string[] {
  if (!Array.isArray(value)) return collectLeafStrings(value);

  const values: string[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      values.push(...collectLeafStrings(entry));
      continue;
    }
    const fieldValue = entry.value;
    if (typeof fieldValue === "string" && fieldValue.trim()) values.push(fieldValue);
  }
  return values;
}

function formatFrontmatterEvidence(value: unknown): string[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    const pairs = value.flatMap((entry) => {
      if (!isRecord(entry)) return collectLeafStrings(entry);
      const key = typeof entry.key === "string" && entry.key.trim() ? `${entry.key}: ` : "";
      return collectLeafStrings(entry.value).map((fieldValue) => `${key}${fieldValue}`);
    });
    return pairs.length > 0 ? [`frontmatter: ${pairs.join("; ")}`] : [];
  }

  if (isRecord(value)) {
    const pairs = Object.entries(value).flatMap(([key, fieldValue]) =>
      collectLeafStrings(fieldValue).map((item) => `${key}: ${item}`)
    );
    return pairs.length > 0 ? [`frontmatter: ${pairs.join("; ")}`] : [];
  }

  const values = collectLeafStrings(value);
  return values.length > 0 ? [`frontmatter: ${values.join("; ")}`] : [];
}

function collectCompactEvidence(item: Record<string, unknown>): string[] {
  const matchedFields = KNOWLEDGE_MATCHED_FIELD_KEYS.flatMap((key) =>
    collectLeafStrings(item[key])
  );
  return [
    ...(matchedFields.length > 0 ? [`matched_fields: ${matchedFields.join("; ")}`] : []),
    ...formatFrontmatterEvidence(item.frontmatter),
  ];
}

function extractKnowledgeItems(output: unknown): unknown[] {
  if (Array.isArray(output)) return output;
  if (!isRecord(output)) return [];

  for (const key of KNOWLEDGE_COLLECTION_KEYS) {
    const value = output[key];
    if (Array.isArray(value)) return value;
  }

  return KNOWLEDGE_SOURCE_KEYS.some((key) => typeof output[key] === "string") ? [output] : [];
}

function createKnowledgeEntry(item: unknown): KnowledgeEntry | null {
  if (!isRecord(item)) {
    if (typeof item === "string" && item.trim()) {
      return {
        source: item,
        sourceCandidates: [item],
        contentCandidates: [item],
        evidenceCandidates: [item],
      };
    }
    return null;
  }

  const sourceCandidates = uniqueStrings([
    ...KNOWLEDGE_SOURCE_KEYS.flatMap((key) => collectStringField(item, key)),
    ...collectFrontmatterValues(item.frontmatter),
  ]);
  const contentCandidates = uniqueStrings(
    KNOWLEDGE_CONTENT_KEYS.flatMap((key) => collectStringField(item, key)),
  );
  const source = sourceCandidates[0] ?? contentCandidates[0] ?? stableStringify(item);
  const evidenceCandidates = uniqueStrings([
    ...contentCandidates,
    ...collectCompactEvidence(item),
  ]);

  return {
    source,
    sourceCandidates: sourceCandidates.length === 0 ? [source] : sourceCandidates,
    contentCandidates,
    evidenceCandidates: evidenceCandidates.length === 0 ? [source] : evidenceCandidates,
  };
}

function getKnowledgeEntries(record: EvalRecord, tool = DEFAULT_KNOWLEDGE_TOOL): KnowledgeEntry[] {
  const explicitEntries = (record.retrievedContext ?? [])
    .map(createKnowledgeEntry)
    .filter((entry): entry is KnowledgeEntry => entry !== null);
  if (explicitEntries.length > 0) return explicitEntries;

  return findEvalToolCalls(record, tool)
    .filter((call) => !isEvalToolFailed(call))
    .flatMap((call) => extractKnowledgeItems(call.output))
    .map(createKnowledgeEntry)
    .filter((entry): entry is KnowledgeEntry => entry !== null);
}

function resolveKnowledgeTool(record: EvalRecord, configuredTool?: string): string {
  if (configuredTool !== undefined) return configuredTool;
  return findEvalToolCalls(record, DEFAULT_KNOWLEDGE_TOOL).length > 0
    ? DEFAULT_KNOWLEDGE_TOOL
    : LEGACY_KNOWLEDGE_TOOL;
}

function extractCitationItems(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return [];

  for (const key of CITATION_COLLECTION_KEYS) {
    const citations = value[key];
    if (Array.isArray(citations)) return citations;
  }

  return KNOWLEDGE_SOURCE_KEYS.some((key) => typeof value[key] === "string") ? [value] : [];
}

function createCitationEntry(item: unknown): CitationEntry | null {
  if (!isRecord(item)) {
    if (typeof item === "string" && item.trim()) {
      return {
        source: item,
        sourceCandidates: [item],
        textCandidates: [item],
      };
    }
    return null;
  }

  const sourceCandidates = uniqueStrings(
    KNOWLEDGE_SOURCE_KEYS.flatMap((key) => collectStringField(item, key)),
  );
  const textCandidates = uniqueStrings(
    CITATION_TEXT_KEYS.flatMap((key) => collectStringField(item, key)),
  );
  const source = sourceCandidates[0] ?? textCandidates[0] ?? stableStringify(item);
  return {
    source,
    sourceCandidates: sourceCandidates.length === 0 ? [source] : sourceCandidates,
    textCandidates,
  };
}

function getCitationEntries(
  record: EvalRecord,
  options: EvalKnowledgeCitationMetricOptions,
): CitationEntry[] {
  if (options.citationsFrom) {
    return extractCitationItems(getPathValue(record, options.citationsFrom))
      .map(createCitationEntry)
      .filter((entry): entry is CitationEntry => entry !== null);
  }

  const explicitCitations = (record.citations ?? [])
    .map(createCitationEntry)
    .filter((entry): entry is CitationEntry => entry !== null);
  if (explicitCitations.length > 0) return explicitCitations;

  return extractCitationItems(record.output)
    .map(createCitationEntry)
    .filter((entry): entry is CitationEntry => entry !== null);
}

function expectedSourceLabel(expected: EvalKnowledgeExpectedSource): string {
  if (typeof expected === "string") return expected;
  return expected.path ?? expected.source ?? expected.documentCode ?? expected.document_code ??
    expected.id ?? expected.title ?? expected.contentMatch ?? expected.verificationQuote ??
    expected.content ?? expected.text ?? stableStringify(expected);
}

function normalizeExpectedKnowledgeSources(value: unknown): EvalKnowledgeExpectedSource[] {
  const values = Array.isArray(value) ? value : [value];
  return values.filter((entry): entry is EvalKnowledgeExpectedSource => {
    if (typeof entry === "string") return entry.trim().length > 0;
    if (!isRecord(entry)) return false;
    return Object.keys(entry).length > 0;
  });
}

function resolveExpectedKnowledgeSources(
  record: EvalRecord,
  options: EvalKnowledgeRetrievalMetricOptions | EvalKnowledgeMrrMetricOptions,
): {
  expected: EvalKnowledgeExpectedSource[];
  expectedFrom?: string;
} {
  if (options.expected) return { expected: options.expected };

  const expectedFrom = options.expectedFrom ?? DEFAULT_EXPECTED_KNOWLEDGE_PATH;
  return {
    expected: normalizeExpectedKnowledgeSources(getPathValue(record, expectedFrom)),
    expectedFrom,
  };
}

function createKnowledgeMetricConfig(
  options:
    | EvalKnowledgeRetrievalMetricOptions
    | EvalKnowledgeMrrMetricOptions
    | EvalKnowledgeCitationMetricOptions,
): Record<string, unknown> {
  return {
    ...options,
    ...(!options.expected
      ? { expectedFrom: options.expectedFrom ?? DEFAULT_EXPECTED_KNOWLEDGE_PATH }
      : {}),
  };
}

function resolveCitationReferenceSet(
  record: EvalRecord,
  options: EvalKnowledgeCitationMetricOptions,
  tool: string,
): CitationReferenceSet {
  const expectedResult = resolveExpectedKnowledgeSources(record, options);
  if (expectedResult.expected.length > 0) {
    return {
      expected: expectedResult.expected,
      ...(expectedResult.expectedFrom ? { expectedFrom: expectedResult.expectedFrom } : {}),
      retrieved: [],
    };
  }

  const allEntries = getKnowledgeEntries(record, tool);
  const retrieved = options.k === undefined ? allEntries : allEntries.slice(0, options.k);
  return { retrieved };
}

function citationLabels(citations: CitationEntry[]): string[] {
  return citations.map((citation) => citation.source);
}

function citationMatchesExpected(
  expected: EvalKnowledgeExpectedSource,
  citation: CitationEntry,
): boolean {
  if (typeof expected === "string") {
    return matchesStringCandidate(expected, citation.sourceCandidates);
  }

  const sourceExpectations = [
    expected.path,
    expected.source,
    expected.id,
    expected.title,
    expected.documentCode,
    expected.document_code,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (sourceExpectations.length > 0) {
    return sourceExpectations.some((value) =>
      matchesStringCandidate(value, citation.sourceCandidates)
    );
  }

  const contentExpectations = [
    expected.contentMatch,
    expected.verificationQuote,
    expected.content,
    expected.text,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  return contentExpectations.some((value) => matchesContent(value, citation.textCandidates));
}

function citationMatchesKnowledgeEntry(citation: CitationEntry, entry: KnowledgeEntry): boolean {
  return citation.sourceCandidates.some((candidate) =>
    matchesStringCandidate(candidate, entry.sourceCandidates)
  );
}

function citationIsSupported(
  citation: CitationEntry,
  references: CitationReferenceSet,
): boolean {
  if (references.expected && references.expected.length > 0) {
    return references.expected.some((expected) => citationMatchesExpected(expected, citation));
  }
  return references.retrieved.some((entry) => citationMatchesKnowledgeEntry(citation, entry));
}

function referenceLabels(references: CitationReferenceSet): string[] {
  if (references.expected && references.expected.length > 0) {
    return references.expected.map(expectedSourceLabel);
  }
  return retrievedSources(references.retrieved);
}

function missingCitationReferencesResult(
  name: string,
  tool: string,
  citations: CitationEntry[],
): EvalMetricResult {
  return {
    name,
    family: "knowledge",
    severity: "gate",
    skipped: true,
    explanation: "No expected or retrieved knowledge sources were available for citation scoring.",
    evidence: {
      tool,
      citations: citationLabels(citations),
    },
  };
}

function missingCitationResult(
  name: string,
  tool: string,
  references: CitationReferenceSet,
): EvalMetricResult {
  return {
    name,
    family: "knowledge",
    severity: "gate",
    score: 0,
    pass: false,
    explanation: NO_CITATIONS_REASON,
    evidence: {
      tool,
      citations: [],
      ...(references.expected && references.expected.length > 0
        ? {
          expected: references.expected.map(expectedSourceLabel),
          ...(references.expectedFrom ? { expectedFrom: references.expectedFrom } : {}),
        }
        : { retrieved: retrievedSources(references.retrieved) }),
    },
  };
}

function missingExpectedKnowledgeResult(
  name: string,
  tool: string,
  expectedFrom: string | undefined,
  entries: KnowledgeEntry[],
  k: number,
): EvalMetricResult {
  return {
    name,
    family: "knowledge",
    severity: "gate",
    skipped: true,
    explanation: expectedFrom
      ? `No expected knowledge sources found at ${expectedFrom}.`
      : "No expected knowledge sources were configured.",
    evidence: {
      tool,
      k,
      retrieved: retrievedSources(entries),
      ...(expectedFrom ? { expectedFrom } : {}),
    },
  };
}

function matchesStringCandidate(expected: string, candidates: string[]): boolean {
  const normalizedExpected = normalizeComparable(expected);
  return candidates.some((candidate) => normalizeComparable(candidate) === normalizedExpected);
}

function significantWords(value: string): string[] {
  return [...value.toLowerCase().matchAll(/\b[a-z0-9]{4,}\b/g)]
    .map((match) => match[0])
    .filter((word) => !KNOWLEDGE_STOP_WORDS.has(word))
    .slice(0, 12);
}

function matchesContent(expected: string, candidates: string[]): boolean {
  const normalizedExpected = normalizeComparable(expected);
  if (candidates.some((candidate) => normalizeComparable(candidate).includes(normalizedExpected))) {
    return true;
  }

  const words = significantWords(expected);
  if (words.length === 0) return false;
  return candidates.some((candidate) => {
    const normalizedCandidate = normalizeComparable(candidate);
    const matches = words.filter((word) => normalizedCandidate.includes(word)).length;
    return matches / words.length >= 0.6;
  });
}

function expectedMatchesEntry(
  expected: EvalKnowledgeExpectedSource,
  entry: KnowledgeEntry,
): boolean {
  if (typeof expected === "string") return matchesStringCandidate(expected, entry.sourceCandidates);

  const sourceExpectations = [
    expected.path,
    expected.source,
    expected.id,
    expected.title,
    expected.documentCode,
    expected.document_code,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  const contentExpectations = [
    expected.contentMatch,
    expected.verificationQuote,
    expected.content,
    expected.text,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);

  const sourceMatched = sourceExpectations.length === 0 ||
    sourceExpectations.some((value) => matchesStringCandidate(value, entry.sourceCandidates));
  const contentMatched = contentExpectations.length === 0 ||
    contentExpectations.some((value) => matchesContent(value, entry.contentCandidates));

  return sourceMatched && contentMatched;
}

function findMatchedExpectedSources(
  entries: KnowledgeEntry[],
  expected: EvalKnowledgeExpectedSource[],
): string[] {
  return expected
    .filter((source) => entries.some((entry) => expectedMatchesEntry(source, entry)))
    .map(expectedSourceLabel);
}

function retrievedSources(entries: KnowledgeEntry[]): string[] {
  return entries.map((entry) => entry.source);
}

/** Give a failed result a reason, unless it already explains itself. */
function explainMiss(
  { missReason, foundReason, ...result }: EvaluatedMetricResult,
  threshold?: EvalMetricThreshold,
  graded = false,
): EvalMetricResult {
  if (result.pass !== false || result.skipped || result.explanation) return result;
  const thresholdMiss = threshold && typeof result.score === "number"
    ? describeThresholdMiss(result.score, threshold)
    : undefined;
  const negated = foundReason !== undefined && thresholdMiss !== undefined &&
    threshold !== undefined && isNegatedThreshold(threshold, graded);
  const { explanation, plain } = joinReasons(
    negated ? [foundReason] : [missReason, thresholdMiss && plainReason(thresholdMiss)],
  );
  if (!explanation) return result;
  const explained = { ...result, explanation };
  return plain ? allowReasonExport(explained) : explained;
}

function withSeverity(
  metric: UngradedMetric,
  severity: EvalSeverity,
  threshold?: EvalMetricThreshold,
): EvalMetric {
  const normalizedThreshold = normalizeMetricThreshold(threshold);
  const base = {
    ...metric,
    severity,
    ...(normalizedThreshold ? { threshold: normalizedThreshold } : {}),
  };
  return {
    ...base,
    async evaluate(record, context) {
      const result = await metric.evaluate(record, context);
      const next = {
        ...result,
        name: metric.name,
        family: metric.family,
        severity,
      };
      if (!normalizedThreshold || result.skipped || typeof next.score !== "number") {
        return explainMiss(next);
      }

      const minPass = normalizedThreshold.min === undefined ||
        next.score >= normalizedThreshold.min;
      const maxPass = normalizedThreshold.max === undefined ||
        next.score <= normalizedThreshold.max;
      const thresholdPass = minPass && maxPass;
      return explainMiss(
        {
          ...next,
          pass: next.pass === undefined ? thresholdPass : next.pass && thresholdPass,
        },
        normalizedThreshold,
        next.pass === undefined,
      );
    },
    gate(nextThreshold?: EvalMetricThreshold) {
      return withSeverity(base, "gate", nextThreshold ?? normalizedThreshold);
    },
    soft(nextThreshold?: EvalMetricThreshold) {
      return withSeverity(base, "soft", nextThreshold ?? normalizedThreshold);
    },
    budget(nextThreshold?: EvalMetricThreshold) {
      return withSeverity(base, "budget", nextThreshold ?? normalizedThreshold);
    },
  };
}

function normalizeMetricThreshold(
  threshold: EvalMetricThreshold | undefined,
): EvalMetricThreshold | undefined {
  if (threshold === undefined) return undefined;
  if (!isEvalRecord(threshold)) {
    throw createEvalValidationError("Eval metric threshold must be an object");
  }
  if (threshold.min === undefined && threshold.max === undefined) {
    throw createEvalValidationError("Eval metric threshold requires min or max");
  }
  if (threshold.min !== undefined) {
    assertFiniteEvalNumber(threshold.min, "Eval metric threshold min");
  }
  if (threshold.max !== undefined) {
    assertFiniteEvalNumber(threshold.max, "Eval metric threshold max");
  }
  if (
    threshold.min !== undefined && threshold.max !== undefined &&
    threshold.min > threshold.max
  ) {
    throw createEvalValidationError("Eval metric threshold min cannot exceed max");
  }
  return { ...threshold };
}

function normalizeKnowledgeK(value: number, label: string): number {
  assertFiniteEvalNumber(value, label, { integer: true, min: 1 });
  return value;
}

function normalizeOptionalKnowledgeK(
  value: number | undefined,
  label: string,
): number | undefined {
  return value === undefined ? undefined : normalizeKnowledgeK(value, label);
}

function normalizeBudgetLimit(value: number, label: string): number {
  assertFiniteEvalNumber(value, label, { min: 0 });
  return value;
}

function createMetric(
  name: string,
  family: EvalMetricFamily,
  evaluator: MetricEvaluator,
  config?: Record<string, unknown>,
): EvalMetric {
  const label = formatEvalMetricLabel(name, config);
  const metric = {
    name,
    family,
    severity: "gate" as const,
    ...(config ? { config } : {}),
    async evaluate(
      record: EvalRecord,
      context?: EvalMetricContext,
    ): Promise<EvaluatedMetricResult> {
      const result = await evaluator(record, context);
      return {
        ...result,
        name,
        family,
        severity: "gate",
        // An evaluator that phrased its own outcome knows more than the static label does.
        ...(label !== undefined && result.label === undefined ? { label } : {}),
      };
    },
  };

  return withSeverity(metric, "gate");
}

function createKnowledgeMetric(
  name: string,
  evaluator: MetricEvaluator,
  config: Record<string, unknown>,
): EvalMetric {
  return createMetric(name, "knowledge", evaluator, config).gate({ min: 1 });
}

function scoreResult(
  name: string,
  family: EvalMetricFamily,
  severity: EvalSeverity,
  pass: boolean,
  describeMiss: () => MetricReason,
  describeFound: () => MetricReason,
): EvaluatedMetricResult {
  return {
    name,
    family,
    severity,
    score: pass ? 1 : 0,
    pass,
    // A result that passes on its own can still miss a threshold, which is a different reason.
    ...(pass ? { foundReason: describeFound() } : { missReason: describeMiss() }),
  };
}

/** Add what a check found, only when it held. A miss never builds the text. */
function withFoundReason<T extends Pick<EvalMetricResult, "pass">>(
  result: T,
  describeFound: () => MetricReason,
): T & Pick<EvaluatedMetricResult, "foundReason"> {
  return result.pass ? { ...result, foundReason: describeFound() } : result;
}

function describeExactMatchMiss(expected: string | undefined): MetricReason {
  return expected === undefined
    ? plainReason("The case has no reference to compare the answer with.")
    : `Expected the answer to be exactly ${quoteReasonText(expected)}.`;
}

function describeExactMatchFound(expected: string | undefined): MetricReason {
  return expected === undefined
    ? plainReason("The answer and the reference are both missing, but they must be different.")
    : `The answer is exactly ${quoteReasonText(expected)}, but it must be different.`;
}

function describeJsonMatchMiss(actual: unknown, expected: unknown): MetricReason {
  const expectedJson: string | undefined = stableStringify(expected);
  if (expectedJson === undefined) {
    return plainReason("The case has no expected JSON to compare the answer with.");
  }
  const reason = `Expected the answer to match the JSON ${formatReasonValue(expectedJson)}`;
  return actual === INVALID_JSON_TEXT
    ? `${reason}, but it is not valid JSON.`
    : `${reason}, but its JSON is different.`;
}

function describeJsonMatchFound(expected: unknown): MetricReason {
  const expectedJson: string | undefined = stableStringify(expected);
  return expectedJson === undefined
    ? plainReason("The answer and the expected JSON are both missing, but they must be different.")
    : `The answer matches the JSON ${formatReasonValue(expectedJson)}, but it must be different.`;
}

/** Say that the named sources a negated check found must be absent. */
function describeFoundSources(
  verb: string,
  sources: string[],
  position = "",
): { foundReason?: MetricReason } {
  const names = new Set(sources);
  if (names.size === 0) return {};
  return {
    foundReason: mustBeAbsent(`${verb} ${listReasonNames(sources)}${position}`, names.size),
  };
}

function describeJudgeMiss(score: number): string {
  return `The judge did not pass the answer and scored it ${Number(score.toFixed(3))}.`;
}

/** Add a labelled list of names to a plain reason, unless the list is empty. */
function withNames(reason: string, label: string, names: string[]): MetricReason {
  return names.length === 0
    ? plainReason(reason)
    : `${reason} ${label}: ${listReasonNames(names)}.`;
}

function describePrecision(relevantCount: number, retrievedCount: number): string {
  if (retrievedCount === 0) return "No sources were retrieved.";
  const retrieved = countReasonItems(retrievedCount, "retrieved source");
  return `${relevantCount} of ${retrieved} matched an expected source.`;
}

function describeTokenMiss(
  usages: Array<{ kind: string; used: number | undefined; limit: number | undefined }>,
): string {
  const over = usages.flatMap(({ kind, used, limit }) =>
    used !== undefined && limit !== undefined && used > limit
      ? [`${used} ${kind} tokens (limit ${limit})`]
      : []
  );
  return `Used ${over.join(" and ")}.`;
}

/** Metric factories for deterministic answers, agent behavior, operations, and judges. */
export const metrics = {
  answer: {
    exactMatch(): EvalMetric {
      return createMetric("answer.exactMatch", "answer", (record) => {
        const expected = getOutputText(record.reference);
        const pass = getOutputText(record.output) === expected;
        return scoreResult(
          "answer.exactMatch",
          "answer",
          "gate",
          pass,
          () => describeExactMatchMiss(expected),
          () => describeExactMatchFound(expected),
        );
      });
    },

    contains(options: { text: string; caseSensitive?: boolean }): EvalMetric {
      const text = normalizeEvalString(options?.text, "answer.contains text");
      if (
        options.caseSensitive !== undefined &&
        typeof options.caseSensitive !== "boolean"
      ) {
        throw createEvalValidationError("answer.contains caseSensitive must be a boolean");
      }
      const config = { ...options, text };
      return createMetric("answer.contains", "answer", (record) => {
        const actual = getOutputText(record.output);
        const pass = config.caseSensitive
          ? actual.includes(text)
          : actual.toLowerCase().includes(text.toLowerCase());
        return scoreResult(
          "answer.contains",
          "answer",
          "gate",
          pass,
          () =>
            `Expected ${quoteReasonText(text)} in the answer${
              config.caseSensitive ? ", matching case" : ""
            }.`,
          () => mustBeAbsent(`Found ${quoteReasonText(text)} in the answer`, 1),
        );
      }, config);
    },

    regex(options: { pattern: string; flags?: string }): EvalMetric {
      const pattern = normalizeEvalString(options?.pattern, "answer.regex pattern");
      if (options.flags !== undefined && typeof options.flags !== "string") {
        throw createEvalValidationError("answer.regex flags must be a string");
      }
      try {
        new RegExp(pattern, options.flags);
      } catch (error) {
        throw createEvalValidationError(
          `answer.regex pattern is invalid: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      const config = { pattern, ...(options.flags ? { flags: options.flags } : {}) };
      return createMetric("answer.regex", "answer", (record) => {
        const compiled = new RegExp(pattern, options.flags);
        return scoreResult(
          "answer.regex",
          "answer",
          "gate",
          compiled.test(getOutputText(record.output)),
          () =>
            `Expected the answer to match pattern ${formatReasonValue(pattern)}${
              options.flags ? ` with flags ${options.flags}` : ""
            }.`,
          () =>
            mustBeAbsent(
              `Found a match for pattern ${formatReasonValue(pattern)}${
                options.flags ? ` with flags ${options.flags}` : ""
              } in the answer`,
              1,
            ),
        );
      }, config);
    },

    jsonMatch(options: { expected?: unknown } = {}): EvalMetric {
      if (!isEvalRecord(options)) {
        throw createEvalValidationError("answer.jsonMatch options must be an object");
      }
      return createMetric("answer.jsonMatch", "answer", (record) => {
        const hasExpectedOption = Object.hasOwn(options, "expected");
        const expectedInput = hasExpectedOption ? options.expected : record.reference;
        const actual = getOutputJson(record.output);
        let expected = expectedInput;
        if (actual.fromText && !hasExpectedOption && typeof expectedInput === "string") {
          const parsedReference = parseJsonText(expectedInput);
          if (parsedReference !== INVALID_JSON_TEXT) expected = parsedReference;
        }
        const pass = actual.value !== INVALID_JSON_TEXT && expected !== INVALID_JSON_TEXT &&
          stableStringify(actual.value) === stableStringify(expected);
        return scoreResult(
          "answer.jsonMatch",
          "answer",
          "gate",
          pass,
          () => describeJsonMatchMiss(actual.value, expected),
          () => describeJsonMatchFound(expected),
        );
      }, options as Record<string, unknown>);
    },

    groundedness(options: EvalAnswerGroundednessMetricOptions = {}): EvalMetric {
      if (!isEvalRecord(options)) {
        throw createEvalValidationError("answer.groundedness options must be an object");
      }
      const groundednessOptions = options as EvalAnswerGroundednessMetricOptions;
      const configuredTool = groundednessOptions.tool === undefined
        ? undefined
        : normalizeEvalString(groundednessOptions.tool, "answer.groundedness tool");
      const rubric = groundednessOptions.rubric === undefined
        ? DEFAULT_GROUNDEDNESS_RUBRIC
        : normalizeEvalString(groundednessOptions.rubric, "answer.groundedness rubric");
      if (
        groundednessOptions.judge !== undefined &&
        typeof groundednessOptions.judge !== "function"
      ) {
        throw createEvalValidationError("answer.groundedness judge must be a function");
      }
      return createMetric("answer.groundedness", "answer", async (record, context) => {
        const tool = resolveKnowledgeTool(record, configuredTool);
        const entries = getKnowledgeEntries(record, tool);
        const evidence = uniqueStrings(entries.flatMap((entry) => entry.evidenceCandidates));
        const sources = uniqueStrings(retrievedSources(entries));

        if (!groundednessOptions.judge) {
          return {
            name: "answer.groundedness",
            family: "answer",
            severity: "gate",
            skipped: true,
            explanation: "No groundedness judge function was provided.",
            evidence: { tool, evidenceCount: evidence.length, sources },
          };
        }

        const output = record.output && typeof record.output === "object"
          ? record.output as Record<string, unknown>
          : { text: getOutputText(record.output) };
        const judged = await groundednessOptions.judge({
          rubric,
          input: record.input,
          output,
          reference: record.reference,
          metadata: record.metadata,
          evidence,
          sources,
          ...(context?.signal ? { signal: context.signal } : {}),
        });
        assertFiniteEvalNumber(judged.score, "answer.groundedness judge score", {
          min: 0,
          max: 1,
        });

        const pass = judged.pass ?? judged.score > 0;
        return {
          name: "answer.groundedness",
          family: "answer",
          severity: "gate",
          score: judged.score,
          pass,
          ...(judged.explanation ? { explanation: judged.explanation } : {}),
          ...(pass ? {} : { missReason: describeJudgeMiss(judged.score) }),
          evidence: { tool, evidenceCount: evidence.length, sources },
        };
      }, {
        ...(configuredTool ? { tool: configuredTool } : {}),
        rubric,
      });
    },
  },

  agent: {
    noFailedTools(): EvalMetric {
      return createMetric("agent.noFailedTools", "agent", (record) => {
        const failedTools = record.trace.toolCalls.filter(isEvalToolFailed).map((tool) =>
          tool.name
        );
        return {
          name: "agent.noFailedTools",
          family: "agent",
          severity: "gate",
          score: failedTools.length === 0 ? 1 : 0,
          pass: failedTools.length === 0,
          ...(failedTools.length > 0
            ? { missReason: describeFailedTools(failedTools), evidence: { failedTools } }
            : {
              foundReason: plainReason("Found no failed tool calls, but at least one must fail."),
            }),
        };
      });
    },

    calledTool(name: string, options?: EvalToolCallMatchOptions): EvalMetric {
      const tool = normalizeEvalString(name, "agent.calledTool name");
      const matchOptions = options ?? {};
      validateEvalToolCallMatchOptions(matchOptions);
      return createMetric(
        "agent.calledTool",
        "agent",
        (record) => ({
          name: "agent.calledTool",
          family: "agent",
          severity: "gate",
          ...withFoundReason(
            evaluateCalledTool(record, tool, matchOptions),
            () =>
              describeCalledToolFound(tool, matchOptions, findEvalToolCalls(record, tool).length),
          ),
        }),
        { tool, ...matchOptions },
      );
    },

    notCalledTool(name: string): EvalMetric {
      const tool = normalizeEvalString(name, "agent.notCalledTool name");
      return createMetric(
        "agent.notCalledTool",
        "agent",
        (record) => ({
          name: "agent.notCalledTool",
          family: "agent",
          severity: "gate",
          ...withFoundReason(
            evaluateNotCalledTool(record, tool),
            () => describeNotCalledToolFound(tool),
          ),
        }),
        { tool },
      );
    },

    toolCallCount(name: string, options: EvalToolCallCountOptions): EvalMetric {
      const tool = normalizeEvalString(name, "agent.toolCallCount name");
      validateEvalToolCallCountOptions(options);
      return createMetric(
        "agent.toolCallCount",
        "agent",
        (record) => ({
          name: "agent.toolCallCount",
          family: "agent",
          severity: "gate",
          ...withFoundReason(
            evaluateToolCallCount(record, tool, options),
            () => describeToolCallCountFound(tool, options, findEvalToolCalls(record, tool).length),
          ),
        }),
        { tool, ...options },
      );
    },
  },

  knowledge: {
    recallAtK(options: EvalKnowledgeRetrievalMetricOptions): EvalMetric {
      const k = normalizeKnowledgeK(options?.k, "knowledge.recallAtK k");
      return createKnowledgeMetric("knowledge.recallAtK", (record) => {
        const tool = resolveKnowledgeTool(record, options.tool);
        const entries = getKnowledgeEntries(record, tool).slice(0, k);
        const { expected, expectedFrom } = resolveExpectedKnowledgeSources(record, options);
        if (expected.length === 0) {
          return missingExpectedKnowledgeResult(
            "knowledge.recallAtK",
            tool,
            expectedFrom,
            entries,
            k,
          );
        }

        const found = findMatchedExpectedSources(entries, expected);
        const missing = expected
          .filter((source) => !entries.some((entry) => expectedMatchesEntry(source, entry)))
          .map(expectedSourceLabel);
        const score = found.length / expected.length;
        return {
          name: "knowledge.recallAtK",
          family: "knowledge",
          severity: "gate",
          score,
          missReason: withNames(
            `Found ${found.length} of ${
              countReasonItems(expected.length, "expected source")
            } in the top ${k}.`,
            "Missing",
            missing,
          ),
          ...describeFoundSources("Found", found, ` in the top ${k}`),
          evidence: {
            tool,
            k,
            retrieved: retrievedSources(entries),
            expected: expected.map(expectedSourceLabel),
            ...(expectedFrom ? { expectedFrom } : {}),
            found,
            foundCount: found.length,
            expectedCount: expected.length,
          },
        };
      }, createKnowledgeMetricConfig({ ...options, k }));
    },

    precisionAtK(options: EvalKnowledgeRetrievalMetricOptions): EvalMetric {
      const k = normalizeKnowledgeK(options?.k, "knowledge.precisionAtK k");
      return createKnowledgeMetric("knowledge.precisionAtK", (record) => {
        const tool = resolveKnowledgeTool(record, options.tool);
        const entries = getKnowledgeEntries(record, tool).slice(0, k);
        const { expected, expectedFrom } = resolveExpectedKnowledgeSources(record, options);
        if (expected.length === 0) {
          return missingExpectedKnowledgeResult(
            "knowledge.precisionAtK",
            tool,
            expectedFrom,
            entries,
            k,
          );
        }

        const relevantEntries = entries.filter((entry) =>
          expected.some((source) => expectedMatchesEntry(source, entry))
        );
        const retrievedCount = entries.length;
        const score = retrievedCount === 0 ? 0 : relevantEntries.length / retrievedCount;
        return {
          name: "knowledge.precisionAtK",
          family: "knowledge",
          severity: "gate",
          score,
          missReason: withNames(
            describePrecision(relevantEntries.length, retrievedCount),
            "Expected",
            expected.map(expectedSourceLabel),
          ),
          ...describeFoundSources("Retrieved", retrievedSources(relevantEntries)),
          evidence: {
            tool,
            k,
            retrieved: retrievedSources(entries),
            expected: expected.map(expectedSourceLabel),
            ...(expectedFrom ? { expectedFrom } : {}),
            relevant: retrievedSources(relevantEntries),
            relevantCount: relevantEntries.length,
            retrievedCount,
          },
        };
      }, createKnowledgeMetricConfig({ ...options, k }));
    },

    mrr(options: EvalKnowledgeMrrMetricOptions): EvalMetric {
      const configuredK = normalizeOptionalKnowledgeK(options?.k, "knowledge.mrr k");
      return createKnowledgeMetric(
        "knowledge.mrr",
        (record) => {
          const tool = resolveKnowledgeTool(record, options.tool);
          const allEntries = getKnowledgeEntries(record, tool);
          const k = configuredK ?? allEntries.length;
          const entries = allEntries.slice(0, k);
          const { expected, expectedFrom } = resolveExpectedKnowledgeSources(record, options);
          if (expected.length === 0) {
            return missingExpectedKnowledgeResult(
              "knowledge.mrr",
              tool,
              expectedFrom,
              entries,
              k,
            );
          }

          const index = entries.findIndex((entry) =>
            expected.some((source) => expectedMatchesEntry(source, entry))
          );
          const rank = index === -1 ? null : index + 1;
          const score = rank === null ? 0 : 1 / rank;
          return {
            name: "knowledge.mrr",
            family: "knowledge",
            severity: "gate",
            score,
            missReason: rank === null
              ? `No expected source was retrieved. Expected: ${
                listReasonNames(expected.map(expectedSourceLabel))
              }.`
              : plainReason(`The first expected source was at rank ${rank}.`),
            ...describeFoundSources(
              "Found",
              retrievedSources(entries.slice(index, index + 1)),
              ` at rank ${rank}`,
            ),
            evidence: {
              tool,
              k,
              retrieved: retrievedSources(entries),
              expected: expected.map(expectedSourceLabel),
              ...(expectedFrom ? { expectedFrom } : {}),
              ...(rank === null ? {} : {
                rank,
                match: entries[index]?.source,
              }),
            },
          };
        },
        createKnowledgeMetricConfig({
          ...options,
          ...(configuredK === undefined ? {} : { k: configuredK }),
        }),
      );
    },

    citationPrecision(options: EvalKnowledgeCitationMetricOptions = {}): EvalMetric {
      const k = normalizeOptionalKnowledgeK(options.k, "knowledge.citationPrecision k");
      const normalizedOptions = { ...options, ...(k === undefined ? {} : { k }) };
      return createKnowledgeMetric("knowledge.citationPrecision", (record) => {
        const tool = resolveKnowledgeTool(record, options.tool);
        const citations = getCitationEntries(record, normalizedOptions);
        const references = resolveCitationReferenceSet(record, normalizedOptions, tool);
        const labels = referenceLabels(references);
        if (labels.length === 0) {
          return missingCitationReferencesResult("knowledge.citationPrecision", tool, citations);
        }
        if (citations.length === 0) {
          return missingCitationResult("knowledge.citationPrecision", tool, references);
        }

        const supportedCitations = citations.filter((citation) =>
          citationIsSupported(citation, references)
        );
        const unsupportedCitations = citations.filter((citation) =>
          !citationIsSupported(citation, references)
        );
        return {
          name: "knowledge.citationPrecision",
          family: "knowledge",
          severity: "gate",
          score: supportedCitations.length / citations.length,
          missReason: withNames(
            `${supportedCitations.length} of ${
              countReasonItems(citations.length, "citation")
            } matched ${references.expected ? "an expected" : "a retrieved"} source.`,
            "Unsupported",
            citationLabels(unsupportedCitations),
          ),
          ...describeFoundSources("Cited", citationLabels(supportedCitations)),
          evidence: {
            tool,
            citations: citationLabels(citations),
            ...(references.expected && references.expected.length > 0
              ? {
                expected: references.expected.map(expectedSourceLabel),
                ...(references.expectedFrom ? { expectedFrom: references.expectedFrom } : {}),
              }
              : { retrieved: retrievedSources(references.retrieved) }),
            supported: citationLabels(supportedCitations),
            unsupported: citationLabels(unsupportedCitations),
            supportedCount: supportedCitations.length,
            citationCount: citations.length,
          },
        };
      }, createKnowledgeMetricConfig(normalizedOptions));
    },

    citationRecall(options: EvalKnowledgeCitationMetricOptions = {}): EvalMetric {
      const k = normalizeOptionalKnowledgeK(options.k, "knowledge.citationRecall k");
      const normalizedOptions = { ...options, ...(k === undefined ? {} : { k }) };
      return createKnowledgeMetric("knowledge.citationRecall", (record) => {
        const tool = resolveKnowledgeTool(record, options.tool);
        const citations = getCitationEntries(record, normalizedOptions);
        const references = resolveCitationReferenceSet(record, normalizedOptions, tool);
        const labels = referenceLabels(references);
        if (labels.length === 0) {
          return missingCitationReferencesResult("knowledge.citationRecall", tool, citations);
        }
        if (citations.length === 0) {
          return missingCitationResult("knowledge.citationRecall", tool, references);
        }

        const cited = references.expected && references.expected.length > 0
          ? references.expected
            .filter((expected) =>
              citations.some((citation) => citationMatchesExpected(expected, citation))
            )
            .map(expectedSourceLabel)
          : references.retrieved
            .filter((entry) =>
              citations.some((citation) => citationMatchesKnowledgeEntry(citation, entry))
            )
            .map((entry) => entry.source);
        const missing = labels.filter((label) =>
          !cited.some((citedLabel) =>
            normalizeComparable(citedLabel) === normalizeComparable(label)
          )
        );

        return {
          name: "knowledge.citationRecall",
          family: "knowledge",
          severity: "gate",
          score: cited.length / labels.length,
          missReason: withNames(
            `Cited ${cited.length} of ${
              countReasonItems(
                labels.length,
                references.expected ? "expected source" : "retrieved source",
              )
            }.`,
            "Missing",
            missing,
          ),
          ...describeFoundSources("Cited", cited),
          evidence: {
            tool,
            citations: citationLabels(citations),
            ...(references.expected && references.expected.length > 0
              ? {
                expected: references.expected.map(expectedSourceLabel),
                ...(references.expectedFrom ? { expectedFrom: references.expectedFrom } : {}),
              }
              : { retrieved: retrievedSources(references.retrieved) }),
            cited,
            missing,
            citedCount: cited.length,
            expectedCount: labels.length,
          },
        };
      }, createKnowledgeMetricConfig(normalizedOptions));
    },
  },

  ops: {
    latency(options: { maxMs: number }): EvalMetric {
      const maxMs = normalizeBudgetLimit(options?.maxMs, "ops.latency maxMs");
      return createMetric("ops.latency", "ops", (record) => {
        const measured = Number.isFinite(record.durationMs) && record.durationMs >= 0;
        const pass = measured && record.durationMs <= maxMs;
        const unmeasured = measured ? undefined : "Eval duration was not measured.";
        return {
          name: "ops.latency",
          family: "ops",
          severity: "budget",
          score: pass ? 1 : 0,
          pass,
          ...(pass
            ? {
              foundReason: plainReason(
                `Took ${
                  formatReasonNumber(record.durationMs, maxMs)
                }ms, within the limit of ${maxMs}ms, but it must be over the limit.`,
              ),
            }
            : {
              explanation: unmeasured ??
                `Took ${
                  formatReasonNumber(record.durationMs, maxMs)
                }ms, over the limit of ${maxMs}ms.`,
            }),
          evidence: { durationMs: record.durationMs, maxMs },
        };
      }, { maxMs });
    },

    tokens(options: { maxTotal?: number; maxInput?: number; maxOutput?: number }): EvalMetric {
      if (!isEvalRecord(options)) {
        throw createEvalValidationError("ops.tokens options must be an object");
      }
      const limits = {
        ...(options.maxTotal === undefined
          ? {}
          : { maxTotal: normalizeBudgetLimit(options.maxTotal, "ops.tokens maxTotal") }),
        ...(options.maxInput === undefined
          ? {}
          : { maxInput: normalizeBudgetLimit(options.maxInput, "ops.tokens maxInput") }),
        ...(options.maxOutput === undefined
          ? {}
          : { maxOutput: normalizeBudgetLimit(options.maxOutput, "ops.tokens maxOutput") }),
      };
      if (Object.keys(limits).length === 0) {
        throw createEvalValidationError(
          "ops.tokens requires maxTotal, maxInput, or maxOutput",
        );
      }
      return createMetric("ops.tokens", "ops", (record) => {
        const inputTokens = record.usage.inputTokens;
        const outputTokens = record.usage.outputTokens;
        const totalTokens = record.usage.totalTokens ??
          (inputTokens !== undefined && outputTokens !== undefined
            ? inputTokens + outputTokens
            : undefined);
        const missing = [
          ...(limits.maxInput !== undefined && inputTokens === undefined ? ["inputTokens"] : []),
          ...(limits.maxOutput !== undefined && outputTokens === undefined ? ["outputTokens"] : []),
          ...(limits.maxTotal !== undefined && totalTokens === undefined ? ["totalTokens"] : []),
        ];
        const inputOk = limits.maxInput === undefined ||
          (inputTokens !== undefined && inputTokens <= limits.maxInput);
        const outputOk = limits.maxOutput === undefined ||
          (outputTokens !== undefined && outputTokens <= limits.maxOutput);
        const totalOk = limits.maxTotal === undefined ||
          (totalTokens !== undefined && totalTokens <= limits.maxTotal);
        const pass = inputOk && outputOk && totalOk;
        const unmeasured = missing.length > 0
          ? `Eval token usage was not measured: ${missing.join(", ")}.`
          : undefined;
        return {
          name: "ops.tokens",
          family: "ops",
          severity: "budget",
          score: pass ? 1 : 0,
          pass,
          ...(pass
            ? {
              foundReason: plainReason(
                "Token usage is within every limit, but it must be over at least one.",
              ),
            }
            : {
              explanation: unmeasured ?? describeTokenMiss([
                { kind: "input", used: inputTokens, limit: limits.maxInput },
                { kind: "output", used: outputTokens, limit: limits.maxOutput },
                { kind: "total", used: totalTokens, limit: limits.maxTotal },
              ]),
            }),
          evidence: { usage: record.usage, limits },
        };
      }, limits);
    },

    cost(options: { maxCredits: number }): EvalMetric {
      if (options && "maxUsd" in options) {
        throw createEvalValidationError(
          "ops.cost maxUsd was removed; budget cost in credits with maxCredits",
        );
      }
      const maxCredits = normalizeBudgetLimit(options?.maxCredits, "ops.cost maxCredits");
      return createMetric("ops.cost", "ops", (record) => {
        const costCredits = record.usage.costCredits;
        const measured = costCredits !== undefined && Number.isFinite(costCredits) &&
          costCredits >= 0;
        const pass = measured && costCredits <= maxCredits;
        const unmeasured = measured ? undefined : "Eval cost was not measured.";
        return {
          name: "ops.cost",
          family: "ops",
          severity: "budget",
          score: pass ? 1 : 0,
          pass,
          ...(pass
            ? {
              foundReason: plainReason(
                `Used ${
                  formatReasonNumber(costCredits, maxCredits)
                } credits, within the limit of ${maxCredits}, but the cost must be over the limit.`,
              ),
            }
            : {
              explanation: unmeasured ??
                `Used ${
                  formatReasonNumber(costCredits ?? 0, maxCredits)
                } credits, over the limit of ${maxCredits}.`,
            }),
          evidence: {
            ...(costCredits === undefined ? {} : { costCredits }),
            maxCredits,
            ...(record.usage.costSource ? { costSource: record.usage.costSource } : {}),
          },
        };
      }, { maxCredits });
    },
  },

  judge: {
    rubric(options: JudgeRubricInput): EvalMetric {
      if (!isEvalRecord(options)) {
        throw createEvalValidationError("judge.rubric options must be an object");
      }
      const rubricOptions = options as JudgeRubricInput;
      const rubric = normalizeEvalString(rubricOptions.rubric, "judge.rubric rubric");
      if (rubricOptions.judge !== undefined && typeof rubricOptions.judge !== "function") {
        throw createEvalValidationError("judge.rubric judge must be a function");
      }
      return createMetric("judge.rubric", "judge", async (record, context) => {
        if (!rubricOptions.judge) {
          return {
            name: "judge.rubric",
            family: "judge",
            severity: "gate",
            skipped: true,
            explanation: "No judge function was provided.",
          };
        }

        const output = record.output && typeof record.output === "object"
          ? record.output as Record<string, unknown>
          : { text: getOutputText(record.output) };
        const judged = await rubricOptions.judge({
          rubric,
          input: record.input,
          output,
          reference: record.reference,
          metadata: record.metadata,
          ...(context?.signal ? { signal: context.signal } : {}),
        });
        assertFiniteEvalNumber(judged.score, "judge.rubric score", { min: 0, max: 1 });
        const pass = judged.pass ?? judged.score > 0;

        return {
          name: "judge.rubric",
          family: "judge",
          severity: "gate",
          score: judged.score,
          pass,
          ...(judged.explanation ? { explanation: judged.explanation } : {}),
          ...(pass ? {} : { missReason: describeJudgeMiss(judged.score) }),
        };
      }, { rubric });
    },
  },
} as const;

export { getOutputText, stableStringify };
