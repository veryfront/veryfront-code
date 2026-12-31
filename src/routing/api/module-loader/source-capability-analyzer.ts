import type { ASTNode } from "#veryfront/extensions/parser/index.ts";
import { importFirstPartyExtensionModule } from "#veryfront/extensions/first-party-import.ts";
import * as pathHelper from "#veryfront/compat/path";
import {
  BindingPath,
  countRecordedEntry,
  countResolutionSteps,
  endValueResolution,
  enterExpression,
  finishRecordingBindings,
  forgetResolvedValues,
  leaveExpression,
  ResolutionLimitError,
  resolveLookup,
  startValueResolution,
  withinSteps,
} from "./value-resolution.ts";

const IntrinsicJSON = JSON;
const IntrinsicSet = Set;
const ArrayPrototypeJoin = Array.prototype.join;
const ArrayPrototypePush = Array.prototype.push;
const JSONStringify = JSON.stringify;
const ReflectApply = Reflect.apply;
const SetPrototypeAdd = Set.prototype.add;
const SetPrototypeHas = Set.prototype.has;
const StringPrototypeIndexOf = String.prototype.indexOf;
const StringPrototypeIncludes = String.prototype.includes;
const StringPrototypeSlice = String.prototype.slice;
const StringPrototypeStartsWith = String.prototype.startsWith;
const COMMONJS_EXPORT_PATTERN = /\b(?:module\s*\.\s*exports|exports\s*\.)/;

interface ParentLink {
  parent: ASTNode;
  key: string;
}

interface Binding {
  readonly scope: Scope;
  readonly initializers: ASTNode[];
  readonly propertySources: ASTNode[];
  readonly propertyInitializers: Array<{
    readonly propertyName: string | null;
    readonly value: ASTNode;
    readonly executionScope: Scope;
    readonly definitelyAssigned: boolean;
    readonly position: number | null;
  }>;
  readonly memberInitializers: Array<{
    readonly objectInitializer: ASTNode;
    readonly propertyName: string | null;
  }>;
  readonly workerObjectInitializers: ASTNode[];
  hasAliasAssignment: boolean;
  /**
   * A `for...of` / `for...in` assigns into this existing binding. Loop values
   * are not recorded as initializers, so value proofs over the initializer list
   * must fail closed for such a binding.
   */
  loopAssigned: boolean;
  /**
   * A function or catch parameter: it holds a caller-supplied value that no
   * initializer records, so initializer-only value proofs must fail closed.
   */
  hasUnknownIncomingValue: boolean;
  prototypeMutated: boolean;
  enumerableProtoPropertyDefined: boolean;
  processModuleObjectImport: boolean;
  processExecveImport: boolean;
  processGetBuiltinModuleImport: boolean;
}

interface PropertyInitializerContext {
  readonly propertyName: string | null;
  readonly value: ASTNode;
  readonly nodeScopes: WeakMap<ASTNode, Scope>;
  readonly definitelyAssigned: boolean;
  readonly position: number | null;
  readonly executionScope: Scope;
}

interface Scope {
  readonly parent: Scope | null;
  readonly kind: "program" | "function" | "block" | "catch" | "class";
  readonly bindings: Map<string, Binding>;
  /**
   * Set on the program scope when the module mutates a prototype through a
   * target this analysis cannot attribute to a binding (`box.a`,
   * `Array.prototype`), or writes `constructor`, `prototype` or `__proto__` on
   * any object. Every exemption that relies on a value's prototype chain being
   * intact then fails closed for the whole module.
   */
  prototypeIntegrityUnknown: boolean;
}

interface LocalClassObject {
  readonly classValue: ASTNode;
  readonly access: "static" | "instance";
}

export type WorkerUrlClassification =
  | { kind: "remote" | "dynamic" }
  | { kind: "file"; specifier: null }
  | {
    kind: "local";
    specifier: string | null;
    requiresUnqualifiedWorkerShim: boolean;
    resolutionBase: "module" | "route";
  };

/** A 1-based line and column and the source text of one expression. */
export interface SourceLocation {
  readonly line: number;
  readonly column: number;
  readonly expression: string;
}

export interface ComputedImportSite {
  readonly start: number;
  readonly line: number;
  readonly column: number;
}

export interface SourceCapabilityAnalysis {
  /** Computed import() calls, separate from dynamic require and import-equals. */
  readonly computedImports?: readonly ComputedImportSite[];
  readonly hasDynamicCodeGeneration: boolean;
  /**
   * The module needs more steps or a deeper stack than the analysis may use,
   * so nothing here says what it does. Every other field describes a module to
   * refuse.
   */
  readonly tooComplex?: true;
  /**
   * The only reasons for `hasDynamicCodeGeneration` are reads such as
   * `texts[key]`: a variable key on a value that is not a runtime global.
   */
  readonly onlyReadsVariableKeys: boolean;
  /**
   * Where the first read with a key this analysis cannot resolve sits, when
   * that read is one reason for `hasDynamicCodeGeneration`. It is the case
   * ordinary code hits most, so the caller can name it in its error.
   */
  readonly unresolvedComputedRead?: SourceLocation;
  /** Where the module first destructures with a key that is refused, such as `{ [key]: text }`. */
  readonly refusedPatternKey?: Pick<SourceLocation, "line" | "column"> & {
    /** The pattern takes a runtime global apart, so the same read is refused too. */
    readonly ofRuntimeGlobal: boolean;
  };
  readonly workers: readonly WorkerUrlClassification[];
  readonly moduleSpecifiers: readonly string[];
  readonly hasUnconstrainedDynamicImport: boolean;
  /**
   * The module contains a dynamic `import()`. A literal one can execute after
   * validation, so the loader bundles the module to capture every local
   * dependency immutably instead of reading it from disk later.
   */
  readonly hasDynamicImport: boolean;
  /**
   * The module reads `import.meta`. Its locations (`url`, `resolve`, ...) are
   * rewritten and validated against the project's import maps by the bundling
   * pipeline, so such a module must not be loaded directly.
   */
  readonly usesImportMeta: boolean;
  /**
   * The module contains JSX. It compiles to an implicit import of a JSX
   * runtime whose origin a `@jsxImportSource` pragma can set to any URL, and
   * that import never appears in `moduleSpecifiers`. Only the bundling
   * pipeline validates it against the allow-list.
   */
  readonly usesJsx: boolean;
  /**
   * Whether the second check in `pattern-check.ts` has anything to look at.
   * Absent when nobody looked. It says nothing about this analysis.
   */
  readonly hasPatterns?: boolean;
}

const COMMENT_KEYS = new Set([
  "comments",
  "leadingComments",
  "trailingComments",
  "innerComments",
]);
const METADATA_KEYS = new Set(["loc", "start", "end", "extra", "errors", "tokens"]);
const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "self", "window", "global"]);
const PROCESS_MODULE_SPECIFIERS = new Set(["node:process", "process"]);
const WELL_KNOWN_SYMBOL_NAMES = new Set([
  "asyncDispose",
  "asyncIterator",
  "dispose",
  "hasInstance",
  "isConcatSpreadable",
  "iterator",
  "match",
  "matchAll",
  "replace",
  "search",
  "species",
  "split",
  "toPrimitive",
  "toStringTag",
  "unscopables",
]);
const REMOTE_OR_INLINE_URL = /^(?:https?|data|blob):/i;
const FILE_URL = /^file:/i;
const LOCAL_MODULE_SPECIFIER = /^\.\.?\//;
const ALIAS_ASSIGNMENT_OPERATORS = new Set(["=", "&&=", "||=", "??="]);
const IMPORT_KEYWORD = "import";
const META_KEYWORD = "meta";

function isNode(value: unknown): value is ASTNode {
  return typeof value === "object" && value !== null &&
    typeof (value as { type?: unknown }).type === "string";
}

function forEachChild(
  node: ASTNode,
  visit: (child: ASTNode, key: string) => void,
): void {
  for (const [key, value] of Object.entries(node)) {
    if (COMMENT_KEYS.has(key) || METADATA_KEYS.has(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) visit(item, key);
    } else if (isNode(value)) {
      visit(value, key);
    }
  }
}

export interface ParseOnlyParser {
  parse(
    options: { code: string; filePath?: string; syntax?: "javascript" | "typescript" },
  ): Promise<ASTNode>;
}

interface ParseOnlyParserModule {
  BabelParseOnlyParser?: new () => ParseOnlyParser;
}

interface ParserLoadState {
  readonly promise: Promise<ParseOnlyParser>;
}

let parserLoad: ParserLoadState | undefined;
let parserLoader: () => Promise<ParseOnlyParser> = loadParser;

export function __setSourceCapabilityParserLoaderForTests(
  loader: (() => Promise<ParseOnlyParser>) | undefined = undefined,
): void {
  parserLoad = undefined;
  parserLoader = loader ?? loadParser;
}

async function loadParser(): Promise<ParseOnlyParser> {
  const module = await importFirstPartyExtensionModule<ParseOnlyParserModule>(
    "ext-parser-babel",
    "@veryfront/ext-parser-babel",
    { sourceEntry: "parser-only", packageSubpath: "parser-only" },
  );
  if (typeof module.BabelParseOnlyParser !== "function") {
    throw new TypeError("The first-party parser extension has no parse-only constructor");
  }
  const parser = new module.BabelParseOnlyParser();
  if (typeof parser.parse !== "function") {
    throw new TypeError("The first-party parser extension has no parse method");
  }
  return parser;
}

export async function getParser(): Promise<ParseOnlyParser> {
  const pending = parserLoad ??= { promise: parserLoader() };
  try {
    return await pending.promise;
  } catch (error) {
    if (parserLoad === pending) parserLoad = undefined;
    throw error;
  }
}

export interface SourceParseOptions {
  /**
   * Whether the source may be a CommonJS dependency, where a top-level
   * `return` is legal. A route or any other ES module must not be read that
   * way, or an invalid module is approved here only to fail in the bundler.
   * Defaults to true for callers that do not know what they are reading.
   */
  readonly commonJS?: boolean;
  /**
   * Whether to also read the source as plain JavaScript when the TypeScript
   * readings refuse it. Some valid JavaScript is not valid TypeScript, such as
   * `a ? (b) : c => d`, and published packages contain it. For callers that
   * locate syntax in a source, not for ones that validate it.
   */
  readonly javaScript?: boolean;
}

async function parseSource(
  source: string,
  options: SourceParseOptions = {},
  suppliedParser?: ParseOnlyParser,
): Promise<ASTNode | null> {
  let parser: ParseOnlyParser;
  try {
    parser = suppliedParser ?? await getParser();
  } catch {
    return null;
  }

  // The validator also runs on a route's bundled project dependencies, which
  // may be CommonJS with a top-level `return`. The parser allows that only for
  // a `.cjs`/`.js` path, so try that reading after the two TypeScript ones; it
  // is the same TypeScript-plus-JSX grammar with that single allowance. The
  // caller rejects the module when no reading parses.
  const typeScriptReadings = options.commonJS === false
    ? ["route.tsx", "route.ts"]
    : ["route.tsx", "route.ts", "dependency.cjs"];
  const readings: Array<{ filePath: string; syntax?: "javascript" }> = [];
  for (const filePath of typeScriptReadings) readings.push({ filePath });
  if (options.javaScript === true) {
    readings.push({ filePath: "dependency.mjs", syntax: "javascript" });
    if (options.commonJS !== false) {
      readings.push({ filePath: "dependency.cjs", syntax: "javascript" });
    }
  }
  for (const { filePath, syntax } of readings) {
    try {
      const ast = await parser.parse(
        syntax === undefined ? { code: source, filePath } : { code: source, filePath, syntax },
      );
      const program = isNode(ast.program) ? ast.program : ast;
      if (program.type !== "Program") return null;
      // The CommonJS reading exists for a top-level `return`, which is only
      // legal in a script. A program it parses as a module is ESM that the
      // module readings of the same grammar already refused, so it must not be
      // approved here only to fail in the bundler or at runtime.
      if (filePath === "dependency.cjs" && program.sourceType === "module") continue;
      return program;
    } catch {
      // Try the next supported reading.
    }
  }
  return null;
}

export type SourceParseFailure = "parser-unavailable" | "unparseable";

/**
 * Why `analyzeSourceCapabilities` returned null: the parser extension could
 * not be loaded, or the source parses under neither grammar.
 */
export async function describeSourceParseFailure(): Promise<SourceParseFailure> {
  try {
    await getParser();
  } catch {
    return "parser-unavailable";
  }
  return "unparseable";
}

export type ImportMetaSpecifierResolver = (
  specifier: string,
  moduleUrl: string,
) => string | null | Promise<string | null>;

export type ImportMetaResolveCallRewriter = (
  specifier: string,
  moduleUrl: string,
) => string | Promise<string>;

export type ImportMetaResolveArgumentRewriter = (
  argumentSource: string,
  moduleUrl: string,
) => string | Promise<string>;

export type ImportMetaResolveReferenceRewriter = (
  moduleUrl: string,
) => string | Promise<string>;

/** Identify a real unbound CommonJS `module` reference without matching inert text. */
export async function usesUnboundCommonJsModule(source: string): Promise<boolean | null> {
  if (!(ReflectApply(StringPrototypeIncludes, source, ["module"]) as boolean)) return false;
  const program = await parseSource(source);
  if (program === null) return null;

  const { nodeScopes, parents } = buildScopes(program);
  let found = false;
  const visit = (node: ASTNode): void => {
    const scope = nodeScopes.get(node);
    if (
      scope && node.type === "Identifier" && node.name === "module" &&
      resolveBinding(scope, "module") === null && isIdentifierReference(node, parents)
    ) {
      found = true;
      return;
    }
    forEachChild(node, visit);
  };
  visit(program);
  return found;
}

/**
 * Rebind CommonJS require value references to a caller-provided module-local
 * require. Static direct calls remain intact so the bundler can still
 * traverse them.
 */
export async function rewriteUnboundCommonJsDynamicRequire(
  source: string,
  replacementIdentifier: string,
  staticRequireRecorderIdentifier?: string,
): Promise<string | null> {
  try {
    return await rewriteDynamicRequire(
      source,
      replacementIdentifier,
      staticRequireRecorderIdentifier,
    );
  } catch (error) {
    if (isTooComplexError(error)) return null;
    throw error;
  } finally {
    endValueResolution();
  }
}

