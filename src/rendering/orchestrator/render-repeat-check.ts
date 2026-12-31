/**
 * Whether rendering a page twice could change something outside the page.
 *
 * Reads the project's own files and never runs them. Functions are matched by
 * name across files, so the answer errs towards "yes": a page it accepts only
 * reads, as far as its source shows.
 *
 * @module rendering/orchestrator/render-repeat-check
 */

import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import { resolve } from "#veryfront/extensions/contracts.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";

/** Imports whose calls belong to rendering itself. */
const RENDER_IMPORT = /^(?:react|react-dom|veryfront)(?:\/|$)|^(?:\.{0,2}\/|@\/)/;
/** Their functions run in the browser, never while the server renders. */
const BROWSER_HOOKS = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect"]);
const BROWSER_ATTRIBUTE = /^(?:on[A-Z]|action$|formAction$)/;
const DEFAULT_EXPORT = "default";
const MODULE_BODY = "";

/** What one function does itself, together with the unnamed functions in it. */
interface FunctionFacts {
  async: boolean;
  component: boolean;
  /** Sends a request that may change something. */
  writes: boolean;
  /** Names it calls, or takes a value from. */
  uses: Set<string>;
}

interface ProjectFacts {
  functions: Map<string, FunctionFacts>;
  /** Local names of what packages export. */
  packageNames: Set<string>;
}

function isNode(value: unknown): value is ASTNode {
  return typeof value === "object" && value !== null &&
    typeof (value as Partial<ASTNode>).type === "string";
}

function nameOf(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (typeof node.name === "string") return node.name;
  return node.type === "StringLiteral" ? String(node.value) : undefined;
}

function factsOf(project: ProjectFacts, name: string): FunctionFacts {
  let facts = project.functions.get(name);
  if (!facts) {
    facts = {
      async: false,
      component: name === MODULE_BODY || name === DEFAULT_EXPORT || /^[A-Z]/.test(name),
      writes: false,
      uses: new Set(),
    };
    project.functions.set(name, facts);
  }
  return facts;
}

/** `api.items.list` gives `api` and `list`. */
function calleeNames(callee: unknown): string[] {
  if (!isNode(callee)) return [];
  const name = nameOf(callee);
  if (name !== undefined) return [name];
  if (!callee.type.endsWith("MemberExpression")) return [];
  const property = nameOf(callee.property);
  return [...calleeNames(callee.object).slice(0, 1), ...(property ? [property] : [])];
}

/** Whether a call to `fetch` is certain to only read. */
function onlyReads(options: unknown): boolean {
  if (options === undefined) return true;
  if (!isNode(options) || options.type !== "ObjectExpression") return false;
  for (const property of options.properties as ASTNode[]) {
    if (property.type !== "ObjectProperty" || property.computed === true) return false;
    if (nameOf(property.key) !== "method") continue;
    const method = property.value as ASTNode;
    if (method.type !== "StringLiteral" || !/^(?:get|head)$/i.test(String(method.value))) {
      return false;
    }
  }
  return true;
}

const isFunction = (node: ASTNode) =>
  /^(?:Arrow)?Function(?:Expression|Declaration)$|^(?:Object|Class)Method$/.test(node.type);

function visitChildren(node: ASTNode, owner: string, project: ProjectFacts): void {
  for (const [key, child] of Object.entries(node)) {
    if (key !== "loc" && !key.endsWith("Comments")) visit(child, owner, project);
  }
}

function visitImport(node: ASTNode, _owner: string, project: ProjectFacts): void {
  if (node.importKind === "type" || RENDER_IMPORT.test(nameOf(node.source) ?? "")) return;
  for (const specifier of node.specifiers as ASTNode[]) {
    project.packageNames.add(nameOf(specifier.local) ?? "");
  }
}

function visitDefaultExport(node: ASTNode, _owner: string, project: ProjectFacts): void {
  const exported = node.declaration as ASTNode;
  const name = nameOf(exported) ?? nameOf(exported.id) ?? DEFAULT_EXPORT;
  factsOf(project, name).component = true;
  visitChildren(node, name, project);
}

function visitAttribute(node: ASTNode, owner: string, project: ProjectFacts): void {
  const expression = (node.value as ASTNode | undefined)?.expression;
  const handles = isNode(expression) && isFunction(expression);
  if (handles && BROWSER_ATTRIBUTE.test(nameOf(node.name) ?? "")) return;
  visitChildren(node, owner, project);
}

