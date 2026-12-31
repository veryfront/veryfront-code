/**
 * Browser Server-Exports Strip Stage: empties server-only data hooks in the
 * client artifact, then drops the import bindings that only they used.
 *
 * `getServerData`, `getStaticData` and `getStaticPaths` run exclusively on the
 * server, but the browser artifact is compiled from the same source file. Their
 * bodies therefore ship to the client along with everything they import, so a
 * page whose loader reaches `node:crypto` links against the node-builtin noop
 * polyfill and hydration dies with:
 *
 *     The requested module '.../node-noop.js' does not provide an export
 *     named 'createHash'
 *
 * esbuild cannot solve this for us: in transform mode (as opposed to bundle
 * mode) it never drops an import, because it cannot see that the binding was
 * used only by a server-only hook that this pass just emptied.
 *
 * The pass runs on the AST from the `CodeParser` contract, for the same reason
 * `rendering/rsc/export-extractor.ts` does: a module is not text. Matching
 * declarations by hand means a private function that shares a hook's name gets
 * emptied, a `}` inside a regular expression literal ends a body early, and a
 * minified statement parses differently from the one a developer wrote.
 *
 * Two rules keep it conservative:
 *
 * - Only an exported declaration is emptied. A private helper called
 *   `getServerData` is ordinary client code.
 * - An import whose bindings all fall out of use because they were in the
 *   stripped hook's dependency closure is deleted. Reducing it to a side-effect
 *   import keeps the imported module in the browser graph, including any
 *   transitive server-only modules it reaches. Node built-ins and Veryfront
 *   framework imports are also deleted when unused, because their browser
 *   side-effect imports are known unsafe or unnecessary. Other already-unused
 *   imports are still reduced to side-effect imports for compatibility with the
 *   older conservative behavior.
 *
 * Hooks are matched on the name they are *exported* under, not the name they
 * are declared with, because that is what the runtime looks up: the data
 * fetcher and the isolation worker both read `mod.getServerData`. A module
 * writing `export { loadIt as getServerData }` has a server loader whatever it
 * calls the function locally.
 *
 * A module that names a server-only export and cannot be analysed fails the
 * build in `stripServerOnlyExports`. `stripServerOnlyExportsWhereSupported`
 * serves code that a page already depends on, so it never fails such a module:
 * it empties the hooks it can replace in the text, leaves the rest as it is, and
 * logs the file and the reason.
 *
 * What this pass does: it empties hook bodies, drops the module-scope
 * declarations the hooks were the last reader of, and removes the hook-only
 * imports that leaves unused. With `dropServerDestructuring`, a declaration that
 * runs code when the module loads stays, such as `const API_KEY = getEnv(...)`,
 * because another module or a layout can rely on it. The log names it. A value
 * that is *also* read by browser code, or one reached only through an existing
 * bare side-effect import, stays too. This is not a guarantee that every secret
 * stays on the server. Setup that must stay there belongs inside the hook.
 */

import { tryResolve } from "#veryfront/extensions/contracts.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";
import { COMPILATION_ERROR, isVeryfrontError, SERVER_ONLY_IN_CLIENT } from "#veryfront/errors";
import { getErrorCollector } from "#veryfront/observability/error-collector.ts";
import { getLoaderFromPath, isGeneratedContentOutput } from "../../esm/transform-utils.ts";
import {
  isParserSourceDiagnostic,
  recordProjectSourceDiagnostic,
} from "../../shared/source-diagnostics.ts";
import { isTypeScript } from "../context.ts";
import type { TransformContext, TransformPlugin } from "../types.ts";
import { TransformStage } from "../types.ts";
import { rendererLogger } from "#veryfront/utils";
import { compareStrings } from "#veryfront/utils/compare.ts";

const logger = rendererLogger.component("browser-server-exports-strip");

/** Exports that only ever execute on the server. */
export const SERVER_ONLY_EXPORTS = ["getServerData", "getStaticData", "getStaticPaths"];

export interface StripServerOnlyExportsOptions {
  /**
   * Leave imports this pass did not make unused exactly as authored. This is
   * only safe before a later compiler pass can erase unused named imports.
   */
  preserveUnownedUnusedImports?: boolean;
  /**
   * Convert authored source syntax diagnostics into the same tenant-owned
   * compilation error shape as the compiler stage.
   */
  classifySourceParseErrors?: boolean;
  projectDir?: string;
  /**
   * Accept module-scope destructuring that only a hook reads, where the default
   * is to reject the module. Everything that runs code when the module is
   * evaluated stays, because the page or another module can rely on it.
   */
  dropServerDestructuring?: boolean;
  /**
   * Drop the exports of a content page that only a hook uses. Safe only for the
   * code of the page itself, which no other module imports from.
   */
  dropContentExports?: boolean;
}

// This pass runs before compile, so no compile map exists yet. Checked-in build
// output can still carry a stale map directive, and once a hook is stripped that
// map may point at verbatim server-only source. Match only an actual trailing
// directive so source-map-like text inside authored strings survives.
const SOURCE_MAP_SUFFIX =
  /(^|\r?\n)[\t ]*\/\/[#@][\t ]*sourceMappingURL=[^"'`\s]+[\t ]*(?:\r?\n)?$/;

function dropSourceMapSuffix(code: string): string {
  return code.replace(SOURCE_MAP_SUFFIX, "$1");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createSourceParseCompilationError(
  filePath: string | undefined,
  cause: unknown,
): Error {
  const loader = getLoaderFromPath(filePath ?? "module.tsx");
  const detail = `ESM transform failed for ${filePath ?? "this module"} ` +
    `(loader: ${loader}): ${errorMessage(cause)}`;
  return COMPILATION_ERROR.create({
    detail,
    cause,
    context: {
      tenantBuildFailure: !isGeneratedContentOutput(filePath) && isParserSourceDiagnostic(cause),
    },
  });
}

/** Source the stub nodes are lifted from, so no node shape is hand-built. */
const STUB_SOURCE = `function __vfStub() { throw new Error("server-only"); }
const __vfStubInit = function () { throw new Error("server-only"); };`;

type Node = Record<string, unknown> & { type: string };

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null &&
    typeof (value as { type?: unknown }).type === "string";
}

function isNodeLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function appendChildNodes(found: Node[], value: unknown): void {
  if (Array.isArray(value)) {
    for (const entry of value) if (isNode(entry)) found.push(entry);
    return;
  }
  if (isNode(value)) found.push(value);
}

function children(node: Node): Node[] {
  const found: Node[] = [];

  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "leadingComments" || key === "trailingComments") continue;

    appendChildNodes(found, value);
  }

  return found;
}

