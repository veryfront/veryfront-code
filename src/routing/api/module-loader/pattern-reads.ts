/**
 * Destructuring written as property reads.
 *
 * The capability analysis follows a value read as `o.a` further than the same
 * value taken out by a nested pattern, a default, a list, a loop or an
 * assignment. This rewrites such patterns in a parsed module into the reads
 * they stand for, so that the analysis can run on both forms. The result is
 * only analyzed: it is never printed or executed.
 *
 * @module
 */

import type { ASTNode } from "#veryfront/extensions/parser/index.ts";

const SKIPPED_KEYS = new Set([
  "loc",
  "extra",
  "errors",
  "tokens",
  "comments",
  "leadingComments",
  "trailingComments",
  "innerComments",
]);

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

/** Starts every name this file makes up. No identifier can contain it. */
const TEMPORARY_PREFIX = "…";

function isNode(value: unknown): value is ASTNode {
  return typeof value === "object" && value !== null &&
    typeof (value as { type?: unknown }).type === "string";
}

/** Limits the work of this file, which the analysis cannot count or stop. */
const MAX_LOOKED = 10_000_000;

let looked = 0;

function countLooked(count: number): void {
  looked += count;
  // The analysis treats this like a module that is too complex.
  if (looked > MAX_LOOKED) throw new RangeError("too much behind the patterns");
}

/** The nodes of a list. It counts them, because every search goes through here. */
function nodes(value: unknown): ASTNode[] {
  if (!Array.isArray(value)) return [];
  countLooked(value.length);
  return value.filter(isNode);
}

function children(node: ASTNode): ASTNode[] {
  const found: ASTNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (SKIPPED_KEYS.has(key)) continue;
    if (isNode(value)) found.push(value);
    else if (Array.isArray(value)) {
      // One by one: a list can be too long for the arguments of one call.
      for (const item of value) if (isNode(item)) found.push(item);
    }
  }
  return found;
}

function isPattern(node: unknown): node is ASTNode {
  return isNode(node) && (node.type === "ObjectPattern" || node.type === "ArrayPattern");
}

/** A value that leads to nothing else, such as `1`, `"a"`, `null` or `{}`. */
function isPlainValue(node: ASTNode): boolean {
  if (node.type === "ObjectExpression") return nodes(node.properties).length === 0;
  if (node.type === "ArrayExpression") return nodes(node.elements).length === 0;
  if (node.type === "UnaryExpression") return isNode(node.argument) && isPlainValue(node.argument);
  return node.type === "NumericLiteral" || node.type === "StringLiteral" ||
    node.type === "BooleanLiteral" || node.type === "NullLiteral" ||
    (node.type === "Identifier" && node.name === "undefined");
}

/** Whether a pattern brings a value of its own to an unknown source. */
function bringsValue(target: ASTNode): boolean {
  if (target.type === "AssignmentPattern") {
    return (isNode(target.right) && !isPlainValue(target.right)) ||
      (isNode(target.left) && bringsValue(target.left));
  }
  if (target.type === "RestElement") {
    return isNode(target.argument) && bringsValue(target.argument);
  }
  if (target.type === "ArrayPattern") return nodes(target.elements).some(bringsValue);
  if (target.type !== "ObjectPattern") return false;
  return nodes(target.properties).some((property) =>
    property.computed === true ||
    bringsValue(property.type === "ObjectProperty" ? property.value as ASTNode : property)
  );
}

function hasPattern(target: ASTNode): boolean {
  if (target.type === "AssignmentPattern") return isPattern(target.left);
  if (target.type === "RestElement") return isPattern(target.argument);
  return isPattern(target);
}

/** Whether the parameters from this one on have to be written as reads. */
function isTrackedParameter(parameter: ASTNode): boolean {
  return hasPattern(parameter) && bringsValue(parameter);
}

function isTrackedDeclarator(declarator: ASTNode): boolean {
  return isPattern(declarator.id) && isNode(declarator.init);
}

function loopPattern(loop: ASTNode): ASTNode | null {
  if (loop.type !== "ForOfStatement" && loop.type !== "ForInStatement") return null;
  const left = loop.left as ASTNode;
  const target = left.type === "VariableDeclaration" ? nodes(left.declarations)[0]?.id : left;
  if (!isPattern(target)) return null;
  const listed = isNode(loop.right) && loop.right.type === "ArrayExpression";
  return listed || left.type !== "VariableDeclaration" || bringsValue(target) ? target : null;
}

