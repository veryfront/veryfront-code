import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { validateBoundedFrameworkInput } from "./bounded-framework-input.ts";
import { restrictExcerpts } from "./scoped-excerpts.ts";
import { type ContentPassage, matchContent } from "./content-passages.ts";
import { getHostedKnowledgeLookupScope } from "./verified-hosted-knowledge-context.ts";
import { snapshotHostedKnowledgeSelector } from "./hosted-runtime-lookup.ts";
import { markScopeFilter } from "#veryfront/embedding/host-rag-store.ts";
import { ragStore } from "#veryfront/embedding/index.ts";
import { CONFIG_INVALID, INPUT_VALIDATION_FAILED, PERMISSION_DENIED } from "#veryfront/errors";
import { base64urlEncodeBytes } from "#veryfront/utils";
import type {
  RagDocumentMeta,
  RagDocumentScope,
  RagSearchOptions,
  RagSearchResult,
  RagSearchResults,
  RagStore,
  RagStoreBackend,
} from "#veryfront/embedding/index.ts";
import { exists, readDir, readTextFile } from "#veryfront/platform/compat/index.ts";
import { extract } from "#veryfront/compat/std/front-matter-yaml.ts";
import { isAbsolute, join, relative } from "#veryfront/platform/compat/path/index.ts";
import { cwd, getHostEnv } from "#veryfront/platform/compat/process.ts";
import { getRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import {
  claimHostedKnowledgeSourceReader,
  type HostedKnowledgeSourceScope,
  isFrameworkKnowledgeOptions,
  type SourceReleaseKnowledgeFile,
} from "./hosted-source-scope.ts";
import { claimWorkerHelperReader } from "#veryfront/agent/runtime/worker-helper-credential.ts";
import {
  setPrivateVeryfrontApiClientRequestToken,
  VeryfrontApiClient,
} from "#veryfront/platform/adapters/veryfront-api-client/client.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { compileGlobMatcher } from "#veryfront/utils/glob-matcher.ts";
import type { JsonSchema } from "#veryfront/tool/schema/index.ts";
import type { Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";

const DEFAULT_CONTENT_DIR = "knowledge";
const DEFAULT_STORAGE_PATH = "data/knowledge-index.json";
const DEFAULT_TOP_K = 3;
const DEFAULT_QUERY_MAX_CHARS = 500;
const DEFAULT_LOOKUP_LIMIT = 8;
const MAX_LOOKUP_LIMIT = 12;
const MAX_FRONTMATTER_FIELDS = 6;
const MAX_FRONTMATTER_VALUE_LENGTH = 240;
const MAX_KNOWLEDGE_SCOPE_ENTRIES = 1_024;
const MAX_KNOWLEDGE_PATH_LENGTH = 4_096;
// A rejected entry is quoted back to its author, so report a readable prefix of
// a long one rather than a whole paragraph.
const MAX_REPORTED_KNOWLEDGE_SCOPE_ENTRY_CHARS = 120;
const KNOWLEDGE_LOOKUP_CURSOR_VERSION = 2;
// A model that writes its own cursor gets this back, so it stops paging instead of guessing again.
const INVALID_CURSOR_DETAIL =
  "Invalid knowledge lookup cursor: there are no further pages for it. " +
  "Pass only a page_info.next value from a previous response, or answer from the passages you already have.";
const FRONTMATTER_FIELD_PRIORITY = [
  "title",
  "name",
  "description",
  "summary",
  "source",
  "source_type",
  "added",
] as const;

const reflectApply = Reflect.apply;
const arrayIsArray = Array.isArray;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetOwnPropertyNames = Object.getOwnPropertyNames;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringEndsWith = String.prototype.endsWith;
const stringIncludes = String.prototype.includes;
const stringReplace = String.prototype.replace;
const stringSlice = String.prototype.slice;
const stringSplit = String.prototype.split;
const stringStartsWith = String.prototype.startsWith;
const stringTrim = String.prototype.trim;

/** Configuration for project knowledge indexing and retrieval. */
export interface KnowledgeConfig {
  /**
   * Project root used to resolve relative local paths.
   *
   * Hosted Veryfront Cloud request contexts ignore this for release-backed
   * content lookup, but local development uses it to find `knowledge/` and
   * `data/knowledge-index.json`.
   */
  projectDir?: string;
  /**
   * Directory containing source-controlled knowledge files.
   *
   * Defaults to `knowledge`.
   */
  contentDir?: string;
  /**
   * Local JSON index path.
   *
   * Defaults to `data/knowledge-index.json`.
   */
  storagePath?: string;
  contentExtensions?: string[];
  /**
   * Authorized knowledge files for lookup and retrieval.
   *
   * Omit this to preserve the existing helper behavior and expose all files
   * under `contentDir`. Use `false` to expose no files. Strings and string
   * arrays match manifest paths. Boolean maps include `true` paths and exclude
   * `false` paths, with exclusions taking precedence. Empty and exclusion-only
   * selectors expose no files.
   */
  scope?: KnowledgeScopeSelector;
  model?: string;
  backend?: RagStoreBackend;
  branch?: string;
  topK?: number;
  threshold?: number;
  maxQueryChars?: number;
}

/** Which knowledge files may be read: all, none, path patterns, or a map of patterns to allow and refuse. */
export type KnowledgeScopeSelector =
  | boolean
  | string
  | string[]
  | Record<string, boolean>;

export interface NormalizedKnowledgeScopeSelector {
  readonly includes: readonly string[];
  readonly excludes: readonly string[];
  readonly includeAll: boolean;
}

/** Per-call options for project knowledge retrieval. */
export interface KnowledgeRetrieveOptions extends Omit<RagSearchOptions, "documentScope"> {
  maxQueryChars?: number;
}

/** Result returned from project knowledge retrieval. */
export interface KnowledgeResult {
  query: string;
  matches: RagSearchResult[];
  context: string;
  /**
   * Documents that the search left out because another embedding model indexed
   * them. Index them again to include them. Absent when the store reports none.
   */
  documentsNeedingRebuild?: number;
}

/** Input of a manifest lookup: a query, an exact target, or a cursor for the next page. */
export interface KnowledgeLookupInput {
  project_reference?: string;
  query?: string;
  cursor?: string;
  lookup_target?: unknown;
  limit?: number;
  shard_count?: number;
  shard_index?: number;
}

/** One frontmatter field of a matching document. */
export interface KnowledgeLookupFrontmatterField {
  key: string;
  value: string;
}

/** One document found by a manifest lookup. */
export interface KnowledgeLookupItem {
  path: string;
  matched_fields: string[];
  frontmatter: KnowledgeLookupFrontmatterField[];
  /**
   * Document text around the best matches, present when the query matched the document text (`matched_fields`
   * then includes `content`): up to 3 passages, best first, each from one paragraph. A passage is the 300-character
   * window around the best matches, carried on to the end of the sentence that holds the last of them, at most 600
   * characters in all. `page` is the page the passage starts on, present for paged documents such as ingested PDFs.
   * `start_offset` is where the passage starts in the file; only Veryfront Cloud's search sends it.
   */
  passages?: { text: string; page?: number; start_offset?: number }[];
  content?: string;
}

/** Cursors of a manifest lookup page. */
export interface KnowledgeLookupPageInfo {
  self: string | null;
  first: string | null;
  /** The cursor for the next page. The search_knowledge tool leaves it out when there are no more results. */
  next?: string | null;
  prev: string | null;
}

/** The part of the manifest that a lookup searched. */
export interface KnowledgeLookupShard {
  shard_index: number;
  shard_count: number;
  total_items: number;
}

/** One page of manifest lookup results. */
export interface KnowledgeLookupOutput {
  query: string;
  mode: "search" | "browse";
  data: KnowledgeLookupItem[];
  page_info: KnowledgeLookupPageInfo;
  returned: number;
  total_matches: number;
  shard: KnowledgeLookupShard;
}

/** Options accepted by `createSearchKnowledgeTool()`. */
export interface CreateSearchKnowledgeToolOptions extends KnowledgeConfig {
  id?: string;
  description?: string;
  /**
   * @internal The agent whose `knowledge` selector produced `scope`. Only
   * framework-owned options set this, so that a scope entry matching no
   * knowledge file names its agent.
   */
  agentId?: string;
}

/** The tool returned by `createSearchKnowledgeTool()`. */
export type SearchKnowledgeTool = Tool<KnowledgeLookupInput, KnowledgeLookupOutput>;

interface KnowledgeManifestEntry {
  contentRoot: string;
  allowsLinkTarget?: (path: string) => boolean;
  path: string;
  frontmatter: KnowledgeLookupFrontmatterField[];
  searchableFrontmatter: KnowledgeLookupFrontmatterField[];
  content?: string;
}

interface SearchableKnowledgeManifestEntry extends KnowledgeManifestEntry {
  normalizedPath: string;
  searchableFrontmatter: Array<
    KnowledgeLookupFrontmatterField & {
      normalizedKey: string;
      normalizedValue: string;
    }
  >;
}

interface KnowledgeLookupCursorState {
  binding: string;
  version: typeof KNOWLEDGE_LOOKUP_CURSOR_VERSION;
  query: string;
  offset: number;
  limit: number;
  shardCount: number;
  shardIndex: number;
}

interface HostedKnowledgeContext {
  projectRef: string;
  projectSlug?: string;
  projectId?: string;
  authToken: string;
  apiUrl: string;
  productionMode: boolean;
  releaseId?: string | null;
  branch?: string | null;
  environmentName?: string | null;
}

// Framework knowledge:true does not offer model-controlled retargeting. The
// same immutable contract also fits legacy hosted and local search execution.
const FRAMEWORK_SEARCH_KNOWLEDGE_INPUT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    query: {
      type: "string",
      maxLength: 500,
      description: "Words to find in knowledge file paths, frontmatter and document text.",
    },
    cursor: {
      type: "string",
      minLength: 1,
      maxLength: 13_334,
      description: "page_info.next from the preceding response, copied exactly; never write one. " +
        "When that response has no page_info.next there are no more results: omit cursor.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 12,
      default: 8,
      description: "Maximum entries to return; defaults to 8.",
    },
    shard_count: {
      type: "integer",
      minimum: 1,
      maximum: 8,
      description:
        "Split a large knowledge base into this many shards. Omit it to search everything. " +
        "Each shard holds only some files, so when you set it, search every shard_index from 0 to shard_count - 1.",
    },
    shard_index: {
      type: "integer",
      minimum: 0,
      maximum: 7,
      description: "Zero-based shard to search, below shard_count. Use only with shard_count.",
    },
  },
  additionalProperties: false,
};