function isEcmaScriptIdentifier(name: string): boolean {
  return /^[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*$/u.test(name);
}

function isIntrinsicJsxName(name: string): boolean {
  if (/^[a-z]/.test(name)) return true;
  return !isEcmaScriptIdentifier(name);
}

function jsxElementNameReadsBinding(node: Node): boolean {
  if (node.type !== "JSXIdentifier") return true;
  const name = nodeName(node);
  return name !== null && !isIntrinsicJsxName(name);
}

function isReferenceChildKey(parent: Node, key: string): boolean {
  switch (parent.type) {
    case "ImportDeclaration":
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
    case "ImportAttribute":
    case "ExportAllDeclaration":
    case "ExportDefaultSpecifier":
    case "ExportNamespaceSpecifier":
    case "JSXNamespacedName":
    case "MetaProperty":
    case "Directive":
    case "DirectiveLiteral":
      return false;
    case "ExportSpecifier":
      return key === "local";
    case "ExportNamedDeclaration":
      return !(isNode(parent.source) && key === "specifiers");
    case "JSXOpeningElement":
    case "JSXClosingElement":
      return !(key === "name" && isNode(parent.name) && !jsxElementNameReadsBinding(parent.name));
    case "JSXAttribute":
      return key !== "name";
    case "JSXMemberExpression":
      return key !== "property";
    case "MemberExpression":
    case "OptionalMemberExpression":
      return key !== "property" || parent.computed === true;
    case "ObjectProperty":
    case "ObjectMethod":
    case "ClassMethod":
    case "ClassProperty":
    case "ClassAccessorProperty":
    case "ClassPrivateProperty":
    case "ClassPrivateMethod":
      return key !== "key" || parent.computed === true;
    case "PrivateName":
    case "TSEnumDeclaration":
    case "TSEnumMember":
      return key !== "id";
    case "TSQualifiedName":
      return key !== "right";
    case "BreakStatement":
    case "ContinueStatement":
    case "LabeledStatement":
      return key !== "label";
    default:
      return true;
  }
}

function referenceChildren(node: Node): Node[] {
  const found: Node[] = [];

  for (const [key, value] of Object.entries(node)) {
    if (
      key === "loc" || key === "leadingComments" || key === "trailingComments" ||
      key === "comments" || key === "tokens"
    ) {
      continue;
    }
    if (!isReferenceChildKey(node, key)) continue;

    appendChildNodes(found, value);
  }

  return found;
}

/**
 * Walk every node in the tree. Returning `false` from `visit` skips the
 * subtree, which is how import statements stay out of the reference count.
 */
function walk(node: Node, visit: (node: Node) => boolean | void): void {
  if (visit(node) === false) return;
  for (const child of referenceChildren(node)) walk(child, visit);
}

/**
 * TypeScript nodes that survive type erasure and emit runtime code.
 *
 * Everything else the TypeScript grammar adds is erased before the module
 * runs, so an identifier read inside it is a type reference and must not keep a
 * binding alive. Getting the split wrong is unsafe in both directions: treating
 * a runtime node as erased deletes live code, and treating an erased node as
 * runtime pins a server-only import into the browser artifact.
 *
 * The list is closed and enumerable, which is the point: it is a decidable
 * question, unlike proving what a module does to an intrinsic. A TypeScript
 * node type this pass does not know is erased by default. Any new TypeScript
 * node type that emits runtime code must be added to this allowlist.
 *
 * The split is invisible while this stage runs after the compile stage, which
 * erases every TypeScript node before this pass sees the module. It exists so
 * the stage stays correct when it runs on authored source.
 */
const RUNTIME_TS_NODE_TYPES = new Set<string>([
  // Value expressions wrapping a value expression plus an erased type operand.
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  // `enum E { A = compute() }` emits an object and evaluates each initialiser.
  "TSEnumDeclaration",
  "TSEnumBody",
  "TSEnumMember",
  // `namespace N { … }` with a body emits an IIFE over a runtime object.
  "TSModuleDeclaration",
  "TSModuleBlock",
  // `constructor(private dep = fallback())` emits an assignment in the body.
  "TSParameterProperty",
  // `import L = require("./l.ts")` and `import A = N.Sub` both emit a binding.
  "TSImportEqualsDeclaration",
  "TSExternalModuleReference",
  "TSQualifiedName",
  // `export = handler` emits an assignment to the module export.
  "TSExportAssignment",
]);

/**
 * Whether the compiler erases `node` and everything under it, so no identifier
 * inside it is a runtime read.
 *
 * Both reference walkers ask this, and they must ask the same question. A
 * walker that counts a type-position read as a runtime reference keeps the
 * server-only import that binding came from; a walker that skips a runtime
 * TypeScript node reports live code as dead.
 */
/** Whether a node carries decorators, which emit a runtime call even when the
 * declaration they annotate is ambient. */
function nodeHasDecorators(node: Node): boolean {
  const decorators = node.decorators;
  return Array.isArray(decorators) && decorators.length > 0;
}

function isErasedTypeNode(node: Node): boolean {
  // `declare const`, `declare class`, `declare namespace`, `declare enum` and
  // `declare prop: T` are all ambient: they emit nothing.
  //
  // Decorators are the exception. Both tsc and esbuild emit a runtime
  // `__decorate` call for `@audit declare id: string`, so the decorator
  // expression is a real read even though the property it annotates is not.
  // Erasing it here deletes the import the decorator needs and the emitted
  // call then throws a ReferenceError at module evaluation.
  if (node.declare === true) return !nodeHasDecorators(node);
  // `import { type Cfg }`, `export { type Cfg }`, `export type { Cfg }`.
  if (node.importKind === "type" || node.exportKind === "type") return true;
  if (!node.type.startsWith("TS")) return false;
  if (!RUNTIME_TS_NODE_TYPES.has(node.type)) return true;
  return isNamespace(node) && hasNoRuntimeCode(node.body);
}

/** Whether a namespace body is missing, as in `declare module "x";`, or holds only types. */
function hasNoRuntimeCode(body: unknown): boolean {
  if (!isNode(body)) return true;
  if (isNamespace(body)) return isErasedTypeNode(body);
  return nodesOf(body.body).every((statement) =>
    isErasedTypeNode(isNode(statement.declaration) ? statement.declaration : statement)
  );
}

function isNamespace({ type }: Node): boolean {
  return type === "TSModuleDeclaration";
}

function nodeName(value: unknown): string | null {
  if (!isNode(value)) return null;
  const name = value.name;
  return typeof name === "string" ? name : null;
}

function exportName(value: unknown): string | null {
  return isNode(value) ? (stringLiteralText(value) ?? nodeName(value)) : null;
}

function mayNameServerOnlyExport(code: string): boolean {
  if (!/\bexport\b/.test(code)) return false;
  if (SERVER_ONLY_EXPORTS.some((name) => code.includes(name))) return true;
  return code.includes("\\");
}

function bodyOf(ast: ASTNode): Node[] {
  const program = (ast as { program?: unknown }).program;
  const source: Node = isNode(program) ? program : ast;
  const body = source.body;
  return Array.isArray(body) ? body.filter(isNode) : [];
}

/** The stub body and stub initialiser, parsed rather than constructed. */
async function parseStubs(parser: CodeParser): Promise<{ body: Node; init: Node } | null> {
  const ast = await parser.parse({ code: STUB_SOURCE, filePath: "vf-stub.ts" });
  const [fn, variable] = bodyOf(ast);

  const body = fn?.body;
  const declarations = variable?.declarations;
  const init = Array.isArray(declarations) && isNode(declarations[0])
    ? (declarations[0] as Node).init
    : undefined;

  if (!isNode(body) || !isNode(init)) return null;
  return { body, init };
}

type BindingPatternHazard = "computed-key" | "default-value" | "unknown-syntax";

interface BindingPatternAnalysis {
  bindingIds: Node[];
  possibleNames: string[];
  hazards: Set<BindingPatternHazard>;
}

function mergePatternAnalysis(
  target: BindingPatternAnalysis,
  nested: BindingPatternAnalysis,
): void {
  target.bindingIds.push(...nested.bindingIds);
  target.possibleNames.push(...nested.possibleNames);
  for (const hazard of nested.hazards) target.hazards.add(hazard);
}

function analyzeArrayBindingPattern(value: Node, analysis: BindingPatternAnalysis): void {
  for (const element of Array.isArray(value.elements) ? value.elements : []) {
    if (element === null || element === undefined) continue;
    mergePatternAnalysis(analysis, analyzeBindingPattern(element));
  }
}

function analyzeObjectBindingProperty(property: unknown, analysis: BindingPatternAnalysis): void {
  if (!isNode(property)) {
    analysis.hazards.add("unknown-syntax");
    return;
  }
  if (property.type === "RestElement") {
    mergePatternAnalysis(analysis, analyzeBindingPattern(property.argument));
    return;
  }
  if (property.type !== "ObjectProperty") {
    mergePatternAnalysis(analysis, analyzeBindingPattern(property));
    analysis.hazards.add("unknown-syntax");
    return;
  }
  if (property.computed === true) analysis.hazards.add("computed-key");
  mergePatternAnalysis(analysis, analyzeBindingPattern(property.value));
}

/**
 * Classify one binding pattern without confusing its bindings with expressions
 * evaluated while destructuring. Unknown syntax stays visible as a hazard so a
 * server-hook dependency can fail closed instead of silently leaving code in
 * the browser artifact.
 */
function analyzeBindingPattern(value: unknown): BindingPatternAnalysis {
  const analysis: BindingPatternAnalysis = {
    bindingIds: [],
    possibleNames: [],
    hazards: new Set(),
  };
  if (!isNode(value)) {
    analysis.hazards.add("unknown-syntax");
    return analysis;
  }

  if (value.type === "Identifier") {
    const name = nodeName(value);
    analysis.bindingIds.push(value);
    if (name) analysis.possibleNames.push(name);
    else analysis.hazards.add("unknown-syntax");
    return analysis;
  }

  if (value.type === "AssignmentPattern") {
    analysis.hazards.add("default-value");
    mergePatternAnalysis(analysis, analyzeBindingPattern(value.left));
    return analysis;
  }

  if (value.type === "RestElement") {
    mergePatternAnalysis(analysis, analyzeBindingPattern(value.argument));
    return analysis;
  }

  // `constructor(private dep: Dep)` binds `dep` as a parameter and assigns
  // it to `this` at runtime.
  if (value.type === "TSParameterProperty") {
    mergePatternAnalysis(analysis, analyzeBindingPattern(value.parameter));
    return analysis;
  }

  if (value.type === "ArrayPattern") {
    analyzeArrayBindingPattern(value, analysis);
    return analysis;
  }

  if (value.type === "ObjectPattern") {
    for (const property of Array.isArray(value.properties) ? value.properties : []) {
      analyzeObjectBindingProperty(property, analysis);
    }
    return analysis;
  }

  // Preserve every identifier as a possible binding for the conservative
  // error decision, but never add it to bindingIds: its position is unknown.
  walk(value, (node) => {
    if (node.type !== "Identifier") return;
    const name = nodeName(node);
    if (name) analysis.possibleNames.push(name);
  });
  analysis.hazards.add("unknown-syntax");
  return analysis;
}

/** Every binding name a destructuring pattern introduces. */
function patternBoundNames(pattern: Node): string[] {
  return analyzeBindingPattern(pattern).bindingIds.map(nodeName).filter(
    (name): name is string => Boolean(name),
  );
}

function collectExportedHookSpecifier(
  specifier: unknown,
  statement: Node,
  locals: Set<string>,
  unhandled: string[],
  isHook: (name: string | null | undefined) => name is string,
): void {
  if (!isNode(specifier)) return;
  if (specifier.exportKind === "type") return;
  const exported = exportName(specifier.exported);
  if (!isHook(exported)) return;

  // `export { x as getServerData } from "./loader"` never binds `x` here,
  // so there is no body to empty and the module it points at is still
  // pulled into the graph.
  if (isNode(statement.source)) {
    unhandled.push(`export { … as ${exported} } from …`);
    return;
  }

  const local = nodeName(specifier.local);
  if (local) locals.add(local);
}

function collectExportedHookDeclarator(
  declarator: unknown,
  locals: Set<string>,
  isHook: (name: string | null | undefined) => name is string,
): void {
  if (!isNode(declarator)) return;
  const id = declarator.id;
  if (!isNode(id)) return;

  const name = nodeName(id);
  if (isHook(name)) locals.add(name);
}

function collectDirectExportedHookBindings(
  declaration: unknown,
  locals: Set<string>,
  isHook: (name: string | null | undefined) => name is string,
): void {
  if (!isNode(declaration)) return;

  const direct = nodeName(declaration.id);
  if (isHook(direct)) locals.add(direct);

  for (
    const declarator of Array.isArray(declaration.declarations) ? declaration.declarations : []
  ) {
    collectExportedHookDeclarator(declarator, locals, isHook);
  }
}

function collectImportEqualsHookBinding(
  statement: Node,
  locals: Set<string>,
  unhandled: string[],
  isHook: (name: string | null | undefined) => name is string,
): void {
  if (statement.type !== "TSImportEqualsDeclaration") return;
  const name = nodeName(statement.id);
  if (name && (locals.has(name) || (statement.isExport === true && isHook(name)))) {
    unhandled.push(`import ${name} = require(…)`);
  }
}

/**
 * The local declarations this module exports under a server-only name, plus the
 * export forms that carry a server-only name but have no local declaration to
 * empty.
 *
 * Keyed on the *exported* name, because that is what the runtime looks up:
 * `mod.getServerData` in the data fetcher and the isolation worker. A module
 * writing `export { loadIt as getServerData }` really does have a server
 * loader, and the fact that it is called `loadIt` locally is invisible to
 * everything downstream.
 */
function exportedHookBindings(body: Node[]): { locals: Set<string>; unhandled: string[] } {
  const locals = new Set<string>();
  const unhandled: string[] = [];
  const isHook = (name: string | null | undefined): name is string =>
    name != null && SERVER_ONLY_EXPORTS.includes(name);

  for (const statement of body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    if (statement.exportKind === "type") continue;

    for (const specifier of Array.isArray(statement.specifiers) ? statement.specifiers : []) {
      collectExportedHookSpecifier(specifier, statement, locals, unhandled, isHook);
    }

    collectDirectExportedHookBindings(statement.declaration, locals, isHook);
  }

  for (const statement of body) {
    collectImportEqualsHookBinding(statement, locals, unhandled, isHook);
  }

  return { locals, unhandled };
}

/** The nodes of a list, which can hold empty places. */
function nodesOf(list: unknown): Node[] {
  return Array.isArray(list) ? list.filter(isNode) : [];
}

function declaratorsOf(declaration: Node): Node[] {
  return declaration.type === "VariableDeclaration" ? nodesOf(declaration.declarations) : [];
}

function boundNames(pattern: unknown): string[] {
  return isNode(pattern) ? patternBoundNames(pattern) : [];
}

function takesValueApart({ id }: Node): boolean {
  return isNode(id) && id.type !== "Identifier";
}

/** Names that a declaration binds by taking a value apart. */
function destructuredNames(declaration: Node): string[] {
  return declaratorsOf(declaration).filter(takesValueApart).flatMap(({ id }) => boundNames(id));
}

/** The names of functions, classes and variables that `declarations` declare. */
function declaredNames(declarations: Iterable<Node>): string[] {
  return [...declarations].flatMap((declaration) =>
    [declaration, ...declaratorsOf(declaration)].flatMap(({ id }) => boundNames(id))
  );
}

/** The local names of `export { local as name }` for the names that `isWanted` accepts. */
function localsExportedAs(body: Node[], isWanted: (name: string) => boolean): string[] {
  return body.filter(({ type }) => type === "ExportNamedDeclaration")
    .flatMap(({ specifiers }) => nodesOf(specifiers))
    .filter(({ exported }) => isWanted(exportName(exported) ?? ""))
    .map(({ local }) => nodeName(local) ?? "");
}

/** The bindings of `export { Page as default }`, which is the component of a page. */
function defaultExportLocals(body: Node[]): string[] {
  const own = body.filter(({ source }) => !isNode(source));
  return localsExportedAs(own, (name) => name === "default");
}

/** Whether a property may use the other properties of its object, or give it more. */
function readsItsObject(property: Node): boolean {
  let found = property.kind === "get" || property.kind === "set" ||
    exportName(property.key) === "__proto__";
  walk(property, (node) => {
    found ||= node.type === "ThisExpression" || node.type === "Super";
  });
  return found;
}

/**
 * Remove the hooks from `const { getServerData, other } = { getServerData: …, other: … }`.
 * Returns the removed code, or null when the value cannot be taken apart.
 */
function takeHooksFromLiteral(declarator: Node, isHook: (name: string) => boolean): Node[] | null {
  const { id: pattern, init: value } = declarator;
  if (!isNode(pattern) || !isNode(value)) return null;
  if (pattern.type !== "ObjectPattern" || value.type !== "ObjectExpression") return null;
  const bound = Array.isArray(pattern.properties) ? pattern.properties.filter(isNode) : [];
  const given = Array.isArray(value.properties) ? value.properties.filter(isNode) : [];
  if ([...bound, ...given].some((item) => !isNode(item.key) || item.computed === true)) return null;
  if (given.some(readsItsObject)) return null;
  const namesOf = (item: Node) => isNode(item.value) ? patternBoundNames(item.value) : [];
  const taken = bound.filter((item) => namesOf(item).some(isHook));
  const keys = new Set(taken.map((item) => exportName(item.key)));
  if (taken.some((item) => !namesOf(item).every(isHook))) return null;
  if (bound.some((item) => !taken.includes(item) && keys.has(exportName(item.key)))) return null;
  const takenValues = given.filter((item) => keys.has(exportName(item.key)));
  if (![...taken, ...takenValues].every((part) => isInert(part))) return null;
  const keptBound = bound.filter((item) => !taken.includes(item));
  const keptGiven = given.filter((item) => !takenValues.includes(item));
  const uses = [...keptBound, ...keptGiven].flatMap((item) => [...freeReferencedIdentifiers(item)]);
  if (uses.some(isHook)) return null;
  pattern.properties = keptBound;
  value.properties = keptGiven;
  return [...taken, ...takenValues];
}

/**
 * Take the hooks in `forwarded` out of the values they share with other code,
 * and add what only their code used to `forwarded`. Returns the hooks that
 * stay, because their value cannot be taken apart or browser code reads them.
 */
function takeSharedHooks(body: Node[], forwarded: Set<string>): string[] {
  const hooks = new Set(forwarded);
  const isHook = (name: string): boolean => hooks.has(name);
  const read = moduleBindingsRead(body, new WeakSet());
  for (const name of defaultExportLocals(body)) read.add(name);

  const takeHooks = (declarator: Node): string[] => {
    const names = boundNames(declarator.id);
    const own = names.filter(isHook);
    // A declaration of hooks that nothing reads is dropped as a whole.
    if (own.length === 0 || names.every((name) => isHook(name) && !read.has(name))) return [];
    if (own.some((name) => read.has(name))) return own;
    const taken = takeHooksFromLiteral(declarator, isHook);
    if (taken === null) return own;
    taken.flatMap((node) => [...freeReferencedIdentifiers(node)])
      .forEach((name) => forwarded.add(name));
    return [];
  };
  return body.flatMap(declaratorsOf).filter(takesValueApart).flatMap(takeHooks);
}

/** Write `export const { getServerData, other } = …` as a declaration and an export clause. */
function separateDestructuredHooks(statement: Node, hooks: Set<string>): Node[] {
  const declaration = statement.declaration;
  if (statement.type !== "ExportNamedDeclaration" || !isNode(declaration)) return [statement];
  if (!destructuredNames(declaration).some((name) => hooks.has(name))) return [statement];
  const names = declaratorsOf(declaration).flatMap(({ id }) => boundNames(id));
  const identifiers = names.map((name): Node => ({ type: "Identifier", name }));
  return [declaration, exportClause(identifiers.map((id) => ({ local: id, exported: id })))];
}

function exportClause(names: Array<{ local: Node; exported: unknown }>): Node {
  return {
    type: "ExportNamedDeclaration",
    declaration: null,
    source: null,
    specifiers: names.map((name) => ({ type: "ExportSpecifier", ...structuredClone(name) })),
  };
}

function unusedPrefix(text: string): string {
  let prefix = "__vfServerOnly_";
  while (text.includes(prefix)) prefix = `_${prefix}`;
  return prefix;
}

/** Names with a declaration that has no hook body: imports and values taken apart. */
function bodilessNames(statement: Node): string[] {
  if (statement.type !== "ImportDeclaration") return destructuredNames(statement);
  return statement.importKind === "type" ? [] : importedBindings(statement);
}

/**
 * Export a stub for each hook that has no body here to empty: one from another
 * module, in `export { load as getServerData } from "./loader"` and in the
 * import and export spelling of the same, or one taken out of a value. Adds the
 * local names to `forwarded`, so that what nothing else reads is dropped.
 */
function stubForwardedHooks(
  source: Node[],
  stub: Node,
  forwarded: Set<string>,
  text: string,
): { body: Node[]; originalNames: Map<string, string> } {
  const originalNames = new Map<string, string>();
  const isHook = (name: string): boolean => SERVER_ONLY_EXPORTS.includes(name);
  const hookLocals = new Set([...SERVER_ONLY_EXPORTS, ...localsExportedAs(source, isHook)]);
  const body = source.flatMap((statement) => separateDestructuredHooks(statement, hookLocals));
  const destructured = new Set(body.flatMap(destructuredNames));
  const bodiless = new Set(body.flatMap(bodilessNames));
  const stubOf = new Map<string, Node>();
  const prefix = unusedPrefix(text);
  const isForwarded = (statement: Node, specifier: Node): boolean =>
    specifier.exportKind !== "type" && isHook(exportName(specifier.exported) ?? "") &&
    (isNode(statement.source) || bodiless.has(nodeName(specifier.local) ?? ""));

  const stubsFor = (specifier: Node, isOwn: boolean): Node[] => {
    const name = `${prefix}${exportName(specifier.exported)}`;
    const id = { type: "Identifier", name };
    const local = isOwn ? nodeName(specifier.local) : undefined;
    if (local) {
      forwarded.add(local);
      originalNames.set(name, local);
    }
    if (local && destructured.has(local)) stubOf.set(local, id);
    const declarator = { type: "VariableDeclarator", id, init: structuredClone(stub) };
    return [
      { type: "VariableDeclaration", kind: "const", declarations: [declarator] },
      exportClause([{ local: id, exported: specifier.exported }]),
    ];
  };

  const result = body.flatMap((statement) => {
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") {
      return [statement];
    }
    const specifiers = nodesOf(statement.specifiers);
    const hooks = specifiers.filter((specifier) => isForwarded(statement, specifier));
    if (hooks.length === 0) return [statement];

    const stubs = hooks.flatMap((specifier) => stubsFor(specifier, !isNode(statement.source)));
    const others = specifiers.filter((specifier) => !hooks.includes(specifier));
    if (others.length > 0) return [{ ...statement, specifiers: others }, ...stubs];
    stubs[0]!.leadingComments = nodesOf(statement.leadingComments).filter(isJsxPragmaComment);
    return stubs;
  });

  for (const name of namesInUse(body)) stubOf.delete(name);
  exportStubs(result, stubOf);
  return { body: result, originalNames };
}