function isTracked(node: ASTNode): boolean {
  if (node.type === "VariableDeclaration") {
    return nodes(node.declarations).some(isTrackedDeclarator);
  }
  if (node.type === "AssignmentExpression") return isPattern(node.left);
  if (node.type === "CatchClause") return isNode(node.param) && isTrackedParameter(node.param);
  if (FUNCTION_TYPES.has(node.type)) return nodes(node.params).some(isTrackedParameter);
  return loopPattern(node) !== null;
}

/** Whether the module takes values out in a form that {@linkcode writePatternsAsReads} changes. */
export function hasTrackedPattern(program: ASTNode): boolean {
  looked = 0;
  const pending = [program];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (isTracked(node)) return true;
    for (const child of children(node)) pending.push(child);
  }
  return false;
}

/**
 * What one module's rewritten form may add. Copies are made before the
 * analysis counts its steps, and running out of memory would end the process.
 */
const MAX_ADDED_NODES = 200_000;

let addedNodes = 0;

function countAdded(count: number): void {
  addedNodes += count;
  // The analysis treats this like a module that is too complex.
  if (addedNodes > MAX_ADDED_NODES) throw new RangeError("too many patterns");
}

function copy<T>(value: T): T {
  if (Array.isArray(value)) {
    countAdded(value.length);
    return value.map(copy) as T;
  }
  if (!isNode(value)) return value;
  countAdded(1);
  return Object.fromEntries(
    Object.entries(value).map(([key, part]) => [key, SKIPPED_KEYS.has(key) ? part : copy(part)]),
  ) as T;
}

function make(type: string, at: ASTNode, fields: Record<string, unknown>): ASTNode {
  countAdded(1);
  return { type, loc: at.loc, ...fields } as ASTNode;
}

const identifier = (name: string, at: ASTNode) => make("Identifier", at, { name });

const block = (at: ASTNode, body: ASTNode[]) =>
  make("BlockStatement", at, { body, directives: [] });

const declaration = (at: ASTNode, kind: unknown, declarations: ASTNode[]) =>
  make("VariableDeclaration", at, { kind, declarations });

const either = (left: ASTNode, right: ASTNode) =>
  make("LogicalExpression", right, { operator: "??", left, right });

/** One of `values`, nested only as deep as needed. */
function anyOf(values: ASTNode[]): ASTNode {
  if (values.length === 1) return values[0]!;
  const middle = values.length >> 1;
  return either(anyOf(values.slice(0, middle)), anyOf(values.slice(middle)));
}

function propertyName(property: ASTNode): string | null {
  const key = property.key;
  if (!isNode(key)) return null;
  if (key.type === "Identifier" && property.computed !== true) return key.name as string;
  if (key.type === "StringLiteral" || key.type === "NumericLiteral") return String(key.value);
  return null;
}

/** Where a pattern takes its values from. */
interface Source {
  readonly reference: ASTNode;
  /** The value itself, when the module writes it out. */
  readonly value: ASTNode;
  /** The value has a name in the module, so it can change after it is written. */
  readonly named: boolean;
}

/** Receives the reads a pattern stands for, in the order they run. */
interface Reads {
  readonly literals: Literals;
  /** Keep `value` under a name of its own. */
  keep(value: ASTNode): ASTNode;
  give(target: ASTNode, value: ASTNode): void;
}

function sourceOf(value: ASTNode, reads: Reads): Source {
  const named = value.type === "Identifier" || value.type === "ThisExpression";
  const literal = literalBehind(value, reads.literals);
  return {
    reference: named ? value : reads.keep(value),
    value: literal,
    named: named || literal !== value,
  };
}

/**
 * What the module writes for each name it declares. Null when it declares the
 * name again, in any scope, or assigns to it: its value is then not certain.
 */
class Literals extends Map<string, ASTNode | null> {
  /** Assignments to properties, by the property's name. */
  readonly assigned = new Map<string, { object: unknown; value: unknown }[]>();
}

const WRAPPER_TYPES = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

function unwrap(node: ASTNode): ASTNode {
  let inner = node;
  while (WRAPPER_TYPES.has(inner.type) && isNode(inner.expression)) inner = inner.expression;
  return inner;
}

/** The names a pattern, or a name by itself, binds or assigns to. */
function boundNames(target: unknown): string[] {
  if (!isNode(target)) return [];
  switch (target.type) {
    case "Identifier":
      return [target.name as string];
    case "ObjectPattern":
      return nodes(target.properties).flatMap((entry) =>
        boundNames(entry.type === "ObjectProperty" ? entry.value : entry)
      );
    case "ArrayPattern":
      return nodes(target.elements).flatMap(boundNames);
    case "AssignmentPattern":
      return boundNames(target.left);
    case "RestElement":
      return boundNames(target.argument);
    case "TSParameterProperty":
      return boundNames(target.parameter);
    default:
      return [];
  }
}