async function rewriteDynamicRequire(
  source: string,
  replacementIdentifier: string,
  staticRequireRecorderIdentifier?: string,
): Promise<string | null> {
  if (!(ReflectApply(StringPrototypeIncludes, source, ["require"]) as boolean)) return source;
  if (!/^[A-Za-z_$][A-Za-z\d_$]*$/.test(replacementIdentifier)) {
    throw new TypeError("The CommonJS require replacement must be an identifier");
  }
  if (
    staticRequireRecorderIdentifier !== undefined &&
    !/^[A-Za-z_$][A-Za-z\d_$]*$/.test(staticRequireRecorderIdentifier)
  ) {
    throw new TypeError("The CommonJS require recorder must be an identifier");
  }
  const program = await parseSource(source);
  if (program === null) return null;

  startValueResolution();
  const { nodeScopes, parents } = buildScopes(program);
  collectAssignments(program, nodeScopes, parents);
  const replacements: Array<{ start: number; end: number; value: string }> = [];
  const staticCalls: Array<{
    specifier: string;
    replacement: { start: number; end: number; value: string };
  }> = [];
  let hasDynamicRequireReplacement = false;
  const recordStaticCall = (
    call: ASTNode & { start: number; end: number },
    specifier: string,
    expression: string,
  ): void => {
    const replacement = { start: call.start, end: call.end, value: expression };
    staticCalls.push({ specifier, replacement });
    replacements.push(replacement);
  };
  const replaceDynamicCallee = (callee: ASTNode & { start: number; end: number }): void => {
    hasDynamicRequireReplacement = true;
    replacements.push({
      start: callee.start,
      end: callee.end,
      value: replacementIdentifier,
    });
  };
  const staticRequireExpression = (specifier: string): string =>
    `require(${safeStringLiteral(specifier)})`;
  const staticModuleRequireExpression = (specifier: string): string =>
    staticRequireExpression(specifier);
  function readRequireCall(node: ASTNode): { call: ASTNode | undefined; args: ASTNode[] } {
    let callee = node;
    let link = parents.get(callee);
    while (link && TS_EXPRESSION_WRAPPER_TYPES.has(link.parent.type) && link.key === "expression") {
      callee = link.parent;
      link = parents.get(callee);
    }
    const call = link && isCallExpression(link.parent) && link.key === "callee"
      ? link.parent
      : undefined;
    const args = call === undefined ? [] : callArguments(call);
    return { call, args };
  }

  function isUnboundRequireIdentifier(
    node: ASTNode,
    scope: Scope,
  ): node is ASTNode & { start: number; end: number } {
    return node.type === "Identifier" && node.name === "require" &&
      resolveBinding(scope, "require") === null &&
      isIdentifierReference(node, parents) && hasSourceRange(node, source.length);
  }

  function isUnboundModuleRequire(
    node: ASTNode,
    scope: Scope,
  ): node is ASTNode & { start: number; end: number } {
    return (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
      memberPropertyName(node) === "require" && isNode(node.object) &&
      node.object.type === "Identifier" && node.object.name === "module" &&
      resolveBinding(scope, "module") === null && hasSourceRange(node, source.length);
  }

  function recordBoundRequire(
    call: ASTNode | undefined,
    argument: ASTNode & { start: number; end: number },
    boundSpecifier: string,
  ): void {
    if (call !== undefined && hasSourceRange(call, source.length)) {
      recordStaticCall(call, boundSpecifier, staticRequireExpression(boundSpecifier));
    } else {
      replacements.push({
        start: argument.start,
        end: argument.end,
        value: safeStringLiteral(boundSpecifier),
      });
    }
  }

  function rewriteRequireIdentifier(
    node: ASTNode & { start: number; end: number },
    scope: Scope,
  ): void {
    const { call, args } = readRequireCall(node);
    let preserveRequire = args.length === 1 && staticString(args[0]) !== null;
    const directSpecifier = args.length === 1 ? staticString(args[0]) : null;
    if (call !== undefined && directSpecifier !== null && hasSourceRange(call, source.length)) {
      recordStaticCall(call, directSpecifier, staticRequireExpression(directSpecifier));
    } else if (
      !preserveRequire && args.length === 1 && hasSourceRange(args[0]!, source.length)
    ) {
      const boundSpecifier = staticStringFromImmutableBinding(
        args[0]!,
        scope,
        nodeScopes,
        parents,
      );
      if (boundSpecifier !== null) {
        recordBoundRequire(call, args[0]!, boundSpecifier);
        preserveRequire = true;
      }
    }
    if (!preserveRequire) {
      const parent = parents.get(node);
      const shorthand = parent?.parent.type === "ObjectProperty" &&
        parent.key === "value" && parent.parent.shorthand === true;
      hasDynamicRequireReplacement = true;
      replacements.push({
        start: node.start,
        end: node.end,
        value: shorthand ? `require: ${replacementIdentifier}` : replacementIdentifier,
      });
    }
  }

  function rewriteModuleRequire(
    node: ASTNode & { start: number; end: number },
    scope: Scope,
  ): void {
    const { call, args } = readRequireCall(node);
    const directSpecifier = args.length === 1 ? staticString(args[0]) : null;
    if (call !== undefined && directSpecifier !== null && hasSourceRange(call, source.length)) {
      recordStaticCall(call, directSpecifier, staticModuleRequireExpression(directSpecifier));
    } else if (call !== undefined && args.length === 1 && hasSourceRange(call, source.length)) {
      const boundSpecifier = staticStringFromImmutableBinding(
        args[0]!,
        scope,
        nodeScopes,
        parents,
      );
      if (boundSpecifier !== null) {
        recordStaticCall(call, boundSpecifier, staticModuleRequireExpression(boundSpecifier));
      } else {
        replaceDynamicCallee(node);
      }
    } else {
      hasDynamicRequireReplacement = true;
      replacements.push({
        start: node.start,
        end: node.end,
        value: replacementIdentifier,
      });
    }
  }

  const visit = (node: ASTNode): void => {
    const scope = nodeScopes.get(node);
    if (scope && isUnboundRequireIdentifier(node, scope)) rewriteRequireIdentifier(node, scope);
    if (scope && isUnboundModuleRequire(node, scope)) rewriteModuleRequire(node, scope);
    forEachChild(node, visit);
  };
  visit(program);

  if (hasDynamicRequireReplacement && staticRequireRecorderIdentifier !== undefined) {
    for (const call of staticCalls) {
      call.replacement.value = `${replacementIdentifier}(${safeStringLiteral(call.specifier)})`;
    }
  }
  replacements.sort((left, right) => right.start - left.start);
  const rewritten = replacements.reduce(
    (rewritten, replacement) =>
      rewritten.slice(0, replacement.start) + replacement.value +
      rewritten.slice(replacement.end),
    source,
  );
  if (
    !hasDynamicRequireReplacement || staticRequireRecorderIdentifier === undefined ||
    staticCalls.length === 0
  ) {
    return rewritten;
  }
  const registered = new IntrinsicSet<string>();
  const registrations: string[] = [];
  for (const call of staticCalls) {
    if (ReflectApply(SetPrototypeHas, registered, [call.specifier]) as boolean) continue;
    ReflectApply(SetPrototypeAdd, registered, [call.specifier]);
    ReflectApply(ArrayPrototypePush, registrations, [
      `${staticRequireRecorderIdentifier}(${safeStringLiteral(call.specifier)}, () => ${
        staticRequireExpression(call.specifier)
      });`,
    ]);
  }
  const prefix = `${ReflectApply(ArrayPrototypeJoin, registrations, ["\n"]) as string}\n`;
  if (!(ReflectApply(StringPrototypeStartsWith, rewritten, ["#!"]) as boolean)) {
    return prefix + rewritten;
  }
  const lineEnd = ReflectApply(StringPrototypeIndexOf, rewritten, ["\n"]) as number;
  return lineEnd < 0
    ? `${rewritten}\n${prefix}`
    : `${ReflectApply(StringPrototypeSlice, rewritten, [
      0,
      lineEnd + 1,
    ]) as string}${prefix}${ReflectApply(StringPrototypeSlice, rewritten, [
      lineEnd + 1,
    ]) as string}`;
}

function safeStringLiteral(value: string): string {
  const literal = ReflectApply(JSONStringify, IntrinsicJSON, [value]);
  if (typeof literal !== "string") {
    throw new TypeError("String literal serialization failed");
  }
  return literal;
}

interface SourceRange {
  readonly start: number;
  readonly end: number;
}

/** One place a module reads its own location, as a range of its source. */
export type ImportMetaSite =
  | (SourceRange & {
    readonly kind: "resolve-call";
    readonly argument:
      | { readonly kind: "missing" }
      | { readonly kind: "static"; readonly specifier: string }
      | (SourceRange & { readonly kind: "dynamic" });
  })
  | (SourceRange & { readonly kind: "resolve-reference" | "url" | "object" })
  | (SourceRange & { readonly kind: "path"; readonly property: "dirname" | "filename" });

/**
 * Every `import.meta` read in a module, in source order of discovery.
 * `unsupported` marks a read that has no source range to rewrite.
 */
export interface ImportMetaSites {
  readonly sites: readonly ImportMetaSite[];
  readonly unsupported: boolean;
}

/** Finds a module's `import.meta` reads, possibly off the calling thread. */
export type ImportMetaLocator = (source: string) => Promise<ImportMetaSites | null>;

/**
 * Parse a module and list its `import.meta` reads. This is the synchronous
 * CPU part of rewriting them, and its result is plain data, so a server build
 * runs it in an analysis worker. Null when the source cannot be parsed.
 */
export async function locateImportMetaSites(
  source: string,
  parser?: ParseOnlyParser,
): Promise<ImportMetaSites | null> {
  // Locating a read does not approve the source, and the modules of a
  // published package are JavaScript, so the JavaScript readings apply.
  const program = await parseSource(source, { javaScript: true }, parser);
  if (program === null) return null;

  const sites: ImportMetaSite[] = [];
  let unsupported = false;

  function locateResolveCall(node: ASTNode): void {
    if (!hasSourceRange(node, source.length)) {
      unsupported = true;
      return;
    }
    const { start, end } = node;
    const args = callArguments(node);
    const argument = args.length === 1 ? args[0] : undefined;
    if (argument === undefined) {
      sites.push({ kind: "resolve-call", start, end, argument: { kind: "missing" } });
      return;
    }
    const specifier = staticString(argument);
    if (specifier !== null) {
      sites.push({ kind: "resolve-call", start, end, argument: { kind: "static", specifier } });
    } else if (hasSourceRange(argument, source.length)) {
      sites.push({
        kind: "resolve-call",
        start,
        end,
        argument: { kind: "dynamic", start: argument.start, end: argument.end },
      });
    } else {
      unsupported = true;
    }
  }

  const visit = (node: ASTNode): void => {
    if (
      isCallExpression(node) && isNode(node.callee) &&
      isImportMetaResolve(node.callee)
    ) {
      locateResolveCall(node);
      return;
    }
    if (isImportMetaResolve(node)) {
      if (hasSourceRange(node, source.length)) {
        sites.push({ kind: "resolve-reference", start: node.start, end: node.end });
      } else {
        unsupported = true;
      }
      return;
    }
    if (isImportMetaUrl(node) && hasSourceRange(node, source.length)) {
      sites.push({ kind: "url", start: node.start, end: node.end });
      return;
    }
    const property = importMetaPathProperty(node);
    if (property !== null && hasSourceRange(node, source.length)) {
      sites.push({ kind: "path", start: node.start, end: node.end, property });
      return;
    }
    if (isImportMeta(node) && hasSourceRange(node, source.length)) {
      sites.push({ kind: "object", start: node.start, end: node.end });
      return;
    }
    forEachChild(node, visit);
  };
  visit(program);
  return { sites, unsupported };
}

function locateImportMetaSitesInProcess(source: string): Promise<ImportMetaSites | null> {
  return locateImportMetaSites(source);
}

function rangeFits(range: SourceRange, sourceLength: number): boolean {
  return Number.isInteger(range.start) && Number.isInteger(range.end) &&
    range.start >= 0 && range.start <= range.end && range.end <= sourceLength;
}

/**
 * A located site is rewritten by slicing the source at its range, so a range
 * outside the source is refused whatever produced it.
 */
function importMetaSitesFit(located: ImportMetaSites, sourceLength: number): boolean {
  for (let index = 0; index < located.sites.length; index++) {
    const site = located.sites[index] as ImportMetaSite;
    if (!rangeFits(site, sourceLength)) return false;
    if (
      site.kind === "resolve-call" && site.argument.kind === "dynamic" &&
      !rangeFits(site.argument, sourceLength)
    ) return false;
  }
  return true;
}

/**
 * Bind location-sensitive import metadata to its declaring module before
 * bundling, without touching inert source text.
 */
export async function rewriteImportMetaLocations(
  source: string,
  moduleUrl: string,
  resolveSpecifier?: ImportMetaSpecifierResolver,
  rewriteResolveCall?: ImportMetaResolveCallRewriter,
  rewriteResolveArgument?: ImportMetaResolveArgumentRewriter,
  rewriteResolveReference?: ImportMetaResolveReferenceRewriter,
  locate: ImportMetaLocator = locateImportMetaSitesInProcess,
): Promise<string | null> {
  if (!(ReflectApply(StringPrototypeIncludes, source, [IMPORT_KEYWORD]) as boolean)) return source;
  const importIndex = ReflectApply(StringPrototypeIndexOf, source, [IMPORT_KEYWORD]) as number;
  if (
    !(ReflectApply(StringPrototypeIncludes, source, [
      META_KEYWORD,
      importIndex + IMPORT_KEYWORD.length,
    ]) as boolean)
  ) return source;
  const located = await locate(source);
  if (located === null || !importMetaSitesFit(located, source.length)) return null;

  const replacements: Array<{ start: number; end: number; value: string }> = [];
  const pendingResolutions: Array<{
    start: number;
    end: number;
    specifier: string;
  }> = [];
  const pendingResolveCallRewrites: Array<{
    start: number;
    end: number;
    replacement: string | null | Promise<string | null>;
  }> = [];
  let unsupportedResolve = located.unsupported;
  function rewriteMissingImportMetaArgument(node: SourceRange): void {
    if (rewriteResolveCall) {
      pendingResolveCallRewrites.push({
        start: node.start,
        end: node.end,
        replacement: rewriteResolveCall("undefined", moduleUrl),
      });
    } else if (rewriteResolveArgument) {
      pendingResolveCallRewrites.push({
        start: node.start,
        end: node.end,
        replacement: rewriteResolveArgument("undefined", moduleUrl),
      });
    } else {
      unsupportedResolve = true;
    }
  }

  function rewriteDynamicImportMetaArgument(node: SourceRange, argument: SourceRange): void {
    if (!rewriteResolveArgument) {
      unsupportedResolve = true;
      return;
    }
    const argumentSource = source.slice(argument.start, argument.end);
    pendingResolveCallRewrites.push({
      start: node.start,
      end: node.end,
      replacement: (async () => {
        const rewrittenArgument = await rewriteImportMetaLocations(
          argumentSource,
          moduleUrl,
          resolveSpecifier,
          rewriteResolveCall,
          rewriteResolveArgument,
          rewriteResolveReference,
          locate,
        );
        if (rewrittenArgument === null) return null;
        return await rewriteResolveArgument(rewrittenArgument, moduleUrl);
      })(),
    });
  }

  function rewriteStaticImportMetaArgument(node: SourceRange, specifier: string): void {
    if (rewriteResolveCall) {
      pendingResolveCallRewrites.push({
        start: node.start,
        end: node.end,
        replacement: rewriteResolveCall(specifier, moduleUrl),
      });
    } else if (resolveSpecifier) {
      pendingResolutions.push({
        start: node.start,
        end: node.end,
        specifier,
      });
    } else {
      const resolved = resolveImportMetaUrlSpecifier(specifier, moduleUrl);
      if (resolved === null) {
        unsupportedResolve = true;
      } else {
        replacements.push({
          start: node.start,
          end: node.end,
          value: safeStringLiteral(resolved),
        });
      }
    }
  }

  function rewriteImportMetaObject(node: SourceRange): void {
    if (!rewriteResolveReference) {
      unsupportedResolve = true;
      return;
    }
    pendingResolveCallRewrites.push({
      start: node.start,
      end: node.end,
      replacement: (async () => {
        const resolve = await rewriteResolveReference(moduleUrl);
        return `({ __proto__: null, url: ${safeStringLiteral(moduleUrl)}, dirname: ${
          importMetaPathValue(moduleUrl, "dirname")
        }, filename: ${importMetaPathValue(moduleUrl, "filename")}, resolve: ${resolve} })`;
      })(),
    });
  }

  function appendImportMetaCallReplacements(rewrittenCalls: Array<string | null>): boolean {
    for (let index = 0; index < pendingResolveCallRewrites.length; index++) {
      const request = pendingResolveCallRewrites[index];
      const replacement = rewrittenCalls[index];
      if (request === undefined || replacement === undefined || replacement === null) return false;
      replacements.push({
        start: request.start,
        end: request.end,
        value: replacement,
      });
    }
    return true;
  }

  for (let index = 0; index < located.sites.length; index++) {
    const site = located.sites[index] as ImportMetaSite;
    if (site.kind === "resolve-call") {
      if (site.argument.kind === "missing") rewriteMissingImportMetaArgument(site);
      else if (site.argument.kind === "static") {
        rewriteStaticImportMetaArgument(site, site.argument.specifier);
      } else rewriteDynamicImportMetaArgument(site, site.argument);
    } else if (site.kind === "resolve-reference") {
      if (rewriteResolveReference) {
        pendingResolveCallRewrites.push({
          start: site.start,
          end: site.end,
          replacement: rewriteResolveReference(moduleUrl),
        });
      } else {
        unsupportedResolve = true;
      }
    } else if (site.kind === "url") {
      replacements.push({
        start: site.start,
        end: site.end,
        value: safeStringLiteral(moduleUrl),
      });
    } else if (site.kind === "path") {
      replacements.push({
        start: site.start,
        end: site.end,
        value: importMetaPathValue(moduleUrl, site.property),
      });
    } else {
      rewriteImportMetaObject(site);
    }
  }
  if (unsupportedResolve) return null;

  if (rewriteResolveCall || rewriteResolveArgument || rewriteResolveReference) {
    const rewrittenCalls = await Promise.all(
      pendingResolveCallRewrites.map(({ replacement }) => replacement),
    );
    if (!appendImportMetaCallReplacements(rewrittenCalls)) return null;
  }

  if (resolveSpecifier) {
    const resolvedSpecifiers = await Promise.all(
      pendingResolutions.map(({ specifier }) => resolveSpecifier(specifier, moduleUrl)),
    );
    for (let index = 0; index < pendingResolutions.length; index++) {
      const resolved = resolvedSpecifiers[index];
      const request = pendingResolutions[index];
      if (resolved === null || resolved === undefined || request === undefined) return null;
      replacements.push({
        start: request.start,
        end: request.end,
        value: safeStringLiteral(resolved),
      });
    }
  }

  replacements.sort((left, right) => right.start - left.start);
  return replacements.reduce(
    (rewritten, replacement) =>
      rewritten.slice(0, replacement.start) + replacement.value +
      rewritten.slice(replacement.end),
    source,
  );
}

function importMetaPathValue(moduleUrl: string, property: "dirname" | "filename"): string {
  try {
    const url = new URL(moduleUrl);
    if (url.protocol !== "file:") return "undefined";
    const filename = pathHelper.fromFileUrl(url);
    return safeStringLiteral(property === "dirname" ? pathHelper.dirname(filename) : filename);
  } catch {
    return "undefined";
  }
}

function resolveImportMetaUrlSpecifier(specifier: string, moduleUrl: string): string | null {
  if (
    !LOCAL_MODULE_SPECIFIER.test(specifier) && !specifier.startsWith("/") &&
    !/^[A-Za-z][A-Za-z\d+.-]*:/.test(specifier)
  ) return null;
  try {
    return new URL(specifier, moduleUrl).href;
  } catch {
    return null;
  }
}

function hasSourceRange(
  node: ASTNode,
  sourceLength: number,
): node is ASTNode & { start: number; end: number } {
  return Number.isSafeInteger(node.start) && Number.isSafeInteger(node.end) &&
    (node.start as number) >= 0 && (node.end as number) >= (node.start as number) &&
    (node.end as number) <= sourceLength;
}

function createScope(parent: Scope | null, kind: Scope["kind"]): Scope {
  return { parent, kind, bindings: new Map(), prototypeIntegrityUnknown: false };
}

function programScope(scope: Scope): Scope {
  let current = scope;
  while (current.parent !== null) current = current.parent;
  return current;
}

const PROTOTYPE_INTEGRITY_PROPERTIES = new Set(["constructor", "prototype", "__proto__"]);

/**
 * A value a prototype mutation can be attributed to without a binding: a
 * fresh literal, function or class is the mutated object itself, so marking
 * the binding that holds it is enough. Anything else (a member read, a call
 * or constructor result, a conditional) may alias an object this walk never
 * sees; a constructor can return any existing object.
 */
function isAttributableMutationValue(expression: ASTNode): boolean {
  return expression.type === "ObjectExpression" ||
    INTRINSIC_NON_CALLABLE_LITERAL_TYPES.has(expression.type) ||
    isLocalFunctionValue(expression) || expression.type === "ClassDeclaration" ||
    expression.type === "ClassExpression";
}

function forEachArrayPatternElement(node: ASTNode, visit: (element: ASTNode) => void): void {
  if (Array.isArray(node.elements)) {
    for (const element of node.elements) {
      if (isNode(element)) visit(element);
    }
  }
}

function forEachObjectPatternTarget(node: ASTNode, visit: (target: ASTNode) => void): void {
  if (Array.isArray(node.properties)) {
    for (const property of node.properties) {
      if (!isNode(property)) continue;
      const target = property.type === "RestElement"
        ? patternChild(property.argument)
        : bindingNodeForObjectPatternProperty(property);
      if (target) visit(target);
    }
  }
}

/** Visit every leaf target (identifier or member) an assignment pattern writes to. */
function forEachAssignmentTarget(pattern: ASTNode, visit: (target: ASTNode) => void): void {
  const node = unwrapExpression(pattern);
  switch (node.type) {
    case "AssignmentPattern":
      if (isNode(node.left)) forEachAssignmentTarget(node.left, visit);
      return;
    case "RestElement":
      if (isNode(node.argument)) forEachAssignmentTarget(node.argument, visit);
      return;
    case "ArrayPattern":
      forEachArrayPatternElement(node, (element) => forEachAssignmentTarget(element, visit));
      return;
    case "ObjectPattern":
      forEachObjectPatternTarget(node, (target) => forEachAssignmentTarget(target, visit));
      return;
    default:
      visit(node);
  }
}

/** A computed key that can never spell a property name: a symbol or a number. */
function computedKeyCannotSpellName(
  target: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  return target.computed === true && isNode(target.property) &&
    (isDefinitelySymbolValue(target.property, scope, nodeScopes) ||
      isDefinitelyNumericValue(target.property, scope, nodeScopes));
}

const PROPERTY_DEFINING_INTRINSICS: ReadonlyArray<readonly [string, string, "single" | "map"]> = [
  ["Object", "defineProperty", "single"],
  ["Reflect", "defineProperty", "single"],
  ["Reflect", "set", "single"],
  ["Object", "defineProperties", "map"],
  ["Object", "assign", "map"],
];

/**
 * Bookkeeping for proofs over bindings whose initializers reference each
 * other. `active` maps each binding on the current traversal path to its
 * depth, `proven` memoizes finished bindings so repeated aliases stay linear,
 * and `lowestAssumed` records the shallowest depth a cycle assumption referred
 * to, so a result that leaned on a binding still being proven is not cached.
 */
interface BindingProofContext {
  readonly active: Map<Binding, number>;
  readonly proven: Map<Binding, boolean>;
  lowestAssumed: number;
}

function createBindingProofContext(): BindingProofContext {
  return { active: new Map(), proven: new Map(), lowestAssumed: Infinity };
}

/**
 * Prove a property of `binding`, resolving a cycle back to a binding on the
 * active path to `onCycle` (true for coinductive proofs such as numeric-ness,
 * where a self-reference is fine when every other initializer qualifies;
 * false where a cycle must fail closed).
 */
function proveBinding(
  context: BindingProofContext,
  binding: Binding,
  onCycle: boolean,
  prove: () => boolean,
): boolean {
  countResolutionSteps();
  const cached = context.proven.get(binding);
  if (cached !== undefined) return cached;
  const index = context.active.get(binding);
  if (index !== undefined) {
    context.lowestAssumed = Math.min(context.lowestAssumed, index);
    return onCycle;
  }
  const depth = context.active.size;
  context.active.set(binding, depth);
  const result = prove();
  context.active.delete(binding);
  if (context.lowestAssumed >= depth) {
    context.proven.set(binding, result);
    context.lowestAssumed = Infinity;
  }
  return result;
}

function isSinglePropertyIntegrityWrite(
  keyNode: ASTNode | undefined,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  if (keyNode === undefined) return true;
  const key = staticString(keyNode);
  if (key === null) {
    // A numeric or symbol key cannot spell `constructor`; any other unreadable key may.
    return !(isDefinitelySymbolValue(keyNode, scope, nodeScopes) ||
      isDefinitelyNumericValue(keyNode, scope, nodeScopes));
  }
  return PROTOTYPE_INTEGRITY_PROPERTIES.has(key);
}

function literalDefinesIntegrityProperty(literal: ASTNode): boolean {
  for (const property of literal.properties as unknown[]) {
    if (!isNode(property)) continue;
    if (property.type === "SpreadElement") return true;
    const key = staticPropertyKey(property);
    if (key === null) return true;
    // A non-computed `__proto__:` sets the literal's prototype and is not copied.
    // A computed `["__proto__"]` is an own property that invokes the target's setter.
    if (key === "__proto__" && property.computed !== true) continue;
    if (PROTOTYPE_INTEGRITY_PROPERTIES.has(key)) return true;
  }
  return false;
}

function copiedSourcesDefineIntegrityProperty(
  args: ASTNode[],
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  const resolved = new Map<Binding, ASTNode[] | null>();
  for (const source of args.slice(1)) {
    // An unreadable source may carry any own property, whatever the target is.
    const literals = copiedObjectLiterals(source, scope, nodeScopes, resolved);
    if (literals === null) return true;
    for (const literal of literals) {
      if (literalDefinesIntegrityProperty(literal)) return true;
    }
  }
  return false;
}

/**
 * Whether the call defines `constructor`, `prototype` or `__proto__` (or a
 * key this analysis cannot read) on some object through `Object.defineProperty`,
 * `Reflect.defineProperty`, `Object.defineProperties` or `Object.assign`.
 * Such a call can replace an intrinsic's `constructor` the same way an
 * assignment can, so it counts as a prototype-integrity write.
 */
function isPropertyDefiningIntegrityWrite(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  if (!isCallExpression(node) || !isNode(node.callee)) return false;
  for (const [objectName, method, shape] of PROPERTY_DEFINING_INTRINSICS) {
    const args = argumentsForResolvedCall(
      node,
      (callee) => resolvesToGlobalIntrinsicMember(callee, objectName, method, scope, nodeScopes),
      scope,
      nodeScopes,
    );
    if (args === undefined) continue;
    if (args === null) return true;
    if (shape === "single") {
      if (isSinglePropertyIntegrityWrite(args[1], scope, nodeScopes)) return true;
      continue;
    }
    if (copiedSourcesDefineIntegrityProperty(args, scope, nodeScopes)) return true;
  }
  return false;
}

/**
 * The object literals a property-copy source evaluates to, following a
 * binding's initializers, or null when the source may carry own properties
 * this analysis cannot read (a parameter, a member read, a loop-assigned or
 * cyclic binding). `resolved` memoizes bindings; a cycle resolves to null.
 */
function copiedObjectLiterals(
  source: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  resolved: Map<Binding, ASTNode[] | null>,
): ASTNode[] | null {
  const expression = unwrapExpression(source);
  if (expression.type === "ObjectExpression") {
    return Array.isArray(expression.properties) ? [expression] : null;
  }
  if (expression.type !== "Identifier" || typeof expression.name !== "string") return null;
  const binding = resolveBinding(scope, expression.name);
  if (
    binding === null || binding.hasUnknownIncomingValue || binding.loopAssigned ||
    binding.memberInitializers.length > 0 || binding.initializers.length === 0
  ) return null;
  if (resolved.has(binding)) return resolved.get(binding) ?? null;
  resolved.set(binding, null);
  // Aliases that name the same literal through several initializers must
  // not multiply it, or a chain of them grows exponentially.
  const literals = new Set<ASTNode>();
  for (const initializer of binding.initializers) {
    const found = copiedObjectLiterals(
      initializer,
      nodeScopes.get(initializer) ?? binding.scope,
      nodeScopes,
      resolved,
    );
    if (found === null) return null;
    for (const literal of found) literals.add(literal);
  }
  const unique = [...literals];
  resolved.set(binding, unique);
  return unique;
}

/**
 * Whether the node writes to, or deletes, `x.constructor`, `x.prototype`,
 * `x.__proto__`, or a computed member whose key may spell one of them, through
 * a plain assignment, a destructuring pattern, a loop head, `delete`, or a
 * property-defining intrinsic call. Indexed writes with a provably numeric or
 * symbol key (`arr[i] = v`) are not such writes.
 */
function isPrototypeIntegrityWrite(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  if (isPropertyDefiningIntegrityWrite(node, scope, nodeScopes)) return true;
  let pattern: unknown;
  if (node.type === "AssignmentExpression") pattern = node.left;
  else if (node.type === "UnaryExpression" && node.operator === "delete") pattern = node.argument;
  else if (
    (node.type === "ForInStatement" || node.type === "ForOfStatement") &&
    isNode(node.left) && node.left.type !== "VariableDeclaration"
  ) pattern = node.left;
  else return false;
  if (!isNode(pattern)) return false;
  let found = false;
  forEachAssignmentTarget(pattern, (target) => {
    if (!isMemberExpressionWithObject(target)) return;
    const property = memberPropertyName(target);
    if (
      PROTOTYPE_INTEGRITY_PROPERTIES.has(property ?? "") ||
      (target.computed === true && property === null &&
        !computedKeyCannotSpellName(target, scope, nodeScopes))
    ) found = true;
  });
  return found;
}

function ensureBinding(scope: Scope, name: string): Binding {
  const existing = scope.bindings.get(name);
  if (existing) return existing;
  const binding: Binding = {
    scope,
    initializers: [],
    propertySources: [],
    propertyInitializers: [],
    memberInitializers: [],
    workerObjectInitializers: [],
    hasAliasAssignment: false,
    loopAssigned: false,
    hasUnknownIncomingValue: false,
    prototypeMutated: false,
    enumerableProtoPropertyDefined: false,
    processModuleObjectImport: false,
    processExecveImport: false,
    processGetBuiltinModuleImport: false,
  };
  scope.bindings.set(name, binding);
  return binding;
}

function patternChild(node: unknown): ASTNode | undefined {
  return isNode(node) ? node : undefined;
}

/** Visit every identifier a binding pattern (or plain identifier) assigns to. */
function forEachPatternIdentifier(pattern: ASTNode, visit: (name: string) => void): void {
  const node = unwrapExpression(pattern);
  switch (node.type) {
    case "Identifier":
      if (typeof node.name === "string") visit(node.name);
      return;
    case "AssignmentPattern":
      if (isNode(node.left)) forEachPatternIdentifier(node.left, visit);
      return;
    case "RestElement":
      if (isNode(node.argument)) forEachPatternIdentifier(node.argument, visit);
      return;
    case "ArrayPattern":
      forEachArrayPatternElement(node, (element) => forEachPatternIdentifier(element, visit));
      return;
    case "ObjectPattern":
      forEachObjectPatternTarget(node, (target) => forEachPatternIdentifier(target, visit));
      return;
    case "TSParameterProperty":
      if (isNode(node.parameter)) forEachPatternIdentifier(node.parameter, visit);
      return;
  }
}

/** Register a parameter pattern and mark its bindings as caller-supplied. */
function registerParameterPattern(scope: Scope, pattern: ASTNode | undefined): void {
  if (!pattern) return;
  registerPattern(scope, pattern);
  forEachPatternIdentifier(pattern, (name) => {
    ensureBinding(scope, name).hasUnknownIncomingValue = true;
  });
}

function registerPattern(scope: Scope, pattern: ASTNode | null | undefined): void {
  if (!pattern) return;
  switch (pattern.type) {
    case "Identifier": {
      const name = pattern.name;
      if (typeof name === "string") ensureBinding(scope, name);
      return;
    }
    case "AssignmentPattern":
      registerPattern(scope, patternChild(pattern.left));
      return;
    case "RestElement":
      registerPattern(scope, patternChild(pattern.argument));
      return;
    case "ArrayPattern": {
      registerArrayPattern(scope, pattern);
      return;
    }
    case "ObjectPattern": {
      registerObjectPattern(scope, pattern);
      return;
    }
    case "TSParameterProperty":
      registerPattern(scope, patternChild(pattern.parameter));
  }
}

function registerArrayPattern(scope: Scope, pattern: ASTNode): void {
  const elements = pattern.elements;
  if (!Array.isArray(elements)) return;
  for (const element of elements) {
    registerPattern(scope, patternChild(element));
  }
}

function registerObjectPattern(scope: Scope, pattern: ASTNode): void {
  const properties = pattern.properties;
  if (!Array.isArray(properties)) return;
  for (const property of properties) {
    if (!isNode(property)) continue;
    registerPattern(scope, bindingNodeForObjectPatternProperty(property));
  }
}

function bindingNodeForObjectPatternProperty(property: ASTNode): ASTNode | undefined {
  if (property.type === "RestElement") return patternChild(property.argument);
  return patternChild(property.value);
}

function staticPropertyKey(property: ASTNode): string | null {
  if (!isNode(property.key)) return null;
  if (property.computed === true) return staticString(property.key);
  if (property.key.type === "Identifier" && typeof property.key.name === "string") {
    return property.key.name;
  }
  return staticString(property.key);
}

function expressionBranches(expression: ASTNode): readonly [ASTNode, ASTNode] | null {
  if (
    expression.type === "ConditionalExpression" && isNode(expression.consequent) &&
    isNode(expression.alternate)
  ) {
    return [expression.consequent, expression.alternate];
  }
  if (
    expression.type === "LogicalExpression" && isNode(expression.left) && isNode(expression.right)
  ) {
    return [expression.left, expression.right];
  }
  return null;
}

function registerDestructuringAliases(
  scope: Scope,
  pattern: ASTNode,
  objectInitializer: ASTNode,
): void {
  if (pattern.type !== "ObjectPattern" || !Array.isArray(pattern.properties)) return;
  for (const property of pattern.properties) {
    if (!isNode(property) || property.type !== "ObjectProperty" || !isNode(property.key)) continue;
    const propertyName = staticPropertyKey(property);
    if (!isNode(property.value)) continue;
    let value = property.value;
    if (value.type === "AssignmentPattern" && isNode(value.left)) value = value.left;
    if (value.type !== "Identifier" || typeof value.name !== "string") continue;
    const binding = ensureBinding(scope, value.name);
    binding.memberInitializers.push({ objectInitializer, propertyName });
    if (propertyName === "Worker") binding.workerObjectInitializers.push(objectInitializer);
  }
}

function collectDestructuringAliasAssignments(
  scope: Scope,
  pattern: ASTNode,
  objectInitializer: ASTNode,
): void {
  if (pattern.type !== "ObjectPattern" || !Array.isArray(pattern.properties)) return;
  for (const property of pattern.properties) {
    if (!isNode(property) || property.type !== "ObjectProperty" || !isNode(property.value)) {
      continue;
    }
    let value = property.value;
    if (value.type === "AssignmentPattern" && isNode(value.left)) value = value.left;
    if (value.type !== "Identifier" || typeof value.name !== "string") continue;
    const binding = resolveBinding(scope, value.name);
    if (binding === null) continue;
    binding.hasAliasAssignment = true;
    const propertyName = staticPropertyKey(property);
    binding.memberInitializers.push({ objectInitializer, propertyName });
    if (propertyName === "Worker") binding.workerObjectInitializers.push(objectInitializer);
  }
}

function arrayDestructuringInitializer(
  arrayInitializer: ASTNode,
  index: number | null,
): ASTNode {
  return {
    type: "MemberExpression",
    object: arrayInitializer,
    property: index === null
      ? { type: "Identifier", name: "__veryfront_unknown_array_index" }
      : { type: "StringLiteral", value: String(index) },
    computed: true,
  };
}

function recordIdentifierInitializer(
  scope: Scope,
  pattern: ASTNode,
  initializer: ASTNode,
  assignment: boolean,
): void {
  const binding = assignment
    ? resolveBinding(scope, pattern.name as string)
    : ensureBinding(scope, pattern.name as string);
  if (binding === null) return;
  binding.hasAliasAssignment ||= assignment;
  binding.initializers.push(initializer);
}

function recordPatternInitializer(
  scope: Scope,
  pattern: ASTNode,
  initializer: ASTNode,
  assignment: boolean,
): void {
  if (pattern.type === "Identifier" && typeof pattern.name === "string") {
    recordIdentifierInitializer(scope, pattern, initializer, assignment);
    return;
  }
  if (pattern.type === "AssignmentPattern" && isNode(pattern.left)) {
    recordPatternInitializer(scope, pattern.left, initializer, assignment);
    if (isNode(pattern.right)) {
      recordPatternInitializer(scope, pattern.left, pattern.right, assignment);
    }
    return;
  }
  if (pattern.type === "RestElement" && isNode(pattern.argument)) {
    recordPatternInitializer(scope, pattern.argument, initializer, assignment);
    return;
  }
  if (pattern.type === "ObjectPattern") {
    if (assignment) collectDestructuringAliasAssignments(scope, pattern, initializer);
    else registerDestructuringAliases(scope, pattern, initializer);
    return;
  }
  if (pattern.type !== "ArrayPattern") return;
  recordArrayPatternInitializers(scope, pattern, initializer, assignment);
}

function recordArrayPatternInitializers(
  scope: Scope,
  pattern: ASTNode,
  initializer: ASTNode,
  assignment: boolean,
): void {
  if (!Array.isArray(pattern.elements)) return;
  pattern.elements.forEach((element, index) => {
    if (!isNode(element)) return;
    const elementInitializer = arrayDestructuringInitializer(
      initializer,
      element.type === "RestElement" ? null : index,
    );
    recordPatternInitializer(scope, element, elementInitializer, assignment);
  });
}

function nearestFunctionScope(scope: Scope): Scope {
  for (let candidate: Scope | null = scope; candidate; candidate = candidate.parent) {
    if (candidate.kind === "function" || candidate.kind === "program") return candidate;
  }
  return scope;
}

function isFunction(node: ASTNode): boolean {
  return [
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunctionExpression",
    "ObjectMethod",
    "ClassMethod",
    "ClassPrivateMethod",
  ].includes(node.type);
}

function registerRuntimeDeclaration(scope: Scope, node: ASTNode): void {
  if (
    (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") &&
    node.declare !== true && isNode(node.id)
  ) {
    registerPattern(scope, node.id);
    // The declaration is the binding's value: computed property reads off it
    // reach Function through `constructor`, so the binding must remember it
    // is callable.
    if (node.id.type === "Identifier" && typeof node.id.name === "string") {
      ensureBinding(scope, node.id.name).initializers.push(node);
    }
    return;
  }
  if (
    (node.type === "TSEnumDeclaration" || node.type === "TSModuleDeclaration") &&
    node.declare !== true && isNode(node.id)
  ) {
    registerPattern(scope, node.id);
  }
}

function blockCreatesScope(node: ASTNode): boolean {
  return node.type === "BlockStatement" || node.type === "SwitchStatement" ||
    node.type === "StaticBlock" || node.type === "ForStatement" ||
    node.type === "ForInStatement" || node.type === "ForOfStatement" ||
    node.type === "TSModuleBlock";
}

function createNodeScope(node: ASTNode, incomingScope: Scope, root: Scope): Scope {
  if (node.type === "Program") return root;
  if (isFunction(node)) return createScope(incomingScope, "function");
  if (blockCreatesScope(node)) return createScope(incomingScope, "block");
  if (node.type === "CatchClause") return createScope(incomingScope, "catch");
  if (node.type === "ClassExpression") return createScope(incomingScope, "class");
  return incomingScope;
}

function registerNamedExpressionBinding(scope: Scope, node: ASTNode): void {
  if (!isNode(node.id)) return;
  registerPattern(scope, node.id);
  if (node.id.type === "Identifier" && typeof node.id.name === "string") {
    ensureBinding(scope, node.id.name).initializers.push(node);
  }
}

function registerScopeLocalBindings(scope: Scope, node: ASTNode): void {
  if (isFunction(node)) {
    // A named function expression binds its own name inside its body. The
    // value is the function itself, so record it: a proof that walks the
    // binding's initializers must see a callable, not only a later reassignment.
    if (node.type === "FunctionExpression") registerNamedExpressionBinding(scope, node);
    const params = node.params;
    if (Array.isArray(params)) {
      for (const parameter of params) registerParameterPattern(scope, patternChild(parameter));
    }
    return;
  }
  if (node.type === "CatchClause") {
    registerParameterPattern(scope, patternChild(node.param));
    return;
  }
  if (node.type === "ClassExpression") {
    // Same as a named function expression: the class is its own name's value.
    registerNamedExpressionBinding(scope, node);
  }
}

function registerImportBindings(scope: Scope, node: ASTNode): void {
  if (node.type !== "ImportDeclaration" || node.importKind === "type") return;
  const specifiers = node.specifiers;
  if (!Array.isArray(specifiers)) return;
  const moduleSpecifier = isNode(node.source)
    ? staticString(node.source)?.toLowerCase()
    : undefined;
  for (const specifier of specifiers) {
    if (isNode(specifier) && specifier.importKind !== "type" && isNode(specifier.local)) {
      registerPattern(scope, specifier.local);
      if (
        moduleSpecifier !== undefined && PROCESS_MODULE_SPECIFIERS.has(moduleSpecifier) &&
        specifier.local.type === "Identifier" && typeof specifier.local.name === "string"
      ) {
        const binding = ensureBinding(scope, specifier.local.name);
        const importedName = importedBindingName(specifier);
        binding.processModuleObjectImport ||= importedName === null || importedName === "default" ||
          importedName === "process";
        binding.processExecveImport ||= importedName === "execve";
        binding.processGetBuiltinModuleImport ||= importedName === "getBuiltinModule";
      }
    }
  }
}

function importedBindingName(specifier: ASTNode): string | null {
  if (
    specifier.type === "ImportDefaultSpecifier" || specifier.type === "ImportNamespaceSpecifier"
  ) {
    return null;
  }
  if (!isNode(specifier.imported)) return null;
  if (specifier.imported.type === "Identifier" && typeof specifier.imported.name === "string") {
    return specifier.imported.name;
  }
  return staticString(specifier.imported);
}

function registerVariableBinding(
  scope: Scope,
  node: ASTNode,
  parent: ASTNode | undefined,
  visitChildren: () => void,
): boolean {
  if (node.type !== "VariableDeclarator") return false;
  const declaration = parent?.type === "VariableDeclaration" ? parent : undefined;
  if (declaration?.declare === true) {
    visitChildren();
    return true;
  }
  const bindingScope = declaration?.kind === "var" ? nearestFunctionScope(scope) : scope;
  const id = patternChild(node.id);
  registerPattern(bindingScope, id);
  if (id !== undefined && isNode(node.init)) {
    recordPatternInitializer(bindingScope, id, node.init, false);
  }
  return false;
}

function buildScopes(program: ASTNode): {
  root: Scope;
  nodeScopes: WeakMap<ASTNode, Scope>;
  parents: WeakMap<ASTNode, ParentLink>;
} {
  const root = createScope(null, "program");
  const nodeScopes = new WeakMap<ASTNode, Scope>();
  const parents = new WeakMap<ASTNode, ParentLink>();

  const visit = (
    node: ASTNode,
    incomingScope: Scope,
    parent?: ASTNode,
    key?: string,
  ): void => {
    if (parent && key) parents.set(node, { parent, key });

    registerRuntimeDeclaration(incomingScope, node);
    const scope = createNodeScope(node, incomingScope, root);
    registerScopeLocalBindings(scope, node);

    nodeScopes.set(node, scope);

    registerImportBindings(scope, node);
    if (
      node.type === "TSImportEqualsDeclaration" && node.importKind !== "type" &&
      isNode(node.id)
    ) {
      registerPattern(scope, node.id);
      if (
        node.id.type === "Identifier" && typeof node.id.name === "string" &&
        isNode(node.moduleReference)
      ) {
        const binding = ensureBinding(scope, node.id.name);
        if (
          node.moduleReference.type === "TSExternalModuleReference" &&
          isNode(node.moduleReference.expression)
        ) {
          binding.processModuleObjectImport ||= isProcessModuleSpecifier(
            staticString(node.moduleReference.expression),
          );
        } else {
          binding.initializers.push(node.moduleReference);
        }
      }
    }
    const handled = registerVariableBinding(
      scope,
      node,
      parent,
      () => forEachChild(node, (child, childKey) => visit(child, scope, node, childKey)),
    );
    if (handled) {
      return;
    }

    forEachChild(node, (child, childKey) => visit(child, scope, node, childKey));
  };

  visit(program, root);
  return { root, nodeScopes, parents };
}

function resolveBinding(scope: Scope, name: string): Binding | null {
  for (let candidate: Scope | null = scope; candidate; candidate = candidate.parent) {
    const binding = candidate.bindings.get(name);
    if (binding) return binding;
  }
  return null;
}

function markLoopAssignedBindings(scope: Scope, left: ASTNode): void {
  // A `var` loop declaration reuses any outer binding of the same name, so
  // declared targets are marked exactly like assigned ones.
  let targets: Array<ASTNode | undefined>;
  if (left.type === "VariableDeclaration") {
    targets = (Array.isArray(left.declarations) ? left.declarations : [])
      .map((declarator) => isNode(declarator) ? patternChild(declarator.id) : undefined);
  } else {
    targets = [left];
  }
  for (const target of targets) {
    if (!target) continue;
    forEachPatternIdentifier(target, (name) => {
      const binding = resolveBinding(scope, name);
      if (binding !== null) binding.loopAssigned = true;
    });
  }
}

function collectAssignments(
  program: ASTNode,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
): void {
  // First record every alias assignment as an initializer, so a prototype
  // mutation is resolved through aliases wherever the assignment sits in the
  // source, not only when it happens to precede the mutating call.
  const collectAliasAssignments = (node: ASTNode): void => {
    const scope = nodeScopes.get(node) as Scope;
    if (
      node.type === "AssignmentExpression" &&
      ALIAS_ASSIGNMENT_OPERATORS.has(String(node.operator)) &&
      isNode(node.left) && isNode(node.right)
    ) {
      // `(k as any) = v` assigns `k`; strip the wrappers so the value is
      // recorded against the binding the proofs later consult.
      const left = unwrapExpression(node.left);
      if (
        left.type === "Identifier" || left.type === "ObjectPattern" ||
        left.type === "ArrayPattern"
      ) {
        recordPatternInitializer(scope, left, node.right, true);
      } else if (isMemberExpressionWithObject(left)) {
        recordPropertyInitializer(
          left.object,
          scope,
          {
            propertyName: memberPropertyName(left),
            value: node.right,
            nodeScopes,
            definitelyAssigned: node.operator === "=" &&
              isDefinitelySequencedMutation(node, parents),
            position: nodePosition(node),
            executionScope: scope,
          },
        );
      }
    }
    if ((node.type === "ForInStatement" || node.type === "ForOfStatement") && isNode(node.left)) {
      markLoopAssignedBindings(scope, node.left);
    }
    forEachChild(node, collectAliasAssignments);
  };
  collectAliasAssignments(program);

  // A mutation whose target this walk cannot attribute to the objects it
  // reaches (an unbound identifier, a parameter, a loop or destructuring
  // target, or an alias of a member or call result) invalidates every
  // prototype-based exemption in the module instead of silently marking
  // nothing: the mutated object may be any value the module can name.
  const markPrototypeMutation = (
    target: ASTNode,
    scope: Scope,
    seen = new BindingPath(),
  ): void => {
    const expression = unwrapExpression(target);
    if (expression.type !== "Identifier" || typeof expression.name !== "string") {
      if (!isAttributableMutationValue(expression)) {
        programScope(scope).prototypeIntegrityUnknown = true;
      }
      return;
    }
    const binding = resolveBinding(scope, expression.name);
    if (binding === null) {
      programScope(scope).prototypeIntegrityUnknown = true;
      return;
    }
    if (seen.has(binding)) return;
    seen.add(binding);
    binding.prototypeMutated = true;
    if (
      binding.hasUnknownIncomingValue || binding.loopAssigned ||
      binding.memberInitializers.length > 0 || binding.initializers.length === 0
    ) {
      programScope(scope).prototypeIntegrityUnknown = true;
    }
    for (const initializer of binding.initializers) {
      markPrototypeMutation(
        initializer,
        nodeScopes.get(initializer) ?? binding.scope,
        seen,
      );
    }
  };

  const markEnumerableProtoProperty = (
    target: ASTNode,
    scope: Scope,
    seen = new BindingPath(),
  ): void => {
    const expression = unwrapExpression(target);
    if (expression.type !== "Identifier" || typeof expression.name !== "string") return;
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return;
    seen.add(binding);
    binding.enumerableProtoPropertyDefined = true;
    for (const initializer of binding.initializers) {
      markEnumerableProtoProperty(
        initializer,
        nodeScopes.get(initializer) ?? binding.scope,
        seen,
      );
    }
  };

  const visit = (node: ASTNode): void => {
    const scope = nodeScopes.get(node) as Scope;
    recordObjectPropertyCopies(node, scope, nodeScopes, parents);
    if (
      isPrototypeIntegrityWrite(node, scope, nodeScopes) ||
      isLegacyAccessorDefinition(node, scope, nodeScopes, parents)
    ) {
      programScope(scope).prototypeIntegrityUnknown = true;
    }
    const assignmentTarget = protoAssignmentMutationTarget(node);
    // `arr[i] = v` with a numeric or symbol key cannot reach `__proto__`, so it
    // leaves the target's prototype chain, and its exemptions, intact.
    if (
      assignmentTarget && isNode(node.left) &&
      !computedKeyCannotSpellName(node.left, scope, nodeScopes)
    ) markPrototypeMutation(assignmentTarget, scope);

    for (const target of borrowedPrototypeMutatorCallTargets(node, scope, nodeScopes)) {
      markPrototypeMutation(target, scope);
    }
    const callMutationTarget = protoCallMutationTarget(node, scope, nodeScopes);
    if (callMutationTarget) markPrototypeMutation(callMutationTarget, scope);

    const protoSourceTarget = enumerableProtoDefinitionTarget(node, scope, nodeScopes);
    if (protoSourceTarget) markEnumerableProtoProperty(protoSourceTarget, scope);
    forEachChild(node, visit);
  };
  visit(program);
  finishRecordingBindings();
}

const CONDITIONAL_EXECUTION_CONTAINERS = new Set([
  "CatchClause",
  "ConditionalExpression",
  "DoWhileStatement",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "IfStatement",
  "SwitchCase",
  "SwitchStatement",
  "TryStatement",
  "WhileStatement",
]);

const DEFERRED_INSTANCE_INITIALIZER_CONTAINERS = new Set([
  "ClassAccessorProperty",
  "ClassPrivateProperty",
  "ClassProperty",
]);

function isDefinitelySequencedMutation(
  node: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  let current = node;
  while (true) {
    const link = parents.get(current);
    if (!link) return false;
    const parent = link.parent;
    if (parent.type === "Program" || isFunction(parent)) return true;
    if (
      link.key === "value" && parent.static !== true &&
      DEFERRED_INSTANCE_INITIALIZER_CONTAINERS.has(parent.type)
    ) return false;
    if (CONDITIONAL_EXECUTION_CONTAINERS.has(parent.type)) return false;
    if (
      parent.type === "LogicalExpression" ||
      parent.type === "OptionalCallExpression" ||
      parent.type === "OptionalMemberExpression"
    ) return false;
    current = parent;
  }
}

function nodePosition(node: ASTNode): number | null {
  return typeof node.start === "number" && Number.isSafeInteger(node.start) ? node.start : null;
}

function recordObjectPropertyCopies(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
): void {
  const assignArgs = objectIntrinsicCallArguments(node, "assign", scope, nodeScopes);
  if (Array.isArray(assignArgs) && assignArgs[0] !== undefined) {
    for (const source of assignArgs.slice(1)) {
      recordPropertySource(assignArgs[0], source, scope, nodeScopes);
    }
  }

  const definePropertyArgs = objectIntrinsicCallArguments(
    node,
    "defineProperty",
    scope,
    nodeScopes,
  );
  if (
    !Array.isArray(definePropertyArgs) || definePropertyArgs[0] === undefined ||
    definePropertyArgs[1] === undefined || definePropertyArgs[2] === undefined
  ) return;

  const propertyName = staticString(definePropertyArgs[1]);
  for (const value of descriptorDefinedValues(definePropertyArgs[2], scope, nodeScopes)) {
    recordPropertyInitializer(
      definePropertyArgs[0],
      scope,
      {
        propertyName,
        value,
        nodeScopes,
        definitelyAssigned: isDefinitelySequencedMutation(node, parents),
        position: nodePosition(node),
        executionScope: scope,
      },
    );
  }
}

function recordPropertySource(
  target: ASTNode,
  source: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): void {
  const expression = unwrapExpression(target);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return;
    seen.add(binding);
    countRecordedEntry();
    binding.propertySources.push(source);
    forgetResolvedValues();
    for (const initializer of binding.initializers) {
      recordPropertySource(
        initializer,
        source,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        seen,
      );
    }
    return;
  }
  if (isMemberExpressionWithObject(expression)) {
    if (!enterExpression("recordPropertySource", "", expression)) return;
    try {
      const propertyName = memberPropertyName(expression);
      for (
        const value of objectPropertyValues(
          expression.object,
          propertyName,
          scope,
          nodeScopes,
          new BindingPath(seen),
        )
      ) {
        recordPropertySource(
          value,
          source,
          nodeScopes.get(value) ?? scope,
          nodeScopes,
          new BindingPath(seen),
        );
      }
      return;
    } finally {
      leaveExpression("recordPropertySource", "", expression);
    }
  }
  if (isAliasAssignmentExpression(expression)) {
    recordPropertySource(expression.right, source, scope, nodeScopes, seen);
    return;
  }
  const branches = expressionBranches(expression);
  if (branches === null) return;
  recordPropertySource(branches[0], source, scope, nodeScopes, new BindingPath(seen));
  recordPropertySource(branches[1], source, scope, nodeScopes, new BindingPath(seen));
}

function recordPropertyInitializer(
  target: ASTNode,
  scope: Scope,
  context: PropertyInitializerContext,
  seen = new BindingPath(),
): void {
  const expression = unwrapExpression(target);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return;
    seen.add(binding);
    countRecordedEntry();
    binding.propertyInitializers.push({
      propertyName: context.propertyName,
      value: context.value,
      executionScope: context.executionScope,
      definitelyAssigned: context.definitelyAssigned,
      position: context.position,
    });
    forgetResolvedValues();
    for (const initializer of binding.initializers) {
      recordPropertyInitializer(
        initializer,
        context.nodeScopes.get(initializer) ?? binding.scope,
        context,
        seen,
      );
    }
    return;
  }
  if (isAliasAssignmentExpression(expression)) {
    recordPropertyInitializer(
      expression.right,
      scope,
      context,
      seen,
    );
    return;
  }
  const branches = expressionBranches(expression);
  if (branches === null) return;
  recordPropertyInitializer(
    branches[0],
    scope,
    context,
    new BindingPath(seen),
  );
  recordPropertyInitializer(
    branches[1],
    scope,
    context,
    new BindingPath(seen),
  );
}

