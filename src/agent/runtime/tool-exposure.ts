import { hasDirectToolIdentity } from "#veryfront/tool/direct-identity.ts";
import {
  renamedPlatformToolNameCounterpart,
  resolveRenamedPlatformToolName,
} from "#veryfront/tool/platform-tool-renames.ts";
import {
  encodePrivateText,
  privateTextCharCodeAt,
  PrivateTextEncoder,
  privateTextIncludes,
  privateTextIndexOf,
  privateTextSlice,
  privateTextStartsWith,
  privateTextToLowerCase,
  privateTextTrim,
} from "#veryfront/security/private-text.ts";
import {
  everyPrivateArray,
  filterPrivateArray,
  forEachPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  slicePrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { replacePrivateRegExp, testPrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import { type BoundedJsonValue, snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import type { ToolDefinition, ToolDiscoveryMetadata } from "#veryfront/tool";
import { readToolDiscoveryMetadata } from "#veryfront/tool/discovery-metadata.ts";
import { parseIntegrationToolIdentity } from "#veryfront/integrations/source-policy.ts";
import {
  expandPlatformQuery,
  isPlatformResourceGroup,
  parseAppGroup,
  parsePlatformRange,
  suggestToolGroup,
  toolGroupPrefix,
} from "./tool-group.ts";
import type { RuntimeToolLoadingMode } from "./runtime-tool-config.ts";
import { isRuntimeProviderSchemaHiddenTool } from "./local-tool.ts";
import {
  isOwnDataPropertyDescriptor,
  snapshotOwnDataPropertyArray,
} from "./data-property-descriptor.ts";
import { hasTrustedPlatformPolicyToolDefinition } from "./skill-policy-enforcement.ts";
import { isProviderNativeToolExposureDefinition } from "./provider-native-tool-inventory.ts";

const ArraySort = Array.prototype.sort;
const hasOwn = Object.hasOwn;
const fromCharCode = String.fromCharCode;
const RegExpConstructor = RegExp;
const NAMESPACE_TOKEN_ESCAPE = String.raw`\$&`;
function sortSearchItems<T>(items: T[], compare: (a: T, b: T) => number): T[] {
  ReflectApply(ArraySort, items, [compare]);
  return items;
}
const SetAdd = Set.prototype.add;
const SetHas = Set.prototype.has;

function setHas<T>(set: ReadonlySet<T>, value: T): boolean {
  return ReflectApply(SetHas, set, [value]);
}

function isProviderSchemaVisibleToolDefinition(tool: ToolDefinition): boolean {
  return !isRuntimeProviderSchemaHiddenTool(tool);
}

/** Framework-owned model-facing tool used to load authorized schemas. */
export const TOOL_SEARCH_TOOL_NAME = "veryfront__tool_search";
export const TOOL_CALL_TOOL_NAME = "veryfront__tool_call";

const DEFAULT_BOOTSTRAP_TOOL_NAMES = createPrivateSet(["veryfront__load_skill"]);
const LEGACY_BOOTSTRAP_TOOL_NAMES = createPrivateSet(["load_skill"]);
const TOOL_SEARCH_RESULT_LIMIT = 5;
const TOOL_PREVIEW_RESULT_LIMIT = 10;
const TOOL_GROUP_RESULT_LIMIT = 10;
/** The platform's own namespace, which models also use as an alias for local platform tools. */
const PLATFORM_TOOL_NAMESPACE = "veryfront";
/** Which field a query term matched on, strongest evidence first. */
type ToolSearchMatchField = "exactName" | "name" | "description" | "parameterDescription";

/** Weight the strongest field matching each term. */
const TOOL_SEARCH_FIELD_WEIGHTS: Record<ToolSearchMatchField, number> = {
  exactName: 4,
  name: 3,
  description: 2,
  parameterDescription: 1,
};
/**
 * English function words a model types because it is asking a question, not
 * because it names a capability. They stay in the score, where their document
 * frequency already shrinks them, but they cannot admit a candidate on their own.
 *
 * Verbs the catalog itself uses (`get`, `list`, `create`, `read`, `open`, `show`,
 * `find`) are content words: they are how half the tool ids are named.
 */
const TOOL_SEARCH_STOPWORDS = createPrivateSet([
  "a",
  "all",
  "am",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "been",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "just",
  "me",
  "my",
  "need",
  "of",
  "on",
  "one",
  "or",
  "our",
  "out",
  "please",
  "should",
  "so",
  "some",
  "someone",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "to",
  "us",
  "want",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "whom",
  "whose",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);
/**
 * A term matching more than this share of the catalog discriminates nothing.
 * Expressed as a divisor so the threshold scales with however many tools the
 * caller is authorized for.
 */
const TOOL_SEARCH_SELECTIVE_TERM_SHARE = 8;
/**
 * The sibling tools of one capability share the noun that names it, so `file`
 * matches both `list_files` and `get_file` however small the catalog is. A share
 * alone puts the floor under that pair in any catalog of fewer than sixteen
 * tools, which is most chat-level catalogs, and turns "open the file" into a
 * miss. A term matching a sibling pair still excludes the rest of the catalog.
 */
const TOOL_SEARCH_SELECTIVE_TERM_MINIMUM = 2;
/**
 * However small the catalog, a selective term has to leave at least as many
 * candidates out as it admits, or it discriminates nothing: in a three-tool
 * catalog a pair is already most of it, and `loader` would answer "legacy
 * loader" with the one unrelated tool whose name happens to end in it. A
 * one-tool catalog has no selective term at all and is carried by full coverage.
 */
const TOOL_SEARCH_SELECTIVE_TERM_SHARE_CEILING = 2;
const TOOL_SEARCH_QUERY_MAX_BYTES = 256;
const TOOL_SEARCH_CANDIDATE_LIMIT = 4_096;
const TOOL_SEARCH_NAME_MAX_BYTES = 256;
const TOOL_SEARCH_DESCRIPTION_MAX_BYTES = 4_096;
const TOOL_SEARCH_SCHEMA_MAX_DEPTH = 64;
const TOOL_SEARCH_SCHEMA_MAX_NODES = 4_096;
const TOOL_SEARCH_SCHEMA_MAX_BYTES = 65_536;
const TOOL_SEARCH_TOTAL_SCHEMA_NODES = 65_536;
const TOOL_SEARCH_TOTAL_SCHEMA_BYTES = 524_288;
const TOOL_CONTRACT_MAX_BYTES = 65_536;
const TOOL_INVENTORY_FILTER_MAX_LENGTH = 128;
const TOOL_INVENTORY_FILTER_PREVIEW_LIMIT = 40;
const UTF8_ENCODER = new PrivateTextEncoder();
const ArrayIsArray = Array.isArray;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ReflectApply = Reflect.apply;
const ReflectOwnKeys = Reflect.ownKeys;

/** Run-local mutable exposure state. Create a new state for every child run. */
export type ToolExposureState = {
  /** Checkpoint order at invocation start, independent of searches during this run. */
  restoredToolNames?: readonly string[];
  loadedToolNames: Set<string>;
};

/** Authorized, visible, and deferred definitions for one model step. */
export type ToolExposurePlan = {
  /** Keep discovered schemas server-side; only the call envelope is model-facing. */
  proxy?: boolean;
  restoredToolNames?: readonly string[];
  /** Provider-native tools still consume direct schema slots in proxy mode. */
  maxProxyNativeTools?: number;
  authorized: ToolDefinition[];
  visible: ToolDefinition[];
  /** Includes optional startup tools selected for a deferred catalog. */
  bootstrapToolNames?: ReadonlySet<string>;
  deferred: ToolDefinition[];
  loadedToolNames: Set<string>;
  maxLoadedTools?: number;
};

/** Private versioned state persisted by the framework between resumed steps. */
export type ToolExposureCheckpoint = {
  /** v1 names were lexicographically sorted; v2 preserves oldest-to-newest recency. */
  version: 1 | 2;
  loadedToolNames: string[];
};

export const AGENT_RUN_TOOL_EXPOSURE_CHECKPOINT_EVENT_TYPE =
  "AGENT_RUN_TOOL_EXPOSURE_CHECKPOINTED" as const;

/** Private durable event carrying trusted tool exposure state. */
export type ToolExposureCheckpointEvent = ToolExposureCheckpoint & {
  type: typeof AGENT_RUN_TOOL_EXPOSURE_CHECKPOINT_EVENT_TYPE;
};

/** Model-visible search match with an optional input hint and no full schema. */
export type ToolSearchMatch = {
  name: string;
  description: string;
  status: "available" | "loaded";
  /** Compact input hint for query and names results. */
  signature?: string;
  discovery?: ToolDiscoveryMetadata;
};

/** Search output plus bounded observability counters. */
export type ToolSearchResult = {
  /** Retry hint only. The caller must explicitly search this group. */
  suggestedGroup?: string;
  matches: ToolSearchMatch[];
  resultCount: number;
  /**
   * Matches that hold a loaded slot after this call. That includes a match an
   * earlier call in the same step loaded.
   */
  loadedCount: number;
  miss: boolean;
  /** Authorized group members still unavailable after this call. */
  remaining?: number;
  /** Matching tools the current tool limit leaves out of the next step. */
  notLoaded?: string[];
};

type SearchableTool = ToolSearchMatch & {
  /** Normalized once at snapshot time: matching rescans every candidate per term. */
  normalizedName: string;
  normalizedDescription: string;
  parameterDescriptions: string[];
};

type SchemaSearchBudget = {
  nodes: number;
  bytes: number;
};

function normalizeSearchText(value: string): string {
  let lower = "";
  for (let index = 0; index < value.length; index++) {
    const code = privateTextCharCodeAt(value, index);
    lower += code >= 65 && code <= 90 ? fromCharCode(code + 32) : value[index];
  }
  return replacePrivateRegExp(/\s+/g, privateTextTrim(replacePrivateRegExp(/_/g, lower, " ")), " ");
}

/**
 * Recognize `<namespace>__<tool_id>` on the raw query, before normalization
 * rewrites `_` to a space and destroys the separator.
 *
 * Defers to the authorization layer's grammar rather than restating it: a query
 * search accepts but authorization rejects, or the reverse, is a disagreement
 * about what a canonical id even is.
 */
function parseCanonicalIntegrationQuery(
  query: string,
): { namespace: string; canonicalName: string | null } | null {
  const trimmed = privateTextToLowerCase(privateTextTrim(query));
  const separator = privateTextIndexOf(trimmed, "__");
  if (separator <= 0) return null;

  const identity = parseIntegrationToolIdentity(trimmed);
  if (identity !== null) {
    return {
      namespace: identity.integration,
      canonicalName: `${identity.integration}__${identity.toolId}`,
    };
  }

  // `__` is the reserved integration namespace separator and `assertLocalToolId`
  // forbids it in local ids, so a query carrying it is asking for an integration
  // tool even when the rest is malformed (`jira__list__projects`). Keep such a
  // query on the namespace path: otherwise normalization collapses it onto a
  // local id like `jira_list_projects`, which then wins the phrase match.
  const namespace = privateTextSlice(trimmed, 0, separator);
  return parseIntegrationToolIdentity(`${namespace}__placeholder`) === null
    ? null
    : { namespace, canonicalName: null };
}

/**
 * Match a namespace as a whole token, never as a substring.
 *
 * Namespaces can be very short (`exa` is a real integration), so substring
 * evidence would admit any tool whose text merely contains `example`. Normalized
 * text is lowercase with `_` rewritten to spaces, so the boundaries are anything
 * that is not alphanumeric.
 */
function createNamespaceTokenPattern(namespaceTerm: string): RegExp {
  const escaped = replacePrivateRegExp(
    /[.*+?^${}()|[\]\\-]/g,
    namespaceTerm,
    NAMESPACE_TOKEN_ESCAPE,
  );
  return new RegExpConstructor(`(?<![a-z0-9])${escaped}(?![a-z0-9])`);
}

function toSearchMatch(tool: SearchableTool): ToolSearchMatch {
  return {
    name: tool.name,
    description: tool.description,
    status: tool.status,
    ...(tool.discovery ? { discovery: tool.discovery } : {}),
  };
}

function compareToolSearchMatches(left: ToolSearchMatch, right: ToolSearchMatch): number {
  // Equally relevant visible tools must not hide deferred capabilities. Stronger
  // matches still win before this tie-break, including an exact visible name.
  if (left.status === right.status) return compareAscii(left.name, right.name);
  return left.status === "loaded" ? -1 : 1;
}

function compareAscii(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function isUtf8LengthWithin(value: string, maxBytes: number): boolean {
  return value.length <= maxBytes &&
    privateByteLength(encodePrivateText(value, UTF8_ENCODER)) <= maxBytes;
}

/** Return whether a persisted name matches the existing non-empty tool id contract. */
export function isValidToolExposureCheckpointName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Return whether a checkpoint version can be restored by this runtime. */
export function isSupportedToolExposureCheckpointVersion(
  value: unknown,
): value is ToolExposureCheckpoint["version"] {
  return value === 1 || value === 2;
}

function schemaArrayLength(value: unknown, keyCount: number): number | null {
  const lengthDescriptor = ReflectApply(ObjectGetOwnPropertyDescriptor, undefined, [
    value,
    "length",
  ]) as PropertyDescriptor | undefined;
  if (!isOwnDataPropertyDescriptor(lengthDescriptor)) return null;
  const length = lengthDescriptor.value;
  if (!Number.isSafeInteger(length) || length < 0 || keyCount !== length + 1) return null;
  return length;
}

/**
 * Collect searchable schema descriptions without recursion or property reads.
 * Getters are never invoked. Proxy reflection traps can still run; failures are
 * caught and make only that schema non-searchable.
 */
function snapshotSchemaDescriptions(
  root: unknown,
  aggregate: SchemaSearchBudget,
): string[] | null {
  if (aggregate.nodes >= TOOL_SEARCH_TOTAL_SCHEMA_NODES) return null;
  if (aggregate.bytes >= TOOL_SEARCH_TOTAL_SCHEMA_BYTES) return null;

  const descriptions: string[] = [];
  const seen = new WeakSet<object>();
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let nodes = 0;
  let bytes = 0;

  const debitBytes = (value: string): boolean => {
    if (value.length > TOOL_SEARCH_SCHEMA_MAX_BYTES) return false;
    const length = privateByteLength(encodePrivateText(value, UTF8_ENCODER));
    bytes += length;
    aggregate.bytes += length;
    return bytes <= TOOL_SEARCH_SCHEMA_MAX_BYTES &&
      aggregate.bytes <= TOOL_SEARCH_TOTAL_SCHEMA_BYTES;
  };

  function visitSchemaProperty(
    value: unknown,
    depth: number,
    key: PropertyKey,
    isArray: boolean,
    arrayLength: number | null,
  ): boolean {
    if (isArray && key === "length") return true;
    if (typeof key !== "string" || !debitBytes(key)) return false;
    if (isArray) {
      const index = Number(key);
      if (
        !Number.isSafeInteger(index) || index < 0 || index >= (arrayLength ?? 0) ||
        String(index) !== key
      ) return false;
    }
    const descriptor = ReflectApply(ObjectGetOwnPropertyDescriptor, undefined, [
      value,
      key,
    ]) as PropertyDescriptor | undefined;
    if (!isOwnDataPropertyDescriptor(descriptor) || !descriptor.enumerable) return false;
    if (key === "description" && typeof descriptor.value === "string") {
      pushPrivateArray(descriptions, normalizeSearchText(descriptor.value));
    }
    pushPrivateArray(stack, { value: descriptor.value, depth: depth + 1 });
    return true;
  }
  function visitSchemaNode(value: unknown, depth: number): boolean {
    if (typeof value === "string") return debitBytes(value);
    if (!value || typeof value !== "object") return true;
    if (seen.has(value)) return false;
    seen.add(value);

    const isArray = ArrayIsArray(value);
    const prototype = ReflectApply(ObjectGetPrototypeOf, undefined, [value]);
    if (prototype !== null && prototype !== (isArray ? Array.prototype : Object.prototype)) {
      return false;
    }
    const keys = ReflectOwnKeys(value);
    if (keys.length > TOOL_SEARCH_SCHEMA_MAX_NODES - nodes) return false;

    let arrayLength: number | null = null;
    if (isArray) {
      const length = schemaArrayLength(value, keys.length);
      if (length === null) return false;
      arrayLength = length;
    }

    for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
      if (!hasOwn(keys, keyIndex)) continue;
      if (!visitSchemaProperty(value, depth, keys[keyIndex]!, isArray, arrayLength)) return false;
    }
    return true;
  }
  try {
    while (stack.length > 0) {
      const current = stack[stack.length - 1];
      stack.length--;
      if (!current || current.depth > TOOL_SEARCH_SCHEMA_MAX_DEPTH) return null;
      nodes += 1;
      aggregate.nodes += 1;
      if (
        nodes > TOOL_SEARCH_SCHEMA_MAX_NODES ||
        aggregate.nodes > TOOL_SEARCH_TOTAL_SCHEMA_NODES
      ) return null;

      if (!visitSchemaNode(current.value, current.depth)) return null;
    }
  } catch {
    return null;
  }

  return descriptions;
}

function snapshotSearchableTool(
  tool: ToolDefinition,
  status: ToolSearchMatch["status"],
  budget: SchemaSearchBudget,
  includeParameterDescriptions = true,
): SearchableTool | null {
  try {
    if (!tool || typeof tool !== "object" || ArrayIsArray(tool)) return null;
    const name = ReflectApply(ObjectGetOwnPropertyDescriptor, undefined, [
      tool,
      "name",
    ]) as PropertyDescriptor | undefined;
    const description = ReflectApply(ObjectGetOwnPropertyDescriptor, undefined, [
      tool,
      "description",
    ]) as PropertyDescriptor | undefined;
    const parameters = ReflectApply(ObjectGetOwnPropertyDescriptor, undefined, [
      tool,
      "parameters",
    ]) as PropertyDescriptor | undefined;
    if (
      !isOwnDataPropertyDescriptor(name) || typeof name.value !== "string" ||
      name.value.length === 0 ||
      !isUtf8LengthWithin(name.value, TOOL_SEARCH_NAME_MAX_BYTES) ||
      !isOwnDataPropertyDescriptor(description) || typeof description.value !== "string" ||
      !isUtf8LengthWithin(description.value, TOOL_SEARCH_DESCRIPTION_MAX_BYTES) ||
      (parameters && !isOwnDataPropertyDescriptor(parameters))
    ) return null;
    return {
      name: name.value,
      description: description.value,
      status,
      ...readToolDiscoveryField(tool),
      normalizedName: normalizeSearchText(name.value),
      normalizedDescription: normalizeSearchText(description.value),
      parameterDescriptions: includeParameterDescriptions && parameters
        ? snapshotSchemaDescriptions(parameters.value, budget) ?? []
        : [],
    };
  } catch {
    return null;
  }
}

function getMatchedField(
  query: string,
  tool: SearchableTool,
): ToolSearchMatchField | null {
  if (tool.normalizedName === query) return "exactName";
  if (privateTextIncludes(tool.normalizedName, query)) return "name";
  if (privateTextIncludes(tool.normalizedDescription, query)) return "description";
  return somePrivateArray(
      tool.parameterDescriptions,
      (description) => privateTextIncludes(description, query),
    )
    ? "parameterDescription"
    : null;
}

/**
 * Inflections stripped from a query term, longest first. A suffix is stripped
 * only when at least `TOOL_SEARCH_STEM_MINIMUM` characters remain, so `used`
 * never becomes `us` and `comments` falls through to `comment`.
 */
const TOOL_SEARCH_STEM_SUFFIXES = [
  "ations",
  "ation",
  "ments",
  "ment",
  "ions",
  "ings",
  "ion",
  "ing",
  "ed",
  "s",
] as const;
const TOOL_SEARCH_STEM_MINIMUM = 4;

function isAsciiLetterOrDigit(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

function isAsciiVowel(code: number): boolean {
  return code === 97 || code === 101 || code === 105 || code === 111 || code === 117;
}

/**
 * Reduce an inflected query term to the prefix its other forms share:
 * `invited`, `invites` and `invitations` all become `invit`, `deployments`
 * becomes `deploy`, `replied` and `replies` become `reply`. Returns `null` when
 * the term is already its own stem or the stem would be too short to mean
 * anything.
 */
function isAsciiWord(term: string): boolean {
  for (let index = 0; index < term.length; index++) {
    if (!isAsciiLetterOrDigit(privateTextCharCodeAt(term, index))) return false;
  }
  return true;
}

/**
 * Strip the longest inflection that leaves a stem of at least
 * `TOOL_SEARCH_STEM_MINIMUM` characters. A double consonant stays: `pressing` is
 * `press`, not `pres`, even though `planned` then misses `plan`. A miss is better
 * than a false hit.
 */
function stripInflection(term: string): string {
  const yEnd = term.length - 3;
  const yTail = yEnd > 0 ? privateTextSlice(term, yEnd) : "";
  if (yEnd >= TOOL_SEARCH_STEM_MINIMUM - 1 && (yTail === "ied" || yTail === "ies")) {
    // `replied` and `copies` are forms of a -y word: `reply`, `copy`.
    return `${privateTextSlice(term, 0, yEnd)}y`;
  }
  for (let index = 0; index < TOOL_SEARCH_STEM_SUFFIXES.length; index++) {
    const suffix = TOOL_SEARCH_STEM_SUFFIXES[index]!;
    const end = term.length - suffix.length;
    if (end >= TOOL_SEARCH_STEM_MINIMUM && privateTextSlice(term, end) === suffix) {
      return privateTextSlice(term, 0, end);
    }
  }
  return term;
}

/**
 * A final silent `e` or consonant `y` is where `invite`/`invitation` and
 * `policy`/`policies` part ways. A short -y word keeps its `y`: `repl` would
 * also start `replace`, where `reply` does not.
 */
function dropSilentEnding(stem: string): string {
  const final = privateTextCharCodeAt(stem, stem.length - 1);
  const silentE = final === 101 && stem.length > TOOL_SEARCH_STEM_MINIMUM;
  const consonantY = final === 121 && stem.length > TOOL_SEARCH_STEM_MINIMUM + 1 &&
    !isAsciiVowel(privateTextCharCodeAt(stem, stem.length - 2));
  return silentE || consonantY ? privateTextSlice(stem, 0, stem.length - 1) : stem;
}

/**
 * Reduce an inflected query term to the prefix its other forms share:
 * `invited`, `invites` and `invitations` all become `invit`, `deployments`
 * becomes `deploy`, `replied` and `replies` become `reply`. Returns `null` when
 * the term is already its own stem or the stem would be too short to mean
 * anything.
 */
function stemSearchTerm(term: string): string | null {
  if (!isAsciiWord(term)) return null;
  const stem = dropSilentEnding(stripInflection(term));
  return stem === term || stem.length < TOOL_SEARCH_STEM_MINIMUM ? null : stem;
}

/**
 * Only ASCII space and punctuation separate words. A stem such as `port`
 * cannot match inside `export`.
 */
function startsWord(text: string, position: number): boolean {
  const before = position === 0 ? 32 : privateTextCharCodeAt(text, position - 1);
  return before < 128 && !isAsciiLetterOrDigit(before);
}

function hasWordWithPrefix(text: string, stem: string): boolean {
  let position = privateTextIndexOf(text, stem);
  while (position >= 0) {
    if (startsWord(text, position)) return true;
    position = privateTextIndexOf(text, stem, position + 1);
  }
  return false;
}

/**
 * Match one query term: literally first, then by its stem at the start of a
 * word, so "invited" finds `invite_account_member` and "navigating" finds
 * `studio_navigate`. The whole-query phrase pass stays literal.
 */
function getTermMatchedField(
  term: string,
  stem: string | null,
  tool: SearchableTool,
): ToolSearchMatchField | null {
  const literal = getMatchedField(term, tool);
  if (literal !== null || stem === null) return literal;
  if (hasWordWithPrefix(tool.normalizedName, stem)) return "name";
  if (hasWordWithPrefix(tool.normalizedDescription, stem)) return "description";
  return somePrivateArray(
      tool.parameterDescriptions,
      (description) => hasWordWithPrefix(description, stem),
    )
    ? "parameterDescription"
    : null;
}

function collectSearchCandidates(input: {
  available: readonly ToolDefinition[];
  authorized: readonly ToolDefinition[];
  includeParameterDescriptions?: boolean;
  include?: (tool: ToolDefinition) => boolean;
  /** Metadata-only inventory reads every authorized tool; ranked search stays bounded. */
  candidateLimit?: number;
}): SearchableTool[] {
  const budget: SchemaSearchBudget = { nodes: 0, bytes: 0 };
  const candidates: SearchableTool[] = [];
  const candidateLimit = input.candidateLimit ?? TOOL_SEARCH_CANDIDATE_LIMIT;
  let examinedCandidates = 0;
  const append = (tools: readonly ToolDefinition[], status: ToolSearchMatch["status"]): void => {
    for (let toolIndex = 0; toolIndex < tools.length; toolIndex++) {
      if (!hasOwn(tools, toolIndex)) continue;
      const tool = tools[toolIndex]!;
      if (!isProviderSchemaVisibleToolDefinition(tool)) continue;
      if (input.include && !input.include(tool)) continue;
      if (examinedCandidates >= candidateLimit) return;
      examinedCandidates += 1;
      const snapshot = snapshotSearchableTool(
        tool,
        status,
        budget,
        input.includeParameterDescriptions,
      );
      if (snapshot) pushPrivateArray(candidates, snapshot);
    }
  };
  append(input.available, "available");
  append(input.authorized, "loaded");
  return candidates;
}

/**
 * Exact flat `veryfront__tool_search` arguments carried forward by inventory pagination.
 * `inventory` selects the mode and its scope; the other fields refine it.
 */
export interface ToolInventorySelector {
  inventory: "all" | "platform";
  cursor?: string;
  limit?: number;
  domain?: string;
  resource?: string;
}

/** One executable metadata record, without an input or output schema. */
export type ToolMetadataMatch = {
  name: string;
  description: string;
  status: "available" | "deferred";
  discovery?: ToolDiscoveryMetadata;
};

/** Bounded executable metadata, without inspecting or loading tool schemas. */
export type ToolInventoryPage = {
  matches: ToolMetadataMatch[];
  resultCount: number;
  loadedCount: 0;
  miss: boolean;
  nextCursor: string | null;
  /** Exact `veryfront__tool_search` arguments for the next page, or null when complete. */
  nextPageInput: ToolInventorySelector | null;
  /** Present when a domain or resource filter matches no authorized tool. */
  invalidFilter?: {
    field: "domain" | "resource";
    allowedValues: string[];
    truncated: boolean;
  };
  /** Exact `veryfront__tool_search` arguments that browse without the rejected filters. */
  restartInput?: ToolInventorySelector;
};

/** Ranked capability metadata that does not activate execution schemas. */
export type ToolMetadataSearchResult = {
  /** Retry hint only. The caller must explicitly search this group. */
  suggestedGroup?: string;
  matches: (ToolMetadataMatch & { signature?: string })[];
  resultCount: number;
  loadedCount: 0;
  miss: boolean;
  /** Distinct matches beyond the preview. Groups also report zero. */
  remaining?: number;
};

function readToolDiscoveryField(tool: ToolDefinition): { discovery?: ToolDiscoveryMetadata } {
  const discovery = readToolDiscoveryMetadata(tool);
  return discovery ? { discovery } : {};
}

function isPlatformInventoryTool(tool: ToolDefinition): boolean {
  const name = ObjectGetOwnPropertyDescriptor(tool, "name")?.value;
  if (typeof name !== "string") return false;
  const identity = parseIntegrationToolIdentity(privateTextToLowerCase(name));
  return hasTrustedPlatformPolicyToolDefinition(tool) &&
    (!identity || identity.integration === PLATFORM_TOOL_NAMESPACE) &&
    readToolDiscoveryMetadata(tool)?.type !== "integration";
}

function previewDescription(description: string): string {
  return description.length > 240
    ? `${privateTextSlice(description, 0, previewEnd(description, 240))}...`
    : description;
}

function toMetadataMatch(match: ToolSearchMatch): ToolMetadataMatch {
  return {
    name: match.name,
    description: previewDescription(match.description),
    status: match.status === "available" ? "available" : "deferred",
    ...(match.discovery ? { discovery: match.discovery } : {}),
  };
}

function assertInventoryFilter(value: unknown, field: "domain" | "resource"): void {
  if (
    value !== undefined &&
    (typeof value !== "string" || value.length === 0 ||
      value.length > TOOL_INVENTORY_FILTER_MAX_LENGTH)
  ) {
    throw new Error(
      `Tool inventory ${field} must be a non-empty string of at most ${TOOL_INVENTORY_FILTER_MAX_LENGTH} characters`,
    );
  }
}

type FilterPreview = { values: string[]; truncated: boolean };

function rememberFilterValue(preview: FilterPreview, value: string | undefined): void {
  if (value === undefined || somePrivateArray(preview.values, (entry) => entry === value)) return;
  if (preview.values.length === TOOL_INVENTORY_FILTER_PREVIEW_LIMIT) preview.truncated = true;
  else pushPrivateArray(preview.values, value);
}

function validateInventoryRequest(
  input: Parameters<typeof listToolExposure>[0],
): { limit: number; offset: number } {
  if (input.scope !== undefined && input.scope !== "all" && input.scope !== "platform") {
    throw new Error("Tool inventory scope must be all or platform");
  }
  assertInventoryFilter(input.domain, "domain");
  assertInventoryFilter(input.resource, "resource");
  const limit = input.limit ?? 10;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
    throw new Error("Tool inventory limit must be an integer from 1 to 20");
  }
  const offset = input.cursor === undefined ? 0 : Number(input.cursor);
  if (
    input.cursor !== undefined &&
    (!testPrivateRegExp(/^(0|[1-9]\d{0,9})$/, input.cursor) || !Number.isSafeInteger(offset))
  ) {
    throw new Error("Invalid tool inventory cursor");
  }
  return { limit, offset };
}

/**
 * Page authorized executable metadata in name order. Scope, domain, and
 * resource filters apply before pagination. Schemas stay deferred.
 */
export function listToolExposure(input: {
  authorized: readonly ToolDefinition[];
  available?: readonly ToolDefinition[];
  cursor?: string;
  limit?: number;
  scope?: "all" | "platform";
  domain?: string;
  resource?: string;
}): ToolInventoryPage {
  const { limit, offset } = validateInventoryRequest(input);
  const candidates = collectSearchCandidates({
    authorized: input.authorized,
    available: input.available ?? [],
    includeParameterDescriptions: false,
    include: input.scope === "platform" ? isPlatformInventoryTool : undefined,
    // Filters and pagination cover the complete authorized catalog. Each entry
    // reads only bounded name, description, and discovery metadata.
    candidateLimit: Number.POSITIVE_INFINITY,
  });
  const seen = createPrivateSet<string>([]);
  const entries: ToolMetadataMatch[] = [];
  const domains: FilterPreview = { values: [], truncated: false };
  const resources: FilterPreview = { values: [], truncated: false };
  let domainMatched = input.domain === undefined;
  let resourceMatched = input.resource === undefined;
  function collectInventoryEntry(entry: SearchableTool): void {
    rememberFilterValue(domains, entry.discovery?.domain);
    if (input.domain !== undefined && entry.discovery?.domain !== input.domain) return;
    domainMatched = true;
    rememberFilterValue(resources, entry.discovery?.resource);
    if (input.resource !== undefined && entry.discovery?.resource !== input.resource) return;
    resourceMatched = true;
    if (setHas(seen, entry.name)) return;
    ReflectApply(SetAdd, seen, [entry.name]);
    pushPrivateArray(entries, toMetadataMatch(entry));
  }
  for (let index = 0; index < candidates.length; index++) {
    collectInventoryEntry(candidates[index]!);
  }
  const inventory = input.scope ?? "all";
  if (!domainMatched || !resourceMatched) {
    const field = domainMatched ? "resource" : "domain";
    const preview = domainMatched ? resources : domains;
    return {
      matches: [],
      resultCount: 0,
      loadedCount: 0,
      miss: true,
      nextCursor: null,
      nextPageInput: null,
      invalidFilter: { field, allowedValues: preview.values, truncated: preview.truncated },
      restartInput: { inventory, limit },
    };
  }
  sortSearchItems(entries, (left, right) => compareAscii(left.name, right.name));
  if (offset > entries.length) throw new Error("Tool inventory changed; restart without a cursor");
  const matches = slicePrivateArray(entries, offset, offset + limit);
  const nextCursor = offset + matches.length < entries.length
    ? String(offset + matches.length)
    : null;
  return {
    matches,
    resultCount: matches.length,
    loadedCount: 0,
    miss: matches.length === 0,
    nextCursor,
    nextPageInput: nextCursor === null ? null : {
      inventory,
      cursor: nextCursor,
      limit,
      ...(input.domain === undefined ? {} : { domain: input.domain }),
      ...(input.resource === undefined ? {} : { resource: input.resource }),
    },
  };
}

interface ScoredTool {
  evidence: number;
  score: number;
  match: ToolSearchMatch;
}

interface RankedTools {
  ranked: ToolSearchMatch[];
  strongestCount?: number;
}

// Reconcile evictions before testing peer status. An earlier call in this
// step can turn a visible match back into a deferred one.
function hasDeferredPeer(ranked: ToolSearchMatch[], search: RankedTools): boolean {
  if (!hasOwn(search, "strongestCount")) return false;
  for (let i = 1; i < search.strongestCount!; i++) {
    if (ranked[i]!.status === "loaded") return true;
  }
  return false;
}

// Field evidence decides whether a visible tool fully answers the request.
// Prefixes and BM25 order peers without excluding deferred peers from loading.
function rankScoredTools(tools: ScoredTool[]): RankedTools {
  sortSearchItems(
    tools,
    (left, right) =>
      right.evidence - left.evidence || right.score - left.score ||
      compareToolSearchMatches(left.match, right.match),
  );
  let strongestCount = 0;
  while (strongestCount < tools.length && tools[strongestCount]!.evidence === tools[0]!.evidence) {
    strongestCount++;
  }
  return { ranked: mapPrivateArray(tools, ({ match }) => match), strongestCount };
}

/** Rank candidates against the query taken as one phrase, strongest field first. */
function rankWholeQueryMatches(
  query: string,
  candidates: readonly SearchableTool[],
  allowParameterOnly = true,
): RankedTools {
  const scored: ScoredTool[] = [];
  let capabilityMatch = false;
  for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
    if (!hasOwn(candidates, candidateIndex)) continue;
    const candidate = candidates[candidateIndex]!;
    const field = getMatchedField(query, candidate);
    if (field === null) continue;
    if (field !== "parameterDescription") capabilityMatch = true;
    let evidence = TOOL_SEARCH_FIELD_WEIGHTS[field];
    let score = 0;
    if (field === "name") {
      const identity = parseIntegrationToolIdentity(privateTextToLowerCase(candidate.name));
      const action = identity ? normalizeSearchText(identity.toolId) : candidate.normalizedName;
      // A complete namespaced action falls between an exact name and a partial name.
      if (action === query) evidence = (evidence + TOOL_SEARCH_FIELD_WEIGHTS.exactName) / 2;
      else if (privateTextStartsWith(action, query)) score = 1;
    }
    pushPrivateArray(scored, { evidence, score, match: toSearchMatch(candidate) });
  }
  // A phrase in a field example must still compete with names matching its terms.
  if (!capabilityMatch && !allowParameterOnly) return { ranked: [] };
  return rankScoredTools(scored);
}

// Normalized search text has a single space between words.
function wordCount(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = privateTextIndexOf(text, " "); i >= 0; i = privateTextIndexOf(text, " ", i + 1)) {
    count++;
  }
  return count;
}

/** BM25 term saturation and length normalization within the matching field. */
function bm25Weight(
  text: string,
  entry: { term: string; stem: string | null },
  length: number,
  average: number,
): number {
  const term = entry.stem ?? entry.term;
  const k1 = 1.2;
  const b = 0.75;
  let frequency = 0;
  let offset = privateTextIndexOf(text, term);
  while (offset >= 0) {
    if (entry.stem === null || startsWord(text, offset)) frequency++;
    offset = privateTextIndexOf(text, term, offset + term.length);
  }
  return frequency * (k1 + 1) / (frequency + k1 * (1 - b + b * length / average));
}

/**
 * Score candidates across independent query terms.
 *
 * Two properties matter, and the previous pure-OR fallback had neither. First,
 * a term is weighted by how few candidates it matches, so a rare term such as an
 * integration namespace outweighs a common one such as `list`. Second, a
 * candidate must match at least one *selective* term to be returned at all;
 * otherwise a query containing one common word returns whichever tools happen to
 * sort first, and reports it as a hit.
 *
 * Selectivity is measured against the catalog, not against the other terms: a
 * term matching more than `TOOL_SEARCH_SELECTIVE_TERM_SHARE` of the candidates
 * discriminates nothing. Averaging the terms instead let a term that matches
 * *nothing* decide the floor, so "who has access" reported a miss over a catalog
 * whose `list_project_members` description says who can use a project.
 */
function scoreToolExposureTerms(
  terms: readonly string[],
  candidates: readonly SearchableTool[],
): RankedTools {
  const total = candidates.length;
  if (total === 0 || terms.length === 0) return { ranked: [] };

  const countMatches = (term: string, stem: string | null): number => {
    let count = 0;
    for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
      if (!hasOwn(candidates, candidateIndex)) continue;
      if (getTermMatchedField(term, stem, candidates[candidateIndex]!) !== null) count += 1;
    }
    return count;
  };
  const weightedTerms = mapPrivateArray(terms, (term) => {
    // The stem is a fallback for a form the catalog does not carry. A term that
    // matches literally keeps its literal selectivity: `projects` names one tool,
    // its stem `project` names every tool that works in one.
    let stem: string | null = null;
    let documentFrequency = countMatches(term, null);
    if (documentFrequency === 0) {
      stem = stemSearchTerm(term);
      if (stem !== null) documentFrequency = countMatches(term, stem);
    }
    return {
      term,
      stem,
      isContentWord: !setHas(TOOL_SEARCH_STOPWORDS, term),
      documentFrequency,
      inverseDocumentFrequency: documentFrequency === 0
        ? 0
        : Math.log((total + 1) / (documentFrequency + 0.5)),
    };
  });
  // Function words are weak evidence, never the evidence that admits a tool:
  // "invite someone to the account" returned `studio_navigate` ("Navigate the
  // studio to a page") on `to` and `the` alone. With nothing better matched they
  // are all the query has, so the question word in "who has access" still counts.
  const contentEvidence = somePrivateArray(
    weightedTerms,
    (entry) => entry.isContentWord && entry.documentFrequency > 0,
  );
  let evidenceTermCount = 0;
  let contentTermCount = 0;
  for (let index = 0; index < weightedTerms.length; index++) {
    const entry = weightedTerms[index]!;
    if (entry.isContentWord) contentTermCount += 1;
    if (entry.documentFrequency > 0 && (!contentEvidence || entry.isContentWord)) {
      evidenceTermCount += 1;
    }
  }
  if (evidenceTermCount === 0) return { ranked: [] };
  // A sibling pair stays selective down to the catalog size where the pair is
  // still a minority of it: `file` names both file tools of a fourteen-tool chat
  // catalog and excludes the other twelve. Below that the share governs again, so
  // a term every candidate matches, or that two of three match, admits nobody: a
  // one-tool catalog is carried by full coverage, not by selectivity.
  const selectiveDocumentFrequency = Math.min(
    Math.max(TOOL_SEARCH_SELECTIVE_TERM_MINIMUM, total / TOOL_SEARCH_SELECTIVE_TERM_SHARE),
    Math.floor(total / TOOL_SEARCH_SELECTIVE_TERM_SHARE_CEILING),
  );
  // The multiword-capability floor counts what the caller asked for, not what the
  // catalog happens to carry, so an unmatched content term still raises the bar.
  const requiredTerms = contentTermCount > 0 ? contentTermCount : terms.length;
  const minimumMatchedTerms = requiredTerms >= 3 ? Math.ceil(requiredTerms / 2) : 1;

  let nameWords = 0;
  let descriptionWords = 0;
  const lengths = mapPrivateArray(candidates, (tool) => {
    const name = wordCount(tool.normalizedName);
    const description = wordCount(tool.normalizedDescription);
    nameWords += name;
    descriptionWords += description;
    return { name, description };
  });

  function fieldWeight(
    candidate: SearchableTool,
    entry: { term: string; stem: string | null },
    field: ToolSearchMatchField,
    length: { name: number; description: number },
  ): number {
    if (field === "description") {
      return bm25Weight(
        candidate.normalizedDescription,
        entry,
        length.description,
        descriptionWords / total,
      );
    }
    if (field === "name") {
      return bm25Weight(candidate.normalizedName, entry, length.name, nameWords / total);
    }
    // An exact name or a parameter match counts once regardless of schema size.
    return 1;
  }

  const scored: ScoredTool[] = [];
  function scoreCandidate(
    candidate: SearchableTool,
    length: { name: number; description: number },
  ): void {
    let evidence = 0;
    let score = 0;
    let matchedEvidenceCount = 0;
    let matchedContentCount = 0;
    let matchedSelectiveTerm = false;
    let matchedCapabilityField = false;
    for (let index = 0; index < weightedTerms.length; index++) {
      const entry = weightedTerms[index]!;
      const field = getTermMatchedField(entry.term, entry.stem, candidate);
      if (field === null) continue;
      const weight = entry.inverseDocumentFrequency * TOOL_SEARCH_FIELD_WEIGHTS[field];
      evidence += weight;
      score += weight * fieldWeight(candidate, entry, field, length);
      if (contentEvidence && !entry.isContentWord) continue;
      matchedContentCount += Number(entry.isContentWord);
      matchedEvidenceCount += 1;
      matchedCapabilityField ||= field !== "parameterDescription";
      matchedSelectiveTerm ||= entry.documentFrequency <= selectiveDocumentFrequency;
    }
    // Selectivity suppresses filler, which only means anything when there is
    // something better to prefer. A candidate matching *every* term is not filler
    // however common those terms are: in a one-tool catalog every term matches
    // everything, so the floor alone would report a certain match as a miss.
    // A rare generic parameter field does not establish a multiword capability.
    // Name and description evidence can still route to catalog navigation,
    // such as an integration reader mentioning the requested provider.
    // Full coverage counts the terms the caller asked for: a term no candidate
    // matches is a capability this catalog does not carry, so matching the rest
    // is partial evidence and still has to clear the floor. Function words never
    // count towards it, or "the weather" would read a tool matching `the` as the
    // whole question answered.
    if (matchedEvidenceCount === 0) return;
    if (!matchedCapabilityField && matchedEvidenceCount < minimumMatchedTerms) return;
    const coveredTerms = contentTermCount > 0 ? matchedContentCount : matchedEvidenceCount;
    if (!matchedSelectiveTerm && coveredTerms < requiredTerms) return;
    pushPrivateArray(scored, { evidence, score, match: toSearchMatch(candidate) });
  }
  for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
    if (!hasOwn(candidates, candidateIndex)) continue;
    scoreCandidate(candidates[candidateIndex]!, lengths[candidateIndex]!);
  }

  return rankScoredTools(scored);
}