/** The names a node binds or assigns to without saying what they are. */
function otherNames(node: ASTNode): string[] {
  if (FUNCTION_TYPES.has(node.type)) {
    const own = node.type === "FunctionDeclaration" ? [] : boundNames(node.id);
    return [...own, ...nodes(node.params).flatMap(boundNames)];
  }
  switch (node.type) {
    case "VariableDeclarator":
      return isPattern(node.id) || !isNode(node.init) ? boundNames(node.id) : [];
    case "ClassExpression":
      return boundNames(node.id);
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
      return boundNames(node.local);
    case "CatchClause":
      return boundNames(node.param);
    case "AssignmentExpression":
    case "ForInStatement":
    case "ForOfStatement":
      return boundNames(node.left);
    case "UpdateExpression":
      return boundNames(node.argument);
    default:
      return [];
  }
}

/** The value a declaration gives its name, if it says so. */
function declaredValue(node: ASTNode): ASTNode | null {
  if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") return node;
  return node.type === "VariableDeclarator" && !isPattern(node.id) && isNode(node.init)
    ? node.init
    : null;
}

function noteAssignedProperty(node: ASTNode, literals: Literals): void {
  if (node.type !== "AssignmentExpression") return;
  const target = unwrap(node.left as ASTNode);
  if (target.type !== "MemberExpression") return;
  const name = propertyName({ ...target, key: target.property });
  if (name === null) return;
  const values = literals.assigned.get(name) ?? [];
  values.push({ object: target.object, value: node.right });
  literals.assigned.set(name, values);
}

function literalsOf(program: ASTNode): Literals {
  const literals = new Literals();
  const pending = [program];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    for (const child of children(node)) pending.push(child);
    for (const name of otherNames(node)) literals.set(name, null);
    noteAssignedProperty(node, literals);
    const value = declaredValue(node);
    if (value === null) continue;
    for (const name of boundNames(node.id)) literals.set(name, literals.has(name) ? null : value);
  }
  return literals;
}

/** Names and properties followed to reach the literal behind a value. */
const MAX_LITERAL_HOPS = 10;

/** The literal that `value` stands for as the module was written, or `value`. */
function literalBehind(
  value: ASTNode,
  literals: Literals,
  hops: number = MAX_LITERAL_HOPS,
): ASTNode {
  let found: ASTNode | null | undefined = value;
  for (let left = hops; found && left > 0; left--) {
    found = unwrap(found);
    if (found.type === "Identifier") found = literals.get(found.name as string);
    else if (found.type === "MemberExpression") {
      const owner = literalBehind(found.object as ASTNode, literals, left - 1);
      const name = propertyName({ ...found, key: found.property });
      const entries = nodes(owner.properties);
      countLooked(1 + entries.length);
      found = entries.findLast((entry) =>
        entry.type === "ObjectProperty" && name !== null && propertyName(entry) === name
      )?.value as ASTNode | undefined;
    } else return found;
  }
  return value;
}

/** Globals that lead to code, to the runtime or to other modules. */
const GLOBAL_NAMES = new Set([
  "Bun",
  "Deno",
  "Function",
  "Object",
  "Reflect",
  "Worker",
  "eval",
  "module",
  "require",
]);

const HOST_NAMES = new Set(["global", "globalThis", "self", "window"]);

/** Properties of `process` that load code. Its others hold data. */
const PROCESS_LOADERS = new Set([
  "_linkedBinding",
  "binding",
  "dlopen",
  "getBuiltinModule",
  "mainModule",
]);

/** Names that every object has, and that lead further than its own properties. */
const INHERITED_NAMES = new Set([
  "__defineGetter__",
  "__defineSetter__",
  "__proto__",
  "constructor",
  "prototype",
]);

const FUNCTION_NAMES = new Set(["apply", "bind", "call"]);

/**
 * Something an expression can hold, as far as the module says it: what it
 * writes there (an object, a list, a function or a class), or a global. A
 * parameter, an import, the result of a call and plain values are left out.
 */
type Held = ASTNode | "capability" | "environment" | "host" | "process";

const NOTHING: ReadonlySet<Held> = new Set();
const CAPABILITY: ReadonlySet<Held> = new Set(["capability"]);