/** The bindings that the module's own code reads, and its default export. */
function namesInUse(body: Node[]): string[] {
  const code = body.filter((statement) =>
    statement.type !== "ExportNamedDeclaration" || isNode(statement.declaration)
  );
  return [...moduleBindingsRead(code, new WeakSet()), ...defaultExportLocals(body)];
}

/**
 * Export the stubs in place of the hooks, which can also be exported under
 * another name. A hook that this module calls itself is browser code too, and
 * is not in `stubOf`.
 */
function exportStubs(body: Node[], stubOf: Map<string, Node>): void {
  const clauses = body.filter(({ type, source }) =>
    type === "ExportNamedDeclaration" && !isNode(source)
  );
  for (const specifier of clauses.flatMap(({ specifiers }) => nodesOf(specifiers))) {
    const id = stubOf.get(nodeName(specifier.local) ?? "");
    if (id) specifier.local = structuredClone(id);
  }
}

function isJsxPragmaComment(comment: unknown): boolean {
  return isNode(comment) && typeof comment.value === "string" && comment.value.includes("@jsx");
}

/**
 * Leave a comment at the end of a line with the statement on that line only:
 * the parser gives it to the next statement as well.
 */
function assignTrailingComments(body: Node[]): void {
  const lineOf = (node: Node, edge: "start" | "end"): unknown => {
    const position = isNodeLike(node.loc) ? node.loc[edge] : undefined;
    return isNodeLike(position) ? position.line : undefined;
  };
  for (const [index, statement] of body.entries()) {
    const next = body[index + 1];
    if (!next || !Array.isArray(next.leadingComments)) continue;
    const line = lineOf(statement, "end");
    if (line === undefined || line === lineOf(next, "start")) continue;
    next.leadingComments = next.leadingComments.filter((comment) =>
      !isNode(comment) || isJsxPragmaComment(comment) || lineOf(comment, "start") !== line
    );
  }
}

/** Drop the comments on a declaration that was emptied: they describe removed code. */
function keepOnlyJsxPragmas(node: Node): void {
  if (Array.isArray(node.leadingComments)) {
    node.leadingComments = node.leadingComments.filter(isJsxPragmaComment);
  }
  delete node.trailingComments;
}

/** Whether a node has a scope of its own for `var` and assignments. */
function isOwnScope(node: Node): boolean {
  return /Function|Method|^Class/.test(node.type);
}

/** The names and patterns that a statement binds in its block only. */
function lexicalPatterns(statement: Node): unknown[] {
  if (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") {
    return [statement.id];
  }
  return statement.kind === "var" ? [] : declaratorsOf(statement).map(({ id }) => id);
}

/** The names and patterns that the block of a namespace binds, exported or not. */
function namespacePatterns(block: Node): unknown[] {
  const patterns: unknown[] = nodesOf(block.body).flatMap(declarationsIn)
    .filter((declaration) => !isErasedTypeNode(declaration))
    .flatMap((declaration) => [declaration.id, ...lexicalPatterns(declaration)]);
  walk(block, (node) => {
    if (isOwnScope(node) || isNamespace(node) || isErasedTypeNode(node)) return false;
    if (node.kind === "var") patterns.push(...declaratorsOf(node).map(({ id }) => id));
  });
  return patterns;
}

/** The names that a block, namespace, loop or catch clause binds for itself. */
function namesBoundIn(node: Node): string[] {
  if (node.type === "TSModuleBlock") return namespacePatterns(node).flatMap(boundNames);
  const inside = [
    ...nodesOf([node.init, node.left]),
    ...nodesOf(node.body),
    ...nodesOf(node.cases).flatMap(({ consequent }) => nodesOf(consequent)),
  ];
  const patterns = node.type === "CatchClause" ? [node.param] : inside.flatMap(lexicalPatterns);
  return patterns.flatMap(boundNames);
}

function withoutCasts(node: Node): Node {
  return node.type !== "Identifier" && isNode(node.expression)
    ? withoutCasts(node.expression)
    : node;
}

/** The assignments of an expression whose own value nothing uses. */
function unreadAssignments(expression: unknown): Node[] {
  if (!isNode(expression)) return [];
  switch (expression.type) {
    case "AssignmentExpression":
      return [expression];
    case "UnaryExpression":
      return expression.operator === "void" ? unreadAssignments(expression.argument) : [];
    case "LogicalExpression":
      return unreadAssignments(expression.right);
    case "ConditionalExpression":
      return [expression.consequent, expression.alternate].flatMap(unreadAssignments);
    case "SequenceExpression":
      return Array.isArray(expression.expressions)
        ? expression.expressions.flatMap(unreadAssignments)
        : [];
    default:
      return unreadAssignments(expression.expression);
  }
}

/**
 * The module-scope code that gives a hook its value after its declaration, as
 * in `export let getServerData; getServerData = …`, with the key of the value.
 * An assignment stays when other code uses its value or reads the hook, or when
 * making the value runs code.
 */
function hookAssignments(
  body: Node[],
  targets: Set<string>,
): { node: Node; target: Node; value: "right" | "init" }[] {
  const declarations = new Set(body.flatMap(declarationsIn));
  const assignments: Node[] = [];
  const declarators: Node[] = [];
  const collect = (root: Node, hooks: Set<string>): void => {
    const givesHook = (target: unknown, value: unknown): boolean =>
      isNode(target) && hooks.has(nodeName(withoutCasts(target)) ?? "") &&
      isNode(value) && isInert(value);
    walk(root, (node) => {
      if (isOwnScope(node)) return false;
      const bound = namesBoundIn(node);
      if (bound.some((name) => hooks.has(name))) {
        const free = new Set([...hooks].filter((name) => !bound.includes(name)));
        for (const child of referenceChildren(node)) collect(child, free);
        return false;
      }
      if (node.type === "ExpressionStatement") {
        assignments.push(
          ...unreadAssignments(node.expression).filter(({ left, right }) => givesHook(left, right)),
        );
      }
      if (node.kind === "var" && !declarations.has(node)) {
        declarators.push(
          ...declaratorsOf(node).filter(({ id, init }) => givesHook(id, init)),
        );
      }
    });
  };
  for (const statement of body) collect(statement, targets);
  const found = [
    ...assignments.map((node) => ({ node, target: node.left, value: "right" }) as const),
    ...declarators.map((node) => ({ node, target: node.id, value: "init" }) as const),
  ].flatMap(({ target, ...rest }) =>
    isNode(target) ? [{ ...rest, target: withoutCasts(target) }] : []
  );
  const givenAt = new WeakSet(found.map(({ target }) => target));
  for (const statement of body) {
    walk(statement, ({ type, id }) => {
      if (/Declar/.test(type) && isNode(id)) givenAt.add(id);
    });
  }
  const read = referencedIdentifiers(
    body.filter(({ type, declaration }) =>
      type !== "ExportNamedDeclaration" || isNode(declaration)
    ),
    givenAt,
  );
  return found.filter(({ target }) => !read.has(nodeName(target) ?? ""));
}

function declarationsIn(statement: Node): Node[] {
  const declaration = statement.type === "ExportNamedDeclaration"
    ? statement.declaration
    : statement;
  return isNode(declaration) ? [declaration] : [];
}

/**
 * Empty the body of every exported server-only hook. Emptying rather than
 * deleting keeps the binding, so an export clause or re-export stays valid.
 */
function emptyServerOnlyHooks(
  body: Node[],
  targets: Set<string>,
  stubs: { body: Node; init: Node },
): Set<string> {
  const emptied = new Set<string>();
  if (targets.size === 0) return emptied;

  let changed = false;

  const emptyDeclaration = (declaration: Node): void => {
    if (declaration.type === "FunctionDeclaration") {
      const name = nodeName(declaration.id);
      if (!name || !targets.has(name)) return;
      declaration.params = [];
      if (isNode(declaration.id)) dropComments(declaration.id);
      declaration.body = structuredClone(stubs.body);
      emptied.add(name);
      changed = true;
      return;
    }

    for (const declarator of declaratorsOf(declaration)) {
      const name = nodeName(declarator.id);
      if (!name || !targets.has(name)) continue;
      [declarator, declarator.id].filter(isNode).forEach(keepOnlyJsxPragmas);
      declarator.init = structuredClone(stubs.init);
      emptied.add(name);
      changed = true;
    }
  };

  for (const statement of body) {
    const declarations = declarationsIn(statement);
    changed = false;
    declarations.forEach(emptyDeclaration);
    if (changed) [statement, ...declarations].forEach(keepOnlyJsxPragmas);
  }
  for (const { node, target, value } of hookAssignments(body, targets)) {
    node[value] = structuredClone(stubs.init);
    const name = nodeName(target);
    if (name) emptied.add(name);
  }
  return emptied;
}

/** Local bindings exposed to the browser under a name other than a data hook. */
function browserExportBindings(statement: Node): string[] {
  if (statement.type === "ExportDefaultDeclaration" && isNode(statement.declaration)) {
    const name = nodeName(withoutCasts(statement.declaration));
    return name ? [name] : [];
  }
  if (
    statement.type !== "ExportNamedDeclaration" || isNode(statement.source) ||
    statement.exportKind === "type"
  ) return [];

  const isBrowserExport = (name: string) => !SERVER_ONLY_EXPORTS.includes(name);
  const names = runtimeNames(statement).filter(isBrowserExport);
  for (const specifier of nodesOf(statement.specifiers)) {
    if (specifier.exportKind === "type") continue;
    const local = nodeName(specifier.local);
    if (local && isBrowserExport(exportName(specifier.exported) ?? "")) names.push(local);
  }
  return names;
}

/**
 * The module bindings that the code of `body` reads. Each declaration is walked
 * on its own, so a declaration does not count as a use of itself and a
 * parameter or local that shares a binding's name does not count as a use of it.
 */
function moduleBindingsRead(body: Node[], excluded: WeakSet<Node>): Set<string> {
  const parts = body.flatMap((statement) =>
    statement.type === "VariableDeclaration" && Array.isArray(statement.declarations)
      ? statement.declarations.map((declarator) => ({ ...statement, declarations: [declarator] }))
      : [statement]
  );
  const read = new Set(
    parts.flatMap((part) => [
      ...freeReferencedIdentifiers({ type: "Program", body: [part] }, excluded),
    ]),
  );
  // A `var` in a nested block is the module's own binding, not a local.
  const nested: Node[] = [];
  for (const statement of body) {
    if (statement.type === "ExportNamedDeclaration") continue;
    walk(statement, (node) => {
      if (isOwnScope(node)) return false;
      if (node !== statement && node.kind === "var") nested.push(...declaratorsOf(node));
    });
  }
  for (const name of nested.flatMap(({ id }) => boundNames(id))) read.add(name);
  // A namespace adds to the function, class or enum of the same name.
  const namespaces = body.flatMap(declarationsIn)
    .filter((node) => isNamespace(node) && !isErasedTypeNode(node));
  for (const { id, body: block } of namespaces) {
    const name = nodeName(id);
    // The body of `namespace A.B` is the namespace `B`.
    const code = [block].filter(isNode)
      .flatMap((node) => isNamespace(node) ? [node] : nodesOf(node.body));
    if (name && freeReferencedIdentifiers({ type: "Program", body: code }, excluded).has(name)) {
      read.add(name);
    }
  }
  return read;
}

/**
 * Identifiers the module reads, ignoring import statements and the positions
 * where an identifier is a fixed name rather than a reference (`a.hashOf`,
 * `{ hashOf: 1 }`). This flat walk also finds a name that only a local of that
 * name uses, so it tells what seems used; the scope-aware walker below tells
 * what is used.
 *
 * `excluded` holds identifier nodes that are binding *positions* rather than
 * references (the `id` a declaration introduces), so a declaration is not
 * counted as a use of itself when deciding whether it is dead.
 */
function referencedIdentifiers(body: Node[], excluded?: WeakSet<Node>): Set<string> {
  const referenced = new Set<string>();
  // Filled in as each parent is visited, which always happens before its
  // children.
  const fixedNames = new WeakSet<Node>();

  const markFixedName = (node: Node): void => {
    let property: unknown;
    switch (node.type) {
      case "MemberExpression":
      case "OptionalMemberExpression":
        property = node.property;
        break;
      case "ObjectProperty":
      case "ObjectMethod":
      case "ClassMethod":
      case "ClassProperty":
      case "ClassAccessorProperty":
        property = node.key;
        break;
      case "TSEnumDeclaration":
      case "TSEnumMember":
        property = node.id;
        break;
      case "TSQualifiedName":
        property = node.right;
        break;
    }

    if (node.computed === true) return;
    if (isNode(property)) fixedNames.add(property);
  };

  const markEnumLocalReferences = (node: Node): void => {
    if (node.type !== "TSEnumDeclaration") return;
    const container = isNode(node.body) ? node.body : node;
    const members = Array.isArray(container.members) ? container.members : [];
    const localNames = new Set<string>();
    const enumName = nodeName(node.id);
    if (enumName) localNames.add(enumName);
    for (const member of members) {
      if (!isNode(member)) continue;
      const memberId = isNode(member.id) ? member.id : undefined;
      const memberName = nodeName(memberId) ?? stringLiteralText(memberId);
      if (memberName) localNames.add(memberName);
    }
    for (const member of members) {
      if (!isNode(member) || !isNode(member.initializer)) continue;
      walk(member.initializer, (candidate) => {
        if (
          candidate.type === "Identifier" &&
          localNames.has(nodeName(candidate) ?? "")
        ) fixedNames.add(candidate);
      });
    }
  };

  for (const statement of body) {
    if (statement.type === "ImportDeclaration") continue;

    walk(statement, (node) => {
      if (node.type === "ImportDeclaration") return false;
      // A type position is not a runtime read. Without this the walker counts
      // `p: typeof KEY` as a use of `KEY` and keeps the server-only import it
      // came from.
      if (isErasedTypeNode(node)) return false;

      markEnumLocalReferences(node);
      markFixedName(node);

      if (node.type === "Identifier" || node.type === "JSXIdentifier") {
        if (fixedNames.has(node)) return true;
        if (excluded?.has(node)) return true;
        const name = nodeName(node);
        if (name) referenced.add(name);
      }

      return true;
    });
  }

  return referenced;
}

/**
 * Whether evaluating a node only makes a value: it runs no code of the module
 * and reads no property, which can run code too. Unknown syntax is not inert,
 * and neither is a name that `isBinding` does not know, such as a global or an
 * import.
 */