function rankCanonicalToolMatches(
  canonical: NonNullable<ReturnType<typeof parseCanonicalIntegrationQuery>>,
  candidates: readonly SearchableTool[],
): ToolSearchMatch[] {
  const canonicalName = canonical.canonicalName;
  const exact = canonicalName === null ? [] : sortSearchItems(
    mapPrivateArray(
      filterPrivateArray(
        candidates,
        (candidate) => privateTextToLowerCase(candidate.name) === canonicalName,
      ),
      toSearchMatch,
    ),
    compareToolSearchMatches,
  );
  if (exact.length > 0) return exact;

  // A missing exact action can discover catalog guidance, never another action.
  // Loading a sibling would report success for a capability the caller lacks.
  // Text evidence compares normalized namespaces, including names with underscores.
  const namespaceTerm = normalizeSearchText(canonical.namespace);
  const namespacePattern = createNamespaceTokenPattern(namespaceTerm);
  const namespaceCandidates = filterPrivateArray(candidates, (candidate) => {
    const identity = parseIntegrationToolIdentity(privateTextToLowerCase(candidate.name));
    const isPlatformCatalogReader = identity?.integration === PLATFORM_TOOL_NAMESPACE &&
      (identity.toolId === "get_integration" || identity.toolId === "list_integrations");
    const isLocalCatalogReader = candidate.name === "get_integration" ||
      candidate.name === "list_integrations";
    if (!isPlatformCatalogReader && !isLocalCatalogReader) return false;
    // A non-canonical tool carrying the namespace in its *name* is a
    // normalization coincidence, not the integration, whatever its description
    // happens to mention: `jira_list_projects` is a local tool, not Jira.
    if (testPrivateRegExp(namespacePattern, candidate.normalizedName)) return false;
    return testPrivateRegExp(namespacePattern, candidate.normalizedDescription) ||
      somePrivateArray(
        candidate.parameterDescriptions,
        (description) => testPrivateRegExp(namespacePattern, description),
      );
  });
  const { ranked: namespaceMatches } = rankWholeQueryMatches(namespaceTerm, namespaceCandidates);
  if (
    namespaceMatches.length > 0 ||
    somePrivateArray(
      candidates,
      (candidate) =>
        parseIntegrationToolIdentity(privateTextToLowerCase(candidate.name))?.integration ===
          canonical.namespace,
    ) || canonicalName === null ||
    canonical.namespace !== PLATFORM_TOOL_NAMESPACE
  ) {
    return namespaceMatches;
  }

  // With no integration evidence at all, models often prefix a platform tool with
  // the platform namespace (`veryfront__list_files`). Only that reserved namespace
  // aliases local tools: `github__list_files` must never load a project's own
  // `list_files`. Match the exact local id only; a normalized phrase match would
  // reintroduce `veryfront_list_files`.
  const localId = privateTextSlice(canonicalName, canonical.namespace.length + 2);
  return sortSearchItems(
    mapPrivateArray(
      filterPrivateArray(
        candidates,
        (candidate) => privateTextToLowerCase(candidate.name) === localId,
      ),
      toSearchMatch,
    ),
    compareToolSearchMatches,
  );
}