/** Works out what expressions hold, once for each of them. */
class HeldValues {
  private readonly known = new WeakMap<ASTNode, ReadonlySet<Held>>();
  private readonly leading = new WeakMap<ASTNode, boolean>();
  private readonly properties = new WeakMap<ASTNode, Map<string | null, ReadonlySet<Held>>>();

  constructor(private readonly literals: Literals) {}

  of(value: unknown): ReadonlySet<Held> {
    if (!isNode(value)) return NOTHING;
    const known = this.known.get(value);
    if (known !== undefined) return known;
    // Names that stand for each other hold nothing.
    this.known.set(value, NOTHING);
    const held = this.find(value);
    this.known.set(value, held);
    return held;
  }

  /** Whether `value` can hold a function, a class or a global that is worth following. */
  leads(value: unknown): boolean {
    for (const held of this.of(value)) {
      countLooked(1);
      if (typeof held === "string" ? held !== "environment" : this.contentLeads(held)) return true;
    }
    return false;
  }

  /** Whether `read` can be `process.env` or a variable in it. */
  readsEnvironment(read: ASTNode): boolean {
    return this.of(read).has("environment") ||
      (read.type === "MemberExpression" && this.of(read.object).has("environment"));
  }

  private contentLeads(written: ASTNode): boolean {
    if (written.type !== "ObjectExpression" && written.type !== "ArrayExpression") return true;
    const known = this.leading.get(written);
    if (known !== undefined) return known;
    this.leading.set(written, false);
    const leads = entriesOf(written).some((entry) => this.leads(contentOf(entry)));
    this.leading.set(written, leads);
    return leads;
  }

  private all(values: Iterable<unknown>): ReadonlySet<Held> {
    const all = new Set<Held>();
    for (const value of values) {
      const held = this.of(value);
      countLooked(1 + held.size);
      for (const one of held) all.add(one);
    }
    return all;
  }

  private find(value: ASTNode): ReadonlySet<Held> {
    countLooked(1);
    if (
      FUNCTION_TYPES.has(value.type) || value.type.startsWith("Class") ||
      value.type === "ObjectExpression" || value.type === "ArrayExpression"
    ) return new Set([value]);
    switch (value.type) {
      case "Identifier":
        return this.behindName(value.name as string);
      case "StringLiteral":
        // It can be the key of a later read.
        return INHERITED_NAMES.has(value.value as string) ? CAPABILITY : NOTHING;
      case "MemberExpression":
      case "OptionalMemberExpression":
        return this.property(value.object, propertyName({ ...value, key: value.property }));
      case "LogicalExpression":
        return this.all([value.left, value.right]);
      case "ConditionalExpression":
        return this.all([value.consequent, value.alternate]);
      case "AssignmentExpression":
        return this.of(value.right);
      case "SequenceExpression":
        return this.of(nodes(value.expressions).at(-1));
      case "AwaitExpression":
        return this.of(value.argument);
      default:
        return WRAPPER_TYPES.has(value.type) ? this.of(value.expression) : NOTHING;
    }
  }

  private behindName(name: string): ReadonlySet<Held> {
    if (this.literals.has(name)) return this.of(this.literals.get(name));
    if (name === "process") return new Set(["process"]);
    if (HOST_NAMES.has(name)) return new Set(["host"]);
    return GLOBAL_NAMES.has(name) ? CAPABILITY : NOTHING;
  }

  /** What the property `name` of `object` holds, without the properties next to it. */
  private property(object: unknown, name: string | null): ReadonlySet<Held> {
    const all = new Set<Held>();
    for (const owner of this.of(object)) {
      const held = typeof owner === "string"
        ? this.globalProperty(owner, name)
        : this.knownProperty(owner, name);
      countLooked(1 + held.size);
      for (const one of held) all.add(one);
    }
    return all;
  }

  private globalProperty(
    owner: Exclude<Held, ASTNode>,
    name: string | null,
  ): ReadonlySet<Held> {
    if (owner === "capability" || (name !== null && INHERITED_NAMES.has(name))) return CAPABILITY;
    if (owner === "environment") return NOTHING;
    if (name === null) return CAPABILITY;
    if (owner === "host") {
      if (name === "process") return new Set(["process"]);
      if (HOST_NAMES.has(name)) return new Set(["host"]);
      return GLOBAL_NAMES.has(name) ? CAPABILITY : NOTHING;
    }
    if (name === "env") return new Set(["environment"]);
    return PROCESS_LOADERS.has(name) ? CAPABILITY : NOTHING;
  }