function protoAssignmentMutationTarget(node: ASTNode): ASTNode | undefined {
  if (node.type !== "AssignmentExpression" || !isNode(node.left)) return undefined;
  const left = node.left;
  if (
    (left.type !== "MemberExpression" && left.type !== "OptionalMemberExpression") ||
    !isNode(left.object)
  ) return undefined;
  const property = memberPropertyName(left);
  if (property !== "__proto__" && !(left.computed === true && property === null)) return undefined;
  return left.object;
}

function protoCallMutationTarget(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): ASTNode | undefined {
  if (!isCallExpression(node) || !isNode(node.callee)) return undefined;
  const callee = unwrapExpression(node.callee);
  const args = callArguments(node);
  if (resolvesToPrototypeMutator(callee, scope, nodeScopes)) return args[0];
  if (isObjectAssignCall(callee, args, scope, nodeScopes)) return args[0];
  if (!isMemberExpressionWithObject(callee)) return undefined;
  const property = memberPropertyName(callee);
  const mutationTarget = prototypeMutatorTarget(
    property,
    callee.object,
    args,
    scope,
    nodeScopes,
  );
  if (mutationTarget) return mutationTarget;
  const borrowedSetterTarget = borrowedProtoSetterCallTarget(
    property,
    callee.object,
    args,
    scope,
    nodeScopes,
  );
  if (borrowedSetterTarget) return borrowedSetterTarget;
  const reflectApplyTarget = reflectApplyBorrowedProtoSetterTarget(
    property,
    callee.object,
    args,
    scope,
    nodeScopes,
  );
  if (reflectApplyTarget) return reflectApplyTarget;
  return undefined;
}

function borrowedPrototypeMutatorCallTargets(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): ASTNode[] {
  if (!isCallExpression(node) || !isNode(node.callee)) return [];
  const callee = unwrapExpression(node.callee);
  if (!isMemberExpressionWithObject(callee)) return [];
  const property = memberPropertyName(callee);
  const args = callArguments(node);
  if (
    property === "call" &&
    resolvesToPrototypeMutator(callee.object, scope, nodeScopes)
  ) {
    // Function.prototype.call receives the mutator's target after its thisArg.
    return args[1] === undefined ? [] : [args[1]];
  }
  if (
    property === "apply" &&
    resolvesToPrototypeMutator(callee.object, scope, nodeScopes)
  ) {
    return staticArrayElements(args[1], 0, scope, nodeScopes);
  }
  if (
    property === "apply" &&
    resolvesToGlobalIntrinsic(callee.object, "Reflect", scope, nodeScopes) &&
    args[0] !== undefined &&
    resolvesToPrototypeMutator(args[0], scope, nodeScopes)
  ) {
    return staticArrayElements(args[2], 0, scope, nodeScopes);
  }
  return [];
}

function resolvesToPrototypeMutator(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return false;
    seen.add(binding);
    return binding.memberInitializers.some((initializer) =>
      (initializer.propertyName === null || initializer.propertyName === "setPrototypeOf") &&
      (["Object", "Reflect"] as const).some((name) =>
        resolvesToGlobalIntrinsic(
          initializer.objectInitializer,
          name,
          nodeScopes.get(initializer.objectInitializer) ?? binding.scope,
          nodeScopes,
          new BindingPath(seen),
        )
      )
    ) || binding.initializers.some((initializer) =>
      resolvesToPrototypeMutator(
        initializer,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        seen,
      )
    );
  }
  if (
    isMemberExpressionWithObject(expression) &&
    memberPropertyName(expression) === "setPrototypeOf"
  ) {
    return resolvesToGlobalIntrinsic(expression.object, "Object", scope, nodeScopes) ||
      resolvesToGlobalIntrinsic(expression.object, "Reflect", scope, nodeScopes);
  }
  if (isAliasAssignmentExpression(expression)) {
    const leftMayRemain = logicalAssignmentMayRetainTruthyLeft(expression) &&
      isNode(expression.left) &&
      resolvesToPrototypeMutator(expression.left, scope, nodeScopes, new BindingPath(seen));
    return leftMayRemain ||
      resolvesToPrototypeMutator(expression.right, scope, nodeScopes, new BindingPath(seen));
  }
  const branches = expressionBranches(expression);
  if (branches !== null) {
    return resolvesToPrototypeMutator(branches[0], scope, nodeScopes, new BindingPath(seen)) ||
      resolvesToPrototypeMutator(branches[1], scope, nodeScopes, new BindingPath(seen));
  }
  return false;
}