interface ToolGroupQuery {
  kind: "namespace" | "resource" | "subgroup";
  matches: (candidate: SearchableTool) => boolean;
}

/** Only explicit group syntax selects a group, never a partial tool id. */
function toolGroupQuery(query: string): ToolGroupQuery | undefined {
  if (!isUtf8LengthWithin(query, TOOL_SEARCH_QUERY_MAX_BYTES)) return;
  const expanded = expandPlatformQuery(privateTextTrim(query));
  const trimmed = privateTextToLowerCase(expanded);
  if (isPlatformResourceGroup(trimmed)) {
    return { kind: "resource", matches: (candidate) => toolGroupPrefix(candidate) === trimmed };
  }
  const range = parsePlatformRange(expanded);
  if (range) return { kind: "subgroup", matches: range };
  const app = parseAppGroup(privateTextTrim(query));
  if (app) return { kind: "subgroup", matches: (candidate) => app(candidate.name) };
  const canonical = parseCanonicalIntegrationQuery(query);
  if (!canonical || trimmed !== `${canonical.namespace}__`) return;
  return {
    kind: "namespace",
    matches: (candidate) =>
      parseIntegrationToolIdentity(privateTextToLowerCase(candidate.name))?.integration ===
        canonical.namespace,
  };
}

function unshadowedCandidates(candidates: SearchableTool[]): SearchableTool[] {
  const availableNames = createPrivateSet(mapPrivateArray(
    filterPrivateArray(candidates, (candidate) => candidate.status === "available"),
    (candidate) => candidate.name,
  ));
  return filterPrivateArray(
    candidates,
    (candidate) => candidate.status === "available" || !setHas(availableNames, candidate.name),
  );
}