  private knownProperty(owner: ASTNode, name: string | null): ReadonlySet<Held> {
    const answers = this.properties.get(owner) ?? new Map<string | null, ReadonlySet<Held>>();
    this.properties.set(owner, answers);
    const known = answers.get(name);
    if (known !== undefined) return known;
    answers.set(name, NOTHING);
    const held = this.writtenProperty(owner, name);
    answers.set(name, held);
    return held;
  }

  private writtenProperty(owner: ASTNode, name: string | null): ReadonlySet<Held> {
    const isData = owner.type === "ObjectExpression" || owner.type === "ArrayExpression";
    if (name !== null && (INHERITED_NAMES.has(name) || (!isData && FUNCTION_NAMES.has(name)))) {
      return CAPABILITY;
    }
    const entries = entriesOf(owner);
    countLooked(entries.length);
    const isList = owner.type === "ArrayExpression" &&
      !entries.some((entry) => isNode(entry) && entry.type === "SpreadElement");
    const own = isList && name !== null
      ? [entries[Number(name)]]
      : entries.filter((entry) => isList || mayBeNamed(entry, name));
    const values = own.filter((entry) => !isSpread(entry)).map(contentOf);
    for (const { object, value } of this.literals.assigned.get(name ?? "") ?? []) {
      countLooked(1);
      if (this.of(object).has(owner)) values.push(value);
    }
    const all = new Set(this.all(values));
    const spread = own.filter(isSpread).map((entry) => entry.argument);
    for (const source of [...spread, owner.superClass]) {
      for (const one of this.property(source, name)) all.add(one);
    }
    return all;
  }
}

function isSpread(entry: unknown): entry is ASTNode & { type: "SpreadElement" } {
  return isNode(entry) && entry.type === "SpreadElement";
}

/** What the module writes into an object, a list, a class or a function. */
function entriesOf(owner: ASTNode): unknown[] {
  if (owner.type === "ObjectExpression") return nodes(owner.properties);
  if (owner.type === "ArrayExpression") return owner.elements as unknown[];
  return owner.type.startsWith("Class") && isNode(owner.body)
    ? nodes(owner.body.body).filter((entry) => entry.static)
    : [];
}

function mayBeNamed(entry: unknown, name: string | null): boolean {
  if (!isNode(entry) || name === null || isSpread(entry)) return true;
  // The items of a list with a spread can be anywhere in it.
  if (!isNode(entry.key)) return true;
  const own = propertyName(entry);
  return own === null || own === name;
}

function contentOf(entry: unknown): unknown {
  if (!isNode(entry)) return null;
  if (isSpread(entry)) return entry.argument;
  return entry.type.endsWith("Property") ? entry.value : entry;
}

/**
 * `{ a: target } = o` for a read `o.a` that holds nothing worth following. The
 * analysis judges it like any such pattern.
 */
function unknownRead(target: ASTNode, value: ASTNode, held: HeldValues): [ASTNode, ASTNode] {
  const read = value.type === "LogicalExpression" && !held.leads(value.right)
    ? value.left as ASTNode
    : value;
  const name = unwrap(target);
  if (name.type !== "Identifier" || read.type !== "MemberExpression") return [target, value];
  const key = propertyName({ ...read, key: read.property });
  if ((key !== null && INHERITED_NAMES.has(key)) || held.leads(read)) return [target, value];
  const property = make("ObjectProperty", target, {
    // The analysis knows an index only as text in a pattern.
    key: key === null ? read.property : make("StringLiteral", target, { value: key }),
    value: name,
    computed: key === null,
    shorthand: false,
  });
  return [make("ObjectPattern", target, { properties: [property] }), read.object as ASTNode];
}

/**
 * What `...rest` receives, without what the pattern took. Null when the module
 * does not say exactly what is left.
 */
function restOf(source: Source, pattern: ASTNode, at: ASTNode): ASTNode | null {
  const isList = pattern.type === "ArrayPattern";
  const left = isList ? itemsLeft(source, pattern, at) : propertiesLeft(source, pattern, at);
  if (left === null) return null;
  return isList
    ? make("ArrayExpression", at, { elements: left })
    : make("ObjectExpression", at, { properties: left });
}

const spreadOf = (value: ASTNode, at: ASTNode) =>
  make("SpreadElement", at, { argument: copy(value) });

