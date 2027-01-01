import { isAbsolute, relative } from "#veryfront/compat/path/index.ts";
import {
  ArrayIsArray,
  IntrinsicMap,
  mapGet,
  mapSet,
  ReflectApply,
  stringEndsWith,
  stringIndexOf,
  StringPrototypeReplaceAll,
  StringPrototypeSplit,
  stringSlice,
  stringStartsWith,
} from "./loader-intrinsics.ts";
import { isRecord, ownDataValue } from "./loader-package-exports.ts";

export function declaresBunWorkspaceMembers(value: unknown): boolean {
  if (ArrayIsArray(value)) return true;
  if (!isRecord(value)) return false;
  const packages = ownDataValue(value, "packages");
  return packages.present && ArrayIsArray(packages.value);
}

function bunWorkspaceMemberPatterns(value: unknown): readonly unknown[] {
  if (ArrayIsArray(value)) return value;
  if (isRecord(value)) {
    const packages = ownDataValue(value, "packages");
    if (packages.present && ArrayIsArray(packages.value)) return packages.value;
  }
  return [];
}

/**
 * End index (exclusive) of the single-character glob token starting at
 * `index`: a character class runs through its closing bracket, while every
 * other token -- including an unclosed `[`, kept literal -- is one character.
 */
function bunWorkspaceSegmentTokenEnd(pattern: string, index: number): number {
  if (pattern[index] !== "[") return index + 1;
  let cursor = index + 1;
  if (pattern[cursor] === "!" || pattern[cursor] === "^") cursor += 1;
  // A `]` immediately after the (possibly negated) opening bracket is a
  // literal class member, not the terminator.
  if (pattern[cursor] === "]") cursor += 1;
  while (cursor < pattern.length && pattern[cursor] !== "]") cursor += 1;
  return cursor < pattern.length ? cursor + 1 : index + 1;
}

/** Whether the glob token spanning `[start, end)` matches one character. */
function bunWorkspaceSegmentTokenMatches(
  pattern: string,
  start: number,
  end: number,
  char: string,
): boolean {
  const first = pattern[start];
  if (end === start + 1) return first === "?" || first === char;
  let cursor = start + 1;
  let negated = false;
  if (pattern[cursor] === "!" || pattern[cursor] === "^") {
    negated = true;
    cursor += 1;
  }
  const membersEnd = end - 1;
  let matched = false;
  while (cursor < membersEnd) {
    const from = pattern[cursor];
    if (pattern[cursor + 1] === "-" && cursor + 2 < membersEnd) {
      const to = pattern[cursor + 2];
      if (from !== undefined && to !== undefined && from <= char && char <= to) {
        matched = true;
      }
      cursor += 3;
    } else {
      if (from === char) matched = true;
      cursor += 1;
    }
  }
  return matched !== negated;
}

/**
 * Glob match for one path segment: `*` spans any run of characters, `?`
 * matches exactly one, and `[...]` matches one character from a class with
 * `[!...]`/`[^...]` negation and `a-z` ranges. Braces are expanded before
 * segment matching, so `{` and `}` are literal here.
 */
function matchesBunWorkspaceSegment(pattern: string, segment: string): boolean {
  let patternIndex = 0;
  let segmentIndex = 0;
  let starIndex = -1;
  let starSegmentIndex = 0;
  while (segmentIndex < segment.length) {
    const char = segment[segmentIndex];
    if (patternIndex < pattern.length && pattern[patternIndex] === "*") {
      starIndex = patternIndex;
      patternIndex += 1;
      starSegmentIndex = segmentIndex;
      continue;
    }
    if (patternIndex < pattern.length && char !== undefined) {
      const tokenEnd = bunWorkspaceSegmentTokenEnd(pattern, patternIndex);
      if (bunWorkspaceSegmentTokenMatches(pattern, patternIndex, tokenEnd, char)) {
        patternIndex = tokenEnd;
        segmentIndex += 1;
        continue;
      }
    }
    if (starIndex < 0) return false;
    patternIndex = starIndex + 1;
    starSegmentIndex += 1;
    segmentIndex = starSegmentIndex;
  }
  while (patternIndex < pattern.length && pattern[patternIndex] === "*") patternIndex += 1;
  return patternIndex === pattern.length;
}

/**
 * Cap on concrete patterns produced by brace expansion, guarding against
 * adversarial alternation blowup in a workspace manifest.
 */
const BUN_WORKSPACE_BRACE_EXPANSION_LIMIT = 64;

/**
 * Expand `{a,b}` alternations into concrete patterns, Bun-glob style. An
 * alternative may span `/`, so expansion happens before segment splitting.
 * Unmatched braces are kept literal, matching the segment matcher above.
 */