// Models sometimes copy the resource path without its leading @. Only treat
// it as a group when the same visible catalog contains a matching member.
function implicitPlatformGroup(
  raw: string,
  eligible: SearchableTool[],
): ToolGroupQuery | undefined {
  if (!privateTextIncludes(raw, "/")) return;
  const path = privateTextTrim(raw);
  const group = toolGroupQuery(`@${path}`);
  if (!group || !somePrivateArray(eligible, group.matches)) return;
  const literal = privateTextToLowerCase(path);
  if (somePrivateArray(eligible, (tool) => privateTextToLowerCase(tool.name) === literal)) return;
  return group;
}

function rankToolExposureMatches(input: {
  query: string;
  available: readonly ToolDefinition[];
  authorized: readonly ToolDefinition[];
}): RankedTools & { group: ToolGroupQuery | undefined; hint: { suggestedGroup?: string } } {
  if (!isUtf8LengthWithin(input.query, TOOL_SEARCH_QUERY_MAX_BYTES)) {
    return { group: undefined, ranked: [], hint: {} };
  }
  // Strip question marks only from search text. Group, canonical and literal
  // tool names below must still be classified from the original input.
  const query = privateTextTrim(
    replacePrivateRegExp(/[?？]+$/u, normalizeSearchText(input.query), ""),
  );
  if (!query) return { group: undefined, ranked: [], hint: {} };
  // Prefer the visible copy. A duplicate deferred entry would win
  // the status tie-break and load weaker matches alongside the visible tool.
  const eligible = unshadowedCandidates(collectSearchCandidates(input));
  const group = toolGroupQuery(input.query) ?? implicitPlatformGroup(input.query, eligible);
  if (!group) return { group, ...rankCandidates(input.query, query, eligible), hint: {} };

  const members = sortSearchItems(
    mapPrivateArray(filterPrivateArray(eligible, group.matches), toSearchMatch),
    // Subgroups describe deferred tools. Keep those ahead of already visible siblings.
    group.kind === "subgroup"
      ? compareToolSearchMatches
      : (left, right) => compareAscii(left.name, right.name),
  );
  // Preserve catalog reader guidance for an unknown namespace.
  const ranked = members.length === 0 && group.kind === "namespace"
    ? rankCandidates(input.query, query, eligible).ranked
    : members;
  if (ranked.length) return { group, ranked, hint: {} };
  const suggestedGroup = suggestToolGroup(
    privateTextToLowerCase(expandPlatformQuery(privateTextTrim(input.query))),
    group.kind,
    eligible,
  );
  return { group, ranked, hint: suggestedGroup ? { suggestedGroup } : {} };
}