function staticArrayElements(
  node: ASTNode | undefined,
  index: number,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): ASTNode[] {
  if (!node) return [];
  const expression = unwrapExpression(node);
  if (expression.type === "ArrayExpression" && Array.isArray(expression.elements)) {
    const element = expression.elements[index];
    return isNode(element) && element.type !== "SpreadElement" ? [element] : [];
  }
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return [];
    seen.add(binding);
    return binding.initializers.flatMap((initializer) =>
      staticArrayElements(
        initializer,
        index,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        new BindingPath(seen),
      )
    );
  }
  if (isAliasAssignmentExpression(expression)) {
    return staticArrayElements(expression.right, index, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  if (branches !== null) {
    return [
      ...staticArrayElements(branches[0], index, scope, nodeScopes, new BindingPath(seen)),
      ...staticArrayElements(branches[1], index, scope, nodeScopes, new BindingPath(seen)),
    ];
  }
  return [];
}

function prototypeMutatorTarget(
  property: string | null,
  object: ASTNode,
  args: readonly ASTNode[],
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): ASTNode | undefined {
  if (property === "setPrototypeOf") {
    if (
      resolvesToGlobalIntrinsic(object, "Object", scope, nodeScopes) ||
      resolvesToGlobalIntrinsic(object, "Reflect", scope, nodeScopes)
    ) return args[0];
    return undefined;
  }
  if (property !== "set") return undefined;
  const key = staticString(args[1]);
  if (
    !resolvesToGlobalIntrinsic(object, "Reflect", scope, nodeScopes) ||
    key !== "__proto__" && key !== null
  ) return undefined;
  // Reflect.set applies an inherited setter to its explicit receiver, when
  // supplied, rather than necessarily mutating the target.
  return args[3] ?? args[0];
}

function borrowedProtoSetterCallTarget(
  property: string | null,
  object: ASTNode,
  args: readonly ASTNode[],
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): ASTNode | undefined {
  if (property !== "call" && property !== "apply") return undefined;
  if (!resolvesToObjectPrototypeProtoSetter(object, scope, nodeScopes)) return undefined;
  return args[0];
}

function reflectApplyBorrowedProtoSetterTarget(
  property: string | null,
  object: ASTNode,
  args: readonly ASTNode[],
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): ASTNode | undefined {
  if (
    property !== "apply" ||
    !resolvesToGlobalIntrinsic(object, "Reflect", scope, nodeScopes) ||
    args[0] === undefined ||
    !resolvesToObjectPrototypeProtoSetter(args[0], scope, nodeScopes)
  ) return undefined;
  return args[1];
}

function resolvesToObjectPrototypeProtoSetter(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return false;
    seen.add(binding);
    return binding.initializers.some((initializer) =>
      resolvesToObjectPrototypeProtoSetter(
        initializer,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        seen,
      )
    );
  }
  if (isMemberExpressionWithObject(expression) && memberPropertyName(expression) === "set") {
    return readsObjectPrototypeProtoDescriptor(expression.object, scope, nodeScopes);
  }
  if (
    expression.type === "AssignmentExpression" &&
    ALIAS_ASSIGNMENT_OPERATORS.has(String(expression.operator)) && isNode(expression.right)
  ) {
    return resolvesToObjectPrototypeProtoSetter(expression.right, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  if (branches !== null) {
    return resolvesToObjectPrototypeProtoSetter(
      branches[0],
      scope,
      nodeScopes,
      new BindingPath(seen),
    ) ||
      resolvesToObjectPrototypeProtoSetter(branches[1], scope, nodeScopes, new BindingPath(seen));
  }
  return false;
}

function readsObjectPrototypeProtoDescriptor(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type !== "CallExpression" || !isNode(expression.callee)) return false;
  const callee = unwrapExpression(expression.callee);
  if (
    !isMemberExpressionWithObject(callee) ||
    memberPropertyName(callee) !== "getOwnPropertyDescriptor"
  ) {
    return false;
  }
  if (
    !resolvesToGlobalIntrinsic(callee.object, "Object", scope, nodeScopes) &&
    !resolvesToGlobalIntrinsic(callee.object, "Reflect", scope, nodeScopes)
  ) return false;
  const args = callArguments(expression);
  const descriptorKey = staticString(args[1]);
  return args[0] !== undefined &&
    isObjectPrototypeReference(args[0], scope, nodeScopes) &&
    (descriptorKey === null || descriptorKey === "__proto__");
}

function isObjectPrototypeReference(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  const expression = unwrapExpression(node);
  return isMemberExpressionWithObject(expression) &&
    memberPropertyName(expression) === "prototype" &&
    resolvesToGlobalIntrinsic(expression.object, "Object", scope, nodeScopes);
}

function isObjectAssignCall(
  callee: ASTNode,
  args: readonly ASTNode[],
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  return args[0] !== undefined &&
    resolvesToGlobalIntrinsicMember(callee, "Object", "assign", scope, nodeScopes) &&
    args.slice(1).some((source) => mayCopyEnumerableProtoProperty(source, scope, nodeScopes));
}

function enumerableProtoDefinitionTarget(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): ASTNode | undefined {
  if (node.type !== "CallExpression" || !isNode(node.callee)) return undefined;
  const callee = unwrapExpression(node.callee);
  if (!isMemberExpressionWithObject(callee) || memberPropertyName(callee) !== "defineProperty") {
    return undefined;
  }
  if (!resolvesToGlobalIntrinsic(callee.object, "Object", scope, nodeScopes)) return undefined;
  const args = callArguments(node);
  if (staticString(args[1]) !== "__proto__") return undefined;
  if (!descriptorDefinesEnumerableProperty(args[2])) return undefined;
  return args[0];
}

/**
 * Whether this expression resolves to the named unshadowed global intrinsic
 * (such as `Object` or `Reflect`): named directly, reached through a local
 * alias binding, or read as a property off the global object.
 */
function resolvesToGlobalIntrinsic(
  node: ASTNode,
  name: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  return resolveLookup(
    `resolvesToGlobalIntrinsic:${name}`,
    node,
    scope,
    seen,
    (path) => followsToGlobalIntrinsic(node, name, scope, nodeScopes, path),
  );
}

function followsToGlobalIntrinsic(
  node: ASTNode,
  name: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null) return expression.name === name;
    if (seen.has(binding)) return false;
    seen.add(binding);
    return binding.memberInitializers.some((initializer) =>
      (initializer.propertyName === null || initializer.propertyName === name) &&
      isGlobalObject(
        initializer.objectInitializer,
        nodeScopes.get(initializer.objectInitializer) ?? binding.scope,
        nodeScopes,
        new BindingPath(seen),
      )
    ) || binding.initializers.some((initializer) =>
      resolvesToGlobalIntrinsic(
        initializer,
        name,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        seen,
      )
    );
  }
  if (isMemberExpressionWithObject(expression) && memberPropertyName(expression) === name) {
    return isGlobalObject(expression.object, scope, nodeScopes);
  }
  if (
    expression.type === "TSQualifiedName" && isNode(expression.left) &&
    isNode(expression.right) && expression.right.type === "Identifier" &&
    expression.right.name === name
  ) {
    return isGlobalObject(expression.left, scope, nodeScopes);
  }
  const returned = localCallReturnExpressions(expression, scope, nodeScopes, seen);
  if (
    returned.some((value) =>
      resolvesToGlobalIntrinsic(
        value,
        name,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        new BindingPath(seen),
      )
    )
  ) return true;
  if (
    expression.type === "AssignmentExpression" &&
    ALIAS_ASSIGNMENT_OPERATORS.has(String(expression.operator)) && isNode(expression.right)
  ) {
    return resolvesToGlobalIntrinsic(expression.right, name, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  if (branches !== null) {
    return followsToGlobalIntrinsic(branches[0], name, scope, nodeScopes, new BindingPath(seen)) ||
      followsToGlobalIntrinsic(branches[1], name, scope, nodeScopes, new BindingPath(seen));
  }
  return false;
}

function unwrapExpression(node: ASTNode): ASTNode {
  let current = node;
  while (
    [
      "ParenthesizedExpression",
      "TSAsExpression",
      "TSSatisfiesExpression",
      "TSTypeAssertion",
      "TSNonNullExpression",
      "TSInstantiationExpression",
    ].includes(current.type) && isNode(current.expression)
  ) {
    current = current.expression;
  }
  return current;
}

function callArguments(node: ASTNode): ASTNode[] {
  return Array.isArray(node.arguments) ? node.arguments.filter(isNode) : [];
}

function isCallExpression(node: ASTNode): boolean {
  return node.type === "CallExpression" || node.type === "OptionalCallExpression";
}

function isLocalFunctionValue(node: ASTNode): boolean {
  return node.type === "FunctionDeclaration" || node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" || node.type === "ObjectMethod" ||
    node.type === "ClassMethod" || node.type === "ClassPrivateMethod";
}

function localFunctionValues(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): readonly ASTNode[] {
  return resolveLookup(
    "localFunctionValues",
    node,
    scope,
    seen,
    (path) => followFunctionValues(node, scope, nodeScopes, path),
  );
}

function followFunctionValues(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): readonly ASTNode[] {
  const expression = unwrapExpression(node);
  if (isLocalFunctionValue(expression)) return [expression];
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return [];
    seen.add(binding);
    return binding.initializers.flatMap((initializer) =>
      localFunctionValues(
        initializer,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        new BindingPath(seen),
      )
    );
  }
  if (isMemberExpressionWithObject(expression)) {
    if (!enterExpression("localFunctionValues", "", expression)) return [];
    try {
      const propertyName = memberPropertyName(expression);
      return objectPropertyValues(expression.object, propertyName, scope, nodeScopes, seen).flatMap(
        (value) =>
          localFunctionValues(
            value,
            nodeScopes.get(value) ?? scope,
            nodeScopes,
            new BindingPath(seen),
          ),
      );
    } finally {
      leaveExpression("localFunctionValues", "", expression);
    }
  }
  const returned = localCallReturnExpressions(expression, scope, nodeScopes, seen);
  if (returned.length > 0) {
    return returned.flatMap((value) =>
      localFunctionValues(
        value,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        new BindingPath(seen),
      )
    );
  }
  if (isAliasAssignmentExpression(expression)) {
    return localFunctionValues(expression.right, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  return branches === null
    ? []
    : branches.flatMap((branch) =>
      followFunctionValues(branch, scope, nodeScopes, new BindingPath(seen))
    );
}

/**
 * Return expressions per function node. The AST never changes after parsing,
 * and value proofs ask for the same function's returns once per call site that
 * reaches it, so an uncached walk re-reads a large closure body (lodash's
 * `runInContext`) thousands of times.
 */
const functionReturnExpressionCache = new WeakMap<ASTNode, readonly ASTNode[]>();

function functionReturnExpressions(node: ASTNode): readonly ASTNode[] {
  const cached = functionReturnExpressionCache.get(node);
  if (cached) return cached;
  const returned = collectFunctionReturnExpressions(node);
  functionReturnExpressionCache.set(node, returned);
  return returned;
}

function collectFunctionReturnExpressions(node: ASTNode): readonly ASTNode[] {
  if (
    node.type === "ArrowFunctionExpression" && isNode(node.body) &&
    node.body.type !== "BlockStatement"
  ) return [node.body];
  if (!isNode(node.body)) return [];

  const returned: ASTNode[] = [];
  const collect = (candidate: ASTNode): void => {
    if (isLocalFunctionValue(candidate)) return;
    if (candidate.type === "ReturnStatement") {
      if (isNode(candidate.argument)) returned.push(candidate.argument);
      return;
    }
    forEachChild(candidate, collect);
  };
  forEachChild(node.body, collect);
  return returned;
}

function localCallReturnExpressions(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): ASTNode[] {
  const expression = unwrapExpression(node);
  if (expression.type === "AwaitExpression" && isNode(expression.argument)) {
    return localCallReturnExpressions(expression.argument, scope, nodeScopes, seen);
  }
  if (!isCallExpression(expression) || !isNode(expression.callee)) return [];
  return localFunctionValues(expression.callee, scope, nodeScopes, seen).flatMap(
    functionReturnExpressions,
  );
}

function localClassObjects(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): readonly LocalClassObject[] {
  return resolveLookup(
    "localClassObjects",
    node,
    scope,
    seen,
    (path) => followClassObjects(node, scope, nodeScopes, path),
  );
}

function followClassObjects(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): readonly LocalClassObject[] {
  const expression = unwrapExpression(node);
  if (expression.type === "ClassDeclaration" || expression.type === "ClassExpression") {
    return [{ classValue: expression, access: "static" }];
  }
  if (expression.type === "NewExpression" && isNode(expression.callee)) {
    return localClassObjects(expression.callee, scope, nodeScopes, seen).map((value) => ({
      classValue: value.classValue,
      access: "instance",
    }));
  }
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return [];
    seen.add(binding);
    return binding.initializers.flatMap((initializer) =>
      localClassObjects(
        initializer,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        new BindingPath(seen),
      )
    );
  }
  if (isMemberExpressionWithObject(expression)) {
    if (!enterExpression("localClassObjects", "", expression)) return [];
    try {
      const propertyName = memberPropertyName(expression);
      return objectPropertyValues(expression.object, propertyName, scope, nodeScopes, seen).flatMap(
        (value) =>
          localClassObjects(
            value,
            nodeScopes.get(value) ?? scope,
            nodeScopes,
            new BindingPath(seen),
          ),
      );
    } finally {
      leaveExpression("localClassObjects", "", expression);
    }
  }
  const returned = localCallReturnExpressions(expression, scope, nodeScopes, seen);
  if (returned.length > 0) {
    return returned.flatMap((value) =>
      localClassObjects(
        value,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        new BindingPath(seen),
      )
    );
  }
  if (isAliasAssignmentExpression(expression)) {
    return localClassObjects(expression.right, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  return branches === null
    ? []
    : branches.flatMap((branch) =>
      followClassObjects(branch, scope, nodeScopes, new BindingPath(seen))
    );
}

function isMemberExpressionWithObject(
  node: ASTNode,
): node is ASTNode & { object: ASTNode } {
  return (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
    isNode(node.object);
}

function resolvesToGlobalIntrinsicMember(
  node: ASTNode,
  objectName: string,
  propertyName: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  return resolveLookup(
    `resolvesToGlobalIntrinsicMember:${objectName}.${propertyName}`,
    node,
    scope,
    seen,
    (path) =>
      followsToGlobalIntrinsicMember(node, objectName, propertyName, scope, nodeScopes, path),
  );
}

/** The same question for a member expression, such as `value.key`. */
function memberResolvesToGlobalIntrinsicMember(
  expression: ASTNode & { object: ASTNode },
  objectName: string,
  propertyName: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  if (
    !enterExpression(
      "resolvesToGlobalIntrinsicMember",
      `${objectName}.${propertyName}`,
      expression,
    )
  ) return false;
  try {
    const memberName = memberPropertyName(expression);
    if (
      memberName === propertyName &&
      resolvesToGlobalIntrinsic(expression.object, objectName, scope, nodeScopes)
    ) return true;
    return objectPropertyValues(expression.object, memberName, scope, nodeScopes, seen).some(
      (value) =>
        resolvesToGlobalIntrinsicMember(
          value,
          objectName,
          propertyName,
          nodeScopes.get(value) ?? scope,
          nodeScopes,
          new BindingPath(seen),
        ),
    );
  } finally {
    leaveExpression(
      "resolvesToGlobalIntrinsicMember",
      `${objectName}.${propertyName}`,
      expression,
    );
  }
}

function followsToGlobalIntrinsicMember(
  node: ASTNode,
  objectName: string,
  propertyName: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return false;
    seen.add(binding);
    return binding.memberInitializers.some((initializer) =>
      (initializer.propertyName === null || initializer.propertyName === propertyName) &&
      resolvesToGlobalIntrinsic(
        initializer.objectInitializer,
        objectName,
        nodeScopes.get(initializer.objectInitializer) ?? binding.scope,
        nodeScopes,
        new BindingPath(seen),
      )
    ) || binding.initializers.some((initializer) =>
      resolvesToGlobalIntrinsicMember(
        initializer,
        objectName,
        propertyName,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        seen,
      )
    );
  }
  if (isMemberExpressionWithObject(expression)) {
    return memberResolvesToGlobalIntrinsicMember(
      expression,
      objectName,
      propertyName,
      scope,
      nodeScopes,
      seen,
    );
  }
  const returned = localCallReturnExpressions(expression, scope, nodeScopes, seen);
  if (
    returned.some((value) =>
      resolvesToGlobalIntrinsicMember(
        value,
        objectName,
        propertyName,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        new BindingPath(seen),
      )
    )
  ) return true;
  if (isAliasAssignmentExpression(expression)) {
    const leftMayRemain = logicalAssignmentMayRetainTruthyLeft(expression) &&
      isNode(expression.left) &&
      resolvesToGlobalIntrinsicMember(
        expression.left,
        objectName,
        propertyName,
        scope,
        nodeScopes,
        new BindingPath(seen),
      );
    return leftMayRemain || resolvesToGlobalIntrinsicMember(
      expression.right,
      objectName,
      propertyName,
      scope,
      nodeScopes,
      new BindingPath(seen),
    );
  }
  if (
    expression.type === "LogicalExpression" && expression.operator === "&&" &&
    isNode(expression.right)
  ) {
    return resolvesToGlobalIntrinsicMember(
      expression.right,
      objectName,
      propertyName,
      scope,
      nodeScopes,
      new BindingPath(seen),
    );
  }
  const branches = expressionBranches(expression);
  if (branches !== null) {
    return followsToGlobalIntrinsicMember(
      branches[0],
      objectName,
      propertyName,
      scope,
      nodeScopes,
      new BindingPath(seen),
    ) || followsToGlobalIntrinsicMember(
      branches[1],
      objectName,
      propertyName,
      scope,
      nodeScopes,
      new BindingPath(seen),
    );
  }
  return false;
}

function resolvesToMemberNamed(
  node: ASTNode,
  propertyName: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
  includeUnknownProperties = true,
): boolean {
  return resolveLookup(
    `resolvesToMemberNamed:${propertyName}:${includeUnknownProperties}`,
    node,
    scope,
    seen,
    (path) =>
      followsToMemberNamed(node, propertyName, scope, nodeScopes, path, includeUnknownProperties),
  );
}

function followsToMemberNamed(
  node: ASTNode,
  propertyName: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
  includeUnknownProperties: boolean,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return false;
    seen.add(binding);
    return propertyName === "getBuiltinModule" && binding.processGetBuiltinModuleImport ||
      binding.memberInitializers.some((initializer) =>
        includeUnknownProperties && initializer.propertyName === null ||
        initializer.propertyName === propertyName
      ) || binding.initializers.some((initializer) =>
        resolvesToMemberNamed(
          initializer,
          propertyName,
          nodeScopes.get(initializer) ?? binding.scope,
          nodeScopes,
          seen,
          includeUnknownProperties,
        )
      );
  }
  if (isMemberExpressionWithObject(expression)) {
    if (!enterExpression("resolvesToMemberNamed", propertyName, expression)) return false;
    try {
      return memberPropertyName(expression) === propertyName;
    } finally {
      leaveExpression("resolvesToMemberNamed", propertyName, expression);
    }
  }
  const returned = localCallReturnExpressions(expression, scope, nodeScopes, seen);
  if (
    returned.some((value) =>
      resolvesToMemberNamed(
        value,
        propertyName,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        new BindingPath(seen),
        includeUnknownProperties,
      )
    )
  ) return true;
  if (isAliasAssignmentExpression(expression)) {
    return resolvesToMemberNamed(
      expression.right,
      propertyName,
      scope,
      nodeScopes,
      seen,
      includeUnknownProperties,
    );
  }
  const branches = expressionBranches(expression);
  if (branches !== null) {
    return followsToMemberNamed(
      branches[0],
      propertyName,
      scope,
      nodeScopes,
      new BindingPath(seen),
      includeUnknownProperties,
    ) || followsToMemberNamed(
      branches[1],
      propertyName,
      scope,
      nodeScopes,
      new BindingPath(seen),
      includeUnknownProperties,
    );
  }
  return false;
}

function resolvesToUnboundIdentifier(
  node: ASTNode,
  name: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  return resolveLookup(
    `resolvesToUnboundIdentifier:${name}`,
    node,
    scope,
    seen,
    (path) => followsToUnboundIdentifier(node, name, scope, nodeScopes, path),
  );
}

function followsToUnboundIdentifier(
  node: ASTNode,
  name: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null) return expression.name === name;
    if (seen.has(binding)) return false;
    seen.add(binding);
    return binding.initializers.some((initializer) =>
      resolvesToUnboundIdentifier(
        initializer,
        name,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        seen,
      )
    );
  }
  if (isMemberExpressionWithObject(expression)) {
    if (!enterExpression("resolvesToUnboundIdentifier", name, expression)) return false;
    try {
      const propertyName = memberPropertyName(expression);
      return objectPropertyValues(expression.object, propertyName, scope, nodeScopes, seen).some(
        (value) =>
          resolvesToUnboundIdentifier(
            value,
            name,
            nodeScopes.get(value) ?? scope,
            nodeScopes,
            new BindingPath(seen),
          ),
      );
    } finally {
      leaveExpression("resolvesToUnboundIdentifier", name, expression);
    }
  }
  const returned = localCallReturnExpressions(expression, scope, nodeScopes, seen);
  if (
    returned.some((value) =>
      resolvesToUnboundIdentifier(
        value,
        name,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        new BindingPath(seen),
      )
    )
  ) return true;
  if (isAliasAssignmentExpression(expression)) {
    return resolvesToUnboundIdentifier(expression.right, name, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  if (branches !== null) {
    return followsToUnboundIdentifier(
      branches[0],
      name,
      scope,
      nodeScopes,
      new BindingPath(seen),
    ) || followsToUnboundIdentifier(
      branches[1],
      name,
      scope,
      nodeScopes,
      new BindingPath(seen),
    );
  }
  return false;
}

function identifierPropertyValues(
  expression: ASTNode,
  propertyName: string | null,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): ASTNode[] {
  const binding = resolveBinding(scope, expression.name as string);
  if (binding === null || seen.has(binding)) return [];
  seen.add(binding);
  return bindingPropertyValues(
    binding,
    propertyName,
    scope,
    nodePosition(expression),
    nodeScopes,
    seen,
  );
}

function objectPropertyValues(
  node: ASTNode,
  propertyName: string | null,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): readonly ASTNode[] {
  const property = propertyName === null ? "*" : `=${propertyName}`;
  return resolveLookup(
    `objectPropertyValues:${property}`,
    node,
    scope,
    seen,
    (path) => followPropertyValues(node, propertyName, scope, nodeScopes, path),
  );
}

/** Whether an identifier names a binding initialized only with object literals. */
function holdsOnlyObjectLiterals(expression: ASTNode, scope: Scope): boolean {
  if (expression.type !== "Identifier" || typeof expression.name !== "string") return false;
  const initializers = resolveBinding(scope, expression.name)?.initializers;
  return initializers?.every((value) => value.type === "ObjectExpression") ?? false;
}

/** The values of a property of a member expression, such as `value.key`. */
function memberExpressionPropertyValues(
  expression: ASTNode & { object: ASTNode },
  propertyName: string | null,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): readonly ASTNode[] {
  if (!enterExpression("objectPropertyValues", propertyName ?? "*", expression)) return [];
  try {
    const memberName = memberPropertyName(expression);
    return objectPropertyValues(expression.object, memberName, scope, nodeScopes, seen).flatMap(
      (value) =>
        objectPropertyValues(
          value,
          propertyName,
          nodeScopes.get(value) ?? scope,
          nodeScopes,
          new BindingPath(seen),
        ),
    );
  } finally {
    leaveExpression("objectPropertyValues", propertyName ?? "*", expression);
  }
}

function followPropertyValues(
  node: ASTNode,
  propertyName: string | null,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): readonly ASTNode[] {
  const expression = unwrapExpression(node);
  // A binding initialized only with object literals cannot resolve to a class.
  // Avoid copying the whole binding path for a speculative class lookup at
  // every hop. Keep the ordinary lookup, including later property writes.
  if (holdsOnlyObjectLiterals(expression, scope)) {
    return identifierPropertyValues(expression, propertyName, scope, nodeScopes, seen);
  }
  const returned = localCallReturnExpressions(expression, scope, nodeScopes, seen);
  if (returned.length > 0) {
    return returned.flatMap((value) =>
      objectPropertyValues(
        value,
        propertyName,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        new BindingPath(seen),
      )
    );
  }
  // Resolve classes on a copy so a lookup that finds an ordinary object does
  // not consume the binding the identifier fallback below still needs. When a
  // class is found, the bindings on that path join `seen`, so the recursion
  // into its members' return expressions remembers the class they may name
  // again (`static f(n) { return n ? C.f(n - 1) : 0; }`).
  const classSeen = new BindingPath(seen);
  const classObjects = localClassObjects(expression, scope, nodeScopes, classSeen);
  if (classObjects.length > 0) {
    seen.addAll(classSeen);
    return classObjects.flatMap((classObject) =>
      classMemberPropertyValues(
        classObject.classValue,
        propertyName,
        classObject.access,
        nodeScopes.get(classObject.classValue) ?? scope,
        nodeScopes,
        new Set(),
      )
    );
  }
  if (isMemberExpressionWithObject(expression)) {
    return memberExpressionPropertyValues(expression, propertyName, scope, nodeScopes, seen);
  }
  if (expression.type === "ArrayExpression") {
    return arrayPropertyValues(expression, propertyName, scope, nodeScopes, seen);
  }
  if (expression.type === "ObjectExpression") {
    return objectLiteralPropertyValues(expression, propertyName, scope, nodeScopes, seen);
  }
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    return identifierPropertyValues(expression, propertyName, scope, nodeScopes, seen);
  }
  const assignArgs = objectIntrinsicCallArguments(
    expression,
    "assign",
    scope,
    nodeScopes,
    seen,
  );
  if (Array.isArray(assignArgs)) {
    return assignedPropertyValuesFromSources(
      assignArgs,
      propertyName,
      scope,
      nodeScopes,
      seen,
    );
  }

  const definePropertyArgs = objectIntrinsicCallArguments(
    expression,
    "defineProperty",
    scope,
    nodeScopes,
    seen,
  );
  if (Array.isArray(definePropertyArgs) && definePropertyArgs[0] !== undefined) {
    return definedPropertyValues(
      definePropertyArgs,
      propertyName,
      scope,
      nodeScopes,
      seen,
    );
  }
  if (isAliasAssignmentExpression(expression)) {
    return objectPropertyValues(expression.right, propertyName, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  if (branches === null) return [];
  return [
    ...followPropertyValues(branches[0], propertyName, scope, nodeScopes, new BindingPath(seen)),
    ...followPropertyValues(branches[1], propertyName, scope, nodeScopes, new BindingPath(seen)),
  ];
}

function classMemberPropertyValues(
  classValue: ASTNode,
  propertyName: string | null,
  access: LocalClassObject["access"],
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seenClasses: Set<ASTNode>,
): ASTNode[] {
  if (
    seenClasses.has(classValue) || !isNode(classValue.body) ||
    !Array.isArray(classValue.body.body)
  ) return [];
  const nextSeenClasses = new Set(seenClasses);
  nextSeenClasses.add(classValue);
  const members = classValue.body.body.filter(isNode);
  const { matchedMembers, values, shadowsInheritedProperty } = collectOwnClassMemberPropertyValues(
    members,
    propertyName,
    access,
  );
  values.push(...referencedPrivateClassMemberValues(members, matchedMembers));
  const inheritedProperties = inheritedClassPropertyNames(
    propertyName,
    matchedMembers,
    shadowsInheritedProperty,
  );
  values.push(...inheritedClassPropertyValues(
    classValue,
    inheritedProperties,
    access,
    scope,
    nodeScopes,
    nextSeenClasses,
  ));
  return values;
}

function collectOwnClassMemberPropertyValues(
  members: readonly ASTNode[],
  propertyName: string | null,
  access: LocalClassObject["access"],
): {
  matchedMembers: ASTNode[];
  values: ASTNode[];
  shadowsInheritedProperty: boolean;
} {
  const matchedMembers: ASTNode[] = [];
  const values: ASTNode[] = [];
  let shadowsInheritedProperty = false;
  for (const member of members) {
    if (
      privateClassMemberName(member) !== null ||
      (member.static === true) !== (access === "static")
    ) continue;
    const key = staticPropertyKey(member);
    if (propertyName !== null && key !== null && key !== propertyName) continue;
    if (propertyName !== null && key === propertyName) shadowsInheritedProperty = true;
    matchedMembers.push(member);
    values.push(...classMemberValues(member));
  }
  return { matchedMembers, values, shadowsInheritedProperty };
}

function inheritedClassPropertyNames(
  propertyName: string | null,
  matchedMembers: readonly ASTNode[],
  shadowsInheritedProperty: boolean,
): Set<string | null> {
  const inheritedProperties = new Set<string | null>();
  if (!shadowsInheritedProperty) inheritedProperties.add(propertyName);
  for (const member of matchedMembers) {
    for (const referencedName of referencedSuperPropertyNames(member)) {
      inheritedProperties.add(referencedName);
    }
  }
  return inheritedProperties;
}

function inheritedClassPropertyValues(
  classValue: ASTNode,
  inheritedProperties: ReadonlySet<string | null>,
  access: LocalClassObject["access"],
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seenClasses: Set<ASTNode>,
): ASTNode[] {
  if (inheritedProperties.size === 0 || !isNode(classValue.superClass)) return [];
  const values: ASTNode[] = [];
  const superScope = nodeScopes.get(classValue.superClass) ?? scope;
  const parentClasses = localClassObjects(
    classValue.superClass,
    superScope,
    nodeScopes,
    new BindingPath(),
  );
  for (const parentClass of parentClasses) {
    if (parentClass.access !== "static") continue;
    for (const inheritedProperty of inheritedProperties) {
      values.push(...classMemberPropertyValues(
        parentClass.classValue,
        inheritedProperty,
        access,
        nodeScopes.get(parentClass.classValue) ?? superScope,
        nodeScopes,
        seenClasses,
      ));
    }
  }
  return values;
}

function referencedSuperPropertyNames(member: ASTNode): Set<string | null> {
  const names = new Set<string | null>();
  const collect = (candidate: ASTNode): void => {
    if (
      (candidate !== member &&
        (candidate.type === "ClassDeclaration" || candidate.type === "ClassExpression"))
    ) return;
    if (
      isMemberExpressionWithObject(candidate) && candidate.object.type === "Super"
    ) {
      names.add(memberPropertyName(candidate));
    }
    forEachChild(candidate, collect);
  };
  collect(member);
  return names;
}

function classMemberValues(member: ASTNode): ASTNode[] {
  if (member.type === "ClassMethod" || member.type === "ClassPrivateMethod") {
    if (member.kind === "get") return [...functionReturnExpressions(member)];
    return member.kind === "set" || member.kind === "constructor" ? [] : [member];
  }
  return ["ClassProperty", "ClassPrivateProperty", "ClassAccessorProperty"].includes(
      member.type,
    ) && isNode(member.value)
    ? [member.value]
    : [];
}

function privateClassMemberName(member: ASTNode): string | null {
  if (
    !["ClassPrivateMethod", "ClassPrivateProperty"].includes(member.type) ||
    !isNode(member.key) || member.key.type !== "PrivateName" || !isNode(member.key.id)
  ) return null;
  return member.key.id.type === "Identifier" && typeof member.key.id.name === "string"
    ? member.key.id.name
    : null;
}

function referencedPrivateClassMemberNames(node: ASTNode): Set<string> {
  const names = new Set<string>();
  const collect = (candidate: ASTNode): void => {
    if (
      candidate !== node &&
      (candidate.type === "ClassDeclaration" || candidate.type === "ClassExpression")
    ) return;
    if (
      isMemberExpressionWithObject(candidate) && isNode(candidate.property) &&
      candidate.property.type === "PrivateName" && isNode(candidate.property.id) &&
      candidate.property.id.type === "Identifier" &&
      typeof candidate.property.id.name === "string"
    ) names.add(candidate.property.id.name);
    forEachChild(candidate, collect);
  };
  collect(node);
  return names;
}

function referencedPrivateClassMemberValues(
  members: readonly ASTNode[],
  roots: readonly ASTNode[],
): ASTNode[] {
  const privateMembers = new Map<string, ASTNode[]>();
  for (const member of members) {
    const name = privateClassMemberName(member);
    if (name === null) continue;
    const values = privateMembers.get(name) ?? [];
    values.push(member);
    privateMembers.set(name, values);
  }

  const pending = roots.flatMap((root) => [...referencedPrivateClassMemberNames(root)]);
  const seen = new Set<string>();
  const values: ASTNode[] = [];
  while (pending.length > 0) {
    const name = pending.pop() as string;
    if (seen.has(name)) continue;
    seen.add(name);
    for (const member of privateMembers.get(name) ?? []) {
      values.push(...classMemberValues(member));
      pending.push(...referencedPrivateClassMemberNames(member));
    }
  }
  return values;
}

function classInstanceCapabilityValues(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): ASTNode[] {
  return localClassObjects(node, scope, nodeScopes, new BindingPath())
    .filter((classObject) => classObject.access === "static")
    .flatMap((classObject) =>
      classMemberPropertyValues(
        classObject.classValue,
        null,
        "instance",
        nodeScopes.get(classObject.classValue) ?? scope,
        nodeScopes,
        new Set(),
      )
    );
}

function arrayPropertyValues(
  expression: ASTNode,
  propertyName: string | null,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): ASTNode[] {
  const elements = Array.isArray(expression.elements) ? expression.elements : [];
  let candidates: unknown[] = elements;
  if (propertyName !== null) {
    if (!/^(?:0|[1-9]\d*)$/.test(propertyName)) return [];
    const index = Number(propertyName);
    candidates = Number.isSafeInteger(index) && index < elements.length ? [elements[index]] : [];
  }
  const values: ASTNode[] = [];
  for (const candidate of candidates) {
    if (!isNode(candidate)) continue;
    if (candidate.type !== "SpreadElement") {
      values.push(candidate);
      continue;
    }
    if (!isNode(candidate.argument)) continue;
    values.push(...objectPropertyValues(
      candidate.argument,
      null,
      nodeScopes.get(candidate.argument) ?? scope,
      nodeScopes,
      new BindingPath(seen),
    ));
  }
  return values;
}

function objectLiteralPropertyValues(
  expression: ASTNode,
  propertyName: string | null,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): ASTNode[] {
  const values: ASTNode[] = [];
  const properties = Array.isArray(expression.properties) ? expression.properties : [];
  for (const property of properties) {
    if (!isNode(property)) continue;
    const contribution = objectLiteralPropertyContribution(
      property,
      propertyName,
      scope,
      nodeScopes,
      seen,
    );
    if (contribution === null) continue;
    if (contribution.shadowsNamedProperty) values.length = 0;
    values.push(...contribution.values);
  }
  return values;
}

function objectLiteralPropertyContribution(
  property: ASTNode,
  propertyName: string | null,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): { values: readonly ASTNode[]; shadowsNamedProperty: boolean } | null {
  if (property.type === "SpreadElement" && isNode(property.argument)) {
    return {
      values: objectPropertyValues(
        property.argument,
        propertyName,
        nodeScopes.get(property.argument) ?? scope,
        nodeScopes,
        new BindingPath(seen),
      ),
      shadowsNamedProperty: false,
    };
  }
  if (property.type === "ObjectMethod") {
    const key = staticPropertyKey(property);
    if (propertyName !== null && key !== null && key !== propertyName) return null;
    return {
      values: objectMethodValues(property),
      shadowsNamedProperty: propertyName !== null && key === propertyName,
    };
  }
  if (property.type !== "ObjectProperty" || !isNode(property.value)) return null;
  const key = staticPropertyKey(property);
  if (propertyName !== null && key !== null && key !== propertyName) return null;
  return {
    values: [property.value],
    shadowsNamedProperty: propertyName !== null && key === propertyName,
  };
}

function objectMethodValues(property: ASTNode): ASTNode[] {
  if (property.kind === "get") return [...functionReturnExpressions(property)];
  if (property.kind === "set") return [];
  return [property];
}

function bindingPropertyValues(
  binding: Binding,
  propertyName: string | null,
  readScope: Scope,
  readPosition: number | null,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): ASTNode[] {
  countResolutionSteps(1 + (binding.propertyInitializers.length >> 3));
  const sequencedValues = propertyName === null || readPosition === null
    ? []
    : binding.propertyInitializers.filter((initializer) =>
      initializer.propertyName === propertyName && initializer.definitelyAssigned &&
      initializer.executionScope === readScope && initializer.position !== null &&
      initializer.position < readPosition
    );
  const latestSequencedValue = sequencedValues.at(-1);
  const latestPosition = latestSequencedValue?.position;
  if (
    latestSequencedValue !== undefined && latestPosition !== null &&
    latestPosition !== undefined && readPosition !== null
  ) {
    const uncertainValues = binding.propertyInitializers
      .filter((initializer) =>
        (initializer.propertyName === null || initializer.propertyName === propertyName) &&
        (initializer.position === null || initializer.position > latestPosition) &&
        (initializer.position === null || initializer.position < readPosition)
      )
      .map((initializer) => initializer.value);
    return [latestSequencedValue.value, ...uncertainValues];
  }
  const assignedValues = binding.propertyInitializers
    .filter((initializer) =>
      propertyName === null || initializer.propertyName === null ||
      initializer.propertyName === propertyName
    )
    .map((initializer) => initializer.value);
  return [
    ...assignedValues,
    ...propertyValuesFromSources(
      binding.propertySources,
      propertyName,
      binding.scope,
      nodeScopes,
      seen,
    ),
    ...propertyValuesFromSources(
      binding.initializers,
      propertyName,
      binding.scope,
      nodeScopes,
      seen,
    ),
  ];
}

function propertyValuesFromSources(
  sources: readonly ASTNode[],
  propertyName: string | null,
  fallbackScope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): ASTNode[] {
  return sources.flatMap((source) => {
    const scope = nodeScopes.get(source) ?? fallbackScope;
    // Literal lookup only recurses for spreads, which copy the path themselves.
    if (source.type === "ObjectExpression") {
      return objectLiteralPropertyValues(source, propertyName, scope, nodeScopes, seen);
    }
    return objectPropertyValues(source, propertyName, scope, nodeScopes, new BindingPath(seen));
  });
}

function assignedPropertyValuesFromSources(
  sources: readonly ASTNode[],
  propertyName: string | null,
  fallbackScope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): ASTNode[] {
  const values: ASTNode[] = [];
  for (const source of sources) {
    const sourceScope = nodeScopes.get(source) ?? fallbackScope;
    if (
      propertyName !== null &&
      sourceDefinitelyDefinesProperty(source, propertyName)
    ) values.length = 0;
    values.push(...objectPropertyValues(
      source,
      propertyName,
      sourceScope,
      nodeScopes,
      new BindingPath(seen),
    ));
  }
  return values;
}

function sourceDefinitelyDefinesProperty(node: ASTNode, propertyName: string): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "ObjectExpression" && Array.isArray(expression.properties)) {
    return expression.properties.some((property) =>
      isNode(property) && property.type !== "SpreadElement" &&
      staticPropertyKey(property) === propertyName
    );
  }
  if (expression.type === "ArrayExpression" && Array.isArray(expression.elements)) {
    if (!/^(?:0|[1-9]\d*)$/.test(propertyName)) return false;
    const index = Number(propertyName);
    return Number.isSafeInteger(index) && isNode(expression.elements[index]);
  }
  if (isAliasAssignmentExpression(expression)) {
    return sourceDefinitelyDefinesProperty(expression.right, propertyName);
  }
  const branches = expressionBranches(expression);
  return branches !== null &&
    sourceDefinitelyDefinesProperty(branches[0], propertyName) &&
    sourceDefinitelyDefinesProperty(branches[1], propertyName);
}

function definedPropertyValues(
  args: readonly ASTNode[],
  propertyName: string | null,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): ASTNode[] {
  const target = args[0];
  if (target === undefined) return [];
  const values = [
    ...objectPropertyValues(
      target,
      propertyName,
      nodeScopes.get(target) ?? scope,
      nodeScopes,
      new BindingPath(seen),
    ),
  ];
  const definedName = staticString(args[1]);
  if (
    args[2] !== undefined &&
    (propertyName === null || definedName === null || definedName === propertyName)
  ) {
    values.push(...descriptorDefinedValues(
      args[2],
      nodeScopes.get(args[2]) ?? scope,
      nodeScopes,
      seen,
    ));
  }
  return values;
}

function descriptorDefinedValues(
  descriptor: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): ASTNode[] {
  const values = [
    ...objectPropertyValues(
      descriptor,
      "value",
      scope,
      nodeScopes,
      new BindingPath(seen),
    ),
  ];
  for (
    const getter of objectPropertyValues(
      descriptor,
      "get",
      scope,
      nodeScopes,
      new BindingPath(seen),
    )
  ) {
    const returned = localFunctionValues(
      getter,
      nodeScopes.get(getter) ?? scope,
      nodeScopes,
      new BindingPath(seen),
    ).flatMap(functionReturnExpressions);
    values.push(...(returned.length > 0 ? returned : [getter]));
  }
  return values;
}

// `seen` carries the bindings already on the current walk. A probe launched from
// inside `objectPropertyValues` must keep it: restarting with a fresh set lets a
// binding whose initializer reads itself (`a = a.map(...)`) re-enter the walk
// without end and overflow the stack.
function objectIntrinsicCallArguments(
  node: ASTNode,
  method: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): ResolvedCallArguments {
  return argumentsForResolvedCall(
    node,
    (callee) =>
      resolvesToGlobalIntrinsicMember(
        callee,
        "Object",
        method,
        scope,
        nodeScopes,
        new BindingPath(seen),
      ),
    scope,
    nodeScopes,
    seen,
  );
}

type ResolvedCallArguments = ASTNode[] | null | undefined;

function argumentsForResolvedCall(
  node: ASTNode,
  resolvesCallee: (callee: ASTNode) => boolean,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): ResolvedCallArguments {
  if (!isCallExpression(node) || !isNode(node.callee)) return undefined;
  const callee = unwrapExpression(node.callee);
  const args = callArguments(node);
  if (resolvesCallee(callee)) return args;
  if (isMemberExpressionWithObject(callee) && resolvesCallee(callee.object)) {
    const invocation = memberPropertyName(callee);
    if (invocation === "call") return args.slice(1);
    if (invocation === "apply" || invocation === "bind") return null;
  }
  if (
    resolvesToGlobalIntrinsicMember(
      callee,
      "Reflect",
      "apply",
      scope,
      nodeScopes,
      new BindingPath(seen),
    ) &&
    args[0] !== undefined && resolvesCallee(args[0])
  ) return null;
  return undefined;
}

function staticString(node: ASTNode | undefined): string | null {
  if (!node) return null;
  const expression = unwrapExpression(node);
  if (expression.type === "StringLiteral" && typeof expression.value === "string") {
    return expression.value;
  }
  if (expression.type === "TemplateLiteral") {
    const expressions = expression.expressions;
    const quasis = expression.quasis;
    if (!Array.isArray(expressions) || expressions.length !== 0 || !Array.isArray(quasis)) {
      return null;
    }
    const first = quasis[0];
    if (!isNode(first) || typeof first.value !== "object" || first.value === null) return null;
    const cooked = (first.value as { cooked?: unknown }).cooked;
    return typeof cooked === "string" ? cooked : null;
  }
  if (
    expression.type === "BinaryExpression" && expression.operator === "+" &&
    isNode(expression.left) && isNode(expression.right)
  ) {
    const left = staticString(expression.left);
    const right = staticString(expression.right);
    return left === null || right === null ? null : left + right;
  }
  return null;
}

function staticStringFromImmutableBinding(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
  seen = new BindingPath(),
): string | null {
  const direct = staticString(node);
  if (direct !== null) return direct;

  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (
      binding === null || binding.hasAliasAssignment || seen.has(binding) ||
      binding.initializers.length !== 1 || !Number.isSafeInteger(expression.start)
    ) return null;
    const initializer = binding.initializers[0]!;
    if (
      !isDirectConstBindingInitializer(initializer, parents) ||
      !Number.isSafeInteger(initializer.end) ||
      (initializer.end as number) > (expression.start as number)
    ) return null;
    seen.add(binding);
    return staticStringFromImmutableBinding(
      initializer,
      nodeScopes.get(initializer) ?? binding.scope,
      nodeScopes,
      parents,
      seen,
    );
  }
  if (
    expression.type === "BinaryExpression" && expression.operator === "+" &&
    isNode(expression.left) && isNode(expression.right)
  ) {
    const left = staticStringFromImmutableBinding(
      expression.left,
      nodeScopes.get(expression.left) ?? scope,
      nodeScopes,
      parents,
      new BindingPath(seen),
    );
    if (left === null) return null;
    const right = staticStringFromImmutableBinding(
      expression.right,
      nodeScopes.get(expression.right) ?? scope,
      nodeScopes,
      parents,
      new BindingPath(seen),
    );
    return right === null ? null : left + right;
  }
  return null;
}