function isInert(value: unknown, isBinding = (_name: string): boolean => true): boolean {
  if (!isNode(value)) return true;
  const node = withoutCasts(value);
  const parts = (list: unknown): boolean => nodesOf(list).every((part) => isInert(part, isBinding));
  const hasPlainName = node.computed !== true && nodesOf(node.decorators).length === 0;
  switch (node.type) {
    case "Identifier":
      return isBinding(nodeName(node) ?? "");
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      return true;
    case "VariableDeclarator":
      return isNode(node.id) && isInert(node.init, isBinding) &&
        (node.id.type === "Identifier" || takesFromLiteral(node.id, node.init));
    case "ClassDeclaration":
    case "ClassExpression":
      return hasPlainName && !isNode(node.superClass) &&
        isNode(node.body) && parts(node.body.body);
    case "ClassMethod":
    case "ClassPrivateMethod":
      return hasPlainName &&
        nodesOf(node.params).flatMap((param) => [param, ...nodesOf([param.left])])
          .every((param) => nodesOf(param.decorators).length === 0);
    case "ClassProperty":
    case "ClassPrivateProperty":
      return hasPlainName && (node.static !== true || isInert(node.value, isBinding));
    case "ObjectMethod":
      return hasPlainName;
    case "ObjectProperty":
      return hasPlainName && isInert(node.value, isBinding);
    case "AssignmentPattern":
      return parts([node.left, node.right]);
    case "ObjectExpression":
      return parts(node.properties);
    case "ArrayExpression":
      return parts(node.elements);
    case "TemplateLiteral":
      return nodesOf(node.expressions).length === 0;
    case "ConditionalExpression":
      return parts([node.test, node.consequent, node.alternate]);
    case "LogicalExpression":
      return parts([node.left, node.right]);
    case "TSImportEqualsDeclaration":
      return false;
    case "TSEnumDeclaration":
      return parts(isNode(node.body) ? node.body.members : node.members);
    case "TSEnumMember":
      // The value also becomes a key, which can run code of an object.
      return !isNode(node.initializer) || node.initializer.type.endsWith("Literal") &&
          isInert(node.initializer);
    default:
      // Types and index signatures are erased.
      return /^(String|Numeric|BigInt|Boolean|Null|RegExp)Literal$|^TS/.test(node.type) &&
        !RUNTIME_TS_NODE_TYPES.has(node.type);
  }
}

/** Whether a pattern only takes values out of an object literal that has them. */
function takesFromLiteral(pattern: Node, init: unknown): boolean {
  if (pattern.type !== "ObjectPattern" || !isNode(init)) return false;
  const literal = withoutCasts(init);
  if (literal.type !== "ObjectExpression") return false;
  const own = new Set<string | null>();
  for (const { type, kind, key } of nodesOf(literal.properties)) {
    const isValue = type === "ObjectProperty" || kind === "method";
    if (!isValue || exportName(key) === "__proto__") return false;
    own.add(exportName(key));
  }
  return nodesOf(pattern.properties).every(({ type, computed, key, value }) =>
    type === "ObjectProperty" && computed !== true && own.has(exportName(key) ?? "") &&
    isNode(value) && value.type === "Identifier"
  );
}

/** A top-level declaration and the binding names / binding-id nodes it owns. */
interface ModuleScopeDecl {
  statement: Node;
  declarator?: Node;
  names: string[];
  bindingIds: Node[];
}

interface DestructuredModuleScopeDecl {
  declarator: Node;
  bindingIds: Node[];
  analysis: BindingPatternAnalysis;
}

interface ModuleScopeDeclarationAnalysis {
  declarations: ModuleScopeDecl[];
  destructured: DestructuredModuleScopeDecl[];
}

function appendNamedModuleScopeDeclaration(statement: Node, decls: ModuleScopeDecl[]): void {
  const id = statement.id;
  const name = nodeName(id);
  if (name && isNode(id)) decls.push({ statement, names: [name], bindingIds: [id] });
}

function analyzeModuleScopeDeclarator(
  declarator: unknown,
  statement: Node,
  variableDecls: ModuleScopeDecl[],
  destructured: DestructuredModuleScopeDecl[],
): void {
  if (!isNode(declarator)) return;
  const id = declarator.id;
  if (!isNode(id)) return;
  const analysis = analyzeBindingPattern(id);
  if (id.type !== "Identifier") {
    destructured.push({
      declarator,
      bindingIds: analysis.bindingIds,
      analysis,
    });
  }
  if (analysis.hazards.has("unknown-syntax")) return;
  const bindingIds = analysis.bindingIds;
  const names = bindingIds.map(nodeName).filter((name): name is string => Boolean(name));
  if (names.length === 0 || names.length !== bindingIds.length) return;
  variableDecls.push({ statement, declarator, names, bindingIds });
}

/**
 * Non-exported top-level `const`/`let`/`var`/`function`/`class` declarations
 * whose bindings we could safely drop if nothing references them. Exported
 * declarations are part of the module's contract and are never candidates.
 * Patterns with defaults or computed keys are classified separately so an
 * unsafe hook-related declaration can fail closed. In supported patterns,
 * only binding positions are excluded from liveness analysis.
 */
function analyzeModuleScopeDeclarations(
  body: Node[],
): ModuleScopeDeclarationAnalysis {
  const decls: ModuleScopeDecl[] = [];
  const destructured: DestructuredModuleScopeDecl[] = [];

  for (const statement of body) {
    if (
      statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration" ||
      (statement.type === "TSEnumDeclaration" && !isErasedTypeNode(statement))
    ) {
      appendNamedModuleScopeDeclaration(statement, decls);
      continue;
    }

    if (
      statement.type === "TSImportEqualsDeclaration" && statement.isExport !== true &&
      !isErasedTypeNode(statement)
    ) {
      appendNamedModuleScopeDeclaration(statement, decls);
      continue;
    }

    if (statement.type === "VariableDeclaration") {
      const variableDecls: ModuleScopeDecl[] = [];

      for (
        const declarator of Array.isArray(statement.declarations) ? statement.declarations : []
      ) {
        analyzeModuleScopeDeclarator(
          declarator,
          statement,
          variableDecls,
          destructured,
        );
      }

      decls.push(...variableDecls);
    }
  }

  return { declarations: decls, destructured };
}

/** Whether a name is bound in the current lexical stack. */
interface LexicalScope {
  kind: "function" | "block";
  names: Set<string>;
}

function isLexicallyBound(name: string, scopes: LexicalScope[]): boolean {
  return scopes.some((scope) => scope.names.has(name));
}

/**
 * Free identifiers read by a hook body or by a declaration in the stripped
 * hook's dependency closure. This is
 * scope-aware: a nested declaration that shadows `loadJob` must not hide a
 * real outer hook read of the imported `loadJob`, and a nested local inside a
 * pruned helper must not add an unrelated import to the hook closure.
 */
function freeReferencedIdentifiers(root: Node, excluded?: WeakSet<Node>): Set<string> {
  const free = new Set<string>();
  const rootScope: LexicalScope = { kind: "function", names: new Set() };

  const currentFunctionScope = (scopes: LexicalScope[]): LexicalScope =>
    scopes.find((scope) => scope.kind === "function") ?? scopes[0] ?? rootScope;

  const bindPatternNames = (scope: LexicalScope, value: unknown): void => {
    if (!isNode(value)) return;
    for (const name of patternBoundNames(value)) scope.names.add(name);
  };

  const bindHoistedRuntimeTsDeclaration = (scope: LexicalScope, node: Node): boolean => {
    if (
      node.type !== "TSEnumDeclaration" && node.type !== "TSModuleDeclaration" &&
      node.type !== "TSImportEqualsDeclaration"
    ) return false;
    if (!isErasedTypeNode(node)) bindPatternNames(scope, node.id);
    return true;
  };

  const bindVariablePatterns = (scope: LexicalScope, node: Node): void => {
    for (const declarator of Array.isArray(node.declarations) ? node.declarations : []) {
      if (isNode(declarator)) bindPatternNames(scope, declarator.id);
    }
  };

  const bindDirectDeclarations = (scope: LexicalScope, node: Node): void => {
    const body = node.body;
    if (!Array.isArray(body)) return;

    for (const statement of body) {
      if (!isNode(statement) || isErasedTypeNode(statement)) continue;
      if (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") {
        bindPatternNames(scope, statement.id);
        continue;
      }
      if (bindHoistedRuntimeTsDeclaration(scope, statement)) continue;
      if (statement.type !== "VariableDeclaration") continue;
      bindVariablePatterns(scope, statement);
    }
  };

  const bindNestedVarDeclarations = (scope: LexicalScope, node: Node): void => {
    for (const child of children(node)) {
      // Only `var` hoists. An enum, a namespace or an import-equals nested in a
      // block is block scoped (TypeScript emits `let` there), so binding it
      // into the enclosing function scope makes an unrelated outer read look
      // shadowed. `bindDirectDeclarations` already binds these at whichever
      // scope actually contains them, so they need no hoisting pass.
      if (
        child.type === "TSEnumDeclaration" || child.type === "TSImportEqualsDeclaration"
      ) continue;
      if (
        child.type === "FunctionDeclaration" || child.type === "FunctionExpression" ||
        child.type === "ArrowFunctionExpression" || child.type === "ObjectMethod" ||
        child.type === "ClassMethod" || child.type === "ClassPrivateMethod" ||
        child.type === "ClassDeclaration" ||
        child.type === "ClassExpression" || child.type === "StaticBlock" ||
        child.type === "TSModuleDeclaration"
      ) {
        continue;
      }

      if (child.type === "VariableDeclaration" && child.kind === "var" && child.declare !== true) {
        bindVariablePatterns(scope, child);
      }
      bindNestedVarDeclarations(scope, child);
    }
  };

  const visitChildren = (node: Node, scopes: LexicalScope[]): void => {
    for (const child of referenceChildren(node)) visit(child, scopes);
  };

  const visitDecorators = (node: Node, scopes: LexicalScope[]): void => {
    for (const decorator of Array.isArray(node.decorators) ? node.decorators : []) {
      if (isNode(decorator)) visit(decorator, scopes);
    }
  };

  const visitArrayPatternRuntime = (pattern: Node, scopes: LexicalScope[]): void => {
    for (const element of Array.isArray(pattern.elements) ? pattern.elements : []) {
      if (isNode(element)) visitPatternRuntime(element, scopes);
    }
  };

  const visitObjectPatternPropertyRuntime = (property: unknown, scopes: LexicalScope[]): void => {
    if (!isNode(property)) return;
    if (property.type === "RestElement") {
      if (isNode(property.argument)) visitPatternRuntime(property.argument, scopes);
      return;
    }
    if (property.type !== "ObjectProperty") {
      visit(property, scopes);
      return;
    }
    if (property.computed === true && isNode(property.key)) visit(property.key, scopes);
    if (isNode(property.value)) visitPatternRuntime(property.value, scopes);
  };

  const visitAssignmentPatternRuntime = (pattern: Node, scopes: LexicalScope[]): void => {
    if (isNode(pattern.left)) visitPatternRuntime(pattern.left, scopes);
    if (isNode(pattern.right)) visit(pattern.right, scopes);
  };

  const visitPatternRuntime = (pattern: Node, scopes: LexicalScope[]): void => {
    if (pattern.type === "Identifier") {
      visitDecorators(pattern, scopes);
      return;
    }

    if (pattern.type === "TSParameterProperty") {
      visitDecorators(pattern, scopes);
      if (isNode(pattern.parameter)) visitPatternRuntime(pattern.parameter, scopes);
      return;
    }

    if (pattern.type === "AssignmentPattern") {
      visitAssignmentPatternRuntime(pattern, scopes);
      return;
    }

    if (pattern.type === "RestElement") {
      if (isNode(pattern.argument)) visitPatternRuntime(pattern.argument, scopes);
      return;
    }

    if (pattern.type === "ArrayPattern") {
      visitArrayPatternRuntime(pattern, scopes);
      return;
    }

    if (pattern.type === "ObjectPattern") {
      for (const property of Array.isArray(pattern.properties) ? pattern.properties : []) {
        visitObjectPatternPropertyRuntime(property, scopes);
      }
      return;
    }

    visit(pattern, scopes);
  };

  const bindVariableDeclaration = (node: Node, scopes: LexicalScope[]): void => {
    const targetScope = node.kind === "var" ? currentFunctionScope(scopes) : scopes[0] ?? rootScope;
    for (
      const declarator of Array.isArray(node.declarations) ? node.declarations : []
    ) {
      if (isNode(declarator)) bindPatternNames(targetScope, declarator.id);
    }
  };

  const visitVariableDeclaration = (node: Node, scopes: LexicalScope[]): void => {
    bindVariableDeclaration(node, scopes);
    for (
      const declarator of Array.isArray(node.declarations) ? node.declarations : []
    ) {
      if (!isNode(declarator)) continue;
      if (isNode(declarator.id)) visitPatternRuntime(declarator.id, scopes);
      if (isNode(declarator.init)) visit(declarator.init, scopes);
    }
  };

  const visitFunctionBody = (
    node: Node,
    scopes: LexicalScope[],
    functionScope: LexicalScope,
  ): void => {
    const body = node.body;
    if (isNode(body)) {
      if (Array.isArray(body.body)) {
        for (const statement of body.body) {
          if (isNode(statement)) visit(statement, [functionScope, ...scopes]);
        }
      } else {
        visit(body, [functionScope, ...scopes]);
      }
    }
  };

  const visitFunction = (node: Node, scopes: LexicalScope[]): void => {
    const functionScope: LexicalScope = { kind: "function", names: new Set() };
    if (node.type === "FunctionDeclaration") bindPatternNames(scopes[0] ?? rootScope, node.id);
    bindPatternNames(functionScope, node.id);

    for (const param of nodesOf(node.params)) {
      // A parameter decorator runs outside the function.
      visitDecorators(param, scopes);
      bindPatternNames(functionScope, param);
    }
    for (const param of Array.isArray(node.params) ? node.params : []) {
      if (isNode(param)) visitPatternRuntime(param, [functionScope, ...scopes]);
    }

    bindDirectDeclarations(functionScope, isNode(node.body) ? node.body : node);
    if (isNode(node.body)) bindNestedVarDeclarations(functionScope, node.body);

    visitFunctionBody(node, scopes, functionScope);
  };

  const visitObjectMember = (node: Node, scopes: LexicalScope[]): void => {
    visitDecorators(node, scopes);
    if (node.computed === true && isNode(node.key)) visit(node.key, scopes);
    if (isNode(node.value)) visit(node.value, scopes);
  };

  const visitFor = (node: Node, scopes: LexicalScope[]): void => {
    const loopScope: LexicalScope = { kind: "block", names: new Set() };
    const scoped = [loopScope, ...scopes];

    const init = node.init ?? node.left;
    if (isNode(init) && init.type === "VariableDeclaration") visitVariableDeclaration(init, scoped);
    else if (isNode(init)) visit(init, scopes);

    for (const key of ["test", "update", "right"] as const) {
      const value = node[key];
      if (isNode(value)) visit(value, scoped);
    }
    if (isNode(node.body)) visit(node.body, scoped);
  };

  const visitSwitch = (node: Node, scopes: LexicalScope[]): void => {
    if (isNode(node.discriminant)) visit(node.discriminant, scopes);

    const switchScope: LexicalScope = { kind: "block", names: new Set() };
    const scoped = [switchScope, ...scopes];

    for (const caseNode of Array.isArray(node.cases) ? node.cases : []) {
      if (!isNode(caseNode)) continue;
      if (isNode(caseNode.test)) visit(caseNode.test, scopes);
      for (const statement of Array.isArray(caseNode.consequent) ? caseNode.consequent : []) {
        if (isNode(statement)) visit(statement, scoped);
      }
    }
  };

  const visitLexicalBlock = (node: Node, scopes: LexicalScope[]): void => {
    const scope: LexicalScope = { kind: "block", names: new Set() };
    bindDirectDeclarations(scope, node);
    for (const statement of Array.isArray(node.body) ? node.body : []) {
      if (isNode(statement)) visit(statement, [scope, ...scopes]);
    }
  };

  const visitStaticBlock = (node: Node, scopes: LexicalScope[]): void => {
    // A static block is its own var and lexical scope. Without this, a local
    // declaration can bind the surrounding program scope and hide a later
    // read of an imported binding with the same name.
    const staticScope: LexicalScope = { kind: "function", names: new Set() };
    bindDirectDeclarations(staticScope, node);
    bindNestedVarDeclarations(staticScope, node);
    for (const statement of Array.isArray(node.body) ? node.body : []) {
      if (isNode(statement)) visit(statement, [staticScope, ...scopes]);
    }
  };

  const visitEnumDeclaration = (node: Node, scopes: LexicalScope[]): void => {
    bindPatternNames(scopes[0] ?? rootScope, node.id);
    const container = isNode(node.body) ? node.body : node;
    const members = Array.isArray(container.members) ? container.members : [];
    // Member initialisers can name a preceding member without qualifying it,
    // as in `enum Access { Read = 1, Both = Read }`. Those names resolve to
    // the enum, not to module scope, so bind them in their own scope first:
    // otherwise `Read` reads as free and the pass pulls an unrelated
    // module-scope `Read` into the hook closure and deletes it.
    const scope: LexicalScope = { kind: "block", names: new Set() };
    for (const member of members) {
      if (!isNode(member)) continue;
      const memberId = isNode(member.id) ? member.id : undefined;
      const memberName = nodeName(memberId) ?? stringLiteralText(memberId);
      if (memberName) scope.names.add(memberName);
    }
    for (const member of members) {
      if (isNode(member) && isNode(member.initializer)) {
        visit(member.initializer, [scope, ...scopes]);
      }
    }
  };

  const visitNamespaceDeclaration = (node: Node, scopes: LexicalScope[]): void => {
    bindPatternNames(scopes[0] ?? rootScope, node.id);
    // Every emitted namespace IIFE introduces its own binding scope. For a
    // dotted declaration such as `namespace A.B`, B belongs to A's scope,
    // not to the surrounding module.
    const namespaceScope: LexicalScope = { kind: "function", names: new Set() };
    bindPatternNames(namespaceScope, node.id);
    if (isNode(node.body)) {
      if (node.body.type === "TSModuleBlock") {
        bindNestedVarDeclarations(namespaceScope, node.body);
      }
      visit(node.body, [namespaceScope, ...scopes]);
    }
  };

  const visitClassDeclaration = (node: Node, scopes: LexicalScope[]): void => {
    if (node.type === "ClassDeclaration") bindPatternNames(scopes[0] ?? rootScope, node.id);
    visitDecorators(node, scopes);
    if (isNode(node.superClass)) visit(node.superClass, scopes);
    const classScope: LexicalScope = { kind: "block", names: new Set() };
    bindPatternNames(classScope, node.id);
    const body = node.body;
    if (isNode(body)) visitChildren(body, [classScope, ...scopes]);
  };

  const visitCatchClause = (node: Node, scopes: LexicalScope[]): void => {
    const scope: LexicalScope = { kind: "block", names: new Set() };
    if (isNode(node.param)) {
      visitPatternRuntime(node.param, [scope, ...scopes]);
      bindPatternNames(scope, node.param);
    }
    if (isNode(node.body)) visit(node.body, [scope, ...scopes]);
  };

  const visitScopedStatement = (node: Node, scopes: LexicalScope[]): boolean => {
    if (
      node.type === "Program" || node.type === "BlockStatement" || node.type === "TSModuleBlock"
    ) {
      visitLexicalBlock(node, scopes);
      return true;
    }
    if (node.type === "StaticBlock") {
      visitStaticBlock(node, scopes);
      return true;
    }
    if (node.type === "VariableDeclaration") {
      visitVariableDeclaration(node, scopes);
      return true;
    }
    if (
      node.type === "FunctionDeclaration" || node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      visitFunction(node, scopes);
      return true;
    }
    return false;
  };

  const visitRuntimeDeclaration = (node: Node, scopes: LexicalScope[]): boolean => {
    if (node.type === "TSEnumDeclaration") {
      visitEnumDeclaration(node, scopes);
      return true;
    }
    if (node.type === "TSModuleDeclaration") {
      visitNamespaceDeclaration(node, scopes);
      return true;
    }
    if (node.type === "TSImportEqualsDeclaration") {
      bindPatternNames(scopes[0] ?? rootScope, node.id);
      if (isNode(node.moduleReference)) visit(node.moduleReference, scopes);
      return true;
    }
    // `import Alias = NS.Sub`: only `NS` is a read, `Sub` is a fixed name.
    if (node.type === "TSQualifiedName") {
      if (isNode(node.left)) visit(node.left, scopes);
      return true;
    }
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      visitClassDeclaration(node, scopes);
      return true;
    }
    return false;
  };

  const visitControlStatement = (node: Node, scopes: LexicalScope[]): boolean => {
    if (node.type === "CatchClause") {
      visitCatchClause(node, scopes);
      return true;
    }
    if (
      node.type === "ForStatement" || node.type === "ForInStatement" ||
      node.type === "ForOfStatement"
    ) {
      visitFor(node, scopes);
      return true;
    }
    if (node.type === "SwitchStatement") {
      visitSwitch(node, scopes);
      return true;
    }
    return false;
  };

  const visitRuntimeMember = (node: Node, scopes: LexicalScope[]): boolean => {
    if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
      if (isNode(node.object)) visit(node.object, scopes);
      if (node.computed === true && isNode(node.property)) visit(node.property, scopes);
      return true;
    }
    if (
      node.type === "ObjectProperty" || node.type === "ClassProperty" ||
      node.type === "ClassAccessorProperty"
    ) {
      visitObjectMember(node, scopes);
      return true;
    }
    if (
      node.type === "ObjectMethod" || node.type === "ClassMethod" ||
      node.type === "ClassPrivateMethod"
    ) {
      visitDecorators(node, scopes);
      if (node.computed === true && isNode(node.key)) visit(node.key, scopes);
      visitFunction(node, scopes);
      return true;
    }
    return false;
  };

  const visit = (node: Node, scopes: LexicalScope[]): void => {
    if (node.type === "ImportDeclaration") return;
    // Runtime TypeScript declarations remain visible; only erased type operands are skipped.
    if (isErasedTypeNode(node)) return;
    if (node.type === "Identifier" || node.type === "JSXIdentifier") {
      const name = nodeName(node);
      if (name && !excluded?.has(node) && !isLexicallyBound(name, scopes)) free.add(name);
      return;
    }
    if (visitScopedStatement(node, scopes)) return;
    if (visitRuntimeDeclaration(node, scopes)) return;
    if (visitControlStatement(node, scopes)) return;
    if (visitRuntimeMember(node, scopes)) return;
    visitChildren(node, scopes);
  };

  bindDirectDeclarations(rootScope, root);
  visit(root, [rootScope]);
  return free;
}