function itemsLeft(source: Source, pattern: ASTNode, at: ASTNode): unknown[] | null {
  const taken = (pattern.elements as unknown[]).length - 1;
  if (taken === 0) return [spreadOf(source.reference, at)];
  if (source.value.type !== "ArrayExpression") return null;
  const items = source.value.elements as Array<ASTNode | null>;
  countAdded(items.length);
  if (items.slice(0, taken).some((item) => item?.type === "SpreadElement")) return null;
  if (!source.named) return copy(items.slice(taken));
  if (items.some((item) => item?.type === "SpreadElement")) return null;
  return items.slice(taken).map((item, index) => item && readItem(source, taken + index, at));
}

function propertiesLeft(source: Source, pattern: ASTNode, at: ASTNode): ASTNode[] | null {
  const taken = nodes(pattern.properties).filter((entry) => entry.type === "ObjectProperty")
    .map(propertyName);
  if (taken.length === 0) return [spreadOf(source.reference, at)];
  if (source.value.type !== "ObjectExpression") return null;
  const written = nodes(source.value.properties);
  countAdded(written.length);
  // A property with an unknown name could be one that the pattern took.
  countLooked(taken.length * written.length);
  if (taken.includes(null) || written.some((entry) => propertyName(entry) === null)) return null;
  const left = written.filter((entry) => !taken.includes(propertyName(entry)));
  return source.named ? left.map((entry) => propertyNow(source, entry, at)) : copy(left);
}

/** A property of a named object, which can have changed since it was written. */
function propertyNow(source: Source, entry: ASTNode, at: ASTNode): ASTNode {
  const key = make("StringLiteral", at, { value: propertyName(entry) });
  const value = make("MemberExpression", at, {
    object: copy(source.reference),
    property: copy(key),
    computed: true,
  });
  return make("ObjectProperty", at, { key, value, computed: false, shorthand: false });
}

/** Pass on the rest, as the pattern it is when it cannot be written as reads. */
function takeRest(pattern: ASTNode, rest: ASTNode, source: Source, reads: Reads): void {
  const target = rest.argument as ASTNode;
  const value = restOf(source, pattern, rest);
  if (value !== null) return takeOut(target, value, reads);
  // The reads before this one already give the other names their values.
  const isList = pattern.type === "ArrayPattern";
  const entries = isList
    ? [...(pattern.elements as unknown[]).slice(0, -1).map(() => null), rest]
    : nodes(pattern.properties).map((entry) =>
      entry === rest ? rest : make("ObjectProperty", entry, {
        key: copy(entry.key),
        value: identifier(TEMPORARY_PREFIX, entry),
        computed: entry.computed,
        shorthand: false,
      })
    );
  const left = make(
    pattern.type,
    pattern,
    isList ? { elements: entries } : { properties: entries },
  );
  reads.give(left, copy(source.reference));
}

function readProperty(source: Source, property: ASTNode): ASTNode {
  const key = copy(property.key as ASTNode);
  return make("MemberExpression", property, {
    object: copy(source.reference),
    property: key,
    computed: property.computed === true || key.type !== "Identifier",
  });
}

function readItem(source: Source, index: number, at: ASTNode): ASTNode {
  return make("MemberExpression", at, {
    object: copy(source.reference),
    property: make("NumericLiteral", at, { value: index }),
    computed: true,
  });
}

/** Pass on what `target` takes out of `value`. */
function takeOut(target: ASTNode, value: ASTNode, reads: Reads): void {
  if (target.type === "AssignmentPattern") {
    takeOut(target.left as ASTNode, either(value, target.right as ASTNode), reads);
  } else if (target.type === "ArrayPattern") takeItems(target, sourceOf(value, reads), reads);
  else if (target.type === "ObjectPattern") takeProperties(target, sourceOf(value, reads), reads);
  else reads.give(target, value);
}

function takeItems(pattern: ASTNode, source: Source, reads: Reads): void {
  for (const [index, item] of (pattern.elements as Array<ASTNode | null>).entries()) {
    if (item === null) continue;
    if (item.type === "RestElement") {
      takeRest(pattern, item, source, reads);
    } else takeOut(item, readItem(source, index, item), reads);
  }
}

function takeProperties(pattern: ASTNode, source: Source, reads: Reads): void {
  for (const property of nodes(pattern.properties)) {
    if (property.type === "RestElement") {
      takeRest(pattern, property, source, reads);
    } else takeOut(property.value as ASTNode, readProperty(source, property), reads);
  }
}

class PatternWriter {
  private readonly held: HeldValues;
  private names = 0;

  constructor(private readonly literals: Literals) {
    this.held = new HeldValues(literals);
  }