function isDirectConstBindingInitializer(
  initializer: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  const declaratorLink = parents.get(initializer);
  if (
    declaratorLink?.key !== "init" ||
    declaratorLink.parent.type !== "VariableDeclarator" ||
    !isNode(declaratorLink.parent.id) || declaratorLink.parent.id.type !== "Identifier"
  ) return false;
  const declarationLink = parents.get(declaratorLink.parent);
  return declarationLink?.parent.type === "VariableDeclaration" &&
    declarationLink.parent.kind === "const";
}

function memberPropertyName(node: ASTNode): string | null {
  if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return null;
  const property = isNode(node.property) ? node.property : undefined;
  if (!property) return null;
  if (node.computed === true) {
    const stringName = staticString(property);
    if (stringName !== null) return stringName;
    return staticNonStringPropertyName(property);
  }
  return property.type === "Identifier" && typeof property.name === "string" ? property.name : null;
}

function staticNumericPropertyName(node: ASTNode): string | null {
  if (node.type === "NumericLiteral" && typeof node.value === "number") {
    return String(node.value);
  }
  if (
    node.type !== "UnaryExpression" ||
    (node.operator !== "+" && node.operator !== "-") ||
    !isNode(node.argument)
  ) return null;
  const argument = unwrapExpression(node.argument);
  if (argument.type !== "NumericLiteral" || typeof argument.value !== "number") return null;
  return String(node.operator === "-" ? -argument.value : +argument.value);
}

function staticNonStringPropertyName(node: ASTNode): string | null {
  const expression = unwrapExpression(node);
  const numericName = staticNumericPropertyName(expression);
  if (numericName !== null) return numericName;
  if (expression.type === "BigIntLiteral" && typeof expression.value === "string") {
    return expression.value;
  }
  if (expression.type === "BooleanLiteral" && typeof expression.value === "boolean") {
    return String(expression.value);
  }
  if (expression.type === "NullLiteral") return "null";
  return null;
}

function staticBoolean(node: ASTNode | undefined): boolean | null {
  if (!node) return null;
  const expression = unwrapExpression(node);
  return expression.type === "BooleanLiteral" && typeof expression.value === "boolean"
    ? expression.value
    : null;
}

function descriptorDefinesEnumerableProperty(node: ASTNode | undefined): boolean {
  if (!node) return false;
  const expression = unwrapExpression(node);
  if (expression.type !== "ObjectExpression") return false;
  const properties = Array.isArray(expression.properties) ? expression.properties : [];
  for (const property of properties) {
    if (!isNode(property) || property.type !== "ObjectProperty") continue;
    if (staticPropertyKey(property) !== "enumerable") continue;
    return staticBoolean(patternChild(property.value)) === true;
  }
  return false;
}

function objectPropertyIsProtoSetter(property: ASTNode): boolean {
  if (!isNode(property) || property.type !== "ObjectProperty" || !isNode(property.key)) {
    return false;
  }
  return property.computed !== true && staticPropertyKey(property) === "__proto__";
}

function objectPropertyMayDefineEnumerableProto(property: ASTNode): boolean {
  if (
    !isNode(property) ||
    (property.type !== "ObjectProperty" && property.type !== "ObjectMethod") ||
    !isNode(property.key)
  ) {
    return false;
  }
  if (property.computed !== true) {
    return property.type === "ObjectMethod" && staticPropertyKey(property) === "__proto__";
  }
  const key = staticString(property.key);
  return key === null || key === "__proto__";
}

function objectLiteralMutatesPrototype(node: ASTNode): boolean {
  const expression = unwrapExpression(node);
  if (expression.type !== "ObjectExpression") return false;
  const properties = Array.isArray(expression.properties) ? expression.properties : [];
  return properties.some(objectPropertyIsProtoSetter);
}

function objectLiteralMayDefineEnumerableProto(node: ASTNode): boolean {
  const expression = unwrapExpression(node);
  if (expression.type !== "ObjectExpression") return false;
  const properties = Array.isArray(expression.properties) ? expression.properties : [];
  return properties.some(objectPropertyMayDefineEnumerableProto);
}

function isImportMetaUrl(node: ASTNode | undefined): boolean {
  return isImportMetaMember(node, "url");
}

function isImportMeta(node: ASTNode | undefined): boolean {
  if (!node) return false;
  const expression = unwrapExpression(node);
  return expression.type === "MetaProperty" && isNode(expression.meta) &&
    expression.meta.name === "import" && isNode(expression.property) &&
    expression.property.name === "meta";
}

function isImportMetaResolve(node: ASTNode | undefined): boolean {
  return isImportMetaMember(node, "resolve");
}

function importMetaPathProperty(node: ASTNode | undefined): "dirname" | "filename" | null {
  if (isImportMetaMember(node, "dirname")) return "dirname";
  if (isImportMetaMember(node, "filename")) return "filename";
  return null;
}

function isImportMetaMember(node: ASTNode | undefined, propertyName: string): boolean {
  if (!node) return false;
  const expression = unwrapExpression(node);
  if (
    (expression.type !== "MemberExpression" && expression.type !== "OptionalMemberExpression") ||
    memberPropertyName(expression) !== propertyName || !isNode(expression.object)
  ) return false;
  const object = unwrapExpression(expression.object);
  return isImportMeta(object);
}

const TS_EXPRESSION_WRAPPER_TYPES = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "TSNonNullExpression",
  "TSInstantiationExpression",
]);

/**
 * TypeScript container nodes whose contents compile to executable JavaScript:
 * namespace bodies, enum members, `export =` assignments, and constructor
 * parameter properties all run at module evaluation, so a position inside one
 * is not type-only.
 */
const EXECUTABLE_TS_CONTAINER_TYPES = new Set([
  "TSModuleBlock",
  "TSEnumBody",
  "TSEnumMember",
  "TSExportAssignment",
  "TSParameterProperty",
]);

function isExecutableTypeScriptContainer(parent: ASTNode): boolean {
  return EXECUTABLE_TS_CONTAINER_TYPES.has(parent.type) ||
    ((parent.type === "TSModuleDeclaration" || parent.type === "TSEnumDeclaration") &&
      parent.declare !== true);
}

function isTypeAnnotationKey(key: string): boolean {
  return key === "typeAnnotation" || key === "returnType" || key === "typeParameters";
}

function isTypeOnlyPosition(node: ASTNode, parents: WeakMap<ASTNode, ParentLink>): boolean {
  let current = node;
  while (true) {
    const link = parents.get(current);
    if (!link) return false;
    const parent = link.parent;
    if (parent.type.startsWith("TS")) {
      if (TS_EXPRESSION_WRAPPER_TYPES.has(parent.type) && link.key === "expression") {
        current = parent;
        continue;
      }
      // A namespace or enum emits runtime code unless it is ambient, so its
      // contents stay subject to capability analysis.
      if (isExecutableTypeScriptContainer(parent)) {
        current = parent;
        continue;
      }
      return true;
    }
    if (isTypeAnnotationKey(link.key)) return true;
    current = parent;
  }
}

function isBindingIdentifier(
  node: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  let current = node;
  while (true) {
    const link = parents.get(current);
    if (!link) return false;
    const { parent, key } = link;
    if (isDirectBindingPosition(parent, key)) return true;
    if (isNestedBindingPatternPosition(parent, key, parents)) {
      current = parent;
      continue;
    }
    return false;
  }
}

function isDirectBindingPosition(parent: ASTNode, key: string): boolean {
  return (parent.type === "VariableDeclarator" && key === "id") ||
    (isFunction(parent) && key === "params") ||
    (parent.type === "CatchClause" && key === "param") ||
    (parent.type === "TSParameterProperty" && key === "parameter");
}

function isNestedBindingPatternPosition(
  parent: ASTNode,
  key: string,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  if (parent.type === "AssignmentPattern" && key === "left") return true;
  if (parent.type === "RestElement" && key === "argument") return true;
  if (parent.type === "ArrayPattern" && key === "elements") return true;
  if (parent.type === "ObjectPattern" && key === "properties") return true;
  return parent.type === "ObjectProperty" && key === "value" &&
    parents.get(parent)?.parent.type === "ObjectPattern";
}

function isIdentifierReference(
  node: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  if (
    node.type !== "Identifier" || isTypeOnlyPosition(node, parents) ||
    isBindingIdentifier(node, parents)
  ) return false;
  const link = parents.get(node);
  if (!link) return true;
  const { parent, key } = link;
  if (isStaticMemberProperty(parent, key)) return false;
  if (isStaticPropertyKey(parent, key)) return false;
  if (isStatementLabel(parent)) return false;
  if (isDeclarationName(parent, key)) return false;
  if (parent.type === "ExportSpecifier" && key === "exported") return false;
  return true;
}