function rankCandidates(
  rawQuery: string,
  query: string,
  candidates: SearchableTool[],
): RankedTools {
  // Canonical integration ids are classified before any normalized matching.
  // Normalization maps `jira__list_projects` and the *local* id `jira_list_projects`
  // onto the same text, so a phrase pass here would hand back a same-named local
  // tool instead of the namespace the caller actually asked for. Only the real
  // canonical name satisfies a canonical query; catalog readers can provide guidance.
  const canonical = parseCanonicalIntegrationQuery(rawQuery);
  if (canonical !== null) {
    const canonicalMatches = rankCanonicalToolMatches(canonical, candidates);
    // A query for either name of a renamed platform tool finds the platform
    // tool the catalog lists under the other name.
    return {
      ranked: canonicalMatches.length > 0
        ? canonicalMatches
        : findRenamedPlatformToolMatches(privateTextTrim(rawQuery), candidates),
    };
  }

  // A literal local id identifies one capability, not every tool whose schema
  // mentions it. Keep phrase searches broad while exact calls load only that schema.
  const literalName = privateTextToLowerCase(privateTextTrim(rawQuery));
  const exactLocalMatches = sortSearchItems(
    mapPrivateArray(
      filterPrivateArray(
        candidates,
        (candidate) => privateTextToLowerCase(candidate.name) === literalName,
      ),
      toSearchMatch,
    ),
    compareToolSearchMatches,
  );
  if (exactLocalMatches.length > 0) return { ranked: exactLocalMatches };
  const renamedMatches = findRenamedPlatformToolMatches(literalName, candidates);
  if (renamedMatches.length > 0) return { ranked: renamedMatches };

  const singleTerm = !privateTextIncludes(query, " ");
  const wholeQueryMatches = rankWholeQueryMatches(query, candidates, singleTerm);
  if (wholeQueryMatches.ranked.length > 0) return wholeQueryMatches;

  const uniqueTerms = createPrivateSet<string>();
  let start = 0;
  for (let index = 0; index <= query.length; index++) {
    if (index !== query.length && query[index] !== " ") continue;
    if (index > start) uniqueTerms.add(privateTextSlice(query, start, index));
    start = index + 1;
  }
  // A single word the phrase pass missed literally can still match by its stem.
  return scoreToolExposureTerms([...uniqueTerms], candidates);
}

/** Keep a preview cut from splitting a UTF-16 surrogate pair. */
function previewEnd(text: string, limit: number): number {
  const last = privateTextCharCodeAt(text, limit - 1);
  return last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
}

/**
 * Read the contract of one executable tool as the model names it. A lookup
 * under either reserved name of a renamed platform tool reads the platform
 * tool the catalog lists under the other name. A bare name is tried literally
 * first, then under the platform namespace.
 */
export function readListedToolExposureContract(input: {
  name: string;
  authorized: readonly ToolDefinition[];
}): ToolExposureContract | undefined {
  const contract = readToolExposureContract(input);
  if (contract !== undefined) return contract;
  // A bare name no tool carries literally reads the platform tool of that name,
  // as a `names` lookup resolves it.
  if (privateTextIndexOf(input.name, "__") < 0) {
    return readListedToolExposureContract({
      name: `${PLATFORM_TOOL_NAMESPACE}__${input.name}`,
      authorized: input.authorized,
    });
  }
  const renamed = privateTextIndexOf(input.name, `${PLATFORM_TOOL_NAMESPACE}__`) === 0
    ? renamedPlatformToolNameCounterpart(input.name)
    : undefined;
  return renamed === undefined
    ? undefined
    : readToolExposureContract({ name: renamed, authorized: input.authorized });
}

/** Create fresh run-local tool exposure state. */
export function createToolExposureState(
  loadedToolNames: Iterable<string> = [],
): ToolExposureState {
  return { loadedToolNames: createPrivateSet(loadedToolNames) };
}

/**
 * What the loading calls of one model step have told the model. A model can
 * emit several tool search calls in one turn, in any mix of modes, and every
 * one runs against the same step plan.
 */
type ToolExposureStepReservation = {
  step: ToolExposurePlan;
  /** Loaded names a call in this step reported: later calls never evict them. */
  names: Set<string>;
  /** Loaded names when the step's first call ran, which the step plan shows as visible. */
  startLoaded: Set<string>;
};

/** Kept beside the state, not in it, so checkpoints never carry it. */
const stepReservations = createPrivateWeakStore<
  ToolExposureState,
  ToolExposureStepReservation
>();

function openStepReservation(
  state: ToolExposureState,
  step: ToolExposurePlan | undefined,
): ToolExposureStepReservation | undefined {
  if (step === undefined) return undefined;
  const entry = stepReservations.get(state);
  if (entry !== undefined && entry.step === step) return entry;
  const created = {
    step,
    names: createPrivateSet<string>(),
    startLoaded: createPrivateSet(state.loadedToolNames),
  };
  stepReservations.set(state, created);
  return created;
}

/**
 * Refresh every reserved name still loaded, so loading other tools evicts
 * older unreserved names first. Returns the names that hold a slot.
 */
function refreshReservedToolNames(
  state: ToolExposureState,
  reservation: ToolExposureStepReservation | undefined,
): Set<string> {
  const kept = createPrivateSet<string>();
  if (reservation === undefined) return kept;
  for (const name of reservation.names) {
    if (!state.loadedToolNames.has(name)) continue;
    ReflectApply(SetAdd, kept, [name]);
    state.loadedToolNames.delete(name);
    state.loadedToolNames.add(name);
  }
  return kept;
}

/** Reserve the reported matches that hold a loaded slot. */
function reserveReportedToolNames(
  state: ToolExposureState,
  reservation: ToolExposureStepReservation | undefined,
  matches: readonly ToolSearchMatch[],
): void {
  if (reservation === undefined) return;
  for (let index = 0; index < matches.length; index++) {
    const name = matches[index]!.name;
    if (state.loadedToolNames.has(name)) ReflectApply(SetAdd, reservation.names, [name]);
  }
}

/**
 * The step plan lists a tool as available when it was loaded at step start. An
 * earlier call in the same step can have evicted it since, so the next model
 * call no longer carries it: rank it as a tool that has to load again.
 */
function reconcileEvictedMatches(
  matches: readonly ToolSearchMatch[],
  state: ToolExposureState,
  reservation: ToolExposureStepReservation | undefined,
): ToolSearchMatch[] {
  return mapPrivateArray(
    matches,
    (match) =>
      reservation !== undefined && match.status === "available" &&
        setHas(reservation.startLoaded, match.name) && !state.loadedToolNames.has(match.name)
        ? { ...match, status: "loaded" as const }
        : match,
  );
}

function retainNewestLoadedToolNames(state: ToolExposureState, limit: number | undefined): void {
  if (limit === undefined) return;
  while (state.loadedToolNames.size > limit) {
    const oldest = state.loadedToolNames.values().next().value;
    if (oldest === undefined) return;
    state.loadedToolNames.delete(oldest);
  }
}

function pruneLoadedToolNames(
  state: ToolExposureState,
  loadableToolNames: ReadonlySet<string>,
): void {
  for (const name of state.loadedToolNames) {
    if (!loadableToolNames.has(name)) state.loadedToolNames.delete(name);
  }
}

/** Exact advertised contracts for one authorized executable tool. */
export type ToolExposureContract = {
  name: string;
  description: string;
  inputSchema: BoundedJsonValue;
  /** Null means that the source did not declare an output contract. */
  outputSchema: BoundedJsonValue | null;
};

/**
 * Read one authorized tool's bounded declared contracts by exact name without
 * executing the tool or reading accessors. Returns undefined when no
 * authorized, schema-visible tool has that name.
 */