function visitNamedValue(node: ASTNode, owner: string, project: ProjectFacts): void {
  const name = nameOf(node.id ?? node.key);
  const value = node.init ?? node.value;
  if (name === undefined || !isNode(value)) return visitChildren(node, owner, project);
  // The name stands for the function, or for a value made with these calls.
  visit(value, name, project);
  if (!isFunction(value)) visit(value, owner, project);
}

function visitCall(node: ASTNode, owner: string, project: ProjectFacts): void {
  const names = calleeNames(node.callee);
  if (names.length === 1 && BROWSER_HOOKS.has(names[0]!)) return;
  const facts = factsOf(project, owner);
  for (const name of names) facts.uses.add(name);
  const called = names.at(-1);
  if (called !== "fetch" && called !== "Request") return visitChildren(node, owner, project);
  const [, options] = node.arguments as unknown[];
  if (!onlyReads(options)) facts.writes = true;
  visit(node.arguments, owner, project);
}

function visitTemplateCall(node: ASTNode, owner: string, project: ProjectFacts): void {
  for (const name of calleeNames(node.tag)) factsOf(project, owner).uses.add(name);
  visitChildren(node, owner, project);
}

function visitIdentifier(node: ASTNode, owner: string, project: ProjectFacts): void {
  // Under another name, its calls can no longer be told apart.
  if (node.name === "fetch") factsOf(project, owner).writes = true;
}

const VISITORS = new Map<string, (node: ASTNode, owner: string, project: ProjectFacts) => void>([
  ["ImportDeclaration", visitImport],
  ["ExportDefaultDeclaration", visitDefaultExport],
  ["JSXAttribute", visitAttribute],
  ["VariableDeclarator", visitNamedValue],
  ["ObjectProperty", visitNamedValue],
  ["ClassProperty", visitNamedValue],
  ["CallExpression", visitCall],
  ["OptionalCallExpression", visitCall],
  ["NewExpression", visitCall],
  ["TaggedTemplateExpression", visitTemplateCall],
  ["Identifier", visitIdentifier],
]);

/** Note what `value` does under `owner`, the nearest function with a name. */
function visit(value: unknown, owner: string, project: ProjectFacts): void {
  if (Array.isArray(value)) {
    for (const item of value) visit(item, owner, project);
    return;
  }
  if (!isNode(value)) return;
  const visitor = VISITORS.get(value.type);
  if (visitor) return visitor(value, owner, project);
  if (!isFunction(value)) return visitChildren(value, owner, project);
  const name = nameOf(value.id ?? value.key) ?? owner;
  if (value.async === true) factsOf(project, name).async = true;
  visitChildren(value, name, project);
}

/** The names that reach one of `found` through the functions they use. */
function reaching(project: ProjectFacts, found: Set<string>): Set<string> {
  for (let before = -1; before !== found.size;) {
    before = found.size;
    for (const [name, { uses }] of project.functions) {
      if (name !== MODULE_BODY && [...uses].some((used) => found.has(used))) found.add(name);
    }
  }
  return found;
}

/**
 * Whether these files may change something outside when the page they belong
 * to renders again: a component sends a request that is not a plain read, or
 * an async component calls a package other than React and the framework.
 */
export async function mayRepeatEffects(files: ReadonlyMap<string, string>): Promise<boolean> {
  await ensureDefaultParserContracts();
  const parser = resolve<CodeParser>("CodeParser");
  const project: ProjectFacts = { functions: new Map(), packageNames: new Set() };
  for (const [filePath, code] of files) {
    const ast = await parser.parse({ code, filePath });
    visit((ast as { program?: unknown }).program ?? ast, MODULE_BODY, project);
  }
  const functions = [...project.functions];
  const writing = reaching(
    project,
    new Set(functions.filter(([name, facts]) => name && facts.writes).map(([name]) => name)),
  );
  const calling = reaching(project, new Set(project.packageNames));
  return functions.some(([, { async, component, writes, uses }]) =>
    component && (writes || [...uses].some((name) => writing.has(name)) ||
      async && [...uses].some((name) => calling.has(name)))
  );
}