const SEARCH_KNOWLEDGE_INPUT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    project_reference: {
      type: "string",
      description: "Accepted so calls written for the hosted tool also work here; " +
        "the local tool ignores it and searches this project's knowledge.",
    },
    query: {
      type: "string",
      description: "Words to find in knowledge file paths, frontmatter and document text. " +
        "Required unless cursor or lookup_target is set.",
    },
    cursor: {
      type: "string",
      description:
        "page_info.next from a previous search_knowledge response, copied exactly; never write one.",
    },
    lookup_target: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            'Project-relative path of one knowledge file, such as "knowledge/support/sso.md".',
        },
      },
      additionalProperties: true,
      description: "Return one knowledge file with its full content by path, as { path }, " +
        "instead of searching. A path that matches no file returns empty data. Ignored with cursor.",
    },
    limit: {
      type: "integer",
      description: "Maximum entries to return, from 1 to 12; defaults to 8.",
    },
    shard_count: {
      type: "integer",
      description:
        "Split a large knowledge base into this many shards. Omit it to search everything. " +
        "Each shard holds only some files, so when you set it, search every shard_index from 0 to shard_count - 1.",
    },
    shard_index: {
      type: "integer",
      description: "Zero-based shard to search, below shard_count. Use only with shard_count.",
    },
  },
  additionalProperties: false,
};

/** Helper for indexing and retrieving project knowledge. */
export interface Knowledge {
  /**
   * Index configured project knowledge explicitly.
   *
   * Keep this out of the chat request path. Use it during setup, deploy,
   * ingestion, or another controlled lifecycle step.
   */
  index(): Promise<void>;
  /**
   * Search the local OKF knowledge manifest using the same compact response
   * shape as Veryfront Cloud's `veryfront__search_knowledge` tool. Explicit
   * `lookup_target` calls include document content. This does not build or
   * query the embedding index.
   */
  lookup(input: KnowledgeLookupInput): Promise<KnowledgeLookupOutput>;
  retrieve(
    query: string,
    options?: KnowledgeRetrieveOptions,
  ): Promise<KnowledgeResult>;
  search(query: string, options?: KnowledgeRetrieveOptions): Promise<RagSearchResults>;
}

function resolveProjectPath(projectDir: string | undefined, path: string): string {
  if (!projectDir || isAbsolute(path)) return path;
  return join(projectDir, path);
}

function replaceString(value: string, searchValue: string | RegExp, replaceValue: string): string {
  return reflectApply(stringReplace, value, [searchValue, replaceValue]) as string;
}

function trimString(value: string): string {
  return reflectApply(stringTrim, value, []) as string;
}

function stringContains(value: string, search: string): boolean {
  return reflectApply(stringIncludes, value, [search]) as boolean;
}

function stringHasPrefix(value: string, prefix: string): boolean {
  return reflectApply(stringStartsWith, value, [prefix]) as boolean;
}

function stringHasSuffix(value: string, suffix: string): boolean {
  return reflectApply(stringEndsWith, value, [suffix]) as boolean;
}

function sliceString(value: string, start: number, end?: number): string {
  return reflectApply(stringSlice, value, end === undefined ? [start] : [start, end]) as string;
}

function stringSegmentsContain(value: string, separator: string, needle: string): boolean {
  const segments = reflectApply(stringSplit, value, [separator]) as string[];
  for (let index = 0; index < segments.length; index += 1) {
    if (segments[index] === needle) return true;
  }
  return false;
}

function appendArrayElement<T>(target: T[], value: T): void {
  target[target.length] = value;
}

function toPosixPath(path: string): string {
  return replaceString(path, /\\/g, "/");
}

function stripTrailingSlash(path: string): string {
  return replaceString(toPosixPath(path), /(?<!\/)\/+$/, "");
}

function trimLeadingSlash(path: string): string {
  return replaceString(toPosixPath(path), /^\/+/, "");
}

function normalizeManifestPath(path: string): string {
  return replaceString(trimLeadingSlash(path), /^\.\//, "");
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = reflectApply(stringCharCodeAt, value, [index]) as number;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function validateRelativeKnowledgePath(path: string, errorDetail: string): string {
  const normalizedPath = normalizeManifestPath(trimString(path));
  if (
    !normalizedPath ||
    path.length > MAX_KNOWLEDGE_PATH_LENGTH ||
    hasControlCharacters(path) ||
    stringContains(path, "\\") ||
    isAbsolute(path) ||
    stringHasPrefix(normalizedPath, "../") ||
    normalizedPath === ".." ||
    stringSegmentsContain(normalizedPath, "/", "..")
  ) {
    throw INPUT_VALIDATION_FAILED.create({ detail: errorDetail });
  }

  return normalizedPath;
}

function validateKnowledgeScopePattern(pattern: string): string {
  const normalizedPattern = validateRelativeKnowledgePath(pattern, "Invalid knowledge scope path");
  if (
    stringHasPrefix(normalizedPattern, "!") || stringHasPrefix(normalizedPattern, "collection:")
  ) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid knowledge scope selector" });
  }

  return normalizedPattern;
}

function validateKnowledgeLookupTargetPath(path: string): string {
  return validateRelativeKnowledgePath(path, "Invalid knowledge lookup target path");
}

function appendKnowledgeScopePattern(
  target: string[],
  pattern: string,
): void {
  appendArrayElement(target, validateKnowledgeScopePattern(pattern));
}

function assertKnowledgeScopeEntryCount(count: number): void {
  if (count > MAX_KNOWLEDGE_SCOPE_ENTRIES) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid knowledge scope selector" });
  }
}

function assertPlainKnowledgeScopeMap(
  selector: unknown,
): asserts selector is Record<string, boolean> {
  if (selector === null || typeof selector !== "object" || arrayIsArray(selector)) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid knowledge scope selector" });
  }
  const prototype = objectGetPrototypeOf(selector);
  if (prototype !== Object.prototype && prototype !== null) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid knowledge scope selector" });
  }
}