/**
 * Identifiers referenced inside the server-only hooks that are about to be
 * emptied. It is the seed of the hook's dependency closure. Must be collected before
 * the hook bodies are replaced with stubs. `targets` is the set of local hook
 * names (as passed to `emptyServerOnlyHooks`).
 */
function hookReferencedIdentifiers(body: Node[], targets: Set<string>): Set<string> {
  const referenced = new Set<string>();
  const collect = (node: Node): void => {
    for (const name of freeReferencedIdentifiers(node)) referenced.add(name);
  };

  const collectDeclaration = (declaration: Node): void => {
    if (declaration.type === "FunctionDeclaration") {
      const name = nodeName(declaration.id);
      if (name && targets.has(name)) collect(declaration);
      return;
    }
    if (declaration.type !== "VariableDeclaration") return;
    for (
      const declarator of Array.isArray(declaration.declarations) ? declaration.declarations : []
    ) {
      if (!isNode(declarator)) continue;
      const name = nodeName(declarator.id);
      if (name && targets.has(name) && isNode(declarator.init)) collect(declarator.init);
    }
  };
  for (const statement of body) {
    for (const declaration of declarationsIn(statement)) collectDeclaration(declaration);
  }
  for (const { node } of hookAssignments(body, targets)) collect(node);

  return referenced;
}

/** The bindings a parsed module reads at run time. Exported for its tests. */
export function moduleReferences(ast: ASTNode): Set<string> {
  const program = (ast as { program?: unknown }).program;
  return freeReferencedIdentifiers(isNode(program) ? program : ast);
}

function literalText(node: Node | undefined): string | null {
  if (!node) return null;
  return typeof node.value === "string" ? node.value : nodeName(node);
}

function stringLiteralText(node: Node | undefined): string | null {
  return node && typeof node.value === "string" ? node.value : null;
}

function isObjectDefineProperty(node: Node | undefined): boolean {
  if (node?.type !== "MemberExpression") return false;
  return nodeName(node.object) === "Object" &&
    literalText(isNode(node.property) ? node.property : undefined) === "defineProperty";
}

function returnedCall(node: Node): Node | null {
  const body = node.body;
  if (!isNode(body)) return null;
  if (body.type === "CallExpression") return body;
  if (body.type !== "BlockStatement" || !Array.isArray(body.body) || body.body.length !== 1) {
    return null;
  }

  const statement = body.body[0];
  if (!isNode(statement) || statement.type !== "ReturnStatement" || !isNode(statement.argument)) {
    return null;
  }
  return statement.argument.type === "CallExpression" ? statement.argument : null;
}

function isTrueExpression(node: Node | undefined): boolean {
  if (!node) return false;
  if (node.value === true) return true;
  return node.type === "UnaryExpression" && node.operator === "!" &&
    isNode(node.argument) && node.argument.value === 0;
}

interface NameDescriptorFlags {
  hasValue: boolean;
  configurable: boolean;
}

function readNameDescriptorProperty(
  property: unknown,
  valueParam: string,
  flags: NameDescriptorFlags,
): void {
  if (!isNode(property) || property.type !== "ObjectProperty") return;
  const key = literalText(isNode(property.key) ? property.key : undefined);
  const value = isNode(property.value) ? property.value : undefined;
  if (key === "value" && nodeName(value) === valueParam) flags.hasValue = true;
  if (key === "configurable" && isTrueExpression(value)) flags.configurable = true;
}

function isNameDescriptor(node: Node | undefined, valueParam: string): boolean {
  if (node?.type !== "ObjectExpression") return false;

  const flags: NameDescriptorFlags = { hasValue: false, configurable: false };
  for (const property of Array.isArray(node.properties) ? node.properties : []) {
    readNameDescriptorProperty(property, valueParam, flags);
  }
  return flags.hasValue && flags.configurable;
}

function recordModuleBindingInitializer(
  declarator: unknown,
  initializers: Map<string, Node[]>,
): void {
  if (!isNode(declarator) || !isNode(declarator.init)) return;
  const name = nodeName(declarator.id);
  if (!name) return;
  const existing = initializers.get(name);
  if (existing) existing.push(declarator.init);
  else initializers.set(name, [declarator.init]);
}

/**
 * Bindings for esbuild's `keepNames` helper. Release modules are compiled
 * before the browser transform, so their declarations are followed by calls
 * like `__name(loadPage, "loadPage")`. Recognise the helper by its exact
 * `Object.defineProperty(target, "name", …)` semantics rather than by its
 * minified binding name.
 */
function moduleBindingInitializers(body: Node[]): Map<string, Node[]> {
  const initializers = new Map<string, Node[]>();
  for (const statement of body) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declarator of Array.isArray(statement.declarations) ? statement.declarations : []) {
      recordModuleBindingInitializer(declarator, initializers);
    }
  }
  return initializers;
}

function definePropertyHelperBindings(initializers: Map<string, Node[]>): Set<string> {
  const bindings = new Set<string>();
  for (const [name, inits] of initializers) {
    if (inits.length === 1 && inits.some(isObjectDefineProperty)) bindings.add(name);
  }
  return bindings;
}

function duplicateDefinePropertyHelperBindings(initializers: Map<string, Node[]>): Set<string> {
  const bindings = new Set<string>();
  for (const [name, inits] of initializers) {
    if (inits.length > 1 && inits.some(isObjectDefineProperty)) bindings.add(name);
  }
  return bindings;
}

interface CompilerNameHelperShape {
  definePropertyBinding: string | null;
}

function compilerNameHelperShape(init: Node): CompilerNameHelperShape | null {
  if (init.type !== "ArrowFunctionExpression" && init.type !== "FunctionExpression") return null;
  const params = Array.isArray(init.params) ? init.params.filter(isNode) : [];
  if (params.length !== 2) return null;
  const targetParam = nodeName(params[0]);
  const valueParam = nodeName(params[1]);
  if (!targetParam || !valueParam) return null;

  const call = returnedCall(init);
  if (!call) return null;
  const callee = isNode(call.callee) ? call.callee : undefined;
  let definePropertyBinding: string | null;
  if (isObjectDefineProperty(callee)) {
    definePropertyBinding = null;
  } else {
    if (callee?.type !== "Identifier") return null;
    const binding = nodeName(callee);
    if (!binding) return null;
    definePropertyBinding = binding;
  }

  const args = Array.isArray(call.arguments) ? call.arguments.filter(isNode) : [];
  if (
    args.length !== 3 || nodeName(args[0]) !== targetParam ||
    stringLiteralText(args[1]) !== "name" || !isNameDescriptor(args[2], valueParam)
  ) {
    return null;
  }
  return { definePropertyBinding };
}

function isCompilerNameHelperInitializer(
  init: Node,
  definePropertyBindings: Set<string>,
): boolean {
  const shape = compilerNameHelperShape(init);
  return shape !== null &&
    (shape.definePropertyBinding === null ||
      definePropertyBindings.has(shape.definePropertyBinding));
}