export function readToolExposureContract(input: {
  name: string;
  authorized: readonly ToolDefinition[];
}): ToolExposureContract | undefined {
  if (!input.name || !isUtf8LengthWithin(input.name, TOOL_SEARCH_NAME_MAX_BYTES)) {
    throw new Error("Tool schema lookup requires one exact executable tool name");
  }
  for (let index = 0; index < input.authorized.length; index++) {
    if (!hasOwn(input.authorized, index)) continue;
    const tool = input.authorized[index]!;
    if (!isProviderSchemaVisibleToolDefinition(tool)) continue;
    const metadata = snapshotSearchableTool(tool, "available", { nodes: 0, bytes: 0 }, false);
    if (!metadata || metadata.name !== input.name) continue;
    if (isProviderNativeToolExposureDefinition(tool)) {
      throw new Error(
        "Provider-native tools have no inspectable schema; use query with the exact name to load one",
      );
    }
    const parameters = ObjectGetOwnPropertyDescriptor(tool, "parameters");
    if (!isOwnDataPropertyDescriptor(parameters)) {
      throw new Error("Executable tool contract is not available as data");
    }
    const snapshot = snapshotBoundedJsonValue(
      parameters.value,
      TOOL_CONTRACT_MAX_BYTES,
      TOOL_CONTRACT_MAX_BYTES,
    );
    if (!snapshot.success) {
      throw new Error("Executable tool contract exceeds safe inspection limits");
    }
    const declaredOutput = ObjectGetOwnPropertyDescriptor(tool, "outputSchema");
    if (declaredOutput && !isOwnDataPropertyDescriptor(declaredOutput)) {
      throw new Error("Executable tool output contract is not available as data");
    }
    const output = declaredOutput?.value === undefined ? undefined : snapshotBoundedJsonValue(
      declaredOutput.value,
      TOOL_CONTRACT_MAX_BYTES,
      TOOL_CONTRACT_MAX_BYTES,
    );
    if (output && !output.success) {
      throw new Error("Executable tool output contract exceeds safe inspection limits");
    }
    return {
      name: metadata.name,
      description: metadata.description,
      inputSchema: snapshot.value,
      outputSchema: output?.success ? output.value : null,
    };
  }
  return undefined;
}

/**
 * Create the framework `veryfront__tool_search` definition without exposing catalog
 * schemas. The root schema has no `oneOf`, `anyOf`, or `allOf` because some
 * providers reject root combinators; the runtime enforces exactly one mode.
 * Every field is a top-level scalar or a flat list of strings: nested argument
 * objects led models to stream invalid JSON under fine-grained tool streaming.
 */
export function createToolSearchDefinition(options: { proxy?: boolean } = {}): ToolDefinition {
  return {
    name: TOOL_SEARCH_TOOL_NAME,
    description: options.proxy
      ? "Discover tools through query or names, then call them with veryfront__tool_call using their signatures. Use search or inventory to preview metadata. Copy listed group prefixes."
      : 'Search before declaring a requested tool unavailable. Use exactly one of query, names, schema, search or inventory. For listings, query the "list only" name when shown. For a group, copy its listed group prefix.',
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...(options.proxy ? {} : {
          schema: {
            type: "string",
            minLength: 1,
            description: "Load one exact name and return its input and any output schema.",
          },
        }),
        search: {
          type: "string",
          minLength: 1,
          description:
            `Preview up to ${TOOL_PREVIEW_RESULT_LIMIT} phrase or group matches with available signatures. Max ${TOOL_SEARCH_QUERY_MAX_BYTES} UTF-8 bytes. Loads no tools.`,
        },
        inventory: {
          type: "string",
          enum: ["all", "platform"],
          description:
            "Browse authorized metadata without loading. Use platform for Veryfront only.",
        },
        domain: {
          type: "string",
          minLength: 1,
          maxLength: TOOL_INVENTORY_FILTER_MAX_LENGTH,
          description: "Inventory only. Exact discovery.domain before paging.",
        },
        resource: {
          type: "string",
          minLength: 1,
          maxLength: TOOL_INVENTORY_FILTER_MAX_LENGTH,
          description: "Inventory only. Exact discovery.resource before paging.",
        },
        cursor: {
          type: "string",
          description: "Inventory only. Copy nextCursor for the next page.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Inventory only. Page size, default 10.",
        },
        names: {
          type: "array",
          items: { type: "string", minLength: 1 },
          minItems: 1,
          maxItems: TOOL_SEARCH_RESULT_LIMIT,
          description: options.proxy
            ? "Discover exact tool names and their signatures for veryfront__tool_call. Bare platform names resolve to veryfront__ tools. See notFound for misses."
            : "Load two or more exact tool names. Bare platform names resolve to veryfront__ tools. See notFound for misses.",
        },
        query: {
          type: "string",
          description: options.proxy
            ? `Discover callable signatures by exact name, phrase or group (up to ${TOOL_GROUP_RESULT_LIMIT} members). Max ${TOOL_SEARCH_QUERY_MAX_BYTES} UTF-8 bytes.`
            : `Load for the next step by exact name, phrase or group (up to ${TOOL_GROUP_RESULT_LIMIT} members). Max ${TOOL_SEARCH_QUERY_MAX_BYTES} UTF-8 bytes.`,
        },
      },
    },
  };
}

/** Controls whose framework semantics require their provider-visible identity. */
export function isProxyDirectToolDefinition(definition: ToolDefinition): boolean {
  return hasDirectToolIdentity(definition) ||
    definition.name === "invoke_agent" || definition.name === "veryfront__invoke_agent" ||
    isProviderNativeToolExposureDefinition(definition) ||
    hasTrustedPlatformPolicyToolDefinition(definition) &&
      (definition.name === "form_input" || definition.name === "veryfront__form_input" ||
        definition.name === "load_skill" || definition.name === "veryfront__load_skill");
}

/** Stable execution envelope for tools discovered in proxy mode. */
export function createToolCallDefinition(): ToolDefinition {
  return {
    name: TOOL_CALL_TOOL_NAME,
    description:
      "Call a previously discovered tool by its exact name and signature. Tools remain subject to their own validation and approval rules.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 256 },
        input: { type: "object", additionalProperties: true },
      },
      required: ["name", "input"],
    },
  };
}

/**
 * Bound an eager step's schemas by the provider limit left after any slots the
 * runtime reserves, so a schema it appends later never displaces one the step
 * advertised. Bootstrap tools are kept first; the original order is kept.
 */
function capEagerVisibleTools(
  visible: ToolDefinition[],
  maxVisibleTools: number | undefined,
  bootstrapToolNames: ReadonlySet<string> | undefined,
): ToolDefinition[] {
  if (maxVisibleTools === undefined || visible.length <= maxVisibleTools) return visible;
  const keptNames = createPrivateSet<string>();
  let kept = 0;
  for (let pass = 0; pass < 2; pass++) {
    for (let index = 0; index < visible.length && kept < maxVisibleTools; index++) {
      const tool = visible[index]!;
      const isBootstrap = bootstrapToolNames !== undefined && setHas(bootstrapToolNames, tool.name);
      if ((pass === 0) !== isBootstrap || setHas(keptNames, tool.name)) continue;
      ReflectApply(SetAdd, keptNames, [tool.name]);
      kept += 1;
    }
  }
  return filterPrivateArray(visible, (tool) => setHas(keptNames, tool.name));
}

function collectLoadableTools(
  authorized: readonly ToolDefinition[],
  bootstrap: ReadonlySet<string>,
): {
  bootstrapCount: number;
  loadable: ToolDefinition[];
  loadableNames: Set<string>;
} {
  let bootstrapCount = 0;
  const loadable: ToolDefinition[] = [];
  const loadableNames = createPrivateSet<string>();
  for (let index = 0; index < authorized.length; index++) {
    const tool = authorized[index]!;
    if (!isProviderSchemaVisibleToolDefinition(tool)) continue;
    if (setHas(bootstrap, tool.name)) bootstrapCount += 1;
    else {
      loadable[loadable.length] = tool;
      ReflectApply(SetAdd, loadableNames, [tool.name]);
    }
  }
  return { bootstrapCount, loadable, loadableNames };
}

function collectVisibleTools(
  authorized: readonly ToolDefinition[],
  bootstrap: ReadonlySet<string>,
  loadedToolNames: ReadonlySet<string>,
): { visible: ToolDefinition[]; visibleNames: Set<string> } {
  const visible: ToolDefinition[] = [];
  const visibleNames = createPrivateSet<string>();
  for (let index = 0; index < authorized.length; index++) {
    const tool = authorized[index]!;
    if (!isProviderSchemaVisibleToolDefinition(tool)) continue;
    if (setHas(bootstrap, tool.name) || setHas(loadedToolNames, tool.name)) {
      visible[visible.length] = tool;
      ReflectApply(SetAdd, visibleNames, [tool.name]);
    }
  }
  return { visible, visibleNames };
}

function assertNoReservedToolName(authorized: readonly ToolDefinition[]): void {
  for (let index = 0; index < authorized.length; index++) {
    if (authorized[index]?.name === TOOL_SEARCH_TOOL_NAME) {
      throw new Error(`"${TOOL_SEARCH_TOOL_NAME}" is reserved by the Veryfront runtime`);
    }
  }
}