export function normalizeKnowledgeScopeSelector(
  selector: KnowledgeScopeSelector,
): NormalizedKnowledgeScopeSelector {
  if (selector === true) {
    return objectFreeze({
      includes: objectFreeze([]),
      excludes: objectFreeze([]),
      includeAll: true,
    });
  }
  if (selector === false) {
    return objectFreeze({
      includes: objectFreeze([]),
      excludes: objectFreeze([]),
      includeAll: false,
    });
  }
  if (typeof selector === "string") {
    return objectFreeze({
      includes: objectFreeze([validateKnowledgeScopePattern(selector)]),
      excludes: objectFreeze([]),
      includeAll: false,
    });
  }
  if (arrayIsArray(selector)) {
    assertKnowledgeScopeEntryCount(selector.length);
    const includes: string[] = [];
    for (let index = 0; index < selector.length; index += 1) {
      const descriptor = objectGetOwnPropertyDescriptor(selector, index);
      if (!descriptor || !objectHasOwn(descriptor, "value")) {
        throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid knowledge scope selector" });
      }
      appendKnowledgeScopePattern(includes, descriptor.value);
    }
    return objectFreeze({
      includes: objectFreeze(includes),
      excludes: objectFreeze([]),
      includeAll: false,
    });
  }

  assertPlainKnowledgeScopeMap(selector);
  const patterns = objectGetOwnPropertyNames(selector);
  assertKnowledgeScopeEntryCount(patterns.length);
  const includes: string[] = [];
  const excludes: string[] = [];
  for (let index = 0; index < patterns.length; index += 1) {
    const pattern = patterns[index]!;
    const descriptor = objectGetOwnPropertyDescriptor(selector, pattern);
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !objectHasOwn(descriptor, "value") ||
      typeof descriptor.value !== "boolean"
    ) {
      throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid knowledge scope selector" });
    }

    if (descriptor.value) {
      appendKnowledgeScopePattern(includes, pattern);
    } else {
      appendKnowledgeScopePattern(excludes, pattern);
    }
  }

  return objectFreeze({
    includes: objectFreeze(includes),
    excludes: objectFreeze(excludes),
    includeAll: false,
  });
}

export function knowledgeScopeSelectorGrantsAnyPath(
  selector: KnowledgeScopeSelector | undefined,
): boolean {
  if (selector === undefined) return true;
  const scope = normalizeKnowledgeScopeSelector(selector);
  return scope.includeAll || scope.includes.length > 0;
}

export function normalizedKnowledgeScopeGrantsAnyPath(
  scope: NormalizedKnowledgeScopeSelector,
): boolean {
  return scope.includeAll || scope.includes.length > 0;
}

/** The scope matcher's view of a manifest path, or nothing when it rejects it. */
function toMatchableKnowledgePath(path: string): string | undefined {
  try {
    return validateRelativeKnowledgePath(path, "Invalid knowledge path");
  } catch {
    return undefined;
  }
}

/**
 * Scope entries that grant paths but match none of `paths`.
 *
 * Only positive entries resolve to files, so `true`, `false` and exclusion
 * rules never appear in the result. An entry whose match is excluded by another
 * rule still counts as matched: exclusions narrow a resolved selector rather
 * than leaving it unresolved.
 */
export function findUnmatchedKnowledgeScopeIncludes(
  selector: KnowledgeScopeSelector | undefined,
  paths: readonly string[],
): readonly string[] {
  if (selector === undefined || typeof selector === "boolean") return objectFreeze([]);
  const scope = normalizeKnowledgeScopeSelector(selector);
  if (scope.includes.length === 0) return objectFreeze([]);

  const normalizedPaths: string[] = [];
  for (let index = 0; index < paths.length; index += 1) {
    // A manifest path the scope matcher would reject matches no entry either.
    const normalizedPath = toMatchableKnowledgePath(paths[index]!);
    if (normalizedPath !== undefined) appendArrayElement(normalizedPaths, normalizedPath);
  }

  const unmatched: string[] = [];
  for (let index = 0; index < scope.includes.length; index += 1) {
    const pattern = scope.includes[index]!;
    const matchesPattern = compileGlobMatcher(pattern);
    let matched = false;
    for (let pathIndex = 0; !matched && pathIndex < normalizedPaths.length; pathIndex += 1) {
      matched = matchesPattern(normalizedPaths[pathIndex]!);
    }
    if (!matched) appendArrayElement(unmatched, pattern);
  }

  return objectFreeze(unmatched);
}

/**
 * Whether an entry is safe to quote back in an error.
 *
 * The mistake this rule catches is an agent writing document text into the
 * field, and that text can carry customer data or a private prompt, so the
 * error must not echo it. A knowledge path is not sensitive, but
 * `validateRelativeKnowledgePath` accepts an ordinary sentence too, so it
 * cannot tell the two apart. Quote only entries built from path and glob
 * characters: prose always carries a space or punctuation outside that set, and
 * a real path that does fall outside it loses its quote rather than its
 * refusal.
 */
