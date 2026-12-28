/**
 * Finds the texts that flow into module addresses, computed imports and scripts.
 *
 * Works on compiled code and follows constants, parameters and properties of
 * one file, such as `names` in `names.map((name) => "/_vf_modules/" + name)`.
 * What code reads from elsewhere, such as the result of another call, stays unknown.
 *
 * @module modules/server/module-path-values
 */

import { tryResolve } from "#veryfront/extensions/contracts.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";
import { SERVER_ONLY_EXPORTS } from "#veryfront/transforms/pipeline/stages/browser-server-exports-strip.ts";

/** Stands for a part of a text that the code does not name. */
const UNKNOWN = "\0";
/** Stands for any property or list item. */
export const ANY = "\x01any";
/** Stands for any item of a list, not for a property of an object. */
const ITEM = "\x01item";
/** Stands for any value of a list or a `Map`. The items of a `Map` are pairs. */
const VALUE = "\x01value";
/** Asks a list for the positions of its items. */
const POSITIONS = "\x01positions";

const MAX_CODE_LENGTH = 1_000_000;
const MAX_TEXTS = 1_000;
const MAX_STEPS = 200_000;
const MAX_DEPTH = 100;
/** How many addresses are put together for one file, and how much text in all. */
const MAX_ADDRESSES = 10_000;
const MAX_JOINED_LENGTH = 20_000_000;
const MAX_WRAPPERS = 5;
/** How many calls inside each other are told apart. */
const MAX_CALL_DEPTH = 5;