function compilerNameHelperBindings(body: Node[]): Set<string> {
  const initializers = moduleBindingInitializers(body);
  const definePropertyBindings = definePropertyHelperBindings(initializers);

  const helpers = new Set<string>();
  for (const [name, inits] of initializers) {
    if (inits.some((init) => isCompilerNameHelperInitializer(init, definePropertyBindings))) {
      helpers.add(name);
    }
  }

  return helpers;
}

function duplicateCompilerNameHelperBindings(body: Node[]): Set<string> {
  const initializers = moduleBindingInitializers(body);
  const definePropertyBindings = definePropertyHelperBindings(initializers);
  const duplicates = new Set<string>();
  for (const [name, inits] of initializers) {
    if (
      inits.length > 1 &&
      inits.some((init) => isCompilerNameHelperInitializer(init, definePropertyBindings))
    ) {
      duplicates.add(name);
    }
  }
  return duplicates;
}

function compilerNameHelpersWithDuplicateDefinePropertyAliases(body: Node[]): Map<string, string> {
  const initializers = moduleBindingInitializers(body);
  const duplicateAliases = duplicateDefinePropertyHelperBindings(initializers);
  const helpers = new Map<string, string>();
  for (const [name, inits] of initializers) {
    for (const init of inits) {
      const alias = compilerNameHelperShape(init)?.definePropertyBinding;
      if (alias && duplicateAliases.has(alias)) helpers.set(name, alias);
    }
  }
  return helpers;
}

interface CompilerNameAmbiguityCandidate {
  target: Node;
  targetName: string;
  reason: string;
}

function compilerNameAmbiguityCandidate(
  statement: Node,
  duplicates: Set<string>,
  duplicateAliases: Map<string, string>,
): CompilerNameAmbiguityCandidate | undefined {
  if (statement.type !== "ExpressionStatement" || !isNode(statement.expression)) return undefined;
  const expression = statement.expression;
  if (expression.type !== "CallExpression" || !isNode(expression.callee)) return undefined;
  const calleeName = nodeName(expression.callee);
  if (!calleeName) return undefined;
  const duplicateAlias = duplicateAliases.get(calleeName);
  if (!duplicates.has(calleeName) && duplicateAlias === undefined) return undefined;

  const args = Array.isArray(expression.arguments) ? expression.arguments.filter(isNode) : [];
  const target = args[0];
  const targetName = nodeName(target);
  if (!target || args.length !== 2 || !targetName || stringLiteralText(args[1]) === null) {
    return undefined;
  }
  const reason = duplicateAlias === undefined
    ? `compiler name helper \`${calleeName}\` is declared more than once`
    : `compiler name helper \`${calleeName}\` uses defineProperty alias \`${duplicateAlias}\` declared more than once`;
  return { target, targetName, reason };
}

function failOnAmbiguousCompilerNameHelperDuplicates(
  body: Node[],
  hookClosure: Set<string>,
  filePath: string | undefined,
  seemedUsed: Set<string>,
): void {
  const duplicates = duplicateCompilerNameHelperBindings(body);
  const duplicateAliases = compilerNameHelpersWithDuplicateDefinePropertyAliases(body);
  if (duplicates.size === 0 && duplicateAliases.size === 0) return;

  const candidates: CompilerNameAmbiguityCandidate[] = [];
  for (const statement of body) {
    const candidate = compilerNameAmbiguityCandidate(statement, duplicates, duplicateAliases);
    if (candidate) candidates.push(candidate);
  }
  if (candidates.length === 0) return;

  const excluded = new WeakSet<Node>();
  for (const registration of compilerNameRegistrations(body)) excluded.add(registration.target);
  for (const candidate of candidates) excluded.add(candidate.target);
  const { declarations, destructured } = analyzeModuleScopeDeclarations(body);
  for (const { bindingIds } of [...declarations, ...destructured]) {
    for (const id of bindingIds) excluded.add(id);
  }
  const used = new Set([...seemedUsed, ...referencedIdentifiers(body, excluded)]);
  for (const name of moduleBindingsRead(body, excluded)) used.add(name);

  for (const candidate of candidates) {
    if (hookClosure.has(candidate.targetName) && !used.has(candidate.targetName)) {
      throw new ServerExportStripError(
        filePath,
        candidate.reason,
      );
    }
  }
}

interface CompilerNameRegistration {
  statement: Node;
  target: Node;
  targetName: string;
}

function compilerNameRegistrations(body: Node[]): CompilerNameRegistration[] {
  const helpers = compilerNameHelperBindings(body);
  if (helpers.size === 0) return [];

  const registrations: CompilerNameRegistration[] = [];
  for (const statement of body) {
    if (statement.type !== "ExpressionStatement" || !isNode(statement.expression)) continue;
    const expression = statement.expression;
    if (expression.type !== "CallExpression" || !isNode(expression.callee)) continue;
    if (!helpers.has(nodeName(expression.callee) ?? "")) continue;

    const args = Array.isArray(expression.arguments) ? expression.arguments.filter(isNode) : [];
    const target = args[0];
    const targetName = nodeName(target);
    if (!target || args.length !== 2 || !targetName || stringLiteralText(args[1]) === null) {
      continue;
    }
    registrations.push({ statement, target, targetName });
  }

  return registrations;
}

const JSX_PRAGMA_RUNTIME = /@jsxRuntime\s+(\S+)/;
const JSX_PRAGMA_FACTORY = /@jsx\s+(\S+)/;
const JSX_PRAGMA_FRAGMENT = /@jsxFrag\s+(\S+)/;
const DEFAULT_CLASSIC_FACTORY_ROOT = "React";