function isQuotableKnowledgeScopeEntry(pattern: string): boolean {
  return pattern.length <= MAX_REPORTED_KNOWLEDGE_SCOPE_ENTRY_CHARS &&
    /^[A-Za-z0-9._\-/*?[\]{},]+$/.test(pattern);
}

/** Name an unmatched entry without echoing text that is not a path. */
function describeKnowledgeScopeEntry(pattern: string, position: number): string {
  if (isQuotableKnowledgeScopeEntry(pattern)) return `"${pattern}"`;
  return `entry ${position} (${pattern.length} characters that are not a path; value omitted)`;
}

/**
 * Refuse an agent knowledge selector whose entries match no knowledge file.
 *
 * An agent selects knowledge by path or glob, so an entry that matches nothing
 * silently narrows the agent's knowledge to an empty scope. Fail the lookup
 * instead, naming the agent and every entry that resolved to no file.
 * `knowledge: true`, `knowledge: false` and exclusion rules select files
 * without naming them, so they never fail here.
 *
 * Only a lookup that reads a manifest reaches this. A native hosted agent
 * stream resolves its scope in Veryfront Cloud's search endpoint, which returns
 * results rather than a manifest, so that endpoint owns the same rule.
 *
 * The message reaches the model and the persisted conversation, so an entry
 * that is not path-shaped is reported by position rather than quoted, and the
 * structured context carries the same redaction.
 */
function assertAgentKnowledgeScopeMatchesFiles(
  selector: KnowledgeScopeSelector | undefined,
  paths: readonly string[],
  agentId: string | undefined,
): void {
  const unmatched = findUnmatchedKnowledgeScopeIncludes(selector, paths);
  if (unmatched.length === 0) return;

  const reported: string[] = [];
  const context: { position: number; pattern?: string; length: number }[] = [];
  for (let index = 0; index < unmatched.length; index += 1) {
    const pattern = unmatched[index]!;
    const position = index + 1;
    appendArrayElement(reported, describeKnowledgeScopeEntry(pattern, position));
    appendArrayElement(
      context,
      isQuotableKnowledgeScopeEntry(pattern)
        ? { position, pattern, length: pattern.length }
        : { position, length: pattern.length },
    );
  }

  const subject = agentId === undefined ? "An agent" : `Agent "${agentId}"`;
  throw CONFIG_INVALID.create({
    detail: `${subject} has knowledge entries that match no knowledge file: ` +
      `${reported.join(", ")}. Each entry must name a knowledge file path or a glob that ` +
      `matches one. Use true to select every knowledge file.`,
    context: { agentId, unmatchedKnowledgeEntries: context },
  });
}

function createKnowledgeScopeMatcher(
  selector: KnowledgeScopeSelector,
): (path: string) => boolean {
  return normalizedScopeMatcher(normalizeKnowledgeScopeSelector(selector));
}

function normalizedScopeMatcher(scope: NormalizedKnowledgeScopeSelector) {
  const includeMatchers: ((path: string) => boolean)[] = [];
  for (let index = 0; index < scope.includes.length; index += 1) {
    appendArrayElement(includeMatchers, compileGlobMatcher(scope.includes[index]!));
  }
  const excludeMatchers: ((path: string) => boolean)[] = [];
  for (let index = 0; index < scope.excludes.length; index += 1) {
    appendArrayElement(excludeMatchers, compileGlobMatcher(scope.excludes[index]!));
  }

  return (path: string): boolean => {
    let normalizedPath: string;
    try {
      normalizedPath = validateRelativeKnowledgePath(path, "Invalid knowledge path");
    } catch {
      return false;
    }

    let included = scope.includeAll;
    for (let index = 0; !included && index < includeMatchers.length; index += 1) {
      included = includeMatchers[index]!(normalizedPath);
    }
    if (!included) return false;

    for (let index = 0; index < excludeMatchers.length; index += 1) {
      if (excludeMatchers[index]!(normalizedPath)) return false;
    }
    return true;
  };
}

function collectManifestPaths(manifest: readonly KnowledgeManifestEntry[]): string[] {
  const paths: string[] = [];
  for (let index = 0; index < manifest.length; index += 1) {
    appendArrayElement(paths, manifest[index]!.path);
  }
  return paths;
}

function applyKnowledgeScope(
  manifest: KnowledgeManifestEntry[],
  scope: NormalizedKnowledgeScopeSelector | undefined,
): KnowledgeManifestEntry[] {
  if (!scope) return manifest;
  const isInScope = normalizedScopeMatcher(scope);
  const scopedManifest: KnowledgeManifestEntry[] = [];
  for (let index = 0; index < manifest.length; index += 1) {
    const entry = manifest[index]!;
    if (!isInScope(entry.path)) continue;
    const previous = entry.allowsLinkTarget;
    const allowsLinkTarget = previous
      ? (path: string) => previous(path) && isInScope(path)
      : isInScope;
    appendArrayElement(scopedManifest, { ...entry, allowsLinkTarget });
  }
  return scopedManifest;
}

function getRagSourceManifestPath(
  source: string,
  config: KnowledgeConfig,
): string {
  if (isAbsolute(source)) return buildManifestPath(config, source);
  const normalizedSource = normalizeManifestPath(source);
  const contentDir = config.contentDir ?? DEFAULT_CONTENT_DIR;
  const normalizedContentDir = replaceString(
    stripTrailingSlash(trimLeadingSlash(contentDir)),
    /^\.\//,
    "",
  );
  if (
    normalizedSource === normalizedContentDir ||
    stringHasPrefix(normalizedSource, `${normalizedContentDir}/`)
  ) {
    return normalizedSource;
  }

  if (config.projectDir && !isAbsolute(config.projectDir)) {
    const normalizedProjectDir = replaceString(
      stripTrailingSlash(trimLeadingSlash(config.projectDir)),
      /^\.\//,
      "",
    );
    if (
      normalizedProjectDir &&
      stringHasPrefix(normalizedSource, `${normalizedProjectDir}/`)
    ) {
      const projectRelativeSource = sliceString(normalizedSource, normalizedProjectDir.length + 1);
      if (
        projectRelativeSource === normalizedContentDir ||
        stringHasPrefix(projectRelativeSource, `${normalizedContentDir}/`)
      ) {
        return projectRelativeSource;
      }
    }
  }

  return normalizedSource;
}

function getRagResultManifestPath(
  result: RagSearchResult,
  config: KnowledgeConfig,
): string {
  return getRagSourceManifestPath(result.source, config);
}

function getRagDocumentManifestPath(
  document: RagDocumentMeta,
  config: KnowledgeConfig,
): string {
  return getRagSourceManifestPath(document.source, config);
}

function resolveRuntimePath(path: string): string {
  const posixPath = toPosixPath(path);
  if (isAbsolute(posixPath)) return stripTrailingSlash(posixPath);
  return stripTrailingSlash(toPosixPath(join(cwd(), posixPath)));
}

function createHostedDocumentScope(
  config: KnowledgeConfig,
): RagDocumentScope | undefined {
  if (config.scope === undefined) return undefined;
  const scope = normalizeKnowledgeScopeSelector(config.scope);
  const contentDir = config.contentDir ?? DEFAULT_CONTENT_DIR;
  const scopePayload: RagDocumentScope = {
    version: 1,
    path_flavor: "posix",
    include_all: scope.includeAll,
    includes: scope.includes,
    excludes: scope.excludes,
    content_dir: stripTrailingSlash(toPosixPath(contentDir)),
    resolved_content_dir: resolveRuntimePath(resolveProjectPath(config.projectDir, contentDir)),
  };

  if (config.projectDir !== undefined) {
    scopePayload.project_dir = stripTrailingSlash(toPosixPath(config.projectDir));
    scopePayload.resolved_project_dir = resolveRuntimePath(config.projectDir);
  }

  return scopePayload;
}

function assertNoCallerDocumentScopeOption(
  options: KnowledgeRetrieveOptions | undefined,
): void {
  if (options !== undefined && objectHasOwn(options, "documentScope")) {
    throw INPUT_VALIDATION_FAILED.create({
      detail:
        "knowledge retrieves document scope from configuration; per-call documentScope is not supported.",
    });
  }
}

function filterRagResultsByScope(
  results: RagSearchResult[],
  config: KnowledgeConfig,
): RagSearchResult[] {
  if (config.scope === undefined) return results;
  const isInScope = createKnowledgeScopeMatcher(config.scope);
  const scopedResults: RagSearchResult[] = [];
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index]!;
    if (isInScope(getRagResultManifestPath(result, config))) {
      appendArrayElement(scopedResults, result);
    }
  }
  return scopedResults;
}

function createRagDocumentScopePredicate(
  config: KnowledgeConfig,
  optionPredicate: ((document: RagDocumentMeta) => boolean) | undefined,
): ((document: RagDocumentMeta) => boolean) | undefined {
  if (config.scope === undefined) return optionPredicate;
  const isInScope = createKnowledgeScopeMatcher(config.scope);
  const filter = (document: RagDocumentMeta): boolean => {
    if (!isInScope(getRagDocumentManifestPath(document, config))) return false;
    return optionPredicate === undefined || optionPredicate(document);
  };
  if (optionPredicate === undefined) markScopeFilter(filter);
  return filter;
}

function hostedContentDirectory(contentDir: string): string {
  return replaceString(
    stripTrailingSlash(trimLeadingSlash(contentDir)),
    /^\.\//,
    "",
  );
}

function buildHostedManifestPath(contentDir: string, filePath: string): string | null {
  const normalizedPath = trimLeadingSlash(filePath);
  const normalizedContentDir = hostedContentDirectory(contentDir);

  if (
    normalizedPath === normalizedContentDir || !stringHasPrefix(
      normalizedPath,
      `${normalizedContentDir}/`,
    )
  ) {
    return null;
  }

  if (!stringHasSuffix(normalizedPath, ".md")) return null;
  return normalizedPath;
}

function buildManifestPath(config: KnowledgeConfig, absolutePath: string): string {
  const contentDir = config.contentDir ?? DEFAULT_CONTENT_DIR;
  const contentDirPath = resolveProjectPath(config.projectDir, contentDir);
  const relativeToContent = toPosixPath(relative(contentDirPath, absolutePath));

  if (!isAbsolute(contentDir)) {
    const normalizedContentDir = replaceString(stripTrailingSlash(contentDir), /^\.\//, "");
    return `${normalizedContentDir}/${relativeToContent}`;
  }

  if (config.projectDir) {
    return toPosixPath(relative(config.projectDir, absolutePath));
  }

  return relativeToContent;
}

async function collectMarkdownFiles(dir: string): Promise<string[]> {
  if (!(await exists(dir))) return [];

  const files: string[] = [];
  for await (const entry of readDir(dir)) {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory) {
      files.push(...await collectMarkdownFiles(entryPath));
      continue;
    }

    if (entry.isFile && entry.name.endsWith(".md")) {
      files.push(entryPath);
    }
  }

  return files;
}

function normalizeText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenize(value: string): string[] {
  return [
    ...new Set(
      normalizeText(value)
        .split(/\s+/)
        .filter((token) => token.length >= 2),
    ),
  ];
}

function hashPath(value: string): number {
  let hash = 5381;
  for (const char of value) {
    hash = ((hash * 33) ^ char.charCodeAt(0)) >>> 0;
  }
  return hash;
}

function collapseFrontmatterValue(value: unknown): string | null {
  if (value == null) return null;

  let stringValue = "";
  if (typeof value === "string") {
    stringValue = value;
  } else if (typeof value === "number" || typeof value === "boolean") {
    stringValue = String(value);
  } else if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const iso = value.toISOString();
    stringValue = iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  } else if (Array.isArray(value)) {
    stringValue = value
      .map((item) => collapseFrontmatterValue(item))
      .filter((item): item is string => typeof item === "string" && item.length > 0)
      .join(", ");
  } else {
    try {
      stringValue = JSON.stringify(value);
    } catch {
      stringValue = String(value);
    }
  }

  const collapsed = stringValue.replace(/\s+/g, " ").trim();
  return collapsed.length > 0 ? collapsed : null;
}