function expandBunWorkspaceBracePatterns(pattern: string, expanded: string[]): boolean { // NOSONAR: brace parser is bounded and test-locked.
  if (expanded.length >= BUN_WORKSPACE_BRACE_EXPANSION_LIMIT) return false;
  const open = stringIndexOf(pattern, "{");
  if (open < 0) {
    expanded[expanded.length] = pattern;
    return true;
  }
  let depth = 0;
  let close = -1;
  for (let index = open; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  if (close < 0) {
    expanded[expanded.length] = pattern;
    return true;
  }
  const prefix = stringSlice(pattern, 0, open);
  const suffix = stringSlice(pattern, close + 1);
  let alternativeStart = open + 1;
  depth = 0;
  for (let index = open + 1; index <= close; index++) {
    const char = pattern[index];
    if (char === "{") depth += 1;
    else if (char === "}" && index < close) depth -= 1;
    else if ((char === "," && depth === 0) || index === close) {
      const alternative = stringSlice(pattern, alternativeStart, index);
      if (!expandBunWorkspaceBracePatterns(prefix + alternative + suffix, expanded)) {
        return false;
      }
      alternativeStart = index + 1;
    }
  }
  return true;
}

function matchesBunWorkspacePathSegments(
  patternSegments: readonly string[],
  pathSegments: readonly string[],
  patternIndex: number,
  pathIndex: number,
  pathEnd: number,
  memo = new IntrinsicMap<number, boolean>(),
): boolean {
  const memoKey = patternIndex * (pathEnd + 1) + pathIndex;
  const memoized = mapGet(memo, memoKey);
  if (memoized !== undefined) return memoized;
  if (patternIndex >= patternSegments.length) {
    const matched = pathIndex === pathEnd;
    mapSet(memo, memoKey, matched);
    return matched;
  }
  const pattern = patternSegments[patternIndex];
  if (pattern === undefined) {
    mapSet(memo, memoKey, false);
    return false;
  }
  if (pattern === "**") {
    for (let skip = pathIndex; skip <= pathEnd; skip++) {
      if (
        matchesBunWorkspacePathSegments(
          patternSegments,
          pathSegments,
          patternIndex + 1,
          skip,
          pathEnd,
          memo,
        )
      ) {
        mapSet(memo, memoKey, true);
        return true;
      }
    }
    mapSet(memo, memoKey, false);
    return false;
  }
  const segment = pathSegments[pathIndex];
  if (
    pathIndex >= pathEnd || segment === undefined ||
    !matchesBunWorkspaceSegment(pattern, segment)
  ) {
    mapSet(memo, memoKey, false);
    return false;
  }
  const matched = matchesBunWorkspacePathSegments(
    patternSegments,
    pathSegments,
    patternIndex + 1,
    pathIndex + 1,
    pathEnd,
    memo,
  );
  mapSet(memo, memoKey, matched);
  return matched;
}

/**
 * Whether `projectDirectory` sits inside a declared workspace member of
 * `workspaceRoot`. A declaring ancestor is not enough on its own: a project
 * nested under an unrelated repository whose root declares workspaces it does
 * not belong to must not adopt that root's module-tracking scope. Negation
 * patterns are ignored, erring toward the narrower config-directory scope.
 */
export function isBunWorkspaceMemberDirectory( // NOSONAR: Bun workspace glob matcher is bounded and regression-covered.
  workspaceRoot: string,
  projectDirectory: string,
  workspacesValue: unknown,
): boolean {
  const relativeProject = ReflectApply(
    StringPrototypeReplaceAll,
    relative(
      workspaceRoot,
      projectDirectory,
    ),
    ["\\", "/"],
  ) as string;
  if (
    relativeProject.length === 0 || relativeProject === ".." ||
    stringStartsWith(relativeProject, "../") || isAbsolute(relativeProject)
  ) return false;
  const pathSegments = ReflectApply(StringPrototypeSplit, relativeProject, ["/"]) as string[];
  const patterns = bunWorkspaceMemberPatterns(workspacesValue);
  for (let index = 0; index < patterns.length; index++) { // NOSONAR: workspace patterns may come from project package data.
    const pattern = patterns[index];
    if (typeof pattern !== "string" || pattern.length === 0) continue;
    if (stringStartsWith(pattern, "!")) continue;
    let normalized = ReflectApply(StringPrototypeReplaceAll, pattern, ["\\", "/"]) as string;
    if (stringStartsWith(normalized, "./")) normalized = stringSlice(normalized, 2);
    if (stringEndsWith(normalized, "/")) {
      normalized = stringSlice(normalized, 0, normalized.length - 1);
    }
    if (normalized.length === 0) continue;
    const bracePatterns: string[] = [];
    if (!expandBunWorkspaceBracePatterns(normalized, bracePatterns)) {
      // The pattern is valid but exceeds the defensive expansion budget.
      // Widening to the declaring workspace root is conservative for cache
      // invalidation and avoids silently excluding later alternatives.
      return true;
    }
    for (let braceIndex = 0; braceIndex < bracePatterns.length; braceIndex++) { // NOSONAR: expanded patterns stay indexed under poisoned primordials.
      const bracePattern = bracePatterns[braceIndex];
      if (bracePattern === undefined || bracePattern.length === 0) continue;
      const patternSegments = ReflectApply(StringPrototypeSplit, bracePattern, ["/"]) as string[];
      // The member directory may be the project directory itself or any of its
      // ancestors below the workspace root: a config nested inside a member
      // still belongs to that member.
      for (let pathEnd = 1; pathEnd <= pathSegments.length; pathEnd++) {
        if (
          matchesBunWorkspacePathSegments(
            patternSegments,
            pathSegments,
            0,
            0,
            pathEnd,
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}