function isStaticMemberProperty(parent: ASTNode, key: string): boolean {
  return (parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") &&
    key === "property" && parent.computed !== true;
}

function isStaticPropertyKey(parent: ASTNode, key: string): boolean {
  return ["ObjectProperty", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"].includes(
    parent.type,
  ) && key === "key" && parent.computed !== true;
}

function isStatementLabel(parent: ASTNode): boolean {
  return ["LabeledStatement", "BreakStatement", "ContinueStatement", "MetaProperty"].includes(
    parent.type,
  );
}

function isDeclarationName(parent: ASTNode, key: string): boolean {
  return parent.type.startsWith("Import") || key === "id" || key === "params" || key === "param";
}

function isGlobalObject(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  return resolveLookup(
    "isGlobalObject",
    node,
    scope,
    seen,
    (path) => followsToGlobalObject(node, scope, nodeScopes, path),
  );
}

function followsToGlobalObject(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    return identifierResolvesToGlobalObject(expression.name, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  if (branches !== null) {
    return followsToGlobalObject(branches[0], scope, nodeScopes, new BindingPath(seen)) ||
      followsToGlobalObject(branches[1], scope, nodeScopes, new BindingPath(seen));
  }
  if (
    isMemberExpressionWithObject(expression) &&
    GLOBAL_OBJECT_NAMES.has(memberPropertyName(expression) ?? "")
  ) {
    return isGlobalObject(expression.object, scope, nodeScopes, seen);
  }
  if (isValueOfCall(expression)) {
    return isGlobalObject(expression.callee.object, scope, nodeScopes, seen);
  }
  if (
    expression.type === "AssignmentExpression" &&
    ALIAS_ASSIGNMENT_OPERATORS.has(String(expression.operator)) && isNode(expression.right)
  ) {
    return isGlobalObject(expression.right, scope, nodeScopes, seen);
  }
  return false;
}

function identifierResolvesToGlobalObject(
  name: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  const binding = resolveBinding(scope, name);
  if (binding === null) return GLOBAL_OBJECT_NAMES.has(name);
  if (seen.has(binding)) return false;
  seen.add(binding);
  return binding.memberInitializers.some((initializer) =>
    (initializer.propertyName === null ||
      GLOBAL_OBJECT_NAMES.has(initializer.propertyName)) &&
    isGlobalObject(
      initializer.objectInitializer,
      nodeScopes.get(initializer.objectInitializer) ?? binding.scope,
      nodeScopes,
      new BindingPath(seen),
    )
  ) || binding.initializers.some((initializer) =>
    isGlobalObject(initializer, nodeScopes.get(initializer) ?? binding.scope, nodeScopes, seen)
  );
}

function isValueOfCall(
  node: ASTNode,
): node is ASTNode & { callee: ASTNode & { object: ASTNode } } {
  if (
    (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") ||
    !isNode(node.callee)
  ) return false;
  const callee = node.callee;
  return isMemberExpressionWithObject(callee) && memberPropertyName(callee) === "valueOf";
}

function isGlobalWorkerConstructor(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  return resolveLookup(
    "isGlobalWorkerConstructor",
    node,
    scope,
    seen,
    (path) => followsToGlobalWorkerConstructor(node, scope, nodeScopes, path),
  );
}

function followsToGlobalWorkerConstructor(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    return identifierResolvesToGlobalWorker(expression.name, scope, nodeScopes, seen);
  }
  if (isMemberExpressionWithObject(expression) && memberPropertyName(expression) === "Worker") {
    return isGlobalObject(expression.object, scope, nodeScopes);
  }
  if (
    expression.type === "TSQualifiedName" && isNode(expression.left) &&
    isNode(expression.right) && expression.right.type === "Identifier" &&
    expression.right.name === "Worker"
  ) {
    return isGlobalObject(expression.left, scope, nodeScopes);
  }
  const returned = localCallReturnExpressions(expression, scope, nodeScopes, seen);
  if (
    returned.some((value) =>
      isGlobalWorkerConstructor(
        value,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        new BindingPath(seen),
      )
    )
  ) return true;
  // `new (W = Worker)(...)` constructs whatever the assignment evaluates to,
  // which is its right-hand side.
  if (isAliasAssignmentExpression(expression)) {
    return isGlobalWorkerConstructor(expression.right, scope, nodeScopes, seen);
  }
  if (isReflectGetGlobalWorker(expression, scope, nodeScopes)) return true;
  return false;
}

function identifierResolvesToGlobalWorker(
  name: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  const binding = resolveBinding(scope, name);
  if (binding === null) return name === "Worker";
  if (seen.has(binding)) return false;
  seen.add(binding);
  return bindingHasGlobalWorkerObjectInitializer(binding, nodeScopes, seen) ||
    binding.initializers.some((initializer) =>
      isGlobalWorkerConstructor(
        initializer,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        seen,
      )
    );
}

function bindingHasGlobalWorkerObjectInitializer(
  binding: Binding,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  return binding.workerObjectInitializers.some((initializer) =>
    isGlobalObject(
      initializer,
      nodeScopes.get(initializer) ?? binding.scope,
      nodeScopes,
      new BindingPath(seen),
    )
  );
}

function isAliasAssignmentExpression(
  expression: ASTNode,
): expression is ASTNode & { right: ASTNode } {
  return expression.type === "AssignmentExpression" &&
    ALIAS_ASSIGNMENT_OPERATORS.has(String(expression.operator)) && isNode(expression.right);
}

function logicalAssignmentMayRetainTruthyLeft(expression: ASTNode): boolean {
  return expression.operator === "||=" || expression.operator === "??=";
}

function isReflectGetGlobalWorker(
  expression: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  if (expression.type !== "CallExpression" || !isNode(expression.callee)) return false;
  const callee = unwrapExpression(expression.callee);
  if (!isMemberExpressionWithObject(callee) || memberPropertyName(callee) !== "get") return false;
  const reflect = unwrapExpression(callee.object);
  if (
    reflect.type !== "Identifier" || reflect.name !== "Reflect" ||
    resolveBinding(scope, "Reflect") !== null
  ) return false;
  const args = callArguments(expression);
  return args[0] !== undefined &&
    isGlobalObject(args[0], scope, nodeScopes) &&
    staticString(args[1]) === "Worker";
}

function isGlobalUrlConstructor(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && expression.name === "URL") {
    return resolveBinding(scope, "URL") === null;
  }
  return (expression.type === "MemberExpression" ||
    expression.type === "OptionalMemberExpression") &&
    memberPropertyName(expression) === "URL" && isNode(expression.object) &&
    isGlobalObject(expression.object, scope, nodeScopes);
}

function isPlainObjectValue(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  if (programScope(scope).prototypeIntegrityUnknown) return false;
  const expression = unwrapExpression(node);
  if (expression.type === "ObjectExpression") {
    return !objectLiteralMutatesPrototype(expression);
  }
  if (expression.type !== "Identifier" || typeof expression.name !== "string") return false;
  const binding = resolveBinding(scope, expression.name);
  if (
    binding === null || binding.prototypeMutated || seen.has(binding) ||
    binding.initializers.length === 0
  ) return false;
  seen.add(binding);
  return binding.initializers.every((initializer) =>
    isPlainObjectValue(
      initializer,
      nodeScopes.get(initializer) ?? binding.scope,
      nodeScopes,
      seen,
    )
  );
}

function mayCopyEnumerableProtoProperty(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  const expression = unwrapExpression(node);
  if (enumerableProtoDefinitionTarget(expression, scope, nodeScopes) !== undefined) return true;
  if (expression.type === "ObjectExpression") {
    return objectLiteralMayDefineEnumerableProto(expression);
  }
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding) || binding.initializers.length === 0) return true;
    if (binding.enumerableProtoPropertyDefined) return true;
    seen.add(binding);
    return binding.initializers.some((initializer) =>
      mayCopyEnumerableProtoProperty(
        initializer,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        seen,
      )
    );
  }
  if (
    expression.type === "AssignmentExpression" &&
    ALIAS_ASSIGNMENT_OPERATORS.has(String(expression.operator)) && isNode(expression.right)
  ) {
    return mayCopyEnumerableProtoProperty(expression.right, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  if (branches !== null) return eitherBranchCopiesProto(branches, scope, nodeScopes, seen);
  return ![
    "ArrayExpression",
    "ArrowFunctionExpression",
    "BigIntLiteral",
    "BooleanLiteral",
    "ClassExpression",
    "FunctionExpression",
    "NullLiteral",
    "NumericLiteral",
    "RegExpLiteral",
    "StringLiteral",
    "TemplateLiteral",
  ].includes(expression.type);
}

function eitherBranchCopiesProto(
  branches: readonly [ASTNode, ASTNode],
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  return mayCopyEnumerableProtoProperty(branches[0], scope, nodeScopes, new BindingPath(seen)) ||
    mayCopyEnumerableProtoProperty(branches[1], scope, nodeScopes, new BindingPath(seen));
}

const CALLABLE_EXPRESSION_TYPES = new Set([
  "FunctionExpression",
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "ClassExpression",
  "ClassDeclaration",
]);

/**
 * Whether this expression can evaluate to a callable value this analysis can
 * see: a function or class written here, or a binding initialized from one. A
 * callable's `constructor` property is the Function code generator, so a
 * computed property read this analysis cannot resolve must fail closed on such
 * a value.
 */
function isCallableValue(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  const expression = unwrapExpression(node);
  if (CALLABLE_EXPRESSION_TYPES.has(expression.type)) return true;
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return false;
    // Imports, parameters, and destructured values have no initializer in this
    // syntax tree. They may still be callable, so an unresolved property name
    // on them must fail closed just like one on a local function.
    if (binding.initializers.length === 0) return true;
    seen.add(binding);
    return binding.initializers.some((initializer) =>
      isCallableValue(initializer, nodeScopes.get(initializer) ?? binding.scope, nodeScopes, seen)
    );
  }
  if (
    expression.type === "AssignmentExpression" &&
    ALIAS_ASSIGNMENT_OPERATORS.has(String(expression.operator)) && isNode(expression.right)
  ) {
    return isCallableValue(expression.right, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  if (branches !== null) return eitherBranchCallable(branches, scope, nodeScopes, seen);
  return false;
}

function eitherBranchCallable(
  branches: readonly [ASTNode, ASTNode],
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  return isCallableValue(branches[0], scope, nodeScopes, new BindingPath(seen)) ||
    isCallableValue(branches[1], scope, nodeScopes, new BindingPath(seen));
}

function isPrototypeOfCallableValue(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type !== "CallExpression" || !isNode(expression.callee)) return false;
  const callee = unwrapExpression(expression.callee);
  if (
    (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression") ||
    memberPropertyName(callee) !== "getPrototypeOf" || !isNode(callee.object)
  ) return false;
  if (
    !resolvesToGlobalIntrinsic(callee.object, "Object", scope, nodeScopes) &&
    !resolvesToGlobalIntrinsic(callee.object, "Reflect", scope, nodeScopes)
  ) return false;
  const args = Array.isArray(expression.arguments) ? expression.arguments.filter(isNode) : [];
  return args[0] !== undefined && isCallableValue(args[0], scope, nodeScopes);
}

function readsFunctionConstructorDescriptor(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  if (node.type !== "CallExpression" || !isNode(node.callee)) return false;
  const callee = unwrapExpression(node.callee);
  if (
    (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression") ||
    memberPropertyName(callee) !== "getOwnPropertyDescriptor" || !isNode(callee.object)
  ) return false;
  if (
    !resolvesToGlobalIntrinsic(callee.object, "Object", scope, nodeScopes) &&
    !resolvesToGlobalIntrinsic(callee.object, "Reflect", scope, nodeScopes)
  ) return false;
  const args = Array.isArray(node.arguments) ? node.arguments.filter(isNode) : [];
  const property = staticString(args[1]);
  return (property === null || property === "constructor") &&
    args[0] !== undefined && isPrototypeOfCallableValue(args[0], scope, nodeScopes);
}

function classifyLiteralWorkerUrl(
  value: string,
  specifier: string | null,
  requiresUnqualifiedWorkerShim = false,
): WorkerUrlClassification {
  if (REMOTE_OR_INLINE_URL.test(value)) return { kind: "remote" };
  if (FILE_URL.test(value)) return { kind: "file", specifier: null };
  if (!LOCAL_MODULE_SPECIFIER.test(value)) return { kind: "dynamic" };
  return {
    kind: "local",
    specifier,
    requiresUnqualifiedWorkerShim,
    resolutionBase: "route",
  };
}

function classifyUrlConstructorWorkerArgument(
  expression: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): WorkerUrlClassification | null {
  if (
    expression.type !== "NewExpression" || !isNode(expression.callee) ||
    !isGlobalUrlConstructor(expression.callee, scope, nodeScopes)
  ) return null;

  const args = callArguments(expression);
  const specifier = staticString(args[0]);
  if (specifier === null) return { kind: "dynamic" };
  const entry = classifyLiteralWorkerUrl(specifier, specifier);
  if (entry.kind !== "local") return entry;
  return classifyLocalUrlWorkerArgument(specifier, args[1]);
}

function classifyLocalUrlWorkerArgument(
  specifier: string,
  base: ASTNode | undefined,
): WorkerUrlClassification {
  if (isImportMetaUrl(base)) {
    return {
      kind: "local",
      specifier,
      requiresUnqualifiedWorkerShim: false,
      resolutionBase: "module",
    };
  }
  const staticBase = staticString(base);
  if (staticBase !== null && REMOTE_OR_INLINE_URL.test(staticBase)) return { kind: "remote" };
  if (staticBase !== null && FILE_URL.test(staticBase)) return { kind: "file", specifier: null };
  return { kind: "dynamic" };
}

function classifyWorkerArgument(
  argument: ASTNode | undefined,
  workerConstructor: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): WorkerUrlClassification {
  if (!argument) return { kind: "dynamic" };
  const literal = staticString(argument);
  if (literal !== null) {
    return classifyLiteralWorkerUrl(
      literal,
      literal,
      requiresUnqualifiedWorkerShim(workerConstructor, scope),
    );
  }

  const expression = unwrapExpression(argument);
  const urlArgument = classifyUrlConstructorWorkerArgument(expression, scope, nodeScopes);
  if (urlArgument !== null) return urlArgument;

  return { kind: "dynamic" };
}

function requiresUnqualifiedWorkerShim(workerConstructor: ASTNode, scope: Scope): boolean {
  const expression = unwrapExpression(workerConstructor);
  return !(expression.type === "Identifier" && expression.name === "Worker" &&
    resolveBinding(scope, "Worker") === null);
}

function isAliasInitializerUse(
  node: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  let current = node;
  let link = parents.get(current);
  while (link && isInertInspectionValueFlow(link)) {
    current = link.parent;
    link = parents.get(current);
  }
  if (!link) return false;
  if (
    current.type === "AssignmentExpression" &&
    ALIAS_ASSIGNMENT_OPERATORS.has(String(current.operator)) &&
    isNode(current.left) &&
    (current.left.type === "Identifier" ||
      isSafeGlobalObjectDestructuring(current.left)) &&
    link.parent.type === "ExpressionStatement" && link.key === "expression"
  ) return true;
  return (link.parent.type === "VariableDeclarator" && link.key === "init" &&
    isNode(link.parent.id) &&
    (link.parent.id.type === "Identifier" ||
      isSafeGlobalObjectDestructuring(link.parent.id))) ||
    (link.parent.type === "AssignmentExpression" && link.key === "right" &&
      ALIAS_ASSIGNMENT_OPERATORS.has(String(link.parent.operator)) &&
      isNode(link.parent.left) &&
      (link.parent.left.type === "Identifier" ||
        isSafeGlobalObjectDestructuring(link.parent.left)));
}

function isSafeGlobalObjectDestructuring(pattern: ASTNode): boolean {
  if (pattern.type !== "ObjectPattern" || !Array.isArray(pattern.properties)) return false;
  for (const property of pattern.properties) {
    if (!isNode(property) || property.type !== "ObjectProperty" || !isNode(property.key)) {
      return false;
    }
    const key = staticPropertyKey(property);
    if (
      key === null || key === "eval" || key === "Function" || key === "constructor" ||
      GLOBAL_OBJECT_NAMES.has(key)
    ) {
      return false;
    }
  }
  return true;
}

function isNewExpressionCallee(node: ASTNode, parents: WeakMap<ASTNode, ParentLink>): boolean {
  const link = parents.get(node);
  return link?.parent.type === "NewExpression" && link.key === "callee";
}

/**
 * The parent link of `node` once inert wrappers (`x as T`, `x!`, `<T>x`,
 * `x satisfies T`, parentheses) are climbed, so a position test sees the same
 * parent for `(globalThis as any).x` as for `globalThis.x`.
 */
function significantParentLink(
  node: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): ParentLink | undefined {
  let current = node;
  let link = parents.get(current);
  while (
    link && TS_EXPRESSION_WRAPPER_TYPES.has(link.parent.type) &&
    link.key === "expression"
  ) {
    current = link.parent;
    link = parents.get(current);
  }
  return link;
}

function isCallExpressionCallee(
  node: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  const link = significantParentLink(node, parents);
  return link !== undefined && isCallExpression(link.parent) && link.key === "callee";
}

/** `typeof x` yields a string, so the operand cannot escape through it. */
function isTypeofOperand(node: ASTNode, parents: WeakMap<ASTNode, ParentLink>): boolean {
  const link = significantParentLink(node, parents);
  return link?.parent.type === "UnaryExpression" && link.parent.operator === "typeof" &&
    link.key === "argument";
}

function isInertCapabilityInspection(
  node: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  let current = node;
  let link = parents.get(current);
  while (link && isInertInspectionValueFlow(link)) {
    if (isTruthyLogicalAndLeftGuard(link)) return true;
    current = link.parent;
    link = parents.get(current);
  }
  if (!link) return false;
  if (
    link.parent.type === "UnaryExpression" &&
    (link.parent.operator === "typeof" || link.parent.operator === "!") &&
    link.key === "argument"
  ) return true;
  if (isInertControlFlowUse(link)) return true;
  return link.parent.type === "BinaryExpression" &&
    (link.parent.operator === "===" || link.parent.operator === "!==") &&
    (link.key === "left" || link.key === "right");
}

function isTruthyLogicalAndLeftGuard(link: ParentLink): boolean {
  return link.parent.type === "LogicalExpression" &&
    link.parent.operator === "&&" &&
    link.key === "left";
}

function isInertInspectionValueFlow(link: ParentLink): boolean {
  if (TS_EXPRESSION_WRAPPER_TYPES.has(link.parent.type) && link.key === "expression") return true;
  if (
    link.parent.type === "ConditionalExpression" &&
    (link.key === "consequent" || link.key === "alternate")
  ) return true;
  return link.parent.type === "LogicalExpression" &&
    (link.key === "left" || link.key === "right");
}

function isInertControlFlowUse(link: ParentLink): boolean {
  return (link.key === "test" &&
    (link.parent.type === "IfStatement" ||
      link.parent.type === "ConditionalExpression" ||
      link.parent.type === "WhileStatement" ||
      link.parent.type === "DoWhileStatement" ||
      link.parent.type === "ForStatement")) ||
    (link.key === "discriminant" && link.parent.type === "SwitchStatement");
}

function isTrackedPrototypeMutatorInvocationUse(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  let current = node;
  let link = parents.get(current);
  while (
    link && TS_EXPRESSION_WRAPPER_TYPES.has(link.parent.type) &&
    link.key === "expression"
  ) {
    current = link.parent;
    link = parents.get(current);
  }
  if (!link) return false;
  if (
    isCallExpression(link.parent) && link.key === "arguments" &&
    borrowedPrototypeMutatorCallTargets(link.parent, scope, nodeScopes).length > 0
  ) return true;
  if (
    !isMemberExpressionWithObject(link.parent) || link.key !== "object" ||
    (memberPropertyName(link.parent) !== "call" && memberPropertyName(link.parent) !== "apply")
  ) return false;
  current = link.parent;
  link = parents.get(current);
  while (
    link && TS_EXPRESSION_WRAPPER_TYPES.has(link.parent.type) &&
    link.key === "expression"
  ) {
    current = link.parent;
    link = parents.get(current);
  }
  return link !== undefined && isCallExpression(link.parent) && link.key === "callee" &&
    borrowedPrototypeMutatorCallTargets(link.parent, scope, nodeScopes).length > 0;
}

function isMemberObjectUse(node: ASTNode, parents: WeakMap<ASTNode, ParentLink>): boolean {
  const link = significantParentLink(node, parents);
  return (link?.parent.type === "MemberExpression" ||
    link?.parent.type === "OptionalMemberExpression") &&
    link.key === "object";
}

function isReflectGetGlobalArgument(
  node: ASTNode,
  scope: Scope,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  const link = parents.get(node);
  if (link?.parent.type !== "CallExpression" || link.key !== "arguments") return false;
  const args = link.parent.arguments;
  if (!Array.isArray(args) || args[0] !== node || !isNode(link.parent.callee)) return false;
  const callee = unwrapExpression(link.parent.callee);
  if (
    (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression") ||
    memberPropertyName(callee) !== "get" || !isNode(callee.object)
  ) return false;
  const object = unwrapExpression(callee.object);
  return object.type === "Identifier" && object.name === "Reflect" &&
    resolveBinding(scope, "Reflect") === null;
}

interface MutableSourceCapabilityAnalysis {
  hasDynamicCodeGeneration: boolean;
  computedImports?: ComputedImportSite[];
  readsVariableKey: boolean;
  unresolvedComputedRead?: ASTNode;
  refusedPatternKey?: SourceCapabilityAnalysis["refusedPatternKey"];
  workers: WorkerUrlClassification[];
  moduleSpecifiers: string[];
  hasUnconstrainedDynamicImport: boolean;
  hasDynamicImport: boolean;
  usesImportMeta: boolean;
  usesJsx: boolean;
}

function recordModuleSpecifier(
  analysis: MutableSourceCapabilityAnalysis,
  specifier: string | null,
): void {
  if (specifier === null) analysis.hasUnconstrainedDynamicImport = true;
  else analysis.moduleSpecifiers.push(specifier);
}

function staticImportExportSpecifier(node: ASTNode): string | undefined {
  const isImport = node.type === "ImportDeclaration" && node.importKind !== "type" &&
    hasRuntimeSpecifiers(node, "importKind");
  const isExport = (node.type === "ExportNamedDeclaration" ||
    node.type === "ExportAllDeclaration") &&
    node.exportKind !== "type" &&
    hasRuntimeSpecifiers(node, "exportKind");
  if ((!isImport && !isExport) || !isNode(node.source)) return undefined;
  return staticString(node.source) ?? undefined;
}

function hasRuntimeSpecifiers(node: ASTNode, kind: "importKind" | "exportKind"): boolean {
  if (!Array.isArray(node.specifiers) || node.specifiers.length === 0) return true;
  return node.specifiers.some((specifier) => !isNode(specifier) || specifier[kind] !== "type");
}

function tsImportEqualsSpecifier(node: ASTNode): string | null | undefined {
  if (
    node.type !== "TSImportEqualsDeclaration" || node.importKind === "type" ||
    !isNode(node.moduleReference) ||
    node.moduleReference.type !== "TSExternalModuleReference" ||
    !isNode(node.moduleReference.expression)
  ) return undefined;
  return staticString(node.moduleReference.expression);
}

function dynamicImportSpecifier(node: ASTNode): string | null | undefined {
  if (node.type === "ImportExpression" && isNode(node.source)) return staticString(node.source);
  if (node.type !== "CallExpression" || !isNode(node.callee) || node.callee.type !== "Import") {
    return undefined;
  }
  const args = callArguments(node);
  return staticString(args[0]);
}

function applyModuleSpecifierCapability(
  node: ASTNode,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  const staticSpecifier = staticImportExportSpecifier(node);
  if (staticSpecifier !== undefined) analysis.moduleSpecifiers.push(staticSpecifier);

  const tsSpecifier = tsImportEqualsSpecifier(node);
  if (tsSpecifier !== undefined) recordModuleSpecifier(analysis, tsSpecifier);

  const importSpecifier = dynamicImportSpecifier(node);
  if (importSpecifier !== undefined) {
    analysis.hasDynamicImport = true;
    recordModuleSpecifier(analysis, importSpecifier);
    if (importSpecifier === null && typeof node.start === "number") {
      const { line, column } = sourcePosition(node);
      analysis.computedImports ??= [];
      analysis.computedImports.push({ start: node.start, line, column });
    }
  }
}

function applyIdentifierCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (node.type !== "Identifier" || typeof node.name !== "string") return;

  if (
    node.name === "Symbol" && resolveBinding(scope, node.name) === null &&
    isMutationTarget(node, parents)
  ) {
    analysis.hasDynamicCodeGeneration = true;
  }

  if (!isIdentifierReference(node, parents)) return;

  if (
    ["eval", "Function"].some((name) => resolvesToGlobalIntrinsic(node, name, scope, nodeScopes))
  ) {
    analysis.hasDynamicCodeGeneration = true;
  }

  if (
    isGlobalObject(node, scope, nodeScopes) &&
    !isMemberObjectUse(node, parents) &&
    !isTypeofOperand(node, parents) &&
    !isAliasInitializerUse(node, parents) &&
    !isReflectGetGlobalArgument(node, scope, parents)
  ) {
    analysis.hasDynamicCodeGeneration = true;
  }

  if (
    isGlobalWorkerConstructor(node, scope, nodeScopes) &&
    !isNewExpressionCallee(node, parents) &&
    !isAliasInitializerUse(node, parents)
  ) {
    analysis.workers.push({ kind: "dynamic" });
  }
}

function memberMayReadConstructor(
  node: ASTNode,
  property: string | null,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  // A symbol or a number can never spell "constructor", whatever the object is.
  const computedKeyCannotSpellConstructor = node.computed === true && isNode(node.property) &&
    (isDefinitelySymbolValue(node.property, scope, nodeScopes) ||
      isDefinitelyNumericValue(node.property, scope, nodeScopes));
  return !isMemberWriteTarget(node, parents) &&
    (property === "constructor" ||
      node.computed === true && property === null && !computedKeyCannotSpellConstructor);
}

/** Whether `node` names a runtime global, such as `Deno` or `globalThis.Deno`. */
function isRuntimeGlobal(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  const value = unwrapExpression(node);
  if (value.type === "Identifier" && typeof value.name === "string") {
    return resolveBinding(scope, value.name) === null;
  }
  return isMemberExpressionWithObject(value) && isGlobalObject(value.object, scope, nodeScopes);
}

function applyMemberCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return;
  const property = memberPropertyName(node);
  const object = patternChild(node.object);
  const objectIsProvablyPlain = object !== undefined &&
    isPlainObjectValue(object, scope, nodeScopes);
  const objectIsGlobal = object !== undefined && isGlobalObject(object, scope, nodeScopes);
  if (objectIsGlobal && property === "Symbol" && isMutationTarget(node, parents)) {
    analysis.hasDynamicCodeGeneration = true;
  }
  const mayReadConstructor = memberMayReadConstructor(node, property, scope, nodeScopes, parents);
  // `constructor` on a plain object is `Object`; on an array, string, number,
  // boolean or regular-expression literal it is that intrinsic. None of them is
  // `Function`, so the read is inert in one hop, and a second hop on the result
  // is a computed read on a callable this analysis rejects on its own.
  const objectConstructorIsInert = objectIsProvablyPlain ||
    object !== undefined && hasIntrinsicNonCallablePrototype(object, scope, nodeScopes);
  if (mayReadConstructor && !objectConstructorIsInert) {
    if (property === null) analysis.unresolvedComputedRead ??= node;
    if (property === null && object !== undefined && !isRuntimeGlobal(object, scope, nodeScopes)) {
      analysis.readsVariableKey = true;
    } else {
      analysis.hasDynamicCodeGeneration = true;
    }
  }
  if (
    property === "extensions" && object !== undefined &&
    resolvesToUnboundIdentifier(object, "require", scope, nodeScopes)
  ) {
    analysis.hasDynamicCodeGeneration = true;
  }
  if (
    resolvesToDenoCommand(node, scope, nodeScopes) &&
    !isNewExpressionCallee(node, parents) &&
    !isInertCapabilityInspection(node, parents) &&
    !isAliasInitializerUse(node, parents)
  ) {
    analysis.hasDynamicCodeGeneration = true;
  }
  if (!objectIsGlobal) return;
  applyGlobalMemberCapability(node, property, parents, analysis);
}

function applyGlobalMemberCapability(
  node: ASTNode,
  property: string | null,
  parents: WeakMap<ASTNode, ParentLink>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (property === null || property === "eval" || property === "Function") {
    analysis.hasDynamicCodeGeneration = true;
  }
  if (
    property === "Worker" && !isNewExpressionCallee(node, parents) &&
    !isAliasInitializerUse(node, parents)
  ) {
    analysis.workers.push({ kind: "dynamic" });
  }
}

function isMemberWriteTarget(
  node: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  let current = node;
  while (true) {
    const link = parents.get(current);
    if (!link) return false;
    if (
      link.parent.type === "AssignmentExpression" && link.key === "left" &&
      link.parent.operator === "="
    ) return true;
    if (
      (link.parent.type === "ForInStatement" || link.parent.type === "ForOfStatement") &&
      link.key === "left"
    ) return true;
    if (!isNestedBindingPatternPosition(link.parent, link.key, parents)) return false;
    current = link.parent;
  }
}

function isMutationTarget(
  node: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  let current = node;
  while (true) {
    // `(x as any) = v` assigns `x`: look through the wrappers to the
    // assignment, as the recorder does.
    const link = significantParentLink(current, parents);
    if (!link) return false;
    if (isDirectMutationTarget(link)) return true;
    if (!isNestedBindingPatternPosition(link.parent, link.key, parents)) return false;
    current = link.parent;
  }
}

const LEGACY_ACCESSOR_DEFINERS = new Set(["__defineGetter__", "__defineSetter__"]);

/**
 * Whether `node` reads `__defineGetter__` or `__defineSetter__`, which can
 * install an accessor named `constructor` on any object without an
 * assignment. A direct call with a key that provably cannot name a
 * prototype-integrity property is harmless; any other use (an unreadable
 * key, a borrowed `.call`/`.apply`, or storing the method) may be, so it
 * counts as a prototype-integrity write.
 */
function isLegacyAccessorDefinition(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  if (!isMemberExpressionWithObject(node)) return false;
  const name = memberPropertyName(node);
  const link = significantParentLink(node, parents);
  if (name === null) {
    // `a[k](...)` with a key this analysis cannot read may be either
    // definer; judge such a call, or a borrowed `.call`/`.apply` of it, by
    // its first argument like a named one. Other reads are handled by the
    // computed-member rules.
    if (node.computed !== true || computedKeyCannotSpellName(node, scope, nodeScopes)) {
      return false;
    }
    if (link && isMemberExpressionWithObject(link.parent) && link.key === "object") {
      const method = memberPropertyName(link.parent);
      return method === "call" || method === "apply";
    }
    if (!link || !isCallExpression(link.parent) || link.key !== "callee") return false;
  } else if (!LEGACY_ACCESSOR_DEFINERS.has(name)) {
    return false;
  } else if (!link || !isCallExpression(link.parent) || link.key !== "callee") {
    return true;
  }
  const key = callArguments(link.parent)[0];
  if (key === undefined) return true;
  const staticKey = staticString(key);
  if (staticKey !== null) return PROTOTYPE_INTEGRITY_PROPERTIES.has(staticKey);
  return !(isDefinitelySymbolValue(key, scope, nodeScopes) ||
    isDefinitelyNumericValue(key, scope, nodeScopes));
}

function isDirectMutationTarget(link: ParentLink): boolean {
  return link.parent.type === "AssignmentExpression" && link.key === "left" ||
    link.parent.type === "UpdateExpression" && link.key === "argument" ||
    link.parent.type === "UnaryExpression" && link.parent.operator === "delete" &&
      link.key === "argument" ||
    (link.parent.type === "ForInStatement" || link.parent.type === "ForOfStatement") &&
      link.key === "left";
}

function isDefinitelySymbolValue(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  context = createBindingProofContext(),
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    // A loop head or an unrecorded incoming value (a parameter, a member
    // read) can replace the symbol with any string, so fail closed on them.
    if (
      binding === null || binding.hasAliasAssignment || binding.loopAssigned ||
      binding.hasUnknownIncomingValue || binding.memberInitializers.length > 0 ||
      binding.initializers.length === 0
    ) return false;
    return proveBinding(
      context,
      binding,
      false,
      () =>
        binding.initializers.every((initializer) =>
          isDefinitelySymbolValue(
            initializer,
            nodeScopes.get(initializer) ?? binding.scope,
            nodeScopes,
            context,
          )
        ),
    );
  }
  if (isCallExpression(expression) && isNode(expression.callee)) {
    const callee = unwrapExpression(expression.callee);
    return resolvesDefinitelyToGlobalIntrinsic(callee, "Symbol", scope, nodeScopes) ||
      (isMemberExpressionWithObject(callee) && memberPropertyName(callee) === "for" &&
        resolvesDefinitelyToGlobalIntrinsic(callee.object, "Symbol", scope, nodeScopes));
  }
  if (isMemberExpressionWithObject(expression)) {
    const propertyName = memberPropertyName(expression);
    return propertyName !== null && WELL_KNOWN_SYMBOL_NAMES.has(propertyName) &&
      resolvesDefinitelyToGlobalIntrinsic(expression.object, "Symbol", scope, nodeScopes);
  }
  if (isAliasAssignmentExpression(expression)) {
    return expression.operator === "=" &&
      isDefinitelySymbolValue(expression.right, scope, nodeScopes, context);
  }
  const branches = expressionBranches(expression);
  return branches !== null &&
    isDefinitelySymbolValue(branches[0], scope, nodeScopes, context) &&
    isDefinitelySymbolValue(branches[1], scope, nodeScopes, context);
}

/** Literal forms whose prototype is an intrinsic that is not `Function`. */
const INTRINSIC_NON_CALLABLE_LITERAL_TYPES = new Set([
  "ArrayExpression",
  "BigIntLiteral",
  "BooleanLiteral",
  "NumericLiteral",
  "RegExpLiteral",
  "StringLiteral",
  "TemplateLiteral",
]);

/**
 * Whether the value is a literal (or a binding only ever holding literals) whose
 * `constructor` is `Array`, `String`, `Number`, `Boolean`, `BigInt` or `RegExp`.
 * Mirrors `isPlainObjectValue`: a later prototype mutation of the binding, or
 * one the module aims at a target this analysis cannot attribute (see
 * `Scope.prototypeIntegrityUnknown`), revokes the exemption, because the
 * mutated chain may end in `Function`, and
 * a value that arrived through destructuring (a member initializer), a
 * `for...of` / `for...in` loop, or a parameter is not resolved, so the binding
 * fails closed.
 */
function hasIntrinsicNonCallablePrototype(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  if (programScope(scope).prototypeIntegrityUnknown) return false;
  const expression = unwrapExpression(node);
  if (INTRINSIC_NON_CALLABLE_LITERAL_TYPES.has(expression.type)) return true;
  if (expression.type !== "Identifier" || typeof expression.name !== "string") return false;
  const binding = resolveBinding(scope, expression.name);
  if (
    binding === null || binding.prototypeMutated || binding.loopAssigned ||
    binding.hasUnknownIncomingValue || seen.has(binding) ||
    binding.initializers.length === 0 || binding.memberInitializers.length > 0
  ) return false;
  seen.add(binding);
  return binding.initializers.every((initializer) =>
    hasIntrinsicNonCallablePrototype(
      initializer,
      nodeScopes.get(initializer) ?? binding.scope,
      nodeScopes,
      seen,
    )
  );
}

/** Binary operators that coerce both operands and always yield a number or bigint. */
const NUMERIC_BINARY_OPERATORS = new Set([
  "-",
  "*",
  "/",
  "%",
  "**",
  "<<",
  ">>",
  ">>>",
  "&",
  "|",
  "^",
]);
const NUMERIC_UNARY_OPERATORS = new Set(["-", "+", "~"]);

function assignmentIsDefinitelyNumeric(
  expression: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  context: BindingProofContext,
): boolean {
  const operator = String(expression.operator);
  if (operator === "=") {
    return isDefinitelyNumericValue(expression.right as ASTNode, scope, nodeScopes, context);
  }
  if (NUMERIC_BINARY_OPERATORS.has(operator.slice(0, -1))) return true;
  return operator === "+=" && isNode(expression.left) &&
    isDefinitelyNumericValue(expression.left, scope, nodeScopes, context) &&
    isDefinitelyNumericValue(expression.right as ASTNode, scope, nodeScopes, context);
}

function identifierIsDefinitelyNumeric(
  name: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  context: BindingProofContext,
): boolean {
  const binding = resolveBinding(scope, name);
  if (
    binding === null || binding.loopAssigned || binding.hasUnknownIncomingValue ||
    binding.initializers.length === 0 || binding.memberInitializers.length > 0
  ) return false;
  return proveBinding(
    context,
    binding,
    true,
    () =>
      binding.initializers.every((initializer) =>
        isDefinitelyNumericValue(
          initializer,
          nodeScopes.get(initializer) ?? binding.scope,
          nodeScopes,
          context,
        )
      ),
  );
}

/**
 * Whether the expression can only evaluate to a number or bigint, so that as a
 * property key it can never spell "constructor".
 *
 * Only forms the language itself coerces count: literals, arithmetic and
 * bitwise operators, and `++`/`--`. Calls such as `Math.floor(x)` do not, since
 * `Math` and `Number` are mutable objects whose methods a module can replace.
 *
 * Bindings count when every recorded initializer is numeric and no value came
 * in through destructuring (recorded as member initializers this proof does not
 * resolve), a `for...of` / `for...in` loop (not recorded), or a parameter (the
 * caller's value is never recorded, and may be read before any assignment). Compound arithmetic assignments and `++`/`--` are
 * not recorded as initializers, and cannot turn a numeric value into the
 * string "constructor" (`0 += "x"` keeps the numeric prefix), so ignoring them
 * is sound. A self-reference inside the binding's own initializers (`n = n + 1`)
 * is numeric whenever every other initializer is, so a cycle resolves to true
 * rather than aborting the walk.
 */
function isDefinitelyNumericValue(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  context = createBindingProofContext(),
): boolean {
  const expression = unwrapExpression(node);
  if (
    expression.type === "NumericLiteral" || expression.type === "BigIntLiteral" ||
    expression.type === "UpdateExpression"
  ) return true;
  if (expression.type === "UnaryExpression") {
    return NUMERIC_UNARY_OPERATORS.has(String(expression.operator));
  }
  if (
    expression.type === "BinaryExpression" && isNode(expression.left) && isNode(expression.right)
  ) {
    const operator = String(expression.operator);
    if (NUMERIC_BINARY_OPERATORS.has(operator)) return true;
    return operator === "+" &&
      isDefinitelyNumericValue(expression.left, scope, nodeScopes, context) &&
      isDefinitelyNumericValue(expression.right, scope, nodeScopes, context);
  }
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    return identifierIsDefinitelyNumeric(expression.name, scope, nodeScopes, context);
  }
  if (expression.type === "AssignmentExpression" && isNode(expression.right)) {
    return assignmentIsDefinitelyNumeric(expression, scope, nodeScopes, context);
  }
  const branches = expressionBranches(expression);
  return branches !== null &&
    isDefinitelyNumericValue(branches[0], scope, nodeScopes, context) &&
    isDefinitelyNumericValue(branches[1], scope, nodeScopes, context);
}