  /** Names needed inside an expression, for each function around it. */
  private readonly hoisted: string[][] = [];

  private name(): string {
    return `${TEMPORARY_PREFIX}${++this.names}`;
  }

  private nameFor(value: ASTNode): string {
    const name = this.name();
    this.literals.set(name, value);
    return name;
  }

  write(node: ASTNode): ASTNode | ASTNode[] {
    const container = FUNCTION_TYPES.has(node.type) || node.type === "Program" ||
      node.type === "StaticBlock";
    if (container) this.hoisted.push([]);
    for (const [key, value] of Object.entries(node)) {
      if (SKIPPED_KEYS.has(key)) continue;
      if (isNode(value)) this.writeChild(node, key, value);
      else if (Array.isArray(value)) {
        node[key] = value.flatMap((item) => isNode(item) ? this.write(item) : [item]);
      }
    }
    const written = isTracked(node) ? this.writeTracked(node) : node;
    if (container) this.declareHoisted(node, this.hoisted.pop()!);
    if (node.type === "ExportNamedDeclaration") return this.writeExport(node);
    return written;
  }

  private writeChild(node: ASTNode, key: string, child: ASTNode): void {
    // As a statement of its own, an assignment needs no names outside it.
    if (
      node.type === "ExpressionStatement" && child.type === "AssignmentExpression" &&
      isPattern(child.left)
    ) {
      for (const part of ["left", "right"]) this.writeChild(child, part, child[part] as ASTNode);
      const body: ASTNode[] = [];
      takeOut(child.left as ASTNode, child.right as ASTNode, {
        literals: this.literals,
        keep: (value) => {
          const name = this.nameFor(value);
          body.push(declaration(child, "const", [this.declarator(name, value)]));
          return identifier(name, value);
        },
        give: (target, value) => {
          const expression = assign(...unknownRead(target, value, this.held));
          body.push(make("ExpressionStatement", target, { expression }));
        },
      });
      delete node.expression;
      Object.assign(node, block(node, body));
      return;
    }
    const written = this.write(child);
    // Only an export becomes several statements, and it is always in a list.
    node[key] = Array.isArray(written) ? block(child, written) : written;
  }

  private writeTracked(node: ASTNode): ASTNode {
    if (node.type === "VariableDeclaration") {
      node.declarations = nodes(node.declarations).flatMap((entry) =>
        isTrackedDeclarator(entry)
          ? this.declarators(entry.id as ASTNode, entry.init as ASTNode, node.kind)
          : [entry]
      );
      return node;
    }
    if (node.type === "AssignmentExpression") return this.writeAssignment(node);
    if (node.type === "CatchClause") {
      const name = this.name();
      const taken = this.declarators(node.param as ASTNode, identifier(name, node), "let");
      node.param = identifier(name, node);
      this.prepend(node.body as ASTNode, declaration(node, "let", taken));
      return node;
    }
    if (FUNCTION_TYPES.has(node.type)) return this.writeParameters(node);
    return this.writeLoop(node);
  }

  private declarator(name: string, init: ASTNode): ASTNode {
    return make("VariableDeclarator", init, { id: identifier(name, init), init });
  }

  private declarators(pattern: ASTNode, value: ASTNode, kind: unknown): ASTNode[] {
    const list: ASTNode[] = [];
    takeOut(pattern, value, {
      literals: this.literals,
      keep: (kept) => {
        const name = this.nameFor(kept);
        list.push(this.declarator(name, kept));
        return identifier(name, kept);
      },
      give: (target, read) => {
        const [id, init] = kind === "const" && !this.held.readsEnvironment(read)
          // A constant never gets another value, so its read can stay a read.
          ? [target, read]
          : unknownRead(target, read, this.held);
        list.push(make("VariableDeclarator", target, { id, init }));
      },
    });
    return list;
  }

  private writeAssignment(node: ASTNode): ASTNode {
    const expressions: ASTNode[] = [];
    const keep = (value: ASTNode) => {
      const name = this.nameFor(value);
      this.hoisted.at(-1)!.push(name);
      expressions.push(assign(identifier(name, value), value));
      return identifier(name, value);
    };
    const result = keep(node.right as ASTNode);
    takeOut(node.left as ASTNode, copy(result), {
      literals: this.literals,
      keep,
      give: (target, value) => expressions.push(assign(...unknownRead(target, value, this.held))),
    });
    return make("SequenceExpression", node, { expressions: [...expressions, result] });
  }