/** Plan the schemas visible to the model for the current step. */
export function createToolExposurePlan(input: {
  authorized: readonly ToolDefinition[];
  mode: RuntimeToolLoadingMode;
  state: ToolExposureState;
  bootstrapToolNames?: ReadonlySet<string>;
  maxVisibleTools?: number;
}): ToolExposurePlan {
  const authorized: ToolDefinition[] = [];
  for (let index = 0; index < input.authorized.length; index++) {
    const tool = input.authorized[index];
    if (tool !== undefined) authorized[authorized.length] = tool;
  }
  if (input.mode === "eager") {
    return {
      authorized,
      visible: capEagerVisibleTools(
        filterPrivateArray(authorized, isProviderSchemaVisibleToolDefinition),
        input.maxVisibleTools,
        input.bootstrapToolNames,
      ),
      deferred: [],
      loadedToolNames: input.state.loadedToolNames,
    };
  }
  assertNoReservedToolName(authorized);
  if (input.mode === "proxy") {
    for (let index = 0; index < authorized.length; index++) {
      if (authorized[index]?.name === TOOL_CALL_TOOL_NAME) {
        throw new Error(`"${TOOL_CALL_TOOL_NAME}" is reserved by the Veryfront runtime`);
      }
    }
  }

  const hasCanonicalSkillLoader = somePrivateArray(
    authorized,
    (tool) => tool.name === "veryfront__load_skill" && isProviderSchemaVisibleToolDefinition(tool),
  );
  // Match hosted inventory instructions and preserve the framework loader when
  // a project owns the local name. Defer the local alias when both are authorized.
  const bootstrap = input.bootstrapToolNames ??
    (hasCanonicalSkillLoader ? DEFAULT_BOOTSTRAP_TOOL_NAMES : LEGACY_BOOTSTRAP_TOOL_NAMES);
  const { bootstrapCount, loadable, loadableNames } = collectLoadableTools(authorized, bootstrap);
  const loadedCapacity = input.maxVisibleTools === undefined
    ? undefined
    : Math.max(0, input.maxVisibleTools - bootstrapCount);
  let maxLoadedTools: number | undefined;
  if (loadedCapacity !== undefined && input.mode !== "proxy") {
    const searchToolSlots = loadable.length > loadedCapacity ? 1 : 0;
    maxLoadedTools = Math.max(0, loadedCapacity - searchToolSlots);
  }
  pruneLoadedToolNames(input.state, loadableNames);
  retainNewestLoadedToolNames(input.state, maxLoadedTools);
  const selected = collectVisibleTools(
    authorized,
    bootstrap,
    input.state.loadedToolNames,
  );
  if (input.mode === "proxy" && input.maxVisibleTools !== undefined && input.maxVisibleTools < 2) {
    throw new Error("Proxy loading requires at least two provider tool slots");
  }
  if (
    input.mode === "proxy" && input.maxVisibleTools !== undefined &&
    bootstrapCount > input.maxVisibleTools - 2
  ) {
    throw new Error("bootstrapTools exceeds the model's visible tool schema limit in proxy mode");
  }
  const directSchemaCapacity = input.maxVisibleTools === undefined
    ? undefined
    : input.maxVisibleTools - 2;
  const visible = input.mode === "proxy"
    ? capEagerVisibleTools(
      filterPrivateArray(selected.visible, (definition) =>
        setHas(bootstrap, definition.name) || isProxyDirectToolDefinition(definition)),
      directSchemaCapacity,
      bootstrap,
    )
    : selected.visible;
  const visibleNames = createPrivateSet(mapPrivateArray(visible, (definition) => definition.name));
  if (input.mode === "proxy") {
    for (let index = 0; index < authorized.length; index++) {
      const definition = authorized[index]!;
      if (
        isProxyDirectToolDefinition(definition) && !setHas(visibleNames, definition.name)
      ) {
        input.state.loadedToolNames.delete(definition.name);
      }
    }
  }
  const deferred: ToolDefinition[] = [];
  for (let index = 0; index < loadable.length; index++) {
    const tool = loadable[index]!;
    if (!setHas(visibleNames, tool.name)) deferred[deferred.length] = tool;
  }
  ReflectApply(ArraySort, deferred, [
    (left: ToolDefinition, right: ToolDefinition) => compareAscii(left.name, right.name),
  ]);
  if (input.mode === "proxy") {
    visible[visible.length] = createToolCallDefinition();
  }
  if (deferred.length > 0 || input.mode === "proxy") {
    visible[visible.length] = createToolSearchDefinition({ proxy: input.mode === "proxy" });
  }
  ReflectApply(ArraySort, visible, [
    (left: ToolDefinition, right: ToolDefinition) => compareAscii(left.name, right.name),
  ]);

  return {
    authorized,
    visible,
    ...(input.mode === "proxy"
      ? {
        proxy: true,
        restoredToolNames: input.state.restoredToolNames,
        ...(input.maxVisibleTools === undefined ? {} : {
          maxProxyNativeTools: Math.max(0, input.maxVisibleTools - 2 - bootstrapCount),
        }),
      }
      : {}),
    bootstrapToolNames: bootstrap,
    deferred,
    loadedToolNames: input.state.loadedToolNames,
    ...(maxLoadedTools === undefined ? {} : { maxLoadedTools }),
  };
}

/** Function discovery costs no schema slots; provider-native discovery still does. */
function canLoadProxyNativeName(
  name: string,
  state: ToolExposureState,
  step: ToolExposurePlan | undefined,
  kept: Set<string>,
): boolean {
  if (!step?.proxy || step.maxProxyNativeTools === undefined) return true;
  if (state.loadedToolNames.has(name)) {
    ReflectApply(SetAdd, kept, [name]);
    return true;
  }
  const direct = filterPrivateArray(step.authorized, isProxyDirectToolDefinition);
  if (!somePrivateArray(direct, (definition) => definition.name === name)) return true;
  const loaded = filterPrivateArray(
    direct,
    (definition) => state.loadedToolNames.has(definition.name),
  );
  const loadedNames = createPrivateSet(mapPrivateArray(loaded, (definition) => definition.name));
  if (loadedNames.size >= step.maxProxyNativeTools) {
    const replaceable = filterPrivateArray(loaded, (definition) =>
      !setHas(kept, definition.name))[0];
    if (step.maxProxyNativeTools === 0 || replaceable === undefined) return false;
    state.loadedToolNames.delete(replaceable.name);
  }
  // New results in this batch hold their slots as well as earlier calls' results.
  ReflectApply(SetAdd, kept, [name]);
  return true;
}

/** Search currently authorized executable schemas without returning any schema. */
export function searchToolExposure(input: {
  query: string;
  authorized: readonly ToolDefinition[];
  available?: readonly ToolDefinition[];
  state: ToolExposureState;
  maxLoadedTools?: number;
  /**
   * The exposure plan of the model step this call belongs to. Calls that share
   * a plan never evict a tool an earlier call in that step reported.
   */
  step?: ToolExposurePlan;
}): ToolSearchResult {
  const reservation = openStepReservation(input.state, input.step);
  const search = rankToolExposureMatches({
    query: input.query,
    available: input.available ?? [],
    authorized: input.authorized,
  });
  const { group } = search;
  const resultLimit = group === undefined ? TOOL_SEARCH_RESULT_LIMIT : TOOL_GROUP_RESULT_LIMIT;
  let ranked = reconcileEvictedMatches(search.ranked, input.state, reservation);
  // Deferred members get the bounded batch before already callable members.
  // Repeating the group query in the next model step can then reach every member.
  if (group !== undefined && ranked.length > resultLimit) {
    ranked = sortSearchItems(ranked, compareToolSearchMatches);
  }
  if (
    group === undefined && ranked[0]?.status === "available" &&
    !hasDeferredPeer(ranked, search)
  ) {
    const matches = slicePrivateArray(
      filterPrivateArray(ranked, (match) => match.status === "available"),
      0,
      resultLimit,
    );
    reserveReportedToolNames(input.state, reservation, matches);
    return {
      matches,
      resultCount: matches.length,
      loadedCount: 0,
      miss: false,
    };
  }

  // A tool an earlier call in this step reported keeps its slot, so this call
  // loads only what fits beside it.
  const kept = refreshReservedToolNames(input.state, reservation);
  // Visible members backed by loaded slots must survive loading their siblings.
  if (group !== undefined) {
    for (let index = 0; index < ranked.length; index++) {
      const match = ranked[index]!;
      if (match.status !== "available" || !input.state.loadedToolNames.has(match.name)) continue;
      ReflectApply(SetAdd, kept, [match.name]);
      input.state.loadedToolNames.delete(match.name);
      input.state.loadedToolNames.add(match.name);
    }
  }
  const loadLimit = input.maxLoadedTools === undefined
    ? resultLimit
    : Math.max(0, Math.min(resultLimit, input.maxLoadedTools - kept.size));
  const matches: ToolSearchMatch[] = [];
  const seen = createPrivateSet<string>();
  const notLoaded: string[] = [];
  let loading = 0;
  for (let matchIndex = 0; matchIndex < ranked.length; matchIndex++) {
    if (matches.length === resultLimit) break;
    const match = ranked[matchIndex]!;
    if (setHas(seen, match.name)) continue;
    ReflectApply(SetAdd, seen, [match.name]);
    if (group !== undefined && match.status === "available") {
      pushPrivateArray(matches, match);
      continue;
    }
    if (match.status !== "loaded") continue;
    if (!setHas(kept, match.name)) {
      if (
        loading === loadLimit || !canLoadProxyNativeName(match.name, input.state, input.step, kept)
      ) {
        if (notLoaded.length < resultLimit) pushPrivateArray(notLoaded, match.name);
        continue;
      }
      loading += 1;
      input.state.loadedToolNames.delete(match.name);
      input.state.loadedToolNames.add(match.name);
    }
    pushPrivateArray(matches, match);
  }
  retainNewestLoadedToolNames(input.state, input.maxLoadedTools);
  const loadedMatches = filterPrivateArray(
    matches,
    (match) => match.status === "available" || input.state.loadedToolNames.has(match.name),
  );
  reserveReportedToolNames(input.state, reservation, loadedMatches);
  const limited = notLoaded.length > 0 ? { notLoaded } : {};
  if (loadedMatches.length === 0) {
    // Nothing fit. A lower-ranked tool the model can already call still answers
    // the query, so report it instead of a miss.
    const available = slicePrivateArray(
      filterPrivateArray(ranked, (match) => match.status === "available"),
      0,
      resultLimit,
    );
    if (available.length > 0) {
      reserveReportedToolNames(input.state, reservation, available);
      return {
        matches: available,
        resultCount: available.length,
        loadedCount: 0,
        miss: false,
        ...limited,
        ...(group === undefined ? {} : {
          remaining: createPrivateSet(mapPrivateArray(
            filterPrivateArray(ranked, (match) => match.status !== "available"),
            (match) => match.name,
          )).size,
        }),
      };
    }
  }

  return {
    matches: loadedMatches,
    resultCount: loadedMatches.length,
    loadedCount: filterPrivateArray(loadedMatches, (match) => match.status === "loaded").length,
    miss: loadedMatches.length === 0,
    ...search.hint,
    ...limited,
    ...(group === undefined ? {} : {
      remaining: createPrivateSet(mapPrivateArray(
        filterPrivateArray(
          ranked,
          (match) => match.status !== "available" && !input.state.loadedToolNames.has(match.name),
        ),
        (match) => match.name,
      )).size,
    }),
  };
}

/**
 * The step plan as the calls so far in the step have left it. A tool an
 * earlier call evicted is no longer available: it is deferred again, so every
 * mode reports and loads it the same way.
 */
export function readStepToolExposure(input: {
  plan: ToolExposurePlan;
  state: ToolExposureState;
}): { available: ToolDefinition[]; deferred: ToolDefinition[] } {
  const reservation = openStepReservation(input.state, input.plan);
  if (input.plan.proxy) {
    const available = filterPrivateArray(
      input.plan.authorized,
      (definition) =>
        isProviderSchemaVisibleToolDefinition(definition) &&
        (input.plan.bootstrapToolNames !== undefined &&
            setHas(input.plan.bootstrapToolNames, definition.name) ||
          setHas(input.state.loadedToolNames, definition.name)),
    );
    return {
      available,
      deferred: filterPrivateArray(
        input.plan.authorized,
        (definition) =>
          isProviderSchemaVisibleToolDefinition(definition) &&
          !(input.plan.bootstrapToolNames !== undefined &&
            setHas(input.plan.bootstrapToolNames, definition.name)) &&
          !setHas(input.state.loadedToolNames, definition.name),
      ),
    };
  }
  const available: ToolDefinition[] = [];
  const deferred: ToolDefinition[] = slicePrivateArray(input.plan.deferred, 0);
  for (let index = 0; index < input.plan.visible.length; index++) {
    const tool = input.plan.visible[index]!;
    if (tool.name === TOOL_SEARCH_TOOL_NAME) continue;
    const evicted = reservation !== undefined && setHas(reservation.startLoaded, tool.name) &&
      !input.state.loadedToolNames.has(tool.name);
    pushPrivateArray(evicted ? deferred : available, tool);
  }
  return { available, deferred };
}

/**
 * Reserve the visible tools a metadata call reported as available, so a later
 * loading call in the same step does not evict them.
 */
export function reserveStepToolNames(input: {
  plan: ToolExposurePlan;
  state: ToolExposureState;
  names: readonly string[];
}): void {
  const reservation = openStepReservation(input.state, input.plan);
  if (reservation === undefined) return;
  for (let index = 0; index < input.names.length; index++) {
    const name = input.names[index]!;
    if (input.state.loadedToolNames.has(name)) ReflectApply(SetAdd, reservation.names, [name]);
  }
}

/** Exact-name load output: matched tools plus the requested names that did not load. */
export type ToolNamesLoadResult = ToolSearchResult & {
  /** Requested names that match no authorized executable tool, in request order. */
  notFound: string[];
  /** Matched tools the current tool limit leaves out of the next step, in request order. */
  notLoaded: string[];
};

/**
 * Validate the `names` mode argument: one to five distinct, non-empty exact
 * tool names. Surrounding whitespace is trimmed and duplicates collapse.
 */