function truncateFrontmatterValue(value: string): string {
  if (value.length <= MAX_FRONTMATTER_VALUE_LENGTH) return value;
  return `${value.slice(0, MAX_FRONTMATTER_VALUE_LENGTH - 3)}...`;
}

function compareFrontmatterFields(
  left: KnowledgeLookupFrontmatterField,
  right: KnowledgeLookupFrontmatterField,
): number {
  const leftPriority = FRONTMATTER_FIELD_PRIORITY.indexOf(
    left.key as typeof FRONTMATTER_FIELD_PRIORITY[number],
  );
  const rightPriority = FRONTMATTER_FIELD_PRIORITY.indexOf(
    right.key as typeof FRONTMATTER_FIELD_PRIORITY[number],
  );

  if (leftPriority !== rightPriority) {
    if (leftPriority === -1) return 1;
    if (rightPriority === -1) return -1;
    return leftPriority - rightPriority;
  }

  return left.key.localeCompare(right.key);
}

function collectFrontmatter(
  frontmatter: Record<string, unknown>,
): KnowledgeLookupFrontmatterField[] {
  return Object.entries(frontmatter)
    .map(([key, rawValue]) => {
      const value = collapseFrontmatterValue(rawValue);
      return value ? { key, value } : null;
    })
    .filter((entry): entry is KnowledgeLookupFrontmatterField => entry !== null)
    .sort(compareFrontmatterFields);
}

function readKnowledgeFrontmatter(content: string): Record<string, unknown> {
  const source = content.startsWith("\uFEFF") ? content.slice(1) : content;
  return extract<Record<string, unknown>>(source).attrs;
}

function sanitizeFrontmatter(frontmatter: Record<string, unknown>): {
  frontmatter: KnowledgeLookupFrontmatterField[];
  searchableFrontmatter: KnowledgeLookupFrontmatterField[];
} {
  const searchableFrontmatter = collectFrontmatter(frontmatter);
  return {
    frontmatter: searchableFrontmatter.slice(0, MAX_FRONTMATTER_FIELDS).map((field) => ({
      key: field.key,
      value: truncateFrontmatterValue(field.value),
    })),
    searchableFrontmatter,
  };
}

function toSearchableEntry(
  entry: KnowledgeManifestEntry,
): SearchableKnowledgeManifestEntry {
  return {
    ...entry,
    normalizedPath: normalizeText(entry.path),
    searchableFrontmatter: entry.searchableFrontmatter.map((field) => ({
      ...field,
      normalizedKey: normalizeText(field.key),
      normalizedValue: normalizeText(field.value),
    })),
  };
}

function getLookupTargetPath(lookupTarget: unknown, preserveRaw = false): string | null {
  const targetPath = (path: string) => {
    const normalized = validateKnowledgeLookupTargetPath(path);
    return preserveRaw ? path : normalized;
  };
  if (typeof lookupTarget === "string" && trimString(lookupTarget)) {
    return targetPath(lookupTarget);
  }
  if (!lookupTarget || typeof lookupTarget !== "object" || arrayIsArray(lookupTarget)) {
    return null;
  }

  const record = lookupTarget as Record<string, unknown>;
  for (const key of ["path", "source", "id", "documentCode", "document_code"]) {
    const value = record[key];
    if (typeof value === "string" && trimString(value)) {
      return targetPath(value);
    }
  }

  return null;
}

function createLookupItem(
  entry: KnowledgeManifestEntry,
  matchedFields: string[],
  includeContent = false,
  passages?: ContentPassage[],
): KnowledgeLookupItem {
  return {
    path: entry.path,
    matched_fields: matchedFields,
    frontmatter: entry.frontmatter,
    ...(passages ? { passages } : {}),
    ...(includeContent && typeof entry.content === "string" ? { content: entry.content } : {}),
  };
}

function encodeCursor(state: KnowledgeLookupCursorState): string {
  return base64urlEncodeBytes(new TextEncoder().encode(JSON.stringify(state)));
}

function decodeCursor(cursor: string, binding: string): KnowledgeLookupCursorState {
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/").padEnd(
      Math.ceil(cursor.length / 4) * 4,
      "=",
    );
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<
      KnowledgeLookupCursorState
    >;

    if (
      parsed.version !== KNOWLEDGE_LOOKUP_CURSOR_VERSION ||
      parsed.binding !== binding ||
      typeof parsed.query !== "string" ||
      typeof parsed.offset !== "number" ||
      typeof parsed.limit !== "number" ||
      typeof parsed.shardCount !== "number" ||
      typeof parsed.shardIndex !== "number"
    ) {
      throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid cursor payload" });
    }

    if (parsed.shardIndex < 0 || parsed.shardIndex >= parsed.shardCount) {
      throw INPUT_VALIDATION_FAILED.create({
        detail: "Cursor shard_index must be within shard_count",
      });
    }

    return {
      binding,
      version: parsed.version,
      query: parsed.query,
      offset: parsed.offset,
      limit: parsed.limit,
      shardCount: parsed.shardCount,
      shardIndex: parsed.shardIndex,
    };
  } catch {
    throw INPUT_VALIDATION_FAILED.create({ detail: INVALID_CURSOR_DETAIL });
  }
}

function normalizeKnowledgeLookupCursor(cursor: unknown): string | undefined {
  if (cursor === undefined || cursor === null) return undefined;
  if (typeof cursor !== "string") {
    throw INPUT_VALIDATION_FAILED.create({ detail: INVALID_CURSOR_DETAIL });
  }

  const normalizedCursor = cursor.trim();
  return normalizedCursor.length > 0 ? normalizedCursor : undefined;
}

/** Points for a term found in the path, a frontmatter value or a frontmatter key. */
interface MatchWeights {
  path: number;
  value: number;
  key: number;
}

const QUERY_WEIGHTS: MatchWeights = { path: 40, value: 28, key: 12 };
const TOKEN_WEIGHTS: MatchWeights = { path: 10, value: 7, key: 4 };

function scoreMetadata(
  entry: SearchableKnowledgeManifestEntry,
  term: string,
  weights: MatchWeights,
  matchedFields: Set<string>,
): number {
  let score = 0;
  const add = (matches: boolean, points: number, field: string) => {
    if (!matches) return;
    score += points;
    matchedFields.add(field);
  };

  add(entry.normalizedPath.includes(term), weights.path, "path");
  for (const field of entry.searchableFrontmatter) {
    add(field.normalizedValue.includes(term), weights.value, field.key);
    add(field.normalizedKey.includes(term), weights.key, field.key);
  }
  return score;
}

function scoreEntry(
  entry: SearchableKnowledgeManifestEntry,
  query: string,
  queryTokens: string[],
): { score: number; matchedFields: string[]; passages?: ContentPassage[] } {
  const matchedFields = new Set<string>();
  const normalizedQuery = normalizeText(query);
  let score = 0;

  const contentMatch = typeof entry.content === "string"
    ? matchContent(entry.content, normalizedQuery, queryTokens, normalizeText)
    : null;
  if (contentMatch) {
    score += contentMatch.score;
    matchedFields.add("content");
  }

  if (normalizedQuery) score += scoreMetadata(entry, normalizedQuery, QUERY_WEIGHTS, matchedFields);
  if (queryTokens.length > 1) {
    for (const token of queryTokens) {
      score += scoreMetadata(entry, token, TOKEN_WEIGHTS, matchedFields);
    }
  }

  return {
    score,
    matchedFields: [...matchedFields].sort((left, right) => left.localeCompare(right)),
    ...(contentMatch ? { passages: contentMatch.passages } : {}),
  };
}