  private writeParameters(node: ASTNode): ASTNode {
    if (!isNode(node.body)) return node;
    const parameters = nodes(node.params);
    const first = parameters.findIndex(isTrackedParameter);
    const taken: ASTNode[] = [];
    node.params = parameters.map((parameter, index) => {
      // A later default can read what this parameter takes out.
      const moved = index >= first &&
        (parameter.type === "AssignmentPattern"
          ? !isPlainValue(parameter.right as ASTNode) || hasPattern(parameter)
          : hasPattern(parameter));
      if (!moved) return parameter;
      const name = this.name();
      const rest = parameter.type === "RestElement";
      const target = rest ? parameter.argument as ASTNode : parameter;
      taken.push(...this.declarators(target, identifier(name, parameter), "var"));
      const incoming = identifier(name, parameter);
      return rest ? make("RestElement", parameter, { argument: incoming }) : incoming;
    });
    this.prepend(this.functionBody(node), declaration(node, "var", taken));
    return node;
  }

  private writeLoop(node: ASTNode): ASTNode {
    const left = node.left as ASTNode;
    const pattern = loopPattern(node)!;
    const name = this.name();
    const right = node.right as ASTNode;
    const items = node.type === "ForOfStatement" && right.type === "ArrayExpression"
      ? nodes(right.elements).filter((item) => item.type !== "SpreadElement")
      : [];
    const value = anyOf([...copy(items), identifier(name, left)]);
    let statement: ASTNode;
    if (left.type === "VariableDeclaration") {
      statement = declaration(left, left.kind, this.declarators(pattern, value, left.kind));
    } else {
      statement = make("ExpressionStatement", left, {});
      this.writeChild(
        statement,
        "expression",
        make("AssignmentExpression", left, { operator: "=", left: pattern, right: value }),
      );
    }
    node.left = declaration(left, "const", [
      make("VariableDeclarator", left, { id: identifier(name, left), init: null }),
    ]);
    node.body = block(node, [statement, node.body as ASTNode]);
    return node;
  }

  /** `export const { a } = o` exports `a`, but not the names made up for it. */
  private writeExport(node: ASTNode): ASTNode | ASTNode[] {
    const declared = node.declaration;
    if (!isNode(declared) || declared.type !== "VariableDeclaration") return node;
    const names = nodes(declared.declarations).map((entry) => (entry.id as ASTNode).name)
      .filter((name): name is string => typeof name === "string");
    if (!names.some((name) => name.startsWith(TEMPORARY_PREFIX))) return node;
    const specifiers = names.filter((name) => !name.startsWith(TEMPORARY_PREFIX)).map((name) =>
      make("ExportSpecifier", node, {
        local: identifier(name, node),
        exported: identifier(name, node),
      })
    );
    return [
      declared,
      make("ExportNamedDeclaration", node, {
        declaration: null,
        specifiers,
        source: null,
      }),
    ];
  }

  private functionBody(node: ASTNode): ASTNode {
    const body = node.body as ASTNode;
    if (body.type === "BlockStatement") return body;
    const returned = block(body, [make("ReturnStatement", body, { argument: body })]);
    node.body = returned;
    node.expression = false;
    return returned;
  }

  private prepend(owner: ASTNode, statement: ASTNode): void {
    owner.body = [statement, ...nodes(owner.body)];
  }

  private declareHoisted(node: ASTNode, names: string[]): void {
    if (names.length === 0) return;
    const owner = FUNCTION_TYPES.has(node.type) ? this.functionBody(node) : node;
    this.prepend(
      owner,
      declaration(
        node,
        "var",
        names.map((name) =>
          make("VariableDeclarator", node, { id: identifier(name, node), init: null })
        ),
      ),
    );
  }
}

function assign(left: ASTNode, right: ASTNode): ASTNode {
  return make("AssignmentExpression", left, { operator: "=", left, right });
}

/** Give every node a position that follows the order in which the code now runs. */
function renumber(node: ASTNode, position: { next: number }): void {
  node.start = position.next++;
  for (const child of children(node)) renumber(child, position);
  node.end = position.next++;
}

/** Rewrite the tracked patterns of `program`, which this changes in place. */
export function writePatternsAsReads(program: ASTNode): void {
  addedNodes = 0;
  looked = 0;
  new PatternWriter(literalsOf(program)).write(program);
  renumber(program, { next: 0 });
}

/** `text` without the names made up here. */
export function hideTemporaryNames(text: string): string {
  return text.replaceAll(new RegExp(`${TEMPORARY_PREFIX}\\d+`, "g"), TEMPORARY_PREFIX);
}