function pragmaRootBinding(expression: string | undefined): string | null {
  const root = expression?.split(/[.([]/)[0]?.trim();
  return root && isEcmaScriptIdentifier(root) ? root : null;
}

function jsxPragmaBindings(ast: ASTNode): Set<string> {
  const pinned = new Set<string>();
  const comments = (ast as { comments?: unknown }).comments;
  if (!Array.isArray(comments)) return pinned;

  const texts: string[] = [];
  for (const comment of comments) {
    const text = isNode(comment) ? comment.value : undefined;
    if (typeof text === "string" && text.includes("@jsx")) texts.push(text);
  }
  if (!texts.some((text) => JSX_PRAGMA_RUNTIME.exec(text)?.[1] === "classic")) return pinned;

  for (const text of texts) {
    for (const pattern of [JSX_PRAGMA_FACTORY, JSX_PRAGMA_FRAGMENT]) {
      const root = pragmaRootBinding(pattern.exec(text)?.[1]);
      if (root) pinned.add(root);
    }
  }
  pinned.add(DEFAULT_CLASSIC_FACTORY_ROOT);
  return pinned;
}

function isBrowserDroppableImportSource(source: unknown): source is string {
  return typeof source === "string" &&
    (source.startsWith("node:") || source === "veryfront" || source.startsWith("veryfront/"));
}

function knownServerImportBindings(body: Node[]): Set<string> {
  const bindings = new Set<string>();
  for (const statement of body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const source = isNode(statement.source) ? statement.source.value : undefined;
    if (!isBrowserDroppableImportSource(source)) continue;
    for (const binding of importedBindings(statement)) bindings.add(binding);
  }
  return bindings;
}

function staticCalleeRoot(node: Node | undefined): string | null {
  if (!node) return null;
  if (node.type === "Identifier") return nodeName(node);
  if (
    (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
    node.computed !== true && isNode(node.object)
  ) {
    return staticCalleeRoot(node.object);
  }
  return null;
}

/** A deliberately small data-only subset, not a general purity analysis. */
function isStaticInitializerArgument(node: Node): boolean {
  if (node.type === "TemplateLiteral") {
    return !Array.isArray(node.expressions) || node.expressions.length === 0;
  }
  return node.type === "Literal" || node.type.endsWith("Literal");
}

function isKnownServerInitializer(node: Node | undefined, trustedBindings: Set<string>): boolean {
  if (!node) return false;
  if (node.type === "Identifier") return trustedBindings.has(nodeName(node) ?? "");
  if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
    const root = staticCalleeRoot(node);
    return root !== null && trustedBindings.has(root);
  }
  if (node.type !== "CallExpression") return false;
  const root = staticCalleeRoot(isNode(node.callee) ? node.callee : undefined);
  if (root === null || !trustedBindings.has(root)) return false;
  return (Array.isArray(node.arguments) ? node.arguments : []).every((argument) =>
    isNode(argument) && isStaticInitializerArgument(argument)
  );
}

type DestructuringDisposition =
  | "keep-client-live"
  | "not-hook-related"
  | "reject-initializer"
  | "reject-pattern"
  | "remove";

interface DestructuringDecisionInput {
  analysis: BindingPatternAnalysis;
  clientReferences: Set<string>;
  hookClosure: Set<string>;
  initializerIsKnownServer: boolean;
  pinned: Set<string>;
  dropUnread: boolean;
}

function decideDestructuringDisposition(
  input: DestructuringDecisionInput,
): DestructuringDisposition {
  const { analysis, clientReferences, hookClosure, initializerIsKnownServer, pinned } = input;
  if (!analysis.possibleNames.some((name) => hookClosure.has(name))) return "not-hook-related";
  if (analysis.hazards.has("unknown-syntax")) return "reject-pattern";

  const names = analysis.bindingIds.map(nodeName).filter((name): name is string => Boolean(name));
  if (names.some((name) => clientReferences.has(name) || pinned.has(name))) {
    return "keep-client-live";
  }
  if (input.dropUnread) return "remove";
  if (analysis.hazards.size > 0) return "reject-pattern";
  if (names.length > 0 && names.every((name) => hookClosure.has(name))) return "remove";
  return initializerIsKnownServer ? "remove" : "reject-initializer";
}

function throwUnsafeServerDestructuring(
  disposition: DestructuringDisposition,
  filePath: string | undefined,
  bindingNames: string[],
): never {
  const reason = disposition === "reject-pattern"
    ? "the binding pattern evaluates a default value, a computed key, or unsupported syntax"
    : "the initializer or one of its arguments may run unproven client side effects";
  throw SERVER_ONLY_IN_CLIENT.create({
    message:
      `Cannot safely remove module-scope destructuring used by a server-only hook because ${reason}. ` +
      `Module: ${filePath ?? "this module"}. ` +
      `Bindings: ${bindingNames.join(", ") || "unknown"}. ` +
      "Move the destructuring into getServerData or the server-only hook that uses it. " +
      "Declare client initialization separately.\n\n" +
      'import { getEnv } from "veryfront";\n\n' +
      "export async function getServerData() {\n" +
      '  const { serverValue } = getEnv("<KEY>");\n' +
      "  return { props: { serverValue } };\n" +
      "}\n\n" +
      'const clientValue = "<CLIENT_VALUE>";\n\n' +
      "export default function Page() {\n" +
      "  return clientValue;\n" +
      "}",
    detail: "Ambiguous module-scope destructuring crosses the server and browser boundary",
    context: { reason: disposition },
  });
}

/** @internal Stable test seams for the browser server-export safety policy. */
export const browserServerExportsStripInternals = Object.freeze({
  analyzeBindingPattern(value: unknown) {
    const analysis = analyzeBindingPattern(value);
    return {
      bindingNames: analysis.bindingIds.map(nodeName).filter(
        (name): name is string => Boolean(name),
      ),
      possibleNames: [...analysis.possibleNames],
      hazards: [...analysis.hazards].sort(compareStrings),
    };
  },
});

function moduleScopeDestructuringDecisions(
  destructured: DestructuredModuleScopeDecl[],
  referenced: Set<string>,
  hookClosure: Set<string>,
  trustedBindings: Set<string>,
  pinned: Set<string>,
  filePath: string | undefined,
  mayDrop: (names: string[]) => boolean,
): Map<Node, DestructuringDisposition> {
  const destructuringDecisions = new Map<Node, DestructuringDisposition>();
  for (const decl of destructured) {
    const disposition = decideDestructuringDisposition({
      analysis: decl.analysis,
      clientReferences: referenced,
      hookClosure,
      initializerIsKnownServer: isKnownServerInitializer(
        isNode(decl.declarator.init) ? decl.declarator.init : undefined,
        trustedBindings,
      ),
      pinned,
      dropUnread: mayDrop([...decl.analysis.possibleNames]),
    });
    if (disposition === "reject-initializer" || disposition === "reject-pattern") {
      throwUnsafeServerDestructuring(
        disposition,
        filePath,
        decl.analysis.bindingIds.map(nodeName).filter(
          (name): name is string => Boolean(name),
        ),
      );
    }
    destructuringDecisions.set(decl.declarator, disposition);
  }

  return destructuringDecisions;
}

interface ModuleScopeRemovalPlan {
  removableStatements: Set<Node>;
  removableDeclarators: Map<Node, Set<Node>>;
  removedDecls: ModuleScopeDecl[];
}

function markRemovableModuleScopeDeclaration(
  decl: ModuleScopeDecl,
  nameRegistrations: CompilerNameRegistration[],
  plan: ModuleScopeRemovalPlan,
): void {
  plan.removedDecls.push(decl);
  for (const registration of nameRegistrations) {
    if (decl.names.includes(registration.targetName)) {
      plan.removableStatements.add(registration.statement);
    }
  }
  if (!decl.declarator) {
    plan.removableStatements.add(decl.statement);
    return;
  }

  const statementDeclarators = Array.isArray(decl.statement.declarations)
    ? decl.statement.declarations.filter(isNode)
    : [];
  let statementRemoval = plan.removableDeclarators.get(decl.statement);
  if (!statementRemoval) {
    statementRemoval = new Set();
    plan.removableDeclarators.set(decl.statement, statementRemoval);
  }
  statementRemoval.add(decl.declarator);

  if (
    statementDeclarators.length > 0 &&
    statementDeclarators.every((declarator) => statementRemoval?.has(declarator))
  ) {
    plan.removableStatements.add(decl.statement);
    plan.removableDeclarators.delete(decl.statement);
  }
}

function planModuleScopeRemovals(
  decls: ModuleScopeDecl[],
  destructuringDecisions: Map<Node, DestructuringDisposition>,
  hookClosure: Set<string>,
  referenced: Set<string>,
  pinned: Set<string>,
  nameRegistrations: CompilerNameRegistration[],
): ModuleScopeRemovalPlan {
  const plan: ModuleScopeRemovalPlan = {
    removableStatements: new Set<Node>(),
    removableDeclarators: new Map<Node, Set<Node>>(),
    removedDecls: [],
  };
  for (const decl of decls) {
    const destructuringDecision = decl.declarator === undefined
      ? undefined
      : destructuringDecisions.get(decl.declarator);
    const inClosure = destructuringDecision === undefined
      ? decl.names.every((name) => hookClosure.has(name))
      : destructuringDecision === "remove";
    const unused = decl.names.every((name) => !referenced.has(name) && !pinned.has(name));
    if (!inClosure || !unused) continue;

    markRemovableModuleScopeDeclaration(decl, nameRegistrations, plan);
  }
  return plan;
}

function removeMarkedModuleDeclarators(removableDeclarators: Map<Node, Set<Node>>): void {
  for (const [statement, declarators] of removableDeclarators) {
    const declarations = statement.declarations;
    if (!Array.isArray(declarations)) continue;
    statement.declarations = declarations.filter((declarator) => {
      return !isNode(declarator) || !declarators.has(declarator);
    });
  }
}

/**
 * The names a statement declares that exist when the module runs. Reading an
 * imported name can run a getter of a CommonJS module, so those are left out.
 */
function runtimeNames(statement: Node): string[] {
  const declaration = isNode(statement.declaration) ? statement.declaration : statement;
  return isErasedTypeNode(declaration) ? [] : declaredNames([declaration]);
}

/** What is known about the values that server-only hooks use. */
interface HookValues {
  /** Names that can look used although only a hook uses them. */
  seemUsed: string[];
  /** Whether everything that runs code stays. */
  keepSetup: boolean;
  /** Takes the names that only hooks use and that stay because they run code. */
  onKeptSetup: (names: string[]) => void;
}

/**
 * Drop the top-level declarations the emptied server-only hooks closed over.
 *
 * Scope is the *dependency closure of the stripped hooks*, not "everything
 * unreferenced". A declaration is removed only when (a) it is reached from the
 * hook's own reference graph, seeded from `hookClosure` and grown through the
 * initialisers of declarations already removed, and (b) nothing surviving in
 * the module still references it. So `const API_KEY = getEnv(...)` read only by
 * `getServerData` goes (letting `dropUnusedImportBindings` drop the import
 * next), while an unrelated `const _ = bootClientAnalytics()`, never part of
 * the hook graph, is left intact along with its side effect. Iterates to a
 * fixpoint: removing one binding can leave a helper it was the last user of
 * newly dead *within the closure*.
 */
function dropUnusedModuleScopeBindings(
  body: Node[],
  hookClosure: Set<string>,
  filePath: string | undefined,
  pinned: Set<string>,
  mayDrop: (names: string[]) => boolean,
  hooks: HookValues,
): Node[] {
  let current = body;
  const trustedBindings = knownServerImportBindings(body);
  // What a hook that is assigned later or taken out of a value uses, and what
  // only code under a name that is written elsewhere uses. Such a value can look
  // used, so it is dropped once it proves unused and never fails the build.
  const seemedUsed = new Set(hooks.seemUsed);

  for (;;) {
    const { declarations: decls, destructured } = analyzeModuleScopeDeclarations(current);
    if (decls.length === 0 && destructured.length === 0) return current;
    failOnAmbiguousCompilerNameHelperDuplicates(current, hookClosure, filePath, seemedUsed);

    const excluded = new WeakSet<Node>();

    // Esbuild's generated name-registration call is metadata for a declaration,
    // not an independent browser consumer of it. Ignore that target reference
    // when deciding liveness, and remove the call together with a declaration
    // that proves hook-only.
    const nameRegistrations = compilerNameRegistrations(current);
    for (const registration of nameRegistrations) excluded.add(registration.target);

    const referenced = moduleBindingsRead(current, excluded);
    for (const { bindingIds } of [...decls, ...destructured]) {
      for (const id of bindingIds) excluded.add(id);
    }
    const written = referencedIdentifiers(current, excluded);
    const seemsUsed = (name: string): boolean => written.has(name) || seemedUsed.has(name);
    const bindings = new Set(current.flatMap(runtimeNames));
    const isBinding = (name: string): boolean => name === "undefined" || bindings.has(name);
    const mayMatter = ({ statement, names }: ModuleScopeDecl): boolean =>
      hooks.keepSetup || statement.type === "TSEnumDeclaration" || names.some(seemsUsed);
    // Running code can change what another module or a layout shows, which this
    // file cannot tell. A declaration that looks used therefore goes only if
    // evaluating it just makes a value.
    const kept: string[] = [];
    for (const decl of decls) {
      const { statement, declarator, names } = decl;
      const runsCode = !isInert(declarator ?? statement, isBinding) ||
        String(statement.kind).endsWith("using");
      if (!mayMatter(decl) || !runsCode) continue;
      const isUsed = (name: string): boolean => referenced.has(name) || pinned.has(name);
      if (names.some((name) => hookClosure.has(name)) && !names.some(isUsed)) {
        kept.push(...names);
      }
      for (const name of names) referenced.add(name);
    }
    const destructuringDecisions = moduleScopeDestructuringDecisions(
      destructured,
      referenced,
      hookClosure,
      trustedBindings,
      pinned,
      filePath,
      (names) => mayDrop(names) || names.some(seemsUsed),
    );

    const { removableStatements, removableDeclarators, removedDecls } = planModuleScopeRemovals(
      decls,
      destructuringDecisions,
      hookClosure,
      referenced,
      pinned,
      nameRegistrations,
    );
    if (removedDecls.length === 0) {
      // Code that is built from text can read any of them.
      if (!referenced.has("eval")) hooks.onKeptSetup(kept);
      return current;
    }

    // Grow the closure through the removed declarations' initialisers, so a
    // chain that only fed the hook (`const RAW = getEnv(); const TOKEN = RAW…`)
    // is pruned end to end while unrelated declarations stay outside it.
    for (const decl of removedDecls) {
      const looksUsed = decl.names.some(seemsUsed);
      for (const name of freeReferencedIdentifiers(decl.declarator ?? decl.statement)) {
        hookClosure.add(name);
        if (looksUsed) seemedUsed.add(name);
      }
    }

    removeMarkedModuleDeclarators(removableDeclarators);

    current = current.filter((statement) => !removableStatements.has(statement));
  }
}

/** Local binding names an import statement introduces. */
function importedBindings(statement: Node): string[] {
  const bindings: string[] = [];

  for (const specifier of Array.isArray(statement.specifiers) ? statement.specifiers : []) {
    if (!isNode(specifier)) continue;
    // `import { hashOf, type Cfg }`: `Cfg` is erased before the module runs, so
    // it is not a binding that has to be kept alive. Counting it would stop
    // `hashOf` alone from proving the import hook-only, and the statement would
    // be reduced to a side-effect import instead of deleted.
    if (specifier.importKind === "type") continue;
    const name = nodeName(specifier.local);
    if (name) bindings.push(name);
  }

  return bindings;
}

/**
 * Drop imports nothing references any more when their bindings are in the
 * stripped hook's dependency closure, or when their source is known unsafe or
 * unnecessary as a browser side-effect import. Keeping a hook-only import as a
 * bare side-effect import would keep its transitive graph in the browser
 * artifact, which is exactly what this stage strips. Other unused imports keep
 * the legacy conservative side-effect rewrite.
 */
function dropUnusedImportBindings(
  body: Node[],
  hookClosure: Set<string>,
  pinned: Set<string>,
  options: StripServerOnlyExportsOptions,
): Node[] {
  // Import liveness must be scope-aware. A local enum member, namespace,
  // parameter property, or ordinary nested binding can share a spelling with
  // an import without reading that imported binding.
  const referenced = freeReferencedIdentifiers({ type: "Program", body });

  return body.filter((statement) => {
    if (statement.type !== "ImportDeclaration") return true;
    if (statement.importKind === "type") return true;

    const bindings = importedBindings(statement);
    // Already a side-effect import: nothing to drop.
    if (bindings.length === 0) return true;
    if (bindings.some((binding) => referenced.has(binding) || pinned.has(binding))) return true;

    const source = isNode(statement.source) ? statement.source.value : undefined;
    const isKnownDroppableSource = isBrowserDroppableImportSource(source);
    // A node: or veryfront source is unsafe or pointless as a browser
    // side-effect import whatever used it. Any other source is deleted when the
    // stripped hook owned at least one binding and no surviving code reads any
    // binding it declares. Keeping the rest of that statement would keep the
    // imported module's transitive graph in the browser artifact, especially
    // under JS/JSX loaders where compile cannot erase unused named imports.
    if (isKnownDroppableSource || bindings.some((binding) => hookClosure.has(binding))) {
      return false;
    }

    if (options.preserveUnownedUnusedImports === true) {
      // The browser strip runs before compile. For TS and TSX, esbuild can
      // erase genuinely unused named imports after this stage. Rewriting them
      // to bare side-effect imports here would make erasable imports
      // non-erasable.
      return true;
    }

    // Direct helper callers and non-TypeScript browser inputs keep the legacy
    // conservative behavior: leave the module evaluation but remove the
    // binding. JS, JSX, and generated MDX compile output do not get unused
    // import erasure from esbuild transform mode.
    statement.specifiers = [];
    return true;
  });
}

function retainLeadingComments(before: Node[], after: Node[]): Node[] {
  const kept = new Set<Node>(after);
  let orphaned: unknown[] = [];
  let lastKept: Node | undefined;

  for (const statement of before) {
    if (!kept.has(statement)) {
      // Other comments of a removed statement describe removed code.
      const comments = statement.leadingComments;
      if (Array.isArray(comments)) orphaned = [...orphaned, ...comments.filter(isJsxPragmaComment)];
      continue;
    }

    lastKept = statement;
    if (orphaned.length === 0) continue;
    const existing = Array.isArray(statement.leadingComments) ? statement.leadingComments : [];
    statement.leadingComments = [
      ...orphaned,
      ...existing.filter((comment) => !orphaned.includes(comment)),
    ];
    orphaned = [];
  }

  if (orphaned.length > 0 && lastKept !== undefined) {
    const existing = Array.isArray(lastKept.trailingComments) ? lastKept.trailingComments : [];
    lastKept.trailingComments = [
      ...existing.filter((comment) => !orphaned.includes(comment)),
      ...orphaned,
    ];
  }

  return after;
}

function setBody(ast: ASTNode, body: Node[]): void {
  const program = (ast as { program?: unknown }).program;
  const target: Node = isNode(program) ? program : ast;
  target.body = body;
}

/**
 * Raised when a module names a server-only export that this pass cannot remove.
 * Emitting the module anyway would put the loader, its imports and anything it
 * closes over into the browser bundle, so the build stops instead.
 */
class ServerExportStripError extends Error {
  /** `logReason` replaces a reason that can quote the source of the module. */
  constructor(
    filePath: string | undefined,
    reason: string,
    readonly logReason: string = reason,
  ) {
    super(
      `Cannot remove the server-only export from ${filePath ?? "this module"} ` +
        `before it is sent to the browser: ${reason}. ` +
        `Declare the hook directly (\`export async function getServerData() {…}\`) ` +
        `so the framework can strip it from the client build.`,
    );
    this.name = "ServerExportStripError";
  }
}

/**
 * The end of a path, which names the file without the folders of the server.
 * An absolute path loses its drive or host, and its first folder, also when it is short.
 */
function logName(filePath: string | undefined): string | undefined {
  if (filePath === undefined) return undefined;
  const parts = filePath.split(/[\\/]+/).filter(Boolean);
  let root = /^[\\/]/.test(filePath) ? 1 : 0;
  if (/^(?:[a-z]:|[\\/]{2})/i.test(filePath)) root = 2;
  return parts.slice(Math.min(root, parts.length - 1)).slice(-3).join("/");
}

/** The log has names from the source, never what they hold. */
function logKeptSetup(names: string[], filePath: string | undefined): void {
  if (names.length === 0) return;
  logger.info(
    "Setup that only a server data function uses is sent to the browser, because it runs when " +
      "the module loads. Call it inside the data function to keep it on the server.",
    { file: logName(filePath), names: names.slice(0, 20) },
  );
}

/** Whether printing a node leaves out a decorator: that of a parameter with a type and a default value. */
function losesDecorators(root: Node): boolean {
  let found = false;
  walk(root, (node) => {
    found ||= node.type === "AssignmentPattern" && nodesOf([node.left]).some(nodeHasDecorators);
  });
  return found;
}

/** Exports of a content page that the framework reads. */
const CONTENT_PAGE_EXPORTS = new Set(["frontmatter", "headings", "layout", "metadata"]);

/** `export const a = 1, b = 2` as one statement for each declaration. */
function splitExportedDeclarations(body: Node[]): Node[] {
  return body.flatMap((statement) => {
    const declaration = statement.declaration;
    if (statement.type !== "ExportNamedDeclaration" || !isNode(declaration)) return [statement];
    if (!Array.isArray(declaration.declarations)) return [statement];
    return declaration.declarations.map((declarator) => ({
      ...statement,
      declaration: { ...declaration, declarations: [declarator] },
    }));
  });
}

/**
 * The declarations an MDX page exports, by their export statement. MDX has no
 * private declarations, so its exports that only a hook uses are dropped as the
 * private ones of other modules are.
 */
function contentExportsOf(body: Node[], hooks: Set<string>): Map<Node, Node> {
  const found = new Map<Node, Node>();
  for (const statement of body) {
    const declaration = statement.declaration;
    if (statement.type !== "ExportNamedDeclaration" || !isNode(declaration)) continue;
    const declared = Array.isArray(declaration.declarations)
      ? declaration.declarations[0]
      : declaration;
    const names = isNode(declared) && isNode(declared.id) ? patternBoundNames(declared.id) : [];
    if (names.length === 0) continue;
    if (names.some((name) => hooks.has(name) || CONTENT_PAGE_EXPORTS.has(name))) continue;
    found.set(statement, declaration);
  }
  return found;
}

/**
 * The clauses of an MDX page such as `export { load as query }`, each with a
 * copy that leaves out the names that can go when only a hook uses them.
 */
function contentClausesOf(body: Node[], hooks: Set<string>): Map<Node, Node> {
  const found = new Map<Node, Node>();
  for (const statement of body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    if (isNode(statement.source) || isNode(statement.declaration)) continue;
    const specifiers = nodesOf(statement.specifiers).filter((specifier) => {
      const exported = exportName(specifier.exported) ?? "default";
      return exported === "default" || CONTENT_PAGE_EXPORTS.has(exported) ||
        hooks.has(nodeName(specifier.local) ?? "");
    });
    found.set(statement, { ...statement, specifiers });
  }
  return found;
}

/** Drop the names of MDX clauses that only a removed hook used. */
function dropHookOnlyClauseNames(
  body: Node[],
  clauses: Map<Node, Node>,
  hookClosure: Set<string>,
): Node[] {
  const referenced = moduleBindingsRead(
    body.map((statement) => clauses.get(statement) ?? statement),
    new WeakSet(),
  );
  return body.filter((statement) => {
    const fixed = clauses.get(statement);
    if (!fixed) return true;
    const kept = nodesOf(fixed.specifiers);
    const before = nodesOf(statement.specifiers);
    const after = before.filter((specifier) => {
      const local = nodeName(specifier.local) ?? "";
      return kept.includes(specifier) || referenced.has(local) || !hookClosure.has(local);
    });
    statement.specifiers = after;
    return after.length > 0 || before.length === 0;
  });
}

/** Remove the comments of a module: they can describe the code that was removed. */
function dropComments(node: Node): void {
  delete node.leadingComments;
  delete node.trailingComments;
  delete node.innerComments;
  for (const child of children(node)) dropComments(child);
}

/** Where a syntax error is, without the parser's message, which can quote the source. */
function syntaxErrorReason(error: unknown): string {
  const loc = isNodeLike(error) ? error.loc : undefined;
  const line = isNodeLike(loc) ? loc.line : undefined;
  return typeof line === "number"
    ? `the file has a syntax error on line ${line}`
    : "the file could not be parsed";
}

async function parseModule(
  parser: CodeParser,
  code: string,
  filePath: string | undefined,
  options: StripServerOnlyExportsOptions,
): Promise<{ ast: ASTNode; stubs: { body: Node; init: Node } }> {
  let stubs: { body: Node; init: Node } | null;
  try {
    stubs = await parseStubs(parser);
    if (!stubs) throw new Error("the stub source did not parse");
  } catch (error) {
    throw new ServerExportStripError(filePath, errorMessage(error));
  }

  try {
    return { ast: await parser.parse({ code, filePath: filePath ?? "module.tsx" }), stubs };
  } catch (error) {
    if (options.classifySourceParseErrors === true && isParserSourceDiagnostic(error)) {
      getErrorCollector().addCompileError(errorMessage(error), filePath);
      throw recordProjectSourceDiagnostic(
        createSourceParseCompilationError(filePath, error),
        error,
        filePath,
        options.projectDir,
      );
    }
    throw new ServerExportStripError(filePath, errorMessage(error), syntaxErrorReason(error));
  }
}

/**
 * Empty the server-only hooks in `code` and drop the import bindings they were
 * the last user of. Returns `code` unchanged when there is nothing to strip.
 *
 * Throws when the module names a server-only export and this pass cannot act on
 * it: no parser registered, the module does not parse, or the hook is exported
 * in a form with no local declaration to empty. Failing the build is the only
 * safe outcome. The alternative is shipping the loader to the browser.
 */
export async function stripServerOnlyExports(
  code: string,
  filePath?: string,
  options: StripServerOnlyExportsOptions = {},
): Promise<string> {
  // Cheap pre-check: no plausible exported hook shape means no parse. Escaped
  // export names require parsing because the runtime sees the normalized name.
  if (!mayNameServerOnlyExport(code)) return code;

  const parser = tryResolve<CodeParser>("CodeParser");
  if (!parser) {
    throw new ServerExportStripError(filePath, "no CodeParser extension is registered");
  }

  const { ast, stubs } = await parseModule(parser, code, filePath, options);
  let body = bodyOf(ast);
  if (options.dropServerDestructuring === true && body.some(losesDecorators)) {
    throw new ServerExportStripError(
      filePath,
      "a parameter with a type and a default value has a decorator",
    );
  }

  const isContent = /\.mdx?$/i.test(filePath ?? "");
  if (isContent) body = splitExportedDeclarations(body);
  assignTrailingComments(body);
  const inline = new Set(
    body.map(({ declaration }) => declaration).filter(isNode).flatMap(destructuredNames),
  );
  const forwarded = new Set<string>();
  const stubbed = stubForwardedHooks(body, stubs.init, forwarded, code);
  body = stubbed.body;

  const { locals, unhandled } = exportedHookBindings(body);
  if (unhandled.length > 0) {
    throw new ServerExportStripError(filePath, `it is exported as \`${unhandled[0]}\``);
  }

  // Capture what the hooks reference *before* emptying them, so pruning is
  // scoped to the hooks' dependency closure and never touches unrelated
  // top-level declarations (which may run browser side effects).
  const hookClosure = hookReferencedIdentifiers(body, locals);
  const assigned = hookAssignments(body, locals)
    .flatMap(({ node }) => [...freeReferencedIdentifiers(node)]);

  const emptied = emptyServerOnlyHooks(body, locals, stubs);
  if (emptied.size === 0) return code;

  const shared = takeSharedHooks(body, forwarded);
  if (
    options.dropServerDestructuring !== true &&
    SERVER_ONLY_EXPORTS.some((name) => inline.has(name))
  ) {
    throw new ServerExportStripError(filePath, "it is exported as `export const { … } = …`");
  }
  if (shared.length > 0) {
    logger.warn(
      "A server data function shares a value with browser code, so that value is sent to the browser. " +
        "Declare the function on its own to keep it on the server.",
      { file: logName(filePath) },
    );
  }

  for (const name of forwarded) hookClosure.add(name);

  // Drop the module-scope state the emptied hooks were the last user of, then
  // the imports that leaves unused. Order matters: pruning `const API_KEY =
  // getEnv(...)` is what makes the `veryfront` import droppable.
  //
  // Ordering dependency: this pass runs before compile. Browser TS and TSX
  // inputs can leave unowned unused named imports authored so compile can erase
  // them. Moving this pass back after compile must restore a later
  // unused-import erasure step or revisit that policy.
  const pinned = jsxPragmaBindings(ast);
  const dropsExports = isContent && options.dropContentExports === true;
  const clauses = dropsExports ? contentClausesOf(body, locals) : new Map<Node, Node>();
  const contentExports = dropsExports
    ? new Map([...contentExportsOf(body, locals), ...clauses])
    : clauses;
  const declared = body.map((statement) => contentExports.get(statement) ?? statement);
  const exports = new Map([...contentExports].map(([statement, inner]) => [inner, statement]));
  const pruned = retainLeadingComments(
    body,
    dropHookOnlyClauseNames(
      dropUnusedModuleScopeBindings(
        declared,
        hookClosure,
        filePath,
        pinned,
        (names) =>
          options.dropServerDestructuring === true || names.some((name) => forwarded.has(name)),
        {
          seemUsed: [...assigned, ...forwarded, ...declaredNames(contentExports.values())],
          keepSetup: options.dropServerDestructuring === true,
          onKeptSetup: (names) => logKeptSetup(names, filePath),
        },
      )
        .map((statement) => exports.get(statement) ?? statement),
      clauses,
      hookClosure,
    ),
  );
  setBody(
    ast,
    retainLeadingComments(pruned, dropUnusedImportBindings(pruned, hookClosure, pinned, options)),
  );

  if (isContent) bodyOf(ast).forEach(dropComments);
  const generated = await parser.generate(ast);
  for (const name of new Set(bodyOf(ast).flatMap(browserExportBindings))) {
    if (!emptied.has(name)) continue;
    logger.warn(
      "This function is empty in the browser because you also export it as a server data function. " +
        "Write the data function separately from the function you use in the browser.",
      { file: logName(filePath), name: stubbed.originalNames.get(name) ?? name },
    );
  }
  return dropSourceMapSuffix(generated.code);
}

/** The source range of a node, when the parser reports one. */
function rangeOf(node: Node): { start: number; end: number } | null {
  const { start, end } = node;
  return typeof start === "number" && typeof end === "number" ? { start, end } : null;
}

/** The function that a declarator holds, without the types around it. */
function functionInitializer(declarator: Node): Node | null {
  let init = declarator.init;
  while (isNode(init) && (init.type.startsWith("TS") || init.type === "ParenthesizedExpression")) {
    init = init.expression;
  }
  return isNode(init) && /^(?:ArrowFunction|Function)Expression$/.test(init.type) ? init : null;
}

/** A part of the source and the text that takes its place. */
interface HookText {
  name: string;
  start: number;
  end: number;
  text: string;
  /** The names that the hook reads. */
  reads: Set<string>;
}

/** Reads no name, because a module can have its own `Error`, even as a type. */
const EMPTIED_HOOK = `{ throw "server-only"; }`;

/** The functions that a declaration gives a name, with the start of an empty one. */
function namedFunctionsOf(declaration: Node): Array<{ id: unknown; fn: unknown; head: string }> {
  if (declaration.type === "FunctionDeclaration") {
    const head = `function ${nodeName(declaration.id)}()`;
    return [{ id: declaration.id, fn: declaration, head }];
  }
  return declaratorsOf(declaration).map((declarator) => {
    const fn = functionInitializer(declarator);
    // A type can follow a function expression, but not an arrow function.
    const head = fn?.type === "FunctionExpression" ? "function ()" : "() =>";
    return { id: declarator.id, fn, head };
  });
}

/** The hooks of a module that are plain functions, which are emptied in the tree. */
function takePlainHooks(body: Node[], locals: Set<string>, source: string): HookText[] {
  const taken: HookText[] = [];
  for (const { id, fn, head } of body.flatMap(declarationsIn).flatMap(namedFunctionsOf)) {
    const name = nodeName(id);
    const range = isNode(fn) ? rangeOf(fn) : null;
    if (!name || !locals.has(name) || !isNode(fn) || !range) continue;
    if (source.slice(range.start, range.end).includes("@jsx")) continue;
    const text = `${head} ${EMPTIED_HOOK}`;
    taken.push({ name, ...range, text, reads: referencedIdentifiers([fn]) });
    fn.params = [];
    fn.body = { type: "BlockStatement", body: [], directives: [] };
  }
  return taken;
}

/** The identifiers that declare a name or export it as a hook, which is no use of it. */
function hookNamePlaces(body: Node[]): WeakSet<Node> {
  const isHook = (name: string | null) => SERVER_ONLY_EXPORTS.includes(name ?? "");
  const exported = body.filter(({ source }) => !isNode(source))
    .flatMap(({ specifiers }) => nodesOf(specifiers))
    .filter((specifier) => isHook(exportName(specifier.exported)))
    .map(({ local }) => local);
  const declared = body.flatMap((statement) =>
    declarationsIn(statement)
      .flatMap((declaration) => [declaration, ...declaratorsOf(declaration)])
      .map(({ id }) => id)
      // Other modules can use what is exported under a name of its own.
      .filter((id) => statement.type !== "ExportNamedDeclaration" || isHook(nodeName(id)))
  );
  return new WeakSet([...exported, ...declared].filter(isNode));
}

/** The hooks that nothing in `read` reaches. A hook that stays keeps the hooks it calls. */
function unreadHooks(hooks: HookText[], read: Set<string>): HookText[] {
  // Code that is built from text can read any hook.
  if (read.has("eval")) return [];
  const stays = hooks.filter(({ name }) => read.has(name));
  if (stays.length === 0) return hooks;
  return unreadHooks(
    hooks.filter(({ name }) => !read.has(name)),
    new Set([...read, ...stays.flatMap(({ reads }) => [...reads])]),
  );
}

/** The comments that point to a source map, which can hold code that is left out. */
function sourceMapComments(ast: ASTNode): Array<{ start: number; end: number; text: string }> {
  return nodesOf((ast as { comments?: unknown }).comments).flatMap((comment) => {
    const range = rangeOf(comment);
    const value = typeof comment.value === "string" ? comment.value : "";
    if (!range || !/^[#@][\t ]*sourceMappingURL=/.test(value)) return [];
    // A line break in a comment can end a statement.
    return [{ ...range, text: /[\n\r\u2028\u2029]/.test(value) ? "\n" : " " }];
  });
}

/**
 * Empty the hooks of a module in its text and leave everything else as it is
 * written. A hook that other code of the module or its JSX reads stays, and
 * `kept` names it.
 */
async function emptyHooksInText(
  code: string,
  filePath: string,
): Promise<{ code: string; kept: string[] }> {
  const parser = tryResolve<CodeParser>("CodeParser");
  let ast: ASTNode;
  try {
    if (!parser) return { code, kept: [] };
    ast = await parser.parse({ code, filePath });
  } catch {
    /* expected: a file with a syntax error stays as it is, and the caller logs it */
    return { code, kept: [] };
  }

  const body = bodyOf(ast);
  const { locals, unhandled } = exportedHookBindings(body);
  const hooks = takePlainHooks(body, locals, code);
  const read = new Set([
    ...referencedIdentifiers(body, hookNamePlaces(body)),
    ...jsxPragmaBindings(ast),
  ]);
  // Compilers differ in which of several JSX comments counts, so each one does here.
  for (const [, name] of code.matchAll(/@jsx(?:Frag)?(?=\s+([^\s*]+))/g)) {
    const root = pragmaRootBinding(name);
    if (root) read.add(root);
  }

  const unread = unreadHooks(hooks, read);
  const emptied = new Set(unread.map(({ name }) => name));
  const kept = [...[...locals].filter((name) => !emptied.has(name)), ...unhandled];
  if (unread.length === 0) return { code, kept };
  const maps = sourceMapComments(ast)
    .filter((map) => !unread.some((hook) => hook.start <= map.start && map.end <= hook.end));
  const text = [...unread, ...maps]
    .toSorted((a, b) => b.start - a.start)
    .reduce((text, part) => text.slice(0, part.start) + part.text + text.slice(part.end), code);
  return { code: text, kept };
}

/**
 * Like {@link stripServerOnlyExports}, for code that the browser also gets when
 * it cannot be taken apart. Then only the code of plain data functions is left
 * out, and the log names the file and the reason.
 */
export async function stripServerOnlyExportsWhereSupported(
  code: string,
  filePath: string,
  options: StripServerOnlyExportsOptions,
): Promise<string> {
  try {
    return await stripServerOnlyExports(code, filePath, options);
  } catch (error) {
    const isUnsupported = error instanceof ServerExportStripError ||
      isVeryfrontError(error) && error.slug === SERVER_ONLY_IN_CLIENT.slug;
    if (!isUnsupported || !tryResolve<CodeParser>("CodeParser")) throw error;
    const reason = error instanceof ServerExportStripError
      ? error.logReason
      : "it takes a value apart in a way that runs code";
    const emptied = await emptyHooksInText(code, filePath);
    const context = { file: logName(filePath), reason };
    if (emptied.kept.length > 0) {
      logger.warn(
        "Server data functions of a module could not be left out of its browser code. Write each " +
          "one as `export async function` and use it nowhere else in the file.",
        { ...context, functions: emptied.kept },
      );
    } else {
      logger.warn(
        emptied.code === code
          ? "The server data functions of a module could not be left out of its browser code."
          : "The code of a module's server data functions stays on the server, but imports and " +
            "setup that only they use could not be left out of its browser code.",
        context,
      );
    }
    return emptied.code;
  }
}

export const browserServerExportsStripPlugin: TransformPlugin = {
  name: "browser-server-exports-strip",
  // After parse and before compile, so stripped hook bodies never reach
  // esbuild keepNames or the compile sourcemap. The array order in
  // BROWSER_PIPELINE must agree with this stage number because custom plugins
  // cause the pipeline to be sorted by stage.
  stage: TransformStage.PARSE + 0.5,
  condition: (ctx: TransformContext) => ctx.target === "browser",
  transform: (ctx: TransformContext) =>
    stripServerOnlyExports(ctx.code, ctx.filePath, {
      classifySourceParseErrors: true,
      projectDir: ctx.projectDir,
      preserveUnownedUnusedImports: isTypeScript(ctx),
    }),
};