async function getKnowledgeManifest(
  config: KnowledgeConfig,
  hosted: HostedKnowledgeContext | null,
  signal?: AbortSignal,
): Promise<KnowledgeManifestEntry[]> {
  if (hosted) return getHostedKnowledgeManifest(config, hosted, signal);

  const configured = config.contentDir ?? DEFAULT_CONTENT_DIR;
  const contentDir = resolveProjectPath(config.projectDir, configured);
  const contentRoot = isAbsolute(configured)
    ? toPosixPath(relative(config.projectDir ?? configured, configured))
    : toPosixPath(configured);
  const files = (await collectMarkdownFiles(contentDir)).sort((left, right) =>
    buildManifestPath(config, left).localeCompare(buildManifestPath(config, right))
  );

  const manifest: KnowledgeManifestEntry[] = [];
  for (const file of files) {
    let parsedFrontmatter: Record<string, unknown> = {};
    let content: string | undefined;
    try {
      content = await readTextFile(file);
      parsedFrontmatter = readKnowledgeFrontmatter(content);
      manifest.push({
        contentRoot,
        path: buildManifestPath(config, file),
        content,
        ...sanitizeFrontmatter(parsedFrontmatter),
      });
      continue;
    } catch {
      parsedFrontmatter = {};
    }

    manifest.push({
      contentRoot,
      path: buildManifestPath(config, file),
      ...(content === undefined ? {} : { content }),
      ...sanitizeFrontmatter(parsedFrontmatter),
    });
  }

  return manifest;
}

const resolveWorkerHelper = claimWorkerHelperReader("knowledge");

function getHostedKnowledgeContext(
  context: ToolExecutionContext | undefined,
  frameworkOwned: boolean,
): HostedKnowledgeContext | null {
  const requestContext = getRuntimeRequestContext();
  const contextToken = typeof context?.authToken === "string" && context.authToken
    ? context.authToken
    : undefined;
  const authToken = contextToken ?? requestContext?.token;
  const helper = frameworkOwned ? resolveWorkerHelper(authToken) : undefined;
  const requestToken = helper?.token ?? authToken;
  const projectSlug = typeof context?.projectSlug === "string" && context.projectSlug
    ? context.projectSlug
    : requestContext?.projectSlug;
  const projectId = typeof context?.projectId === "string" && context.projectId
    ? context.projectId
    : requestContext?.projectId;
  const projectRef = projectSlug ?? projectId;

  if (!requestToken || !projectRef) return null;

  const productionMode = typeof context?.productionMode === "boolean"
    ? context.productionMode
    : requestContext?.productionMode ?? false;
  const releaseId = typeof context?.releaseId === "string" || context?.releaseId === null
    ? context.releaseId
    : requestContext?.releaseId ?? null;
  const branch = typeof context?.branch === "string" || context?.branch === null
    ? context.branch
    : requestContext?.branch ?? null;
  const environmentName =
    typeof context?.environmentName === "string" || context?.environmentName === null
      ? context.environmentName
      : requestContext?.environmentName ?? null;
  const configuredUrl = contextToken && typeof context?.apiUrl === "string" && context.apiUrl
    ? context.apiUrl
    : getHostEnv("VERYFRONT_API_URL");
  const apiUrl = configuredUrl?.length ? configuredUrl : "https://api.veryfront.com";

  return {
    projectRef,
    projectSlug,
    projectId,
    authToken: requestToken,
    apiUrl: helper?.baseUrl ?? apiUrl,
    productionMode,
    releaseId,
    branch,
    environmentName,
  };
}

function createHostedKnowledgeClient(hostedContext: HostedKnowledgeContext): VeryfrontApiClient {
  const client = new VeryfrontApiClient({
    apiBaseUrl: hostedContext.apiUrl,
    proxyMode: true,
    projectId: hostedContext.projectId,
    projectSlug: hostedContext.projectRef,
  });

  setPrivateVeryfrontApiClientRequestToken(client, hostedContext.authToken);
  client.setProjectSlug(hostedContext.projectRef);

  if (hostedContext.productionMode && hostedContext.releaseId) {
    client.setContext({ type: "release", version: hostedContext.releaseId });
  } else if (hostedContext.productionMode && hostedContext.environmentName) {
    client.setContext({ type: "environment", name: hostedContext.environmentName });
  } else {
    client.setContext({ type: "branch", name: hostedContext.branch ?? "main" });
  }

  return client;
}

async function getHostedKnowledgeManifest(
  config: KnowledgeConfig,
  hostedContext: HostedKnowledgeContext,
  signal?: AbortSignal,
): Promise<KnowledgeManifestEntry[]> {
  const contentDir = config.contentDir ?? DEFAULT_CONTENT_DIR;
  const client = createHostedKnowledgeClient(hostedContext);
  // The files API filters by pattern before loading bodies. Keep the exact path and scope checks below.
  const files = await client.listAllFiles({
    pattern: `${hostedContentDirectory(contentDir)}/**.md`,
    sortBy: "path",
    sortOrder: "asc",
    ...(signal ? { signal } : {}),
  });

  return buildHostedKnowledgeManifest(contentDir, files);
}

function buildHostedKnowledgeManifest(
  contentDir: string,
  files: readonly { path: string; content?: unknown }[],
): KnowledgeManifestEntry[] {
  const manifest: KnowledgeManifestEntry[] = [];
  for (const file of files) {
    const manifestPath = buildHostedManifestPath(contentDir, file.path);
    if (!manifestPath || typeof file.content !== "string") continue;

    let parsedFrontmatter: Record<string, unknown> = {};
    try {
      parsedFrontmatter = readKnowledgeFrontmatter(file.content);
    } catch {
      parsedFrontmatter = {};
    }

    manifest.push({
      contentRoot: trimLeadingSlash(toPosixPath(contentDir)),
      path: manifestPath,
      content: file.content,
      ...sanitizeFrontmatter(parsedFrontmatter),
    });
  }

  return manifest.sort((left, right) => left.path.localeCompare(right.path));
}

async function lookupKnowledgeManifest(
  manifest: KnowledgeManifestEntry[],
  input: KnowledgeLookupInput,
  { binding, normalizedCursor, cursorState }: Awaited<ReturnType<typeof lookupBinding>>,
): Promise<KnowledgeLookupOutput> {
  const providedQuery = input.query?.trim() ?? "";
  const resolvedQuery = (cursorState?.query ?? providedQuery).trim();
  const lookupTargetPath = cursorState ? null : getLookupTargetPath(input.lookup_target);

  if (!resolvedQuery && !lookupTargetPath) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "search_knowledge requires a non-empty query" });
  }

  if (cursorState && providedQuery && providedQuery !== cursorState.query) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "search_knowledge cursor query mismatch" });
  }

  const resolvedShardCount = cursorState?.shardCount ?? input.shard_count ?? 1;
  const resolvedShardIndex = cursorState?.shardIndex ?? input.shard_index ?? 0;

  if (resolvedShardCount < 1) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "search_knowledge shard_count must be at least 1",
    });
  }

  if (resolvedShardIndex < 0 || resolvedShardIndex >= resolvedShardCount) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "search_knowledge shard_index must be within shard_count",
    });
  }

  if (lookupTargetPath) {
    const entry = manifest.find((item) => normalizeManifestPath(item.path) === lookupTargetPath);
    const data = entry ? [createLookupItem(entry, ["path"], true)] : [];
    return {
      query: resolvedQuery || lookupTargetPath,
      mode: "search",
      data,
      page_info: {
        self: null,
        first: null,
        next: null,
        prev: null,
      },
      returned: data.length,
      total_matches: data.length,
      shard: {
        shard_index: resolvedShardIndex,
        shard_count: resolvedShardCount,
        total_items: manifest.length,
      },
    };
  }

  const resolvedLimit = Math.min(
    Math.max(cursorState?.limit ?? input.limit ?? DEFAULT_LOOKUP_LIMIT, 1),
    MAX_LOOKUP_LIMIT,
  );
  const resolvedOffset = Math.max(cursorState?.offset ?? 0, 0);
  const queryTokens = tokenize(resolvedQuery);

  const shardEntries = manifest
    .filter((entry) => hashPath(entry.path) % resolvedShardCount === resolvedShardIndex)
    .map(toSearchableEntry);

  await restrictExcerpts(shardEntries);
  const scoredEntries = shardEntries
    .map((entry) => ({
      entry,
      ...scoreEntry(entry, resolvedQuery, queryTokens),
    }))
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.entry.path.localeCompare(right.entry.path);
    });

  const hasScoredMatches = scoredEntries.some((entry) => entry.score > 0);
  const mode = hasScoredMatches ? "search" : "browse";
  const orderedEntries = hasScoredMatches
    ? scoredEntries.filter((entry) => entry.score > 0)
    : scoredEntries;
  const pageEntries = orderedEntries.slice(resolvedOffset, resolvedOffset + resolvedLimit);
  const nextOffset = resolvedOffset + pageEntries.length;
  const hasMore = nextOffset < orderedEntries.length;
  const nextCursor = hasMore
    ? encodeCursor({
      binding,
      version: KNOWLEDGE_LOOKUP_CURSOR_VERSION,
      query: resolvedQuery,
      offset: nextOffset,
      limit: resolvedLimit,
      shardCount: resolvedShardCount,
      shardIndex: resolvedShardIndex,
    })
    : null;

  return {
    query: resolvedQuery,
    mode,
    data: pageEntries.map(({ entry, matchedFields, passages }) =>
      createLookupItem(entry, matchedFields, false, passages)
    ),
    page_info: {
      self: normalizedCursor ?? null,
      first: null,
      next: nextCursor,
      prev: null,
    },
    returned: pageEntries.length,
    total_matches: orderedEntries.length,
    shard: {
      shard_index: resolvedShardIndex,
      shard_count: resolvedShardCount,
      total_items: shardEntries.length,
    },
  };
}