export function parseToolSearchNames(value: unknown): string[] {
  const listError = new Error(
    `veryfront__tool_search names requires a list of 1 to ${TOOL_SEARCH_RESULT_LIMIT} exact tool names; split a longer list into several calls`,
  );
  // Read entries as data only: an accessor or Proxy must not run during validation.
  let entries: readonly unknown[];
  try {
    entries = snapshotOwnDataPropertyArray(value, {
      label: "veryfront__tool_search names",
      maximumEntries: TOOL_SEARCH_RESULT_LIMIT,
      mapValue: (entry) => entry,
    });
  } catch {
    throw listError;
  }
  if (entries.length === 0) throw listError;
  const names: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const name = typeof entry === "string" ? privateTextTrim(entry) : "";
    if (!name || !isUtf8LengthWithin(name, TOOL_SEARCH_NAME_MAX_BYTES)) {
      throw new Error(
        `veryfront__tool_search names entries must be non-empty tool name strings of at most ${TOOL_SEARCH_NAME_MAX_BYTES} UTF-8 bytes`,
      );
    }
    if (!somePrivateArray(names, (existing) => existing === name)) pushPrivateArray(names, name);
  }
  return names;
}

/**
 * Resolve one exact name the way `query` resolves an exact name, without its
 * phrase fallback or catalog guidance: only the named tool itself, the local
 * tool a `veryfront__` alias names, or the `veryfront__` tool a bare platform
 * name names can satisfy it. A tool that owns the bare name literally wins over
 * the platform tool, and a bare name that resolves to the platform tool reports
 * the prefixed name, never the bare spelling.
 */
/** Find the reserved platform tool listed under the other name of a renamed pair. */
function findRenamedPlatformToolMatches(
  name: string,
  candidates: readonly SearchableTool[],
): ToolSearchMatch[] {
  const renamed = renamedPlatformToolNameCounterpart(privateTextToLowerCase(name));
  if (renamed === undefined) return [];
  const reservedPrefix = `${PLATFORM_TOOL_NAMESPACE}__`;
  const reservedName = privateTextIndexOf(renamed, reservedPrefix) === 0
    ? renamed
    : `${reservedPrefix}${renamed}`;
  return filterPrivateArray(
    findExactNameMatches(reservedName, candidates),
    (match) => privateTextToLowerCase(match.name) === reservedName,
  );
}

function findExactNameMatches(
  name: string,
  candidates: readonly SearchableTool[],
): ToolSearchMatch[] {
  const literalName = privateTextToLowerCase(name);
  const canonical = parseCanonicalIntegrationQuery(name);
  if (canonical === null) {
    const literal = sortSearchItems(
      mapPrivateArray(
        filterPrivateArray(
          candidates,
          (candidate) => privateTextToLowerCase(candidate.name) === literalName,
        ),
        toSearchMatch,
      ),
      compareToolSearchMatches,
    );
    if (literal.length > 0 || privateTextIndexOf(literalName, "__") >= 0) return literal;
    return findExactNameMatches(`${PLATFORM_TOOL_NAMESPACE}__${literalName}`, candidates);
  }
  const localAlias = canonical.namespace === PLATFORM_TOOL_NAMESPACE
    ? privateTextSlice(literalName, PLATFORM_TOOL_NAMESPACE.length + 2)
    : null;
  return filterPrivateArray(rankCanonicalToolMatches(canonical, candidates), (match) => {
    const matchName = privateTextToLowerCase(match.name);
    return matchName === literalName || matchName === localAlias;
  });
}

/**
 * Load several exact tool names in one call, within the same five-tool result
 * limit as `query`. Names never match by substring or phrase. Visible tools are
 * reported as available; unknown names are returned in `notFound`.
 */
export function loadToolExposureNames(input: {
  names: readonly string[];
  authorized: readonly ToolDefinition[];
  available?: readonly ToolDefinition[];
  state: ToolExposureState;
  maxLoadedTools?: number;
  /**
   * The exposure plan of the model step this call belongs to. Calls that share
   * a plan never evict a tool an earlier call in that step reported as loaded
   * or kept.
   */
  step?: ToolExposurePlan;
}): ToolNamesLoadResult {
  const names = parseToolSearchNames(input.names);
  const candidates = collectSearchCandidates({
    authorized: input.authorized,
    available: input.available ?? [],
    includeParameterDescriptions: false,
    // Exact names must resolve anywhere inventory can list them, so read the
    // whole catalog. Each entry reads only bounded name and description metadata.
    candidateLimit: Number.POSITIVE_INFINITY,
  });
  const seen = createPrivateSet<string>();
  const requested: ToolSearchMatch[] = [];
  const notFound: string[] = [];
  for (let index = 0; index < names.length; index++) {
    const name = names[index]!;
    let exact = findExactNameMatches(name, candidates);
    if (exact.length === 0) {
      // A request under either name of a renamed platform tool finds the
      // platform tool the catalog lists under the other name.
      exact = findRenamedPlatformToolMatches(name, candidates);
    }
    if (exact.length === 0) {
      pushPrivateArray(notFound, name);
      continue;
    }
    // One requested name loads one tool. Matching ignores ASCII case, so prefer
    // the exact spelling, then the first deterministic variant.
    let match = exact[0]!;
    for (let matchIndex = 0; matchIndex < exact.length; matchIndex++) {
      if (exact[matchIndex]!.name === name) {
        match = exact[matchIndex]!;
        break;
      }
    }
    if (setHas(seen, match.name)) continue;
    ReflectApply(SetAdd, seen, [match.name]);
    pushPrivateArray(requested, match);
  }
  const reservation = openStepReservation(input.state, input.step);
  const found = reconcileEvictedMatches(requested, input.state, reservation);

  // A requested tool that is visible only because an earlier search loaded it
  // takes a loaded slot too. Refresh it first and keep its slot, so loading the
  // other requested names never evicts it.
  //
  // A tool an earlier call in this step reported keeps its slot the same way,
  // so a later call reports what does not fit instead of evicting it.
  const kept = refreshReservedToolNames(input.state, reservation);
  const stateBacked = createPrivateSet<string>();
  for (let index = 0; index < found.length; index++) {
    const match = found[index]!;
    if (match.status !== "available" || !input.state.loadedToolNames.has(match.name)) continue;
    ReflectApply(SetAdd, stateBacked, [match.name]);
    ReflectApply(SetAdd, kept, [match.name]);
    input.state.loadedToolNames.delete(match.name);
    input.state.loadedToolNames.add(match.name);
  }
  const loadLimit = input.maxLoadedTools === undefined
    ? TOOL_SEARCH_RESULT_LIMIT
    : Math.max(0, Math.min(TOOL_SEARCH_RESULT_LIMIT, input.maxLoadedTools - kept.size));
  let loading = 0;
  for (let index = 0; index < found.length; index++) {
    const match = found[index]!;
    if (match.status !== "loaded") continue;
    // Already loaded by an earlier call in this step: it holds a kept slot.
    if (setHas(kept, match.name)) continue;
    if (
      loading === loadLimit || !canLoadProxyNativeName(match.name, input.state, input.step, kept)
    ) {
      continue;
    }
    loading += 1;
    input.state.loadedToolNames.delete(match.name);
    input.state.loadedToolNames.add(match.name);
  }
  retainNewestLoadedToolNames(input.state, input.maxLoadedTools);

  // Report from the final exposure state, so nothing is called available or
  // loaded that the next model call does not carry.
  const matches: ToolSearchMatch[] = [];
  const notLoaded: string[] = [];
  let loadedCount = 0;
  for (let index = 0; index < found.length; index++) {
    const match = found[index]!;
    if (match.status === "available") {
      if (!setHas(stateBacked, match.name) || input.state.loadedToolNames.has(match.name)) {
        pushPrivateArray(matches, match);
      } else pushPrivateArray(notLoaded, match.name);
    } else if (input.state.loadedToolNames.has(match.name)) {
      pushPrivateArray(matches, match);
      loadedCount += 1;
    } else pushPrivateArray(notLoaded, match.name);
  }
  reserveReportedToolNames(input.state, reservation, matches);
  return {
    matches,
    resultCount: matches.length,
    loadedCount,
    miss: matches.length === 0,
    notFound,
    notLoaded,
  };
}

/** Rank bounded capability metadata without changing run-local tool exposure. */
export function searchToolExposureMetadata(input: {
  query: string;
  authorized: readonly ToolDefinition[];
  available?: readonly ToolDefinition[];
}): ToolMetadataSearchResult {
  const { group, ranked, hint } = rankToolExposureMatches({
    query: input.query,
    available: input.available ?? [],
    authorized: input.authorized,
  });
  const seen = createPrivateSet<string>();
  const matches: ToolMetadataMatch[] = [];
  for (let index = 0; index < ranked.length; index++) {
    const match = ranked[index]!;
    if (setHas(seen, match.name)) continue;
    ReflectApply(SetAdd, seen, [match.name]);
    if (matches.length < TOOL_PREVIEW_RESULT_LIMIT) {
      pushPrivateArray(matches, toMetadataMatch(match));
    }
  }
  const remaining = seen.size - matches.length;
  return {
    matches,
    resultCount: matches.length,
    loadedCount: 0,
    miss: matches.length === 0,
    ...hint,
    ...(group || remaining > 0 ? { remaining } : {}),
  };
}

/** Snapshot loaded names for private framework persistence. */
export function createToolExposureCheckpoint(
  authorized: readonly ToolDefinition[],
  state: ToolExposureState,
): ToolExposureCheckpoint {
  const authorizedNames = createPrivateSet(
    mapPrivateArray(
      filterPrivateArray(authorized, isProviderSchemaVisibleToolDefinition),
      (tool) => tool.name,
    ),
  );
  return {
    version: 2,
    loadedToolNames: filterPrivateArray(
      [...state.loadedToolNames],
      (name) => authorizedNames.has(name),
    ),
  };
}

/** Convert a private checkpoint into its durable root-run event. */
export function createToolExposureCheckpointEvent(
  checkpoint: ToolExposureCheckpoint,
): ToolExposureCheckpointEvent {
  return {
    type: AGENT_RUN_TOOL_EXPOSURE_CHECKPOINT_EVENT_TYPE,
    ...checkpoint,
  };
}

/** Restore supported private state and re-apply current authorization. */
export function restoreToolExposureState(
  checkpoint:
    | {
      version: number;
      loadedToolNames?: unknown;
    }
    | null
    | undefined,
  authorized: readonly ToolDefinition[],
): ToolExposureState {
  if (
    !isSupportedToolExposureCheckpointVersion(checkpoint?.version) ||
    !ArrayIsArray(checkpoint.loadedToolNames) ||
    !everyPrivateArray(checkpoint.loadedToolNames, isValidToolExposureCheckpointName)
  ) {
    return createToolExposureState();
  }

  const authorizedNames = createPrivateSet(
    mapPrivateArray(
      filterPrivateArray(authorized, isProviderSchemaVisibleToolDefinition),
      (tool) => tool.name,
    ),
  );
  // A name saved under either name of a renamed platform tool restores the
  // tool that is authorized under the other name.
  const restoredNames = createPrivateSet<string>();
  const loadedToolNames: string[] = [];
  forEachPrivateArray(checkpoint.loadedToolNames as readonly string[], (savedName) => {
    const name = resolveRenamedPlatformToolName(
      savedName,
      (candidate) => authorizedNames.has(candidate),
    );
    if (!authorizedNames.has(name) || restoredNames.has(name)) return;
    restoredNames.add(name);
    pushPrivateArray(loadedToolNames, name);
  });
  if (checkpoint.version === 1) sortSearchItems(loadedToolNames, compareAscii);
  return createToolExposureState(loadedToolNames);
}