const ADDRESS = /\/_vf_modules\/[^\s"'`$\\<>?#]+/g;
const FUNCTION_TYPE = /^(?:Arrow)?Function(?:Expression|Declaration)?$|Method$/;
const BLOCK_TYPE = /^(?:Block|For|ForIn|ForOf|Switch)Statement$|^CatchClause$|^Class/;
/** Texts that cannot change which file an address names, such as an extension. */
const NEUTRAL_TEXT = /^(?:\.(?:[cm]?[jt]sx?|json|css))?(?:[?#].*)?$/s;
const MODULE_SCRIPT_TYPE = /^(?:|module|(?:text|application)\/javascript|\0)$/i;
const ELEMENT_FACTORIES = new Set(["jsx", "jsxs", "jsxDEV", "createElement"]);
/** Functions that return the function they get. */
const FUNCTION_WRAPPERS = new Set(["memo", "forwardRef", "useCallback"]);
/** Methods that call a function with each item. */
const ITEM_CALLBACKS = new Set(["map", "flatMap", "forEach", "filter", "find", "some", "every"]);
/** Methods that return items of their list in a new list. */
const LIST_METHODS = new Set([
  "filter",
  "slice",
  "concat",
  "reverse",
  "toReversed",
  "sort",
  "toSorted",
  "values",
]);
/** Methods that keep the items of their list as they are. */
const ORDER_METHODS = new Set([
  "filter",
  "slice",
  "reverse",
  "toReversed",
  "sort",
  "toSorted",
]);
const ITEM_METHODS = new Set(["find", "at", "pop", "shift"]);

/** An imported value. The path starts with the name of the export. */
export interface TextSource {
  specifier: string;
  path: readonly string[];
}

/** The texts that a value can have, and the imported values that it can hold. */
export interface Texts {
  texts: ReadonlySet<string>;
  sources: readonly TextSource[];
}

const NONE: Texts = Object.freeze({ texts: new Set<string>(), sources: [] });
const NOT_KNOWN: Texts = Object.freeze({ texts: new Set([UNKNOWN]), sources: [] });

export interface ModulePathValues {
  /** Whole module addresses that the code puts together. */
  completed: readonly string[];
  /** Paths that `import()` gets. */
  importPaths: readonly string[];
  /** Script elements with the texts that they can hold. */
  scripts: readonly string[];
  /** Imported values that are a part of a script. */
  textSources: readonly TextSource[];
}

export const NO_MODULE_PATHS: ModulePathValues = Object.freeze({
  completed: [],
  importPaths: [],
  scripts: [],
  textSources: [],
});

type Path = readonly string[];

interface ValueSource {
  path: Path;
  value?: ASTNode;
  /** The function whose parameter this is. */
  owner?: ASTNode;
  index?: number;
  /** Properties that `...rest` leaves out. */
  omitted?: readonly string[];
}

/** A place that calls a function, and how to read what it passes. */
interface FunctionCall {
  node: ASTNode;
  owner: ASTNode;
  /** The list whose items the function gets. */
  list?: ASTNode;
  /** The position of the only item that is read. */
  position?: string;
  read(index: number, path: Path): Texts;
}

/** The call that a function is read for, so that the values of other calls stay out. */
interface CallContext {
  id: number;
  depth: number;
  call: FunctionCall;
  parent: CallContext | null;
}

/** The parts of an object or a list. */
interface Items {
  all: readonly ASTNode[];
  named: ReadonlyMap<string, readonly ASTNode[]>;
  /** Parts that can have any name. */
  unnamed: readonly ASTNode[];
}

interface Binding {
  /** Declared outside of all functions and blocks. */
  isShared: boolean;
  sources: ValueSource[];
  references: ASTNode[];
  imported?: { specifier: string; name: string };
}

interface Scope {
  parent: Scope | null;
  isFunction: boolean;
  bindings: Map<string, Binding>;
}

function isNode(value: unknown): value is ASTNode {
  return typeof value === "object" && value !== null &&
    typeof (value as ASTNode).type === "string";
}

function child(node: ASTNode | undefined, key: string): ASTNode | undefined {
  const value = node?.[key];
  return isNode(value) ? value : undefined;
}

function children(node: ASTNode | undefined, key: string): (ASTNode | undefined)[] {
  const value = node?.[key];
  return Array.isArray(value) ? value.map((item) => isNode(item) ? item : undefined) : [];
}

function* eachChild(node: ASTNode): Generator<ASTNode> {
  for (const key in node) {
    if (key === "loc" || key === "extra" || key.endsWith("Comments")) continue;
    const value = node[key];
    if (isNode(value)) yield value;
    else if (Array.isArray(value)) yield* value.filter(isNode);
  }
}

type FunctionNode = ASTNode & { type: `${string}Function${string}` | `${string}Method` };

function isFunction(node: ASTNode | undefined): node is FunctionNode {
  return node !== undefined && FUNCTION_TYPE.test(node.type);
}

function isType<Type extends string>(
  node: ASTNode | undefined,
  ...types: Type[]
): node is ASTNode & { type: Type } {
  return types.some((type) => type === node?.type);
}

function isJoin(node: ASTNode | undefined): boolean {
  return isType(node, "TemplateLiteral") ||
    (isType(node, "BinaryExpression") && node.operator === "+");
}

type CallNode = ASTNode & { type: `${string}CallExpression` };
type MemberNode = ASTNode & { type: `${string}MemberExpression` };

function isCall(node: ASTNode | undefined): node is CallNode {
  return isType(node, "CallExpression", "OptionalCallExpression");
}

function isMember(node: ASTNode | undefined): node is MemberNode {
  return isType(node, "MemberExpression", "OptionalMemberExpression");
}

/** The name of a property. `ANY` when it is computed. */
function readKey(node: ASTNode, key: "key" | "property"): string {
  const name = child(node, key);
  if (isType(name, "StringLiteral", "NumericLiteral")) return String(name.value);
  return isType(name, "Identifier") && !node.computed ? String(name.name) : ANY;
}

function matchesKey(wanted: string, name: string): boolean {
  return wanted === ANY || name === ANY || wanted === name;
}

function isAnyItem(key: string | undefined): boolean {
  return key === ANY || key === ITEM || key === VALUE;
}

/** Whether a key can name an item of a list, unlike `length`. */
function isItemKey(key: string | undefined): key is string {
  return key !== undefined && (isAnyItem(key) || /^\d+$/.test(key));
}

/** Find the parts of an address that can change which file it names, with several choices. */
function findChoices(parts: readonly Texts[]): Texts[] {
  let choices: Texts[] = [];
  let isInQuery = false;
  for (const part of parts) {
    const texts = [...part.texts];
    if (texts.every((text) => text.includes("/_vf_modules/"))) {
      // What stands before only names the host.
      choices = [];
      isInQuery = false;
      if (texts.every((text) => text.endsWith("/_vf_modules/"))) continue;
    }
    if (isInQuery || texts.every((text) => NEUTRAL_TEXT.test(text))) continue;
    if (texts.length > 1) choices.push(part);
    isInQuery = texts.every((text) => /[?#]/.test(text));
  }
  return choices;
}

function merge(values: readonly Texts[]): Texts {
  if (values.length <= 1) return values[0] ?? NONE;
  const texts = new Set<string>();
  const sources: TextSource[] = [];
  for (const value of values) {
    for (const text of value.texts) {
      if (texts.size < MAX_TEXTS) texts.add(text);
    }
    for (const source of value.sources) {
      if (sources.length < MAX_TEXTS) sources.push(source);
    }
  }
  return { texts, sources };
}

/** The names, functions and values of one file. */
export class CodeValues {
  readonly #parents = new Map<ASTNode, ASTNode>();
  readonly #scopes = new Map<ASTNode, Scope>();
  /** Keeps long chains such as `a.b.c` from being walked once per name. */
  readonly #nearest = new Map<ASTNode, Scope>();
  readonly #returns = new Map<ASTNode, ASTNode[]>();
  readonly #exports = new Map<string, ASTNode>();
  readonly #reexports: { specifier: string; name: string; from: string }[] = [];
  readonly #known = new Map<ASTNode, Map<string, Texts>>();
  readonly #active = new Set<string>();
  readonly #ids = new Map<ASTNode, number>();
  readonly #joins: ASTNode[] = [];
  readonly #calls: ASTNode[] = [];
  readonly #assignments: ASTNode[] = [];
  readonly #items = new Map<ASTNode, Items>();
  readonly #contexts = new Map<string, CallContext>();
  readonly #functionCalls = new Map<ASTNode, FunctionCall[]>();
  #context: CallContext | null = null;
  #steps = 0;
  #joinedLength = 0;
  /** Counts values that were left out because they use themselves. */
  #cycles = 0;

  private constructor(program: ASTNode) {
    this.#index(program);
  }

  /** Null when the code is too large or cannot be parsed. */
  static async parse(code: string): Promise<CodeValues | null> {
    const parser = tryResolve<CodeParser>("CodeParser");
    if (!parser || code.length > MAX_CODE_LENGTH) return null;
    try {
      const ast = await parser.parse({ code, filePath: "module.js" });
      return new CodeValues(child(ast, "program") ?? ast);
    } catch {
      return null;
    }
  }

  /** Read what an export can hold. The path starts with its name. */
  readExport(path: Path): Texts {
    try {
      return this.#readExport(path);
    } catch {
      return NONE; // Too deeply nested.
    }
  }

  #readExport([name = "", ...path]: Path): Texts {
    const value = this.#exports.get(name);
    if (value) return this.#read(value, path);
    const sources = this.#reexports
      .filter((item) => item.name === name || (item.name === ANY && name !== "default"))
      .map(({ specifier, from, name: item }) => ({
        specifier,
        path: from !== ANY ? [from, ...path] : item === ANY ? [name, ...path] : path,
      }))
      .filter((source) => source.path.length > 0);
    return { ...NONE, sources };
  }

  #readAddresses(): Set<string> {
    const addresses = new Set<string>();
    let texts = 0;
    for (const node of this.#joins) {
      for (const text of this.#read(node, []).texts) {
        if (++texts > MAX_ADDRESSES) return addresses;
        for (const [address] of text.matchAll(ADDRESS)) {
          if (!address.includes(UNKNOWN)) addresses.add(address);
        }
      }
    }
    return addresses;
  }

  readModulePaths(): ModulePathValues {
    try {
      return this.#readModulePaths();
    } catch {
      return NO_MODULE_PATHS; // Too deeply nested.
    }
  }

  #readModulePaths(): ModulePathValues {
    const completed = this.#readAddresses();
    const importPaths = merge(
      this.#calls.filter((call) => child(call, "callee")?.type === "Import")
        .map((call) => this.#read(children(call, "arguments")[0], [])),
    );
    const scripts = this.#readScripts();
    return {
      completed: [...completed],
      importPaths: [...importPaths.texts].filter((path) => !path.includes(UNKNOWN)),
      scripts: [...scripts.texts],
      textSources: scripts.sources,
    };
  }

  // Names

  #index(program: ASTNode): void {
    const identifiers: ASTNode[] = [];
    const nodes: ASTNode[] = [program];
    this.#scopes.set(program, { parent: null, isFunction: true, bindings: new Map() });
    for (let node = nodes.pop(); node; node = nodes.pop()) {
      this.#ids.set(node, this.#ids.size);
      this.#addScope(node);
      this.#declare(node);
      this.#collect(node);
      if (node.type === "Identifier") identifiers.push(node);
      for (const next of eachChild(node)) {
        this.#parents.set(next, node);
        nodes.push(next);
      }
    }
    for (const node of identifiers) this.#find(node)?.references.push(node);
    for (const node of this.#assignments) {
      const right = child(node, "right");
      this.#bind(child(node, "left"), [], { value: right }, (target, source) => {
        this.#find(target)?.sources.push(source);
      });
    }
  }

  #addScope(node: ASTNode): void {
    if (!isFunction(node) && !BLOCK_TYPE.test(node.type)) return;
    this.#scopes.set(node, {
      parent: this.#scopeOf(node),
      isFunction: isFunction(node),
      bindings: new Map(),
    });
  }

  #scopeOf(node: ASTNode): Scope | null {
    const walked: ASTNode[] = [];
    for (let next: ASTNode | undefined = node; next; next = this.#parents.get(next)) {
      const scope = this.#scopes.get(next) ?? this.#nearest.get(next);
      if (scope) {
        for (const item of walked) this.#nearest.set(item, scope);
        return scope;
      }
      walked.push(next);
    }
    return null;
  }

  #find(identifier: ASTNode): Binding | undefined {
    const name = String(identifier.name);
    for (let scope = this.#scopeOf(identifier); scope; scope = scope.parent) {
      const binding = scope.bindings.get(name);
      if (binding) return binding;
    }
    return undefined;
  }

  #addBinding(scope: Scope | null, name: string): Binding {
    const known = scope?.bindings.get(name);
    if (known) return known;
    const binding: Binding = { isShared: scope?.parent === null, sources: [], references: [] };
    scope?.bindings.set(name, binding);
    return binding;
  }

  #declare(node: ASTNode): void {
    if (isFunction(node)) this.#declareFunction(node);
    else if (node.type === "VariableDeclaration") this.#declareVariables(node);
    else if (node.type === "ImportDeclaration") this.#declareImports(node);
    else if (/^Class|^CatchClause$/.test(node.type)) {
      const name = child(node, node.type === "CatchClause" ? "param" : "id");
      const scope = this.#scopes.get(node) ?? null;
      this.#bind(name, [], {}, (target) => this.#addBinding(scope, String(target.name)));
    }
  }

  #declareFunction(node: ASTNode): void {
    const scope = this.#scopes.get(node)!;
    const id = child(node, "id");
    if (id) {
      const owner = node.type === "FunctionDeclaration" ? scope.parent : scope;
      this.#addBinding(owner, String(id.name)).sources.push({ path: [], value: node });
    }
    children(node, "params").forEach((param, index) => {
      this.#bind(param, [], { owner: node, index }, (target, source) => {
        this.#addBinding(scope, String(target.name)).sources.push(source);
      });
    });
  }

  #declareVariables(node: ASTNode): void {
    let scope = this.#scopeOf(node);
    while (node.kind === "var" && scope && !scope.isFunction) scope = scope.parent;
    const parent = this.#parents.get(node);
    const isItem = isType(parent, "ForOfStatement") && parent.left === node;
    for (const declarator of children(node, "declarations")) {
      const value = isItem ? child(parent, "right") : child(declarator, "init");
      this.#bind(child(declarator, "id"), isItem ? [ITEM] : [], { value }, (target, source) => {
        const binding = this.#addBinding(scope, String(target.name));
        if (source.value) binding.sources.push(source);
      });
    }
  }

  #declareImports(node: ASTNode): void {
    const specifier = String(child(node, "source")?.value ?? "");
    for (const item of children(node, "specifiers")) {
      const imported = child(item, "imported");
      const name = item?.type === "ImportDefaultSpecifier"
        ? "default"
        : imported
        ? String(imported.name ?? imported.value)
        : ANY;
      const local = String(child(item, "local")?.name);
      this.#addBinding(this.#scopeOf(node), local).imported = { specifier, name };
    }
  }

  /** Call `add` for each name in a pattern, with the part of the value that it gets. */
  #bind(
    pattern: ASTNode | undefined,
    path: Path,
    source: Omit<ValueSource, "path">,
    add: (target: ASTNode, source: ValueSource) => void,
  ): void {
    if (!pattern) return;
    if (pattern.type === "Identifier") add(pattern, { ...source, path });
    else if (pattern.type === "RestElement") {
      // The items of the rest have other positions, so they stay unknown.
      this.#bind(child(pattern, "argument"), [], {}, add);
    } else if (pattern.type === "AssignmentPattern") {
      this.#bind(child(pattern, "left"), path, source, add);
      this.#bind(child(pattern, "left"), [], { value: child(pattern, "right") }, add);
    } else if (pattern.type === "ArrayPattern") {
      children(pattern, "elements").forEach((item, index) =>
        this.#bind(item, [...path, String(index)], source, add)
      );
    } else if (pattern.type === "ObjectPattern") {
      const omitted: string[] = [];
      for (const item of children(pattern, "properties")) {
        if (isType(item, "RestElement")) {
          this.#bind(child(item, "argument"), path, { ...source, omitted }, add);
        } else if (item) {
          const key = readKey(item, "key");
          omitted.push(key);
          this.#bind(child(item, "value"), [...path, key], source, add);
        }
      }
    }
  }

  #collect(node: ASTNode): void {
    if (isJoin(node)) {
      if (!isJoin(this.#parents.get(node))) this.#joins.push(node);
    } else if (isCall(node)) this.#calls.push(node);
    else if (node.type === "AssignmentExpression" && node.operator === "=") {
      this.#assignments.push(node);
    } else if (node.type === "ReturnStatement") this.#collectReturn(node);
    else if (/^Export/.test(node.type)) this.#collectExport(node);
  }

  #collectReturn(node: ASTNode): void {
    const value = child(node, "argument");
    let owner = this.#parents.get(node);
    while (owner && !isFunction(owner)) owner = this.#parents.get(owner);
    if (!owner || !value) return;
    const values = this.#returns.get(owner);
    if (values) values.push(value);
    else this.#returns.set(owner, [value]);
  }

  #collectExport(node: ASTNode): void {
    const declaration = child(node, "declaration");
    const specifier = child(node, "source")?.value;
    if (node.type === "ExportDefaultDeclaration") this.#exports.set("default", declaration!);
    else if (node.type === "ExportAllDeclaration") {
      this.#reexports.push({ specifier: String(specifier), name: ANY, from: ANY });
    }
    const id = child(declaration, "id");
    if (id && node.type === "ExportNamedDeclaration") this.#exports.set(String(id.name), id);
    for (const item of children(declaration, "declarations")) {
      this.#bind(child(item, "id"), [], {}, (target) => {
        this.#exports.set(String(target.name), target);
      });
    }
    for (const item of children(node, "specifiers")) {
      const exported = child(item, "exported");
      const name = String(exported?.name ?? exported?.value);
      const local = child(item, "local");
      if (specifier === undefined) {
        if (local) this.#exports.set(name, local);
      } else {
        const from = item?.type === "ExportSpecifier" ? String(local?.name ?? local?.value) : ANY;
        this.#reexports.push({ specifier: String(specifier), name, from });
      }
    }
  }

  // Values

  /** Read the texts at a path in a value, such as `["*", "src"]` in a list of objects. */
  #read(node: ASTNode | undefined, path: Path): Texts {
    if (!node) return NONE;
    return this.#readOnce(node, `value ${path.join("\0")}`, () => this.#readNode(node, path));
  }

  #readOnce(node: ASTNode, name: string, read: () => Texts): Texts {
    const key = `${this.#context?.id ?? 0} ${name}`;
    let known = this.#known.get(node);
    if (!known) this.#known.set(node, known = new Map());
    const found = known.get(key);
    if (found) return found;
    const id = `${this.#ids.get(node)} ${key}`;
    if (this.#active.has(id)) {
      this.#cycles++;
      return NONE;
    }
    if (++this.#steps > MAX_STEPS || this.#active.size >= MAX_DEPTH) {
      this.#cycles++;
      return NOT_KNOWN;
    }
    const cycles = this.#cycles;
    this.#active.add(id);
    const value = read();
    this.#active.delete(id);
    if (cycles === this.#cycles || this.#active.size === 0) known.set(key, value);
    return value;
  }

  #readNode(node: ASTNode, path: Path): Texts {
    switch (node.type) {
      case "StringLiteral":
      case "NumericLiteral":
        return path.length > 0 ? NONE : { texts: new Set([String(node.value)]), sources: [] };
      case "TemplateLiteral":
      case "BinaryExpression":
        return path.length > 0 ? NONE : this.#readJoin(node);
      case "Identifier":
        return this.#readName(node, path);
      case "MemberExpression":
      case "OptionalMemberExpression":
        return this.#read(child(node, "object"), [readKey(node, "property"), ...path]);
      case "ObjectExpression":
        return this.#readObject(node, path);
      case "ArrayExpression":
        return this.#readList(node, path);
      case "CallExpression":
      case "OptionalCallExpression":
        return this.#readCall(node, path);
      case "NewExpression":
        return this.#readNew(node, path);
      default:
        return this.#readChoice(node, path);
    }
  }

  #readChoice(node: ASTNode, path: Path): Texts {
    switch (node.type) {
      case "ConditionalExpression":
        return merge([
          this.#read(child(node, "consequent"), path),
          this.#read(child(node, "alternate"), path),
        ]);
      case "LogicalExpression":
        return merge([
          node.operator === "&&" ? NONE : this.#read(child(node, "left"), path),
          this.#read(child(node, "right"), path),
        ]);
      case "AssignmentExpression":
        return this.#read(child(node, "right"), path);
      case "SequenceExpression":
        return this.#read(children(node, "expressions").at(-1), path);
      case "AwaitExpression":
      case "ParenthesizedExpression":
        return this.#read(child(node, "argument") ?? child(node, "expression"), path);
      case "NullLiteral":
      case "BooleanLiteral":
        return NONE;
      default:
        return NOT_KNOWN;
    }
  }

  #join(parts: readonly Texts[]): Texts {
    let texts: string[] = [""];
    for (const part of parts) {
      const next: string[] = [];
      for (const start of texts) {
        for (const end of part.texts) {
          if (next.length >= MAX_TEXTS) break;
          this.#joinedLength += start.length + end.length;
          next.push(this.#joinedLength > MAX_JOINED_LENGTH ? UNKNOWN : start + end);
        }
      }
      texts = next;
    }
    return { texts: new Set(texts), sources: merge(parts).sources };
  }

  #readJoin(node: ASTNode): Texts {
    const parts = this.#listParts(node);
    if (!parts) return NOT_KNOWN;
    const choices = findChoices(parts);
    if (choices.length < 2) return this.#join(parts);
    // Read the parts for one call at a time, so that only those of one call are joined.
    const contexts = this.#splitContext(node);
    if (contexts.length > 0) {
      return merge(
        contexts.map((context) => this.#readIn(context, () => this.#read(node, []))),
      );
    }
    const isSure = choices.every(({ texts }) => texts.size - Number(texts.has(UNKNOWN)) <= 1);
    return isSure ? this.#join(parts) : { ...NOT_KNOWN, sources: merge(parts).sources };
  }

  #listParts(node: ASTNode): Texts[] | null {
    if (node.type === "BinaryExpression") {
      if (node.operator !== "+") return null;
      // Long chains are nested on the left.
      const parts: (ASTNode | undefined)[] = [];
      let left: ASTNode | undefined = node;
      while (isType(left, "BinaryExpression") && left.operator === "+") {
        parts.push(child(left, "right"));
        left = child(left, "left");
      }
      return [left, ...parts.reverse()].map((part) => this.#readPart(part));
    }
    const values = children(node, "expressions");
    return children(node, "quasis").flatMap((quasi, index) => {
      const { cooked } = quasi?.value as { cooked?: string };
      const text = { texts: new Set([cooked ?? UNKNOWN]), sources: [] };
      return index < values.length ? [text, this.#readPart(values[index])] : [text];
    });
  }

  /** List the calls, or the items of a list, that code can run for. */
  #splitContext(node: ASTNode): CallContext[] {
    const inner: CallContext[] = [];
    for (let context = this.#context; context; context = context.parent) {
      const items = this.#splitItems(context);
      if (items.length > 0) {
        const { parent } = context;
        return items.flatMap((item) => this.#nestContext(inner, this.#getContext(item, parent)));
      }
      inner.push(context);
    }
    return this.#findCallers(inner.at(-1)?.call.node ?? node).flatMap((call) =>
      this.#nestContext(inner, this.#getContext(call, null))
    );
  }

  /** Put calls inside another one. */
  #nestContext(inner: readonly CallContext[], outer: CallContext | null): CallContext[] {
    const context = inner.reduceRight<CallContext | null>(
      (parent, { call }) => parent && this.#getContext(call, parent),
      outer,
    );
    return context ? [context] : [];
  }

  /** Split a call for any item of a list into one for each item. */
  #splitItems({ call, parent }: CallContext): FunctionCall[] {
    let { list } = call;
    if (!list || call.position !== undefined) return [];
    let callee = child(list, "callee");
    while (isCall(list) && isMember(callee) && ORDER_METHODS.has(readKey(callee, "property"))) {
      list = child(callee, "object")!;
      callee = child(list, "callee");
    }
    const items = list;
    const { texts } = this.#readIn(parent, () => this.#read(items, [POSITIONS]));
    return [...texts].filter((text) => /^\d+$/.test(text)).map((position) => ({
      ...call,
      position,
      read: (index, path) => index === 0 ? this.#read(items, [position, ...path]) : NOT_KNOWN,
    }));
  }

  /** Find the calls of the nearest function around some code that is called in this file. */
  #findCallers(node: ASTNode): FunctionCall[] {
    for (let next = this.#parents.get(node); next; next = this.#parents.get(next)) {
      const calls = isFunction(next) ? this.#findCalls(next) : [];
      if (calls.length > 0) return calls;
    }
    return [];
  }

  /** A part without a text, such as `null`, leaves the rest readable. */
  #readPart(node: ASTNode | undefined): Texts {
    const value = this.#read(node, []);
    return value.texts.size > 0 ? value : { ...NOT_KNOWN, sources: value.sources };
  }

  #readName(node: ASTNode, path: Path): Texts {
    const binding = this.#find(node);
    if (!binding) return NOT_KNOWN;
    if (binding.imported) {
      const { specifier, name } = binding.imported;
      const from = name === ANY ? path : [name, ...path];
      return { ...NOT_KNOWN, sources: from.length > 0 ? [{ specifier, path: from }] : [] };
    }
    return this.#readIn(
      binding.isShared ? null : this.#context,
      () => this.#readBinding(binding, path),
    );
  }

  #readBinding(binding: Binding, path: Path): Texts {
    return merge(binding.sources.map((source) => {
      if (source.omitted && !this.#isInRest(source.omitted, path[0])) return NOT_KNOWN;
      const wanted = [...source.path, ...path];
      return source.owner
        ? this.#readParameter(source.owner, source.index!, wanted)
        : this.#read(source.value, wanted);
    }));
  }

  #isInRest(omitted: readonly string[], key: string | undefined): boolean {
    if (omitted.length === 0) return true;
    return key !== undefined && key !== ANY && !omitted.some((name) => matchesKey(key, name));
  }

  #readObject(node: ASTNode, [key, ...path]: Path): Texts {
    if (key === undefined || key === ITEM || key === VALUE || key === POSITIONS) return NOT_KNOWN;
    return merge(
      this.#findItems(node, key).map((item) =>
        isType(item, "SpreadElement")
          ? this.#read(child(item, "argument"), [key, ...path])
          : this.#read(child(item, "value"), path)
      ),
    );
  }

  /** Find the parts of an object or a list that a key can name. */
  #findItems(node: ASTNode, key: string): readonly ASTNode[] {
    const { all, named, unnamed } = this.#listItems(node);
    return isAnyItem(key) ? all : [...named.get(key) ?? [], ...unnamed];
  }

  #listItems(node: ASTNode): Items {
    const known = this.#items.get(node);
    if (known) return known;
    const isList = isType(node, "ArrayExpression");
    const parts = children(node, isList ? "elements" : "properties");
    const isMoved = isList && parts.some((part) => isType(part, "SpreadElement"));
    const all: ASTNode[] = [];
    const named = new Map<string, ASTNode[]>();
    const unnamed: ASTNode[] = [];
    parts.forEach((part, index) => {
      if (!part || isType(part, "ObjectMethod")) return;
      all.push(part);
      const name = isList ? String(index) : readKey(part, "key");
      if (isMoved || name === ANY) unnamed.push(part);
      else if (!named.get(name)?.push(part)) named.set(name, [part]);
    });
    const items = { all, named, unnamed };
    this.#items.set(node, items);
    return items;
  }

  #readList(node: ASTNode, [key, ...path]: Path): Texts {
    if (key === POSITIONS) {
      const { all, named } = this.#listItems(node);
      const isExact = all.length === named.size && all.length <= MAX_TEXTS;
      return isExact ? { texts: new Set(named.keys()), sources: [] } : NOT_KNOWN;
    }
    if (!isItemKey(key)) return NOT_KNOWN;
    return merge(
      this.#findItems(node, key).map((item) =>
        isType(item, "SpreadElement")
          ? this.#read(child(item, "argument"), [ITEM, ...path])
          : this.#read(item, path)
      ),
    );
  }

  #readNew(node: ASTNode, path: Path): Texts {
    const name = this.#readCalled(node);
    const [list] = children(node, "arguments");
    if (!isItemKey(path[0])) return NOT_KNOWN;
    if (name === "Set") return this.#read(list, path);
    if (name !== "Map") return NOT_KNOWN;
    return this.#read(list, path[0] === VALUE ? [ITEM, "1", ...path.slice(1)] : path);
  }

  /** The name of the called function: that of a global or an import, or of their method. */
  #readCalled(node: ASTNode): string | undefined {
    const callee = child(node, "callee");
    const object = isMember(callee) ? child(callee, "object") : callee;
    if (!isType(object, "Identifier")) return undefined;
    const binding = this.#find(object);
    if (binding && !binding.imported) return undefined;
    if (isMember(callee)) return readKey(callee, "property");
    return binding ? binding.imported!.name : String(object.name);
  }

  #readCall(node: ASTNode, path: Path): Texts {
    const callee = child(node, "callee");
    const called = this.#findFunction(callee);
    const values = children(node, "arguments");
    if (called) {
      const read = (index: number, rest: Path) => {
        const value = values[index];
        return value ? this.#read(value, rest) : NOT_KNOWN;
      };
      return this.#readCallOf({ node, owner: called, read }, path);
    }
    const object = isMember(callee) ? child(callee, "object") : undefined;
    if (object) {
      const method = readKey(callee!, "property");
      const found = isType(object, "Identifier") && !this.#find(object)
        ? this.#readStatic(`${object.name}.${method}`, values, path)
        : this.#readMethod(node, method, object, values, path);
      if (found) return found;
    }
    return this.#readHook(node, values, path);
  }

  #readMethod(
    call: ASTNode,
    name: string,
    object: ASTNode,
    values: readonly (ASTNode | undefined)[],
    path: Path,
  ): Texts | null {
    if (name === "get") return this.#read(object, [VALUE, ...path]);
    if (ITEM_METHODS.has(name)) return this.#read(object, [ITEM, ...path]);
    const isMap = name === "map" || name === "flatMap";
    if (!isMap && !LIST_METHODS.has(name)) return null;
    if (!isItemKey(path[0])) return NOT_KNOWN;
    // An item can have another position in the new list.
    const rest = path.slice(1);
    const item = [ITEM, ...rest];
    if (!isMap) {
      const added = name === "concat"
        ? values.flatMap((value) => [this.#read(value, item), this.#read(value, rest)])
        : [];
      return merge([this.#read(object, name === "values" ? [VALUE, ...rest] : item), ...added]);
    }
    const callback = this.#findFunction(values[0]);
    if (!callback) return NOT_KNOWN;
    const read = (index: number, part: Path) =>
      index === 0 ? this.#read(object, [ITEM, ...part]) : NOT_KNOWN;
    const readItem = (wanted: Path) =>
      this.#readCallOf({ node: call, owner: callback, list: object, read }, wanted);
    const returned = readItem(rest);
    return name === "map" ? returned : merge([returned, readItem(item)]);
  }

  /** Read what a function of the language returns, such as `Object.values(…)`. */
  #readStatic(
    name: string,
    values: readonly (ASTNode | undefined)[],
    path: Path,
  ): Texts | null {
    const [value] = values;
    if (name === "Object.freeze") return this.#read(value, path);
    if (/^Object\.(?:values|keys|entries)$|^Array\.from$/.test(name) && !isItemKey(path[0])) {
      return NOT_KNOWN;
    }
    switch (name) {
      case "Object.values":
        return this.#read(value, [ANY, ...path.slice(1)]);
      case "Array.from":
        return values.length === 1 ? this.#read(value, path) : NOT_KNOWN;
      case "Object.keys":
        return path.length === 1 ? this.#readKeys(value) : NOT_KNOWN;
      case "Object.entries": {
        const [, part, ...rest] = path;
        if (part === undefined) return NOT_KNOWN;
        return merge([
          part !== "1" && rest.length === 0 ? this.#readKeys(value) : NONE,
          part !== "0" ? this.#read(value, [ANY, ...rest]) : NONE,
        ]);
      }
      default:
        return null;
    }
  }

  #readKeys(node: ASTNode | undefined): Texts {
    const objects = isType(node, "Identifier")
      ? this.#find(node)?.sources.flatMap(({ value, path }) => path.length === 0 ? [value] : []) ??
        []
      : [node];
    const names = objects.flatMap((object) =>
      isType(object, "ObjectExpression") ? [...this.#listItems(object).named.keys()] : []
    );
    return names.length > 0
      ? { texts: new Set(names.slice(0, MAX_TEXTS)), sources: [] }
      : NOT_KNOWN;
  }

  #readHook(node: ASTNode, values: readonly (ASTNode | undefined)[], path: Path): Texts {
    const [value] = values;
    const name = this.#readCalled(node);
    if (name === "String") return this.#read(value, path);
    if (name === "useState") {
      if (path[0] !== "0") return NOT_KNOWN;
      const states = [value, ...this.#findSetStates(node)];
      return merge(states.map((state) => this.#readState(state, path.slice(1))));
    }
    if (name === "useRef") {
      return path[0] === "current" ? this.#read(value, path.slice(1)) : NOT_KNOWN;
    }
    const callback = name === "useMemo" ? this.#findFunction(value) : undefined;
    return callback ? this.#readReturned(callback, path) : NOT_KNOWN;
  }

  /** Find what is passed to `set` in `const [value, set] = useState(…)`. */
  #findSetStates(node: ASTNode): (ASTNode | undefined)[] {
    const declarator = this.#parents.get(node);
    const names = children(child(declarator, "id"), "elements");
    const set = names[1];
    if (!isType(declarator, "VariableDeclarator") || !isType(set, "Identifier")) return [];
    return (this.#find(set)?.references ?? []).flatMap((use) => {
      const call = this.#parents.get(use);
      return isCall(call) && call.callee === use ? [children(call, "arguments")[0]] : [];
    });
  }

  /** A state can be set to a value or to what a function returns. */
  #readState(node: ASTNode | undefined, path: Path): Texts {
    const callback = this.#findFunction(node);
    return callback ? this.#readReturned(callback, path) : this.#read(node, path);
  }

  // Functions

  #findFunction(node: ASTNode | undefined, wrappers = 0): ASTNode | undefined {
    if (!node || wrappers > MAX_WRAPPERS) return undefined;
    if (isFunction(node)) return node;
    if (node.type === "Identifier") return this.#findFunction(this.#findValue(node), wrappers + 1);
    return this.#isWrapper(node)
      ? this.#findFunction(children(node, "arguments")[0], wrappers + 1)
      : undefined;
  }

  /** Whether a call returns the function it gets, also with a name that the compiler adds. */
  #isWrapper(node: ASTNode): boolean {
    return isCall(node) && (
      FUNCTION_WRAPPERS.has(this.#readCalled(node) ?? "") ||
      this.#isNameHelper(child(node, "callee"))
    );
  }

  /** Whether this is `(fn, name) => Object.defineProperty(fn, "name", …)`, whatever its name. */
  #isNameHelper(callee: ASTNode | undefined): boolean {
    const helper = this.#findValue(callee);
    const call = child(helper, "body");
    if (!isType(helper, "ArrowFunctionExpression") || !isCall(call)) return false;
    const [target, key] = children(call, "arguments");
    const define = this.#findValue(child(call, "callee"));
    return key?.value === "name" && isType(target, "Identifier") &&
      target.name === children(helper, "params")[0]?.name &&
      isMember(define) && readKey(define, "property") === "defineProperty" &&
      child(define, "object")?.name === "Object";
  }

  /** The value of a name that is set only once. */
  #findValue(node: ASTNode | undefined): ASTNode | undefined {
    if (!isType(node, "Identifier")) return undefined;
    const [source, other] = this.#find(node)?.sources ?? [];
    return source?.path.length === 0 && !other ? source.value : undefined;
  }

  #readIn(context: CallContext | null, read: () => Texts): Texts {
    const outer = this.#context;
    this.#context = context;
    try {
      return read();
    } finally {
      this.#context = outer;
    }
  }

  /** Read what a function returns for one call. */
  #readCallOf(call: FunctionCall, path: Path): Texts {
    const context = this.#getContext(call, this.#context);
    return context ? this.#readIn(context, () => this.#readReturned(call.owner, path)) : NOT_KNOWN;
  }

  #getContext(call: FunctionCall, parent: CallContext | null): CallContext | null {
    const depth = (parent?.depth ?? 0) + 1;
    if (depth > MAX_CALL_DEPTH || ++this.#steps > MAX_STEPS) return null;
    const key = [this.#ids.get(call.owner), this.#ids.get(call.node), call.position, parent?.id]
      .join(" ");
    let context = this.#contexts.get(key);
    if (!context) {
      context = { id: this.#contexts.size + 1, depth, call, parent };
      this.#contexts.set(key, context);
    }
    return context;
  }

  #readReturned(node: ASTNode, path: Path): Texts {
    const body = child(node, "body");
    if (!isType(body, "BlockStatement")) return this.#read(body, path);
    return merge((this.#returns.get(node) ?? []).map((value) => this.#read(value, path)));
  }

  #readParameter(owner: ASTNode, index: number, path: Path): Texts {
    let context = this.#context;
    while (context && context.call.owner !== owner) context = context.parent;
    const found = context;
    return found
      ? this.#readIn(found.parent, () => found.call.read(index, path))
      : this.#readIn(null, () => this.#readAllPassed(owner, index, path));
  }

  /** Read what all uses of a function pass to one of its parameters. */
  #readAllPassed(owner: ASTNode, index: number, path: Path): Texts {
    return this.#readOnce(owner, `parameter ${index} ${path.join("\0")}`, () => {
      const passed = merge(this.#findCalls(owner).map((call) => call.read(index, path)));
      return passed.texts.size + passed.sources.length > 0 ? passed : NOT_KNOWN;
    });
  }

  /** Find where a function is called in this file. */
  #findCalls(owner: ASTNode): FunctionCall[] {
    const known = this.#functionCalls.get(owner);
    if (known) return known;
    let value = owner;
    let parent = this.#parents.get(value);
    while (parent && this.#isWrapper(parent) && children(parent, "arguments")[0] === value) {
      value = parent;
      parent = this.#parents.get(value);
    }
    const names = isType(owner, "FunctionDeclaration")
      ? [child(owner, "id")]
      : isType(parent, "VariableDeclarator", "AssignmentExpression")
      ? [child(parent, "id") ?? child(parent, "left")]
      : [];
    const uses = [
      value,
      ...names.flatMap((name) =>
        isType(name, "Identifier") ? this.#find(name)?.references ?? [] : []
      ),
    ];
    const calls = uses.flatMap((use) => {
      const call = this.#findCall(owner, use);
      return call ? [call] : [];
    });
    this.#functionCalls.set(owner, calls);
    return calls;
  }

  /** Find the call that a use of a function stands for. */
  #findCall(owner: ASTNode, use: ASTNode): FunctionCall | null {
    const node = this.#parents.get(use);
    if (isType(node, "ExportDefaultDeclaration", "ExportSpecifier")) {
      const read = (index: number, path: Path) => index === 0 ? this.#readPageData(path) : NONE;
      return this.#exports.get("default") === use ? { node, owner, read } : null;
    }
    if (!isCall(node)) return null;
    const values = children(node, "arguments");
    if (node.callee === use) {
      return { node, owner, read: (index, path) => this.#read(values[index], path) };
    }
    if (values[0] !== use) return null;
    const readFirst = (value: ASTNode | undefined, start: Path) => (index: number, path: Path) =>
      index === 0 ? this.#read(value, [...start, ...path]) : NONE;
    if (ELEMENT_FACTORIES.has(this.#readCalled(node) ?? "")) {
      return { node, owner, read: readFirst(values[1], []) };
    }
    const callee = child(node, "callee");
    const method = isMember(callee) ? readKey(callee, "property") : "";
    if (!ITEM_CALLBACKS.has(method)) return null;
    const list = child(callee, "object");
    return { node, owner, list, read: readFirst(list, [method === "forEach" ? VALUE : ITEM]) };
  }

  /** The data functions of a page return its props. */
  #readPageData(path: Path): Texts {
    return merge(SERVER_ONLY_EXPORTS.map((name) => {
      const load = this.#findFunction(this.#exports.get(name));
      return load ? this.#readReturned(load, ["props", ...path]) : NONE;
    }));
  }

  // Scripts

  #readScripts(): Texts {
    const scripts = this.#calls.flatMap((call) => this.#readElement(call));
    for (const { left, right } of this.#assignments) {
      const target = left as ASTNode;
      if (
        isMember(target) && this.#isScript(child(target, "object")) &&
        /^(?:textContent|innerHTML|innerText|text)$/.test(readKey(target, "property"))
      ) scripts.push(this.#toScript(this.#read(right as ASTNode, [])));
    }
    const content = ["scripts", ANY, "content"];
    const metadata = this.#exports.get("metadata");
    const generate = this.#findFunction(this.#exports.get("generateMetadata"));
    if (metadata) scripts.push(this.#toScript(this.#read(metadata, content)));
    if (generate) scripts.push(this.#toScript(this.#readReturned(generate, content)));
    return merge(scripts);
  }

  #readElement(call: ASTNode): Texts[] {
    if (!ELEMENT_FACTORIES.has(this.#readCalled(call) ?? "")) return [];
    const [element, props, ...items] = children(call, "arguments");
    const html = this.#read(props, ["dangerouslySetInnerHTML", "__html"]);
    if (!isType(element, "StringLiteral") || element.value !== "script") {
      return [...html.texts].some((text) => text.includes("<script")) ? [html] : [];
    }
    const types = [...this.#read(props, ["type"]).texts];
    if (types.length > 0 && !types.some((type) => MODULE_SCRIPT_TYPE.test(type))) return [];
    return [
      html,
      this.#read(props, ["children"]),
      this.#read(props, ["children", ITEM]),
      ...items.map((item) => this.#read(item, [])),
    ].map((text) => this.#toScript(text));
  }

  #toScript({ texts, sources }: Texts): Texts {
    const scripts = [...texts].filter((text) => text !== UNKNOWN).map(toScript);
    return { texts: new Set(scripts), sources };
  }

  /** Whether a name stands for `document.createElement("script")`. */
  #isScript(node: ASTNode | undefined): boolean {
    if (!isType(node, "Identifier")) return false;
    return this.#find(node)?.sources.some(({ value }) => {
      const callee = child(value, "callee");
      return isMember(callee) && readKey(callee, "property") === "createElement" &&
        children(value, "arguments")[0]?.value === "script";
    }) ?? false;
  }
}

export function toScript(text: string): string {
  return `<script type="module">${text}</script>`;
}

/** Read the texts at a path in a JSON file. The path starts with the name of the import. */
export function readJsonTexts(source: string, path: Path): string[] {
  let values: unknown[];
  try {
    values = [JSON.parse(source.replace(/^\uFEFF/, ""))];
  } catch {
    return []; // Such a file cannot be imported.
  }
  for (const key of path[0] === "default" ? path.slice(1) : path) {
    values = values.flatMap((value) => {
      if (value === null || typeof value !== "object") return [];
      if (key === ITEM || key === VALUE) return Array.isArray(value) ? value : [];
      if (key === ANY) return Object.values(value);
      return Object.hasOwn(value, key) ? [(value as Record<string, unknown>)[key]] : [];
    });
  }
  return values.filter((value) => typeof value === "string").slice(0, MAX_TEXTS);
}