function resolvesDefinitelyToGlobalIntrinsic(
  node: ASTNode,
  name: string,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null) return expression.name === name;
    if (
      binding.hasAliasAssignment || seen.has(binding) || binding.initializers.length === 0
    ) return false;
    seen.add(binding);
    return binding.initializers.every((initializer) =>
      resolvesDefinitelyToGlobalIntrinsic(
        initializer,
        name,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        new BindingPath(seen),
      )
    );
  }
  if (isMemberExpressionWithObject(expression) && memberPropertyName(expression) === name) {
    return isUnshadowedGlobalObjectExpression(expression.object, scope);
  }
  if (isAliasAssignmentExpression(expression)) {
    return expression.operator === "=" &&
      resolvesDefinitelyToGlobalIntrinsic(expression.right, name, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  return branches !== null &&
    resolvesDefinitelyToGlobalIntrinsic(
      branches[0],
      name,
      scope,
      nodeScopes,
      new BindingPath(seen),
    ) &&
    resolvesDefinitelyToGlobalIntrinsic(
      branches[1],
      name,
      scope,
      nodeScopes,
      new BindingPath(seen),
    );
}

function isUnshadowedGlobalObjectExpression(
  node: ASTNode,
  scope: Scope,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    return GLOBAL_OBJECT_NAMES.has(expression.name) &&
      resolveBinding(scope, expression.name) === null;
  }
  if (
    isMemberExpressionWithObject(expression) &&
    GLOBAL_OBJECT_NAMES.has(memberPropertyName(expression) ?? "")
  ) {
    return isUnshadowedGlobalObjectExpression(expression.object, scope);
  }
  return false;
}

function applyCallCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (!isCallExpression(node) || !isNode(node.callee)) return;
  if (readsFunctionConstructorDescriptor(node, scope, nodeScopes)) {
    analysis.hasDynamicCodeGeneration = true;
  }
  const callee = unwrapExpression(node.callee);
  applyReflectGetCapability(node, callee, scope, nodeScopes, analysis);
  applyDynamicRequireCapability(node, callee, scope, nodeScopes, analysis);
  applyGetBuiltinModuleCapability(node, scope, nodeScopes, analysis);
  applySubprocessCallCapability(node, scope, nodeScopes, analysis);
  applyReflectConstructionCapability(node, scope, nodeScopes, analysis);
  applyDescriptorReadCapability(node, scope, nodeScopes, analysis);
  applyIndirectPropertyCopyCapability(node, scope, nodeScopes, analysis);
}

function applyReflectConstructionCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  const args = argumentsForResolvedCall(
    node,
    (candidate) =>
      resolvesToGlobalIntrinsicMember(candidate, "Reflect", "construct", scope, nodeScopes),
    scope,
    nodeScopes,
  );
  if (args === undefined) return;
  if (args === null || args[0] && resolvesToDenoCommand(args[0], scope, nodeScopes)) {
    analysis.hasDynamicCodeGeneration = true;
  }
}

function applyIndirectPropertyCopyCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  for (const method of ["assign", "defineProperty"]) {
    if (objectIntrinsicCallArguments(node, method, scope, nodeScopes) === null) {
      analysis.hasDynamicCodeGeneration = true;
      return;
    }
  }
}

function applyReflectGetCapability(
  node: ASTNode,
  _callee: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  const args = argumentsForResolvedCall(
    node,
    (candidate) => resolvesToGlobalIntrinsicMember(candidate, "Reflect", "get", scope, nodeScopes),
    scope,
    nodeScopes,
  );
  if (args === undefined) return;
  if (args === null) {
    analysis.hasDynamicCodeGeneration = true;
    return;
  }
  const property = staticString(args[1]);
  if (property === null || property === "constructor") analysis.hasDynamicCodeGeneration = true;
  if (
    args[0] && isGlobalObject(args[0], scope, nodeScopes) &&
    (property === null || property === "eval" || property === "Function")
  ) {
    analysis.hasDynamicCodeGeneration = true;
  }
}

function applyDynamicRequireCapability(
  node: ASTNode,
  callee: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  const args = argumentsForResolvedCall(
    node,
    (candidate) => resolvesToUnboundIdentifier(candidate, "require", scope, nodeScopes),
    scope,
    nodeScopes,
  );
  if (args === undefined) return;
  const directRequire = callee.type === "Identifier" && callee.name === "require" &&
    resolveBinding(scope, "require") === null;
  const moduleSpecifier = args === null ? null : staticString(args[0]);
  if (args === null || !directRequire || moduleSpecifier === null) {
    analysis.hasUnconstrainedDynamicImport = true;
  } else {
    analysis.moduleSpecifiers.push(moduleSpecifier);
  }
}

const RESTRICTED_BUILTIN_MODULES = new Set([
  "child_process",
  "cluster",
  "inspector",
  "inspector/promises",
  "module",
  "node:repl",
  "node:test",
  "node:child_process",
  "node:cluster",
  "node:inspector",
  "node:inspector/promises",
  "node:module",
  "node:vm",
  "node:worker_threads",
  "repl",
  "vm",
  "worker_threads",
]);

function applyGetBuiltinModuleCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  const args = argumentsForResolvedCall(
    node,
    (candidate) => resolvesToMemberNamed(candidate, "getBuiltinModule", scope, nodeScopes),
    scope,
    nodeScopes,
  );
  if (args === undefined) return;
  const moduleName = args === null ? null : staticString(args[0]);
  if (moduleName === null || RESTRICTED_BUILTIN_MODULES.has(moduleName.toLowerCase())) {
    analysis.hasDynamicCodeGeneration = true;
  }
}

function resolvesToDenoCommand(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  return resolvesToGlobalIntrinsicMember(node, "Deno", "Command", scope, nodeScopes);
}

function resolvesToBunSubprocess(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  return ["spawn", "spawnSync"].some((property) =>
    resolvesToGlobalIntrinsicMember(node, "Bun", property, scope, nodeScopes)
  );
}

function resolvesToBunShell(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  return resolvesToGlobalIntrinsicMember(node, "Bun", "$", scope, nodeScopes);
}

function resolvesToBunPlugin(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  return resolvesToGlobalIntrinsicMember(node, "Bun", "plugin", scope, nodeScopes);
}

function resolvesToProcessExecve(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  return resolveLookup(
    "resolvesToProcessExecve",
    node,
    scope,
    seen,
    (path) => followsToProcessExecve(node, scope, nodeScopes, path),
  );
}

function followsToProcessExecve(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return false;
    seen.add(binding);
    return binding.processExecveImport || binding.memberInitializers.some((initializer) =>
      (initializer.propertyName === null || initializer.propertyName === "execve") &&
      resolvesToProcessObject(
        initializer.objectInitializer,
        nodeScopes.get(initializer.objectInitializer) ?? binding.scope,
        nodeScopes,
        new BindingPath(seen),
      )
    ) || binding.initializers.some((initializer) =>
      resolvesToProcessExecve(
        initializer,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        new BindingPath(seen),
      )
    );
  }
  if (isMemberExpressionWithObject(expression)) {
    if (!enterExpression("resolvesToProcessExecve", "", expression)) return false;
    try {
      const property = memberPropertyName(expression);
      if (
        property === "execve" &&
        resolvesToProcessObject(expression.object, scope, nodeScopes, new BindingPath(seen))
      ) return true;
      return objectPropertyValues(
        expression.object,
        property,
        scope,
        nodeScopes,
        new BindingPath(seen),
      ).some(
        (value) =>
          resolvesToProcessExecve(
            value,
            nodeScopes.get(value) ?? scope,
            nodeScopes,
            new BindingPath(seen),
          ),
      );
    } finally {
      leaveExpression("resolvesToProcessExecve", "", expression);
    }
  }
  const returned = localCallReturnExpressions(expression, scope, nodeScopes, seen);
  if (
    returned.some((value) =>
      resolvesToProcessExecve(
        value,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        new BindingPath(seen),
      )
    )
  ) return true;
  if (isAliasAssignmentExpression(expression)) {
    return resolvesToProcessExecve(expression.right, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  return branches !== null &&
    (followsToProcessExecve(branches[0], scope, nodeScopes, new BindingPath(seen)) ||
      followsToProcessExecve(branches[1], scope, nodeScopes, new BindingPath(seen)));
}

const PROCESS_INTERNAL_BINDING_MEMBERS = new Set(["binding", "_linkedBinding"]);

function resolvesToProcessInternalBinding(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  return resolveLookup(
    "resolvesToProcessInternalBinding",
    node,
    scope,
    seen,
    (path) => followsToProcessInternalBinding(node, scope, nodeScopes, path),
  );
}

function followsToProcessInternalBinding(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  const expression = unwrapExpression(node);
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return false;
    seen.add(binding);
    return binding.memberInitializers.some((initializer) =>
      (initializer.propertyName === null ||
        PROCESS_INTERNAL_BINDING_MEMBERS.has(initializer.propertyName)) &&
      resolvesToProcessObject(
        initializer.objectInitializer,
        nodeScopes.get(initializer.objectInitializer) ?? binding.scope,
        nodeScopes,
        new BindingPath(seen),
      )
    ) || binding.initializers.some((initializer) =>
      resolvesToProcessInternalBinding(
        initializer,
        nodeScopes.get(initializer) ?? binding.scope,
        nodeScopes,
        new BindingPath(seen),
      )
    );
  }
  if (isMemberExpressionWithObject(expression)) {
    if (!enterExpression("resolvesToProcessInternalBinding", "", expression)) return false;
    try {
      const property = memberPropertyName(expression);
      if (
        property !== null && PROCESS_INTERNAL_BINDING_MEMBERS.has(property) &&
        resolvesToProcessObject(expression.object, scope, nodeScopes, new BindingPath(seen))
      ) return true;
      return objectPropertyValues(
        expression.object,
        property,
        scope,
        nodeScopes,
        new BindingPath(seen),
      ).some(
        (value) =>
          resolvesToProcessInternalBinding(
            value,
            nodeScopes.get(value) ?? scope,
            nodeScopes,
            new BindingPath(seen),
          ),
      );
    } finally {
      leaveExpression("resolvesToProcessInternalBinding", "", expression);
    }
  }
  const returned = localCallReturnExpressions(expression, scope, nodeScopes, seen);
  if (
    returned.some((value) =>
      resolvesToProcessInternalBinding(
        value,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        new BindingPath(seen),
      )
    )
  ) return true;
  if (isAliasAssignmentExpression(expression)) {
    return resolvesToProcessInternalBinding(expression.right, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  return branches !== null &&
    (followsToProcessInternalBinding(branches[0], scope, nodeScopes, new BindingPath(seen)) ||
      followsToProcessInternalBinding(branches[1], scope, nodeScopes, new BindingPath(seen)));
}

function resolvesToProcessObject(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen = new BindingPath(),
): boolean {
  return resolveLookup(
    "resolvesToProcessObject",
    node,
    scope,
    seen,
    (path) => followsToProcessObject(node, scope, nodeScopes, path),
  );
}

function followsToProcessObject(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seen: BindingPath,
): boolean {
  const expression = unwrapExpression(node);
  if (resolvesToGlobalIntrinsic(expression, "process", scope, nodeScopes, new BindingPath(seen))) {
    return true;
  }
  if (expression.type === "Identifier" && typeof expression.name === "string") {
    const binding = resolveBinding(scope, expression.name);
    if (binding === null || seen.has(binding)) return false;
    seen.add(binding);
    return binding.processModuleObjectImport ||
      binding.initializers.some((initializer) =>
        resolvesToProcessObject(
          initializer,
          nodeScopes.get(initializer) ?? binding.scope,
          nodeScopes,
          new BindingPath(seen),
        )
      );
  }
  if (expression.type === "AwaitExpression" && isNode(expression.argument)) {
    return resolvesToProcessObject(expression.argument, scope, nodeScopes, seen);
  }
  const imported = dynamicImportSpecifier(expression);
  if (imported !== undefined) return isProcessModuleSpecifier(imported);
  if (
    expression.type === "TSExternalModuleReference" && isNode(expression.expression)
  ) {
    return isProcessModuleSpecifier(staticString(expression.expression));
  }
  const args = argumentsForResolvedCall(
    expression,
    (candidate) =>
      resolvesToUnboundIdentifier(candidate, "require", scope, nodeScopes) ||
      resolvesToMemberNamed(candidate, "getBuiltinModule", scope, nodeScopes),
    scope,
    nodeScopes,
  );
  if (args !== undefined) return args !== null && isProcessModuleSpecifier(staticString(args[0]));
  if (isAliasAssignmentExpression(expression)) {
    return resolvesToProcessObject(expression.right, scope, nodeScopes, seen);
  }
  const branches = expressionBranches(expression);
  return branches !== null &&
    (followsToProcessObject(branches[0], scope, nodeScopes, new BindingPath(seen)) ||
      followsToProcessObject(branches[1], scope, nodeScopes, new BindingPath(seen)));
}

function isProcessModuleSpecifier(specifier: string | null): boolean {
  return specifier !== null && PROCESS_MODULE_SPECIFIERS.has(specifier.toLowerCase());
}

function applySubprocessCallCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  const args = argumentsForResolvedCall(
    node,
    (candidate) =>
      resolvesToGlobalIntrinsicMember(candidate, "Deno", "run", scope, nodeScopes) ||
      resolvesToDenoCommand(candidate, scope, nodeScopes) ||
      resolvesToBunSubprocess(candidate, scope, nodeScopes) ||
      resolvesToBunShell(candidate, scope, nodeScopes) ||
      resolvesToBunPlugin(candidate, scope, nodeScopes) ||
      resolvesToProcessExecve(candidate, scope, nodeScopes) ||
      resolvesToProcessInternalBinding(candidate, scope, nodeScopes),
    scope,
    nodeScopes,
  );
  if (args !== undefined) analysis.hasDynamicCodeGeneration = true;
}

function applyTaggedTemplateCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (
    node.type === "TaggedTemplateExpression" && isNode(node.tag) &&
    resolvesToBunShell(node.tag, scope, nodeScopes)
  ) {
    analysis.hasDynamicCodeGeneration = true;
  }
}

function applyDescriptorReadCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  const pluralArgs = argumentsForResolvedCall(
    node,
    (candidate) =>
      resolvesToGlobalIntrinsicMember(
        candidate,
        "Object",
        "getOwnPropertyDescriptors",
        scope,
        nodeScopes,
      ),
    scope,
    nodeScopes,
  );
  if (pluralArgs !== undefined) {
    analysis.hasDynamicCodeGeneration = true;
    return;
  }
  const args = argumentsForResolvedCall(
    node,
    (candidate) =>
      resolvesToGlobalIntrinsicMember(
        candidate,
        "Object",
        "getOwnPropertyDescriptor",
        scope,
        nodeScopes,
      ) || resolvesToGlobalIntrinsicMember(
        candidate,
        "Reflect",
        "getOwnPropertyDescriptor",
        scope,
        nodeScopes,
      ),
    scope,
    nodeScopes,
  );
  if (args === undefined) return;
  if (args === null) {
    analysis.hasDynamicCodeGeneration = true;
    return;
  }
  const descriptorKey = staticString(args[1]);
  if (descriptorKey === null || descriptorKey === "constructor") {
    analysis.hasDynamicCodeGeneration = true;
  }
}

function applyObjectPatternCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (node.type !== "ObjectProperty" || parents.get(node)?.parent.type !== "ObjectPattern") return;
  const key = staticPropertyKey(node);
  if (!destructuredKeyMayExposeGenerator(key)) return;
  const source = objectPatternSource(node, parents);
  const ofGlobalObject = source !== undefined && isGlobalObject(source, scope, nodeScopes);
  const mayReadConstructor = key === null || key === "constructor";
  if (
    source !== undefined && !ofGlobalObject &&
    (!mayReadConstructor || isPlainObjectValue(source, scope, nodeScopes))
  ) return;
  analysis.hasDynamicCodeGeneration = true;
  if (key !== null) return;
  analysis.refusedPatternKey ??= {
    ...sourcePosition(node),
    ofRuntimeGlobal: ofGlobalObject ||
      source !== undefined && isRuntimeGlobal(source, scope, nodeScopes),
  };
}

function destructuredKeyMayExposeGenerator(key: string | null): boolean {
  return key === null || key === "eval" || key === "Function" || key === "constructor" ||
    key === "getOwnPropertyDescriptor" || key === "getOwnPropertyDescriptors";
}

function objectPatternSource(
  property: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): ASTNode | undefined {
  const pattern = parents.get(property)?.parent;
  if (pattern?.type !== "ObjectPattern") return undefined;
  const link = parents.get(pattern);
  if (!link) return undefined;
  if (
    link.parent.type === "VariableDeclarator" && link.key === "id" &&
    isNode(link.parent.init)
  ) return link.parent.init;
  if (
    link.parent.type === "AssignmentExpression" && link.key === "left" &&
    ALIAS_ASSIGNMENT_OPERATORS.has(String(link.parent.operator)) &&
    isNode(link.parent.right)
  ) return link.parent.right;
  return undefined;
}

function applyWorkerConstructionCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (
    node.type !== "NewExpression" || !isNode(node.callee) ||
    !isGlobalWorkerConstructor(node.callee, scope, nodeScopes)
  ) return;
  const args = callArguments(node);
  analysis.workers.push(classifyWorkerArgument(args[0], node.callee, scope, nodeScopes));
}

function applySubprocessConstructionCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (
    node.type === "NewExpression" && isNode(node.callee) &&
    resolvesToDenoCommand(node.callee, scope, nodeScopes)
  ) {
    analysis.hasDynamicCodeGeneration = true;
  }
}

function isNonEscapingModuleLoaderMemberUse(
  node: ASTNode,
  parents: WeakMap<ASTNode, ParentLink>,
): boolean {
  const link = significantParentLink(node, parents);
  if (link?.key !== "object" || !isMemberExpressionWithObject(link.parent)) return false;
  const property = memberPropertyName(link.parent);
  if (property === "name" || property === "length") return true;
  return (property === "call" || property === "apply" || property === "bind") &&
    isCallExpressionCallee(link.parent, parents);
}

function applyModuleLoaderReferenceCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (node.type === "Identifier") {
    if (!isIdentifierReference(node, parents)) return;
  } else if (!isMemberExpressionWithObject(node)) return;
  if (
    isCallExpressionCallee(node, parents) ||
    isNonEscapingModuleLoaderMemberUse(node, parents) ||
    isInertCapabilityInspection(node, parents) ||
    isAliasInitializerUse(node, parents) ||
    isMutationTarget(node, parents)
  ) return;
  // An unknown destructuring key is conservative evidence for an invocation,
  // but does not identify a loader value escaping from an ordinary object.
  if (
    resolvesToMemberNamed(node, "getBuiltinModule", scope, nodeScopes, new BindingPath(), false)
  ) {
    analysis.hasDynamicCodeGeneration = true;
  }
  if (
    !isMemberObjectUse(node, parents) &&
    resolvesToUnboundIdentifier(node, "require", scope, nodeScopes)
  ) {
    analysis.hasUnconstrainedDynamicImport = true;
  }
}

function applySubprocessReferenceCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (node.type === "Identifier" && !isIdentifierReference(node, parents)) return;
  if (
    resolvesToDenoCommand(node, scope, nodeScopes) &&
    !isNewExpressionCallee(node, parents) &&
    !isInertCapabilityInspection(node, parents) &&
    !isAliasInitializerUse(node, parents) &&
    !isBindingIdentifier(node, parents) &&
    !isMutationTarget(node, parents)
  ) {
    analysis.hasDynamicCodeGeneration = true;
  }
}

function applyPrototypeMutatorReferenceCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  parents: WeakMap<ASTNode, ParentLink>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (node.type === "Identifier" && !isIdentifierReference(node, parents)) return;
  if (
    resolvesToPrototypeMutator(node, scope, nodeScopes) &&
    !isCallExpressionCallee(node, parents) &&
    !isTrackedPrototypeMutatorInvocationUse(node, scope, nodeScopes, parents) &&
    !isInertCapabilityInspection(node, parents) &&
    !isAliasInitializerUse(node, parents) &&
    !isBindingIdentifier(node, parents) &&
    !isMutationTarget(node, parents)
  ) {
    analysis.hasDynamicCodeGeneration = true;
  }
}

function applyInheritedClassCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (
    (node.type !== "ClassDeclaration" && node.type !== "ClassExpression") ||
    !isNode(node.superClass) || !isNode(node.body) || !Array.isArray(node.body.body)
  ) return;

  const superScope = nodeScopes.get(node.superClass) ?? scope;
  const parentClasses = localClassObjects(
    node.superClass,
    superScope,
    nodeScopes,
    new BindingPath(),
  )
    .filter((parentClass) => parentClass.access === "static");
  for (const member of node.body.body) {
    if (!isNode(member)) continue;
    if (
      memberReferencesInheritedCapability(
        member,
        parentClasses,
        node,
        superScope,
        nodeScopes,
      )
    ) {
      analysis.hasDynamicCodeGeneration = true;
      return;
    }
  }
}

function memberReferencesInheritedCapability(
  member: ASTNode,
  parentClasses: readonly LocalClassObject[],
  blockedClass: ASTNode,
  superScope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
): boolean {
  const referencedNames = referencedSuperPropertyNames(member);
  if (referencedNames.size === 0) return false;
  const access = member.static === true ? "static" : "instance";
  return parentClasses.some((parentClass) =>
    [...referencedNames].some((referencedName) =>
      classMemberPropertyValues(
        parentClass.classValue,
        referencedName,
        access,
        nodeScopes.get(parentClass.classValue) ?? superScope,
        nodeScopes,
        new Set([blockedClass]),
      ).some((value) =>
        isCrossModuleCapabilityAlias(
          value,
          nodeScopes.get(value) ?? superScope,
          nodeScopes,
        )
      )
    )
  );
}

function isCrossModuleCapabilityAlias(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seenFunctions = new Set<ASTNode>(),
  seenValues = new Set<ASTNode>(),
): boolean {
  countResolutionSteps(1 + (seenValues.size >> 3));
  const expression = unwrapExpression(node);
  if (seenValues.has(expression)) return false;
  const nextSeenValues = new Set(seenValues);
  nextSeenValues.add(expression);
  return isGlobalObject(expression, scope, nodeScopes) ||
    isGlobalWorkerConstructor(expression, scope, nodeScopes) ||
    resolvesToPrototypeMutator(expression, scope, nodeScopes) ||
    resolvesToGlobalIntrinsicMember(expression, "Reflect", "get", scope, nodeScopes) ||
    resolvesToGlobalIntrinsicMember(
      expression,
      "Object",
      "getOwnPropertyDescriptor",
      scope,
      nodeScopes,
    ) ||
    resolvesToGlobalIntrinsicMember(
      expression,
      "Reflect",
      "getOwnPropertyDescriptor",
      scope,
      nodeScopes,
    ) ||
    resolvesToGlobalIntrinsicMember(
      expression,
      "Object",
      "getOwnPropertyDescriptors",
      scope,
      nodeScopes,
    ) ||
    resolvesToMemberNamed(expression, "getBuiltinModule", scope, nodeScopes) ||
    resolvesToDenoCommand(expression, scope, nodeScopes) ||
    resolvesToBunSubprocess(expression, scope, nodeScopes) ||
    resolvesToBunShell(expression, scope, nodeScopes) ||
    resolvesToBunPlugin(expression, scope, nodeScopes) ||
    resolvesToProcessExecve(expression, scope, nodeScopes) ||
    resolvesToProcessInternalBinding(expression, scope, nodeScopes) ||
    resolvesToUnboundIdentifier(expression, "require", scope, nodeScopes) ||
    ["Bun", "Deno", "Object", "Reflect", "process"].some((name) =>
      resolvesToGlobalIntrinsic(expression, name, scope, nodeScopes)
    ) ||
    functionReturnsCrossModuleCapability(
      expression,
      scope,
      nodeScopes,
      seenFunctions,
      nextSeenValues,
    ) ||
    objectPropertyValues(expression, null, scope, nodeScopes, new BindingPath()).some((
      value,
    ) =>
      isCrossModuleCapabilityAlias(
        value,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        seenFunctions,
        nextSeenValues,
      )
    ) ||
    classInstanceCapabilityValues(expression, scope, nodeScopes).some((value) =>
      isCrossModuleCapabilityAlias(
        value,
        nodeScopes.get(value) ?? scope,
        nodeScopes,
        seenFunctions,
        nextSeenValues,
      )
    );
}

function functionReturnsCrossModuleCapability(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  seenFunctions: Set<ASTNode>,
  seenValues: Set<ASTNode>,
): boolean {
  return localFunctionValues(node, scope, nodeScopes, new BindingPath()).some(
    (functionValue) => {
      if (seenFunctions.has(functionValue)) return false;
      const nextSeen = new Set(seenFunctions);
      nextSeen.add(functionValue);
      return functionReturnExpressions(functionValue).some((returned) =>
        isCrossModuleCapabilityAlias(
          returned,
          nodeScopes.get(returned) ?? scope,
          nodeScopes,
          nextSeen,
          seenValues,
        )
      );
    },
  );
}

function exportedDeclarationValues(node: ASTNode): ASTNode[] {
  if (!isNode(node.declaration)) return [];
  if (node.declaration.type !== "VariableDeclaration") return [node.declaration];
  const candidates: ASTNode[] = [];
  const declarations = Array.isArray(node.declaration.declarations)
    ? node.declaration.declarations
    : [];
  for (const declaration of declarations) {
    if (isNode(declaration) && isNode(declaration.init)) candidates.push(declaration.init);
  }
  return candidates;
}

function exportedLocalSpecifiers(node: ASTNode): ASTNode[] {
  if (isNode(node.source) || !Array.isArray(node.specifiers)) return [];
  const candidates: ASTNode[] = [];
  for (const specifier of node.specifiers) {
    if (isNode(specifier) && isNode(specifier.local)) candidates.push(specifier.local);
  }
  return candidates;
}

function applyExportedCapabilityAlias(
  node: ASTNode,
  scope: Scope,
  nodeScopes: WeakMap<ASTNode, Scope>,
  analysis: MutableSourceCapabilityAnalysis,
): void {
  if (
    (node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration") &&
    node.exportKind !== "type" && isNode(node.source) &&
    isProcessModuleSpecifier(staticString(node.source)) &&
    hasRuntimeSpecifiers(node, "exportKind")
  ) {
    const specifiers = Array.isArray(node.specifiers) ? node.specifiers : [];
    if (
      node.type === "ExportAllDeclaration" || specifiers.some((specifier) => {
        if (!isNode(specifier) || specifier.exportKind === "type") return false;
        if (specifier.type === "ExportNamespaceSpecifier") return true;
        if (!isNode(specifier.local)) return false;
        const name = specifier.local.type === "Identifier"
          ? specifier.local.name
          : staticString(specifier.local);
        return name === "getBuiltinModule" || name === "default" || name === "process";
      })
    ) analysis.hasDynamicCodeGeneration = true;
  }
  if (node.type !== "ExportNamedDeclaration" && node.type !== "ExportDefaultDeclaration") return;
  const candidates = node.type === "ExportDefaultDeclaration" && isNode(node.declaration)
    ? [node.declaration]
    : exportedDeclarationValues(node).concat(exportedLocalSpecifiers(node));
  if (candidates.some((candidate) => isCrossModuleCapabilityAlias(candidate, scope, nodeScopes))) {
    analysis.hasDynamicCodeGeneration = true;
  }
}

/**
 * Identifier names only: a read such as `c[lookup("<TOKEN>")]` is shown as
 * `c[…]`, so no literal, comment or call argument reaches an error or a log.
 */
function describeOperand(node: unknown): string {
  if (!isNode(node)) return "…";
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (node.type === "ThisExpression") return "this";
  return "…";
}

function sourcePosition(node: ASTNode): Pick<SourceLocation, "line" | "column"> {
  const loc = node.loc as { start?: { line?: number; column?: number } } | undefined;
  return {
    line: loc?.start?.line ?? 1,
    column: (loc?.start?.column ?? 0) + 1,
  };
}

function sourceLocation(node: ASTNode): SourceLocation {
  return {
    ...sourcePosition(node),
    expression: `${describeOperand(node.object)}[${describeOperand(node.property)}]`,
  };
}

/**
 * Parse executable JavaScript/TypeScript and classify capabilities that a raw
 * text scan cannot distinguish from inert strings, comments, types, or local
 * bindings. A null result means the parser could not read the source; callers
 * must retain their conservative fail-closed fallback in that case.
 *
 * The analysis is synchronous CPU work that grows faster than the source, so a
 * server must not run it on its request event loop; see source-analysis-pool.
 * `parser` lets a worker supply a parser from its static module graph.
 */
export async function analyzeSourceCapabilities(
  source: string,
  options: SourceParseOptions = {},
  parser?: ParseOnlyParser,
): Promise<SourceCapabilityAnalysis | null> {
  const program = await parseSource(source, options, parser);
  if (program === null) return null;

  try {
    return analyzeProgram(program);
  } catch (error) {
    if (isTooComplexError(error)) return TOO_COMPLEX_ANALYSIS;
    throw error;
  } finally {
    endValueResolution();
  }
}

/** The step limit, or an expression nested deeper than the call stack allows. */
function isTooComplexError(error: unknown): boolean {
  return error instanceof ResolutionLimitError || error instanceof RangeError;
}

/**
 * The same analysis on what `rewrite` makes of the parsed module, within
 * `steps`. It says nothing about the module as it was written.
 */
export async function analyzeRewrittenSource(
  source: string,
  options: SourceParseOptions,
  rewrite: (program: ASTNode) => void,
  steps: number,
  parser?: ParseOnlyParser,
): Promise<SourceCapabilityAnalysis | null> {
  const program = await parseSource(source, options, parser);
  if (program === null) return null;
  try {
    rewrite(program);
    return withinSteps(steps, () => analyzeProgram(program));
  } catch (error) {
    if (isTooComplexError(error)) return TOO_COMPLEX_ANALYSIS;
    throw error;
  } finally {
    endValueResolution();
  }
}

const TOO_COMPLEX_ANALYSIS: SourceCapabilityAnalysis = Object.freeze({
  hasDynamicCodeGeneration: true,
  tooComplex: true,
  onlyReadsVariableKeys: false,
  workers: [],
  moduleSpecifiers: [],
  hasUnconstrainedDynamicImport: true,
  hasDynamicImport: true,
  usesImportMeta: true,
  usesJsx: true,
});

function analyzeProgram(program: ASTNode): SourceCapabilityAnalysis {
  startValueResolution();
  const { nodeScopes, parents } = buildScopes(program);
  collectAssignments(program, nodeScopes, parents);

  const analysis: MutableSourceCapabilityAnalysis = {
    hasDynamicCodeGeneration: false,
    readsVariableKey: false,
    workers: [],
    moduleSpecifiers: [],
    hasUnconstrainedDynamicImport: false,
    hasDynamicImport: false,
    usesImportMeta: false,
    usesJsx: false,
  };

  const visit = (node: ASTNode): void => {
    const scope = nodeScopes.get(node);
    if (!scope || isTypeOnlyPosition(node, parents)) return;

    applyIdentifierCapability(node, scope, nodeScopes, parents, analysis);
    applyModuleSpecifierCapability(node, analysis);
    applyMemberCapability(node, scope, nodeScopes, parents, analysis);
    applyCallCapability(node, scope, nodeScopes, analysis);
    applyTaggedTemplateCapability(node, scope, nodeScopes, analysis);
    applyObjectPatternCapability(node, scope, nodeScopes, parents, analysis);
    applyWorkerConstructionCapability(node, scope, nodeScopes, analysis);
    applySubprocessConstructionCapability(node, scope, nodeScopes, analysis);
    applyModuleLoaderReferenceCapability(node, scope, nodeScopes, parents, analysis);
    applySubprocessReferenceCapability(node, scope, nodeScopes, parents, analysis);
    applyPrototypeMutatorReferenceCapability(
      node,
      scope,
      nodeScopes,
      parents,
      analysis,
    );
    applyInheritedClassCapability(node, scope, nodeScopes, analysis);
    applyExportedCapabilityAlias(node, scope, nodeScopes, analysis);
    if (isImportMeta(node)) analysis.usesImportMeta = true;
    if (node.type === "JSXElement" || node.type === "JSXFragment") analysis.usesJsx = true;
    // `with` resolves every identifier in its body against an arbitrary object
    // before the lexical scope, so nothing this analysis proves about a binding
    // holds inside it. Sloppy-mode scripts and CommonJS dependencies can use it.
    if (node.type === "WithStatement") analysis.hasDynamicCodeGeneration = true;

    forEachChild(node, visit);
  };

  visit(program);
  const read = analysis.unresolvedComputedRead;
  return {
    hasDynamicCodeGeneration: analysis.hasDynamicCodeGeneration || analysis.readsVariableKey,
    onlyReadsVariableKeys: analysis.readsVariableKey && !analysis.hasDynamicCodeGeneration,
    ...(read ? { unresolvedComputedRead: sourceLocation(read) } : {}),
    refusedPatternKey: analysis.refusedPatternKey,
    workers: analysis.workers,
    moduleSpecifiers: analysis.moduleSpecifiers,
    ...(analysis.computedImports ? { computedImports: analysis.computedImports } : {}),
    hasUnconstrainedDynamicImport: analysis.hasUnconstrainedDynamicImport,
    hasDynamicImport: analysis.hasDynamicImport,
    usesImportMeta: analysis.usesImportMeta,
    usesJsx: analysis.usesJsx,
  };
}

export type StaticRouteOptionsCapability = "present" | "absent" | "unknown";

const STATIC_STANDARD_ROUTE_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;
const STATIC_HTTP_METHOD_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Z]+$/;

function staticExportName(node: ASTNode | undefined): string | null {
  if (!isNode(node)) return null;
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (
    (node.type === "StringLiteral" || node.type === "Literal") &&
    typeof node.value === "string"
  ) return node.value;
  return null;
}

function isStaticCallableRouteValue(node: ASTNode | undefined): boolean {
  return isNode(node) && (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration" ||
    node.type === "ClassDeclaration" ||
    node.type === "ClassExpression"
  );
}

function staticDefaultRouteCapability(node: ASTNode | undefined): StaticRouteOptionsCapability {
  if (isTypeOnlyExportDeclaration(node)) return "absent";
  if (isStaticCallableRouteValue(node)) return "present";
  if (!isNode(node)) return "unknown";

  switch (node.type) {
    case "ArrayExpression":
    case "BooleanLiteral":
    case "NullLiteral":
    case "NumericLiteral":
    case "ObjectExpression":
    case "RegExpLiteral":
    case "StringLiteral":
      return "absent";
    default:
      return "unknown";
  }
}

function isTypeOnlyExportDeclaration(node: ASTNode | undefined): boolean {
  if (!isNode(node)) return true;
  return node.declare === true ||
    node.type === "TSInterfaceDeclaration" ||
    node.type === "TSTypeAliasDeclaration" ||
    node.type === "TSDeclareFunction";
}

function isStaticHttpMethodName(value: string | null): value is string {
  return value !== null && STATIC_HTTP_METHOD_PATTERN.test(value);
}

function addStaticRouteMethod(methods: string[], method: string): void {
  if (!methods.includes(method)) methods.push(method);
}

function orderStaticRouteMethods(methods: string[]): string[] {
  const ordered: string[] = [];
  for (const method of STATIC_STANDARD_ROUTE_METHODS) {
    if (methods.includes(method)) ordered.push(method);
  }
  for (const method of methods.toSorted((left, right) => left.localeCompare(right))) {
    if (
      !STATIC_STANDARD_ROUTE_METHODS.includes(
        method as typeof STATIC_STANDARD_ROUTE_METHODS[number],
      )
    ) {
      ordered.push(method);
    }
  }
  return ordered;
}

function staticProgramStatements(program: ASTNode): ASTNode[] {
  return Array.isArray(program.body)
    ? program.body.filter((statement): statement is ASTNode => isNode(statement))
    : [];
}

function addDefaultRouteMethods(
  declaration: ASTNode | undefined,
  methods: string[],
  requestedMethod: unknown,
): boolean {
  const capability = staticDefaultRouteCapability(declaration);
  if (capability === "unknown") return false;
  if (capability !== "present") return true;

  for (const method of STATIC_STANDARD_ROUTE_METHODS) {
    addStaticRouteMethod(methods, method);
  }
  if (isStaticHttpMethodName(requestedMethod as string | null)) {
    addStaticRouteMethod(methods, requestedMethod as string);
  }
  return true;
}

function staticVariableDeclarators(declaration: ASTNode): ASTNode[] {
  return Array.isArray(declaration.declarations)
    ? declaration.declarations.filter((item): item is ASTNode => isNode(item))
    : [];
}

function addVariableRouteMethods(declaration: ASTNode, methods: string[]): boolean {
  for (const declarator of staticVariableDeclarators(declaration)) {
    const method = staticExportName(declarator.id as ASTNode | undefined);
    if (method === null) return false;
    if (!isStaticHttpMethodName(method)) continue;
    if (!isStaticCallableRouteValue(declarator.init as ASTNode | undefined)) return false;
    addStaticRouteMethod(methods, method);
  }
  return true;
}

function addNamedDeclarationRouteMethods(
  declaration: ASTNode | undefined,
  methods: string[],
): boolean {
  if (!isNode(declaration)) return true;
  if (
    declaration.type === "FunctionDeclaration" ||
    declaration.type === "ClassDeclaration"
  ) {
    const method = staticExportName(declaration.id as ASTNode | undefined);
    if (isStaticHttpMethodName(method)) addStaticRouteMethod(methods, method);
    return true;
  }
  if (declaration.type === "VariableDeclaration") {
    return addVariableRouteMethods(declaration, methods);
  }
  return true;
}

function hasAmbiguousRouteSpecifier(statement: ASTNode): boolean {
  if (!Array.isArray(statement.specifiers)) return false;
  for (const specifier of statement.specifiers) {
    if (!isNode(specifier) || specifier.exportKind === "type") continue;
    const exportedName = staticExportName(specifier.exported as ASTNode | undefined);
    if (isStaticHttpMethodName(exportedName)) return true;
  }
  return false;
}

function addNamedRouteMethods(statement: ASTNode, methods: string[]): boolean {
  if (statement.exportKind === "type") return true;
  if (!addNamedDeclarationRouteMethods(statement.declaration as ASTNode | undefined, methods)) {
    return false;
  }
  return !hasAmbiguousRouteSpecifier(statement);
}

function inspectStaticRouteMethodStatement(
  statement: ASTNode,
  methods: string[],
  requestedMethod: unknown,
): boolean {
  if (statement.type === "ExportDefaultDeclaration") {
    return addDefaultRouteMethods(
      statement.declaration as ASTNode | undefined,
      methods,
      requestedMethod,
    );
  }
  if (statement.type === "ExportAllDeclaration") {
    return statement.exportKind === "type";
  }
  if (statement.type !== "ExportNamedDeclaration") return true;
  return addNamedRouteMethods(statement, methods);
}

/**
 * Resolve only route methods that are proven by export syntax, without
 * evaluating the route module. `undefined` means the source is too dynamic to
 * safely narrow a preflight response; callers must use their conservative
 * default in that case.
 */
export async function resolveStaticRouteMethods(
  source: string,
  requestedMethod?: unknown,
): Promise<readonly string[] | undefined> {
  if (COMMONJS_EXPORT_PATTERN.test(source)) return undefined;

  const program = await parseSource(source);
  if (program === null) return undefined;

  const methods: string[] = [];
  for (const statement of staticProgramStatements(program)) {
    if (!inspectStaticRouteMethodStatement(statement, methods, requestedMethod)) {
      return undefined;
    }
  }

  if (methods.includes("GET")) addStaticRouteMethod(methods, "HEAD");
  return orderStaticRouteMethods(methods);
}

type StaticRouteOptionsInspection = StaticRouteOptionsCapability | "continue";

function inspectStaticOptionsDeclaration(
  declaration: ASTNode | undefined,
): StaticRouteOptionsInspection {
  if (!isNode(declaration)) return "continue";

  const declarationName = staticExportName(declaration.id as ASTNode | undefined);
  if (
    declarationName === "OPTIONS" &&
    declaration.declare !== true &&
    (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration")
  ) {
    return "present";
  }
  if (declaration.type !== "VariableDeclaration") return "continue";

  const declarators = staticVariableDeclarators(declaration);
  const hasDestructuredDeclaration = declarators.some((item) => {
    const id = item.id as ASTNode | undefined;
    return isNode(id) && id.type !== "Identifier";
  });
  const optionsDeclarator = declarators.find((item) =>
    staticExportName(item.id as ASTNode | undefined) === "OPTIONS"
  );
  if (optionsDeclarator) {
    return isStaticCallableRouteValue(optionsDeclarator.init as ASTNode | undefined)
      ? "present"
      : "unknown";
  }
  return hasDestructuredDeclaration ? "unknown" : "continue";
}

function inspectStaticOptionsSpecifiers(statement: ASTNode): StaticRouteOptionsInspection {
  if (!Array.isArray(statement.specifiers)) return "continue";
  for (const specifier of statement.specifiers) {
    if (!isNode(specifier) || specifier.exportKind === "type") continue;
    const exportedName = staticExportName(specifier.exported as ASTNode | undefined);
    if (exportedName === "OPTIONS" || exportedName === "default") return "present";
  }
  return "continue";
}

function inspectStaticOptionsStatement(statement: ASTNode): StaticRouteOptionsInspection {
  if (statement.type === "ExportDefaultDeclaration") {
    return staticDefaultRouteCapability(statement.declaration as ASTNode | undefined);
  }
  if (statement.type === "ExportAllDeclaration") {
    return statement.exportKind === "type" ? "continue" : "unknown";
  }
  if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") {
    return "continue";
  }

  const declarationResult = inspectStaticOptionsDeclaration(
    statement.declaration as ASTNode | undefined,
  );
  if (declarationResult === "present") return "present";

  const specifierResult = inspectStaticOptionsSpecifiers(statement);
  if (specifierResult === "present") return "present";
  return declarationResult;
}

/**
 * Determine whether a route's OPTIONS export is statically absent.
 *
 * This intentionally reports `unknown` for dynamic or ambiguous export
 * shapes. Callers may use only `absent` as a pre-authentication signal; every
 * other result keeps the existing authenticate-before-evaluation boundary.
 */
export async function resolveStaticRouteOptionsCapability(
  source: string,
): Promise<StaticRouteOptionsCapability> {
  // CommonJS assignments are resolved by the loader rather than the ESM
  // export declarations below. Keep the pre-auth path conservative for them.
  if (COMMONJS_EXPORT_PATTERN.test(source)) return "unknown";

  const program = await parseSource(source);
  if (program === null) return "unknown";

  let uncertain = false;

  for (const statement of staticProgramStatements(program)) {
    const result = inspectStaticOptionsStatement(statement);
    if (result === "present") return "present";
    if (result === "unknown") uncertain = true;
  }

  return uncertain ? "unknown" : "absent";
}