function coerceSearchKnowledgeInput(
  input: KnowledgeLookupInput,
): KnowledgeLookupInput {
  if (input === null || typeof input !== "object" || arrayIsArray(input)) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "search_knowledge input must be an object" });
  }

  const value = input as Record<string, unknown>;
  return {
    project_reference: typeof value.project_reference === "string"
      ? value.project_reference
      : undefined,
    query: typeof value.query === "string" ? value.query : undefined,
    cursor: typeof value.cursor === "string"
      ? normalizeKnowledgeLookupCursor(value.cursor)
      : undefined,
    lookup_target: value.lookup_target,
    limit: typeof value.limit === "number" ? value.limit : undefined,
    shard_count: typeof value.shard_count === "number" ? value.shard_count : undefined,
    shard_index: typeof value.shard_index === "number" ? value.shard_index : undefined,
  };
}

/** Normalize a knowledge query before retrieval. */
export function normalizeKnowledgeQuery(
  query: string,
  maxChars: number = DEFAULT_QUERY_MAX_CHARS,
): string {
  return query.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

/** Format search results into a deterministic prompt context block. */
export function formatKnowledgeContext(results: RagSearchResult[]): string {
  return results
    .map((result) => `[${result.title}] (score: ${result.score.toFixed(2)})\n${result.text}`)
    .join("\n\n---\n\n");
}

/**
 * Search the local OKF knowledge manifest with the response shape of Veryfront
 * Cloud's `veryfront__search_knowledge` operation. Two inputs differ from the hosted
 * operation: `lookup_target` names one knowledge file (a path or `{ path }`)
 * rather than a source, and `limit` defaults to 8 rather than 6.
 */
export function searchKnowledge(
  input: KnowledgeLookupInput,
  config: KnowledgeConfig = {},
  context?: ToolExecutionContext,
): Promise<KnowledgeLookupOutput> {
  return searchScopedKnowledge(input, config, context, undefined);
}

/** @internal Search a run's project through the API, never this process's own files. */
export function searchRunKnowledge(
  { input, config }: HostKnowledgeSearch,
  context: ToolExecutionContext | undefined,
  signal: AbortSignal,
): Promise<KnowledgeLookupOutput> {
  const { contentDir, scope } = config;
  return searchScopedKnowledge(input, { contentDir, scope }, context, undefined, { signal });
}

/** What a project worker sends to have its server search the run's knowledge. */
export interface HostKnowledgeSearch {
  input: KnowledgeLookupInput;
  config: Pick<KnowledgeConfig, "contentDir" | "scope">;
}

let searchHostKnowledge:
  | ((search: HostKnowledgeSearch) => Promise<KnowledgeLookupOutput>)
  | undefined;

/** @internal Search knowledge through this process's server. A project worker calls this once. */
export function enableHostKnowledgeSearch(search: typeof searchHostKnowledge): void {
  searchHostKnowledge = search;
}

/**
 * The agent that authored the scope, when the framework owns the lookup.
 *
 * A project-authored scope has no owner, so its entries keep resolving to
 * whatever they match today.
 */
type KnowledgeScopeOwner = { readonly agentId: string | undefined };

async function searchScopedKnowledge(
  input: KnowledgeLookupInput,
  config: KnowledgeConfig,
  context: ToolExecutionContext | undefined,
  owner: KnowledgeScopeOwner | undefined,
  remoteOnly?: { signal: AbortSignal },
): Promise<KnowledgeLookupOutput> {
  const { projectDir, contentDir = DEFAULT_CONTENT_DIR, branch, scope: selector } = config;
  if (searchHostKnowledge && !projectDir) {
    return await searchHostKnowledge({ input, config: { contentDir, scope: selector } });
  }
  const scope = selector === undefined ? undefined : normalizeKnowledgeScopeSelector(selector);
  if (scope && !normalizedKnowledgeScopeGrantsAnyPath(scope)) return deniedLookup(input);
  const hosted = projectDir ? null : getHostedKnowledgeContext(context, owner !== undefined);
  if (remoteOnly && !hosted) {
    throw PERMISSION_DENIED.create({ detail: "This tool call has no project to search" });
  }
  const target = hosted
    ? [
      "hosted",
      hosted.apiUrl,
      hosted.projectRef,
      hosted.projectId,
      hosted.productionMode,
      hosted.releaseId,
      hosted.branch,
      hosted.environmentName,
    ]
    : ["local", resolveRuntimePath(projectDir ?? "."), branch];
  const binding = await lookupBinding(input, context, [target, contentDir, scope]);
  const manifest = await getKnowledgeManifest(
    { projectDir, contentDir },
    hosted,
    remoteOnly?.signal,
  );
  if (owner) {
    assertAgentKnowledgeScopeMatchesFiles(selector, collectManifestPaths(manifest), owner.agentId);
  }
  return lookupKnowledgeManifest(applyKnowledgeScope(manifest, scope), input, binding);
}

// Local cursors are consistency markers, never grants. Reapply both scopes on every
// read. Keep paths, selectors and runtime identities out of the model-visible cursor.
async function lookupBinding(
  input: KnowledgeLookupInput,
  context: ToolExecutionContext | undefined,
  source: unknown[],
) {
  const normalizedCursor = normalizeKnowledgeLookupCursor(input.cursor);
  const identity = JSON.stringify([
    context?.runId,
    context?.agentId,
    context?.userId,
    context?.projectId,
    source,
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  const binding = base64urlEncodeBytes(new Uint8Array(digest));
  const cursorState = normalizedCursor ? decodeCursor(normalizedCursor, binding) : null;
  return { binding, normalizedCursor, cursorState };
}

function deniedLookup(input: KnowledgeLookupInput) {
  if (normalizeKnowledgeLookupCursor(input.cursor)) {
    throw INPUT_VALIDATION_FAILED.create({ detail: INVALID_CURSOR_DETAIL });
  }
  return lookupKnowledgeManifest([], input, {
    binding: "",
    normalizedCursor: undefined,
    cursorState: null,
  });
}

const readHostedKnowledgeSource = claimHostedKnowledgeSourceReader();

/**
 * Search a shared agent's pinned source release. The signed agent's selection
 * and the default folder bound every read, whatever the tool's own scope says.
 */
async function searchSourceReleaseKnowledge(
  input: KnowledgeLookupInput,
  config: KnowledgeConfig,
  source: Readonly<HostedKnowledgeSourceScope>,
  owner: KnowledgeScopeOwner | undefined,
  context?: ToolExecutionContext,
): Promise<KnowledgeLookupOutput> {
  const signed = normalizeKnowledgeScopeSelector(source.knowledge);
  const scope = config.scope === undefined
    ? undefined
    : normalizeKnowledgeScopeSelector(config.scope);
  if (
    !normalizedKnowledgeScopeGrantsAnyPath(signed) ||
    (scope && !normalizedKnowledgeScopeGrantsAnyPath(scope))
  ) return deniedLookup(input);
  const binding = await lookupBinding(input, context, ["release", source.releaseId, signed, scope]);
  const files: readonly SourceReleaseKnowledgeFile[] = await source.listKnowledgeFiles();
  const manifest = buildHostedKnowledgeManifest(DEFAULT_CONTENT_DIR, files);
  // Resolve the agent's entries against the release's files, before the signed
  // source selection narrows them: the publisher's bound is not the agent
  // author's mistake, so a path the selection withholds must not fail the call.
  if (owner) {
    assertAgentKnowledgeScopeMatchesFiles(
      config.scope,
      collectManifestPaths(manifest),
      owner.agentId,
    );
  }
  return lookupKnowledgeManifest(
    applyKnowledgeScope(applyKnowledgeScope(manifest, signed), scope),
    input,
    binding,
  );
}

/** A cursor already carries its target. Otherwise send only the path of a target that names one. */
function hostedLookupTarget(lookup: KnowledgeLookupInput): unknown {
  if (lookup.cursor) return undefined;
  const path = getLookupTargetPath(lookup.lookup_target, true);
  return path === null ? lookup.lookup_target : { path };
}

/** Create a project-authored knowledge tool with a configurable ID and hosted-compatible response shape. */
export function createSearchKnowledgeTool(
  options: CreateSearchKnowledgeToolOptions = {},
): SearchKnowledgeTool {
  const frameworkOwned = isFrameworkKnowledgeOptions(options);
  const { id = "search_knowledge", description, agentId, ...config } = options;
  const frameworkSearch = frameworkOwned && config.scope === true;
  // The framework owns the agent's authored selector, so it resolves its
  // entries against the files. A project-authored scope keeps its own rules.
  const owner: KnowledgeScopeOwner | undefined = frameworkOwned ? { agentId } : undefined;
  // Validate local semantics first, then snapshot the original selector shape.
  if (frameworkOwned && config.scope !== undefined) {
    normalizeKnowledgeScopeSelector(config.scope);
  }
  const hostedScope = frameworkOwned && config.scope !== undefined
    ? snapshotHostedKnowledgeSelector(config.scope)
    : undefined;

  function knowledgeInputSchema() {
    if (frameworkSearch) return FRAMEWORK_SEARCH_KNOWLEDGE_INPUT_SCHEMA;
    if (!frameworkOwned) return SEARCH_KNOWLEDGE_INPUT_SCHEMA;
    return {
      ...FRAMEWORK_SEARCH_KNOWLEDGE_INPUT_SCHEMA,
      properties: {
        ...FRAMEWORK_SEARCH_KNOWLEDGE_INPUT_SCHEMA.properties,
        query: {
          type: "string",
          maxLength: 4096,
          description:
            "Search query (at most 500 characters), or an exact-document query (at most 4096).",
        },
        lookup_target: {
          type: "object",
          additionalProperties: true,
          description:
            "Optional target such as { path } for retrieving a specific knowledge document.",
        },
      },
    } as const;
  }

  function executeSearchKnowledge(
    input: KnowledgeLookupInput,
    context: ToolExecutionContext | undefined,
  ): Promise<KnowledgeLookupOutput> {
    if (frameworkSearch) validateBoundedFrameworkInput(input);
    const lookup = coerceSearchKnowledgeInput(input);
    // Only the framework's own tool may read a shared agent's source release.
    if (frameworkOwned && !config.projectDir) {
      const hosted = getHostedKnowledgeLookupScope();
      if (hosted) {
        return hosted(
          { ...lookup, lookup_target: hostedLookupTarget(lookup) },
          hostedScope,
          readSignal(context),
        );
      }
      if (hosted === null) {
        throw new Error("Verified hosted knowledge binding is required");
      }
    }
    const source = frameworkOwned ? readHostedKnowledgeSource() : undefined;
    if (source) return searchSourceReleaseKnowledge(lookup, config, source, owner, context);
    return searchScopedKnowledge(lookup, config, context, owner);
  }

  const searchDescription = frameworkSearch
    ? "Search authorized knowledge by path, frontmatter and document text. " +
      "A document-text match returns the matching passages and, for a paged document, their page. " +
      "page_info.next is present only when more results exist: to continue, pass it as cursor. " +
      "Never write a cursor yourself."
    : "Retrieve a compact, cursor-based slice of project knowledge, or a specific document by lookup target.";
  const quoteRule = "For a query, browse mode lists files without matching passages. " +
    "Use chat history to understand follow-ups. " +
    "Summarize only results from this turn. Omit earlier results unless asked to recall or compare them. " +
    "Never quote earlier messages as search results. " +
    "If asked to use only matching passages and none are returned, say so without repeating past answers. " +
    "When asked for a citation, quote a supporting sentence if available. " +
    "Copy every quote character for character from a single returned passage or document. " +
    "Never edit or add brackets inside quotation marks, even to fix grammar. " +
    "Rephrase your own sentence around the quote or quote a shorter exact span. " +
    "Prefer a span of at least six words when possible so it can be cited. " +
    "Keep paraphrases outside quotation marks.";

  return tool<KnowledgeLookupInput, KnowledgeLookupOutput>({
    id,
    ...(frameworkOwned && {
      display: {
        running: "Searching documents",
        done: "Searched documents",
        failed: "Could not search documents",
        stopped: "Document search stopped",
      },
    }),
    description: description ??
      (frameworkOwned ? `${searchDescription} ${quoteRule}` : searchDescription),
    inputSchema: knowledgeInputSchema(),
    execute: async (input, context) =>
      withoutEmptyNextPage(await executeSearchKnowledge(input, context)),
  });
}

/**
 * Leaves page_info.next out of a search_knowledge result that has no next page. A model shown `next: null` has
 * still written a cursor of its own; with no next field there is nothing to continue from.
 */
function withoutEmptyNextPage(output: KnowledgeLookupOutput): KnowledgeLookupOutput {
  if (output.page_info.next) return output;
  const { next: _next, ...pageInfo } = output.page_info;
  return { ...output, page_info: pageInfo };
}

/** Create a project knowledge helper backed by the configured RAG store. */
export function knowledge(config: KnowledgeConfig = {}): Knowledge {
  const store: RagStore = ragStore({
    model: config.model,
    backend: config.backend,
    branch: config.branch,
    contentDir: resolveProjectPath(config.projectDir, config.contentDir ?? DEFAULT_CONTENT_DIR),
    storagePath: resolveProjectPath(config.projectDir, config.storagePath ?? DEFAULT_STORAGE_PATH),
    contentExtensions: config.contentExtensions,
  });

  async function index(): Promise<void> {
    await store.indexContentDir();
  }

  async function searchNormalized(
    normalizedQuery: string,
    options?: RagSearchOptions,
  ): Promise<RagSearchResults> {
    if (!normalizedQuery) return [];
    assertNoCallerDocumentScopeOption(options);
    if (!knowledgeScopeSelectorGrantsAnyPath(config.scope)) return [];
    const requestedTopK = options?.topK ?? config.topK ?? DEFAULT_TOP_K;
    const documentScope = createHostedDocumentScope(config);
    // Local stores run the document predicate before ranking. Cloud stores
    // require the API to confirm that it applied the scope before ranking.
    if (documentScope && requestedTopK <= 0) return [];
    const results = await store.search(normalizedQuery, {
      topK: requestedTopK,
      threshold: options?.threshold ?? config.threshold,
      filterDocument: createRagDocumentScopePredicate(config, options?.filterDocument),
      documentScope,
    });
    const matches: RagSearchResults = filterRagResultsByScope(results, config)
      .slice(0, requestedTopK);
    if (results.documentsNeedingRebuild !== undefined) {
      matches.documentsNeedingRebuild = results.documentsNeedingRebuild;
    }
    return matches;
  }

  async function search(
    query: string,
    options?: KnowledgeRetrieveOptions,
  ): Promise<RagSearchResults> {
    const normalizedQuery = normalizeKnowledgeQuery(
      query,
      options?.maxQueryChars ?? config.maxQueryChars,
    );
    return searchNormalized(normalizedQuery, options);
  }

  return {
    index,
    lookup(input: KnowledgeLookupInput): Promise<KnowledgeLookupOutput> {
      return searchKnowledge(input, config);
    },
    async retrieve(
      query: string,
      options?: KnowledgeRetrieveOptions,
    ): Promise<KnowledgeResult> {
      const normalizedQuery = normalizeKnowledgeQuery(
        query,
        options?.maxQueryChars ?? config.maxQueryChars,
      );
      if (!normalizedQuery) return { query: "", matches: [], context: "" };

      const matches = await searchNormalized(normalizedQuery, options);

      return {
        query: normalizedQuery,
        matches,
        context: formatKnowledgeContext(matches),
        ...(matches.documentsNeedingRebuild === undefined
          ? {}
          : { documentsNeedingRebuild: matches.documentsNeedingRebuild }),
      };
    },
    search,
  };
}
