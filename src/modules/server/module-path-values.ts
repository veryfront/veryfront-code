/**
 * Finds the texts that flow into module addresses, computed imports and scripts.
 *
 * Works on compiled code and follows constants, parameters and properties of
 * one file, such as `names` in `names.map((name) => "/_vf_modules/" + name)`.
 * What code reads from elsewhere, such as the result of another call, stays unknown.
 *
 * @module modules/server/module-path-values
 */

import type { ASTNode } from "#veryfront/extensions/parser/index.ts";
import { SERVER_ONLY_EXPORTS } from "#veryfront/transforms/pipeline/stages/browser-server-exports-strip.ts";
import { ADDRESS_PART, joinFixedTexts, parseCode, readNextCode } from "./module-path-constants.ts";

/** Stands for a part of a text that the code does not name. */
const UNKNOWN = "\0";
/** Stands for any property or list item. */
export const ANY = "\x01any";
/** Stands for any item of a list, not for a property of an object. */
const ITEM = "\x01item";
/** Stands for any value of a list or a `Map`. The items of a `Map` are pairs. */
const VALUE = "\x01value";
/** Asks a list for a key of each item, which names only that item. */
const LIST_ROWS = "\x01rows";
/** Asks the same of a list or an object. */
const ALL_ROWS = "\x01allrows";
/** The start of such a key. */
const ROW = "\x01row:";
/** Stands for a row that does not exist. */
const NO_ROW = "\x01none";

const MAX_TEXTS = 1_000;
const MAX_STEPS = 200_000;
const MAX_DEPTH = 100;
/** How many addresses are put together for one file, and how much text in all. */
const MAX_ADDRESSES = 10_000;
const MAX_JOINED_LENGTH = 20_000_000;
const MAX_WRAPPERS = 5;
/** Methods such as `trim` are only run on a few short texts. */
const MAX_METHOD_TEXTS = 100;
const MAX_METHOD_TEXT = 200;
/** How many calls inside each other are told apart. */
const MAX_CALL_DEPTH = 5;
/** How many picked rows, such as `rows[index]`, are told apart for one value. */
const MAX_PICKS = 5;

/** Exports that only the server runs. */
const DATA_EXPORTS = [...SERVER_ONLY_EXPORTS, "generateMetadata"];
const ADDRESS = /\/_vf_modules\/[^\s"'`$\\<>?#]+/g;
const FUNCTION_TYPE = /^(?:Arrow)?Function(?:Expression|Declaration)?$|Method$/;
const BLOCK_TYPE = /^(?:Block|For|ForIn|ForOf|Switch)Statement$|^CatchClause$|^Class/;
/** Texts that cannot change which file an address names. All script extensions name the same. */
const NEUTRAL_TEXT = /^(?:\.[cm]?[jt]sx?)?(?:[?#].*)?$/s;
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
/** Methods that change the list or the map they belong to. */
const CHANGING_METHODS = new Set([
  "add",
  "clear",
  "copyWithin",
  "delete",
  "fill",
  "pop",
  "push",
  "reverse",
  "set",
  "shift",
  "sort",
  "splice",
  "unshift",
]);
/** Methods that return the object they are given. */
const SAME_OBJECT_METHODS = new Set(["assign", "freeze", "preventExtensions", "seal"]);
/** The parts of an expression that it can stand for. */
const VALUE_PARTS: Readonly<Record<string, readonly string[]>> = {
  AssignmentExpression: ["right"],
  AwaitExpression: ["argument"],
  ConditionalExpression: ["consequent", "alternate"],
  LogicalExpression: ["left", "right"],
  ParenthesizedExpression: ["expression"],
  SpreadElement: ["argument"],
};
const ITEM_METHODS = new Set(["find", "at", "pop", "shift"]);
/** Methods of a text. A name that is empty or left out counts as missing after them, too. */
const TEXT_METHODS = new Set([
  "concat",
  "normalize",
  "padEnd",
  "padStart",
  "replace",
  "replaceAll",
  "slice",
  "substring",
  "toLowerCase",
  "toString",
  "toUpperCase",
  "trim",
  "trimEnd",
  "trimStart",
]);

/** An imported value. The path starts with the name of the export. */
export interface TextSource {
  specifier: string;
  path: readonly string[];
}

/** The texts that a value can have, and the imported values that it can hold. */
export interface Texts {
  texts: ReadonlySet<string>;
  sources: readonly TextSource[];
  /** Whether the value can be missing, such as `null`. A default then takes its place. */
  canBeEmpty?: boolean;
  /** Whether the value can be a number, so that `+` can add it to another one. */
  canBeNumber?: boolean;
  /** Whether the value is either unknown or a single default. */
  isDefault?: boolean;
  /** The picked rows that the value comes from. */
  picks?: readonly Pick[];
}

/** An expression such as `rows[index]`, which can stand for each of the rows. */
interface Pick {
  node: ASTNode;
  object: ASTNode | undefined;
  context: CallContext | null;
}

/** Reads a pick as one of its rows. */
interface FixedPick {
  id: number;
  depth: number;
  node: ASTNode;
  row: string;
  parent: FixedPick | null;
}

const NONE: Texts = Object.freeze({ texts: new Set<string>(), sources: [] });
const EMPTY: Texts = Object.freeze({ ...NONE, canBeEmpty: true });
/** The row of another list. */
const OTHER_ROW: Texts = Object.freeze({ ...NONE });
const NOT_KNOWN: Texts = Object.freeze({ texts: new Set([UNKNOWN]), sources: [] });

export interface ModulePathValues {
  /** Whole module addresses that the code puts together. */
  completed: readonly string[];
  /** Addresses in browser code, with the fixed texts that constants hold and calls pass. */
  passed: readonly string[];
  /** Paths that `import()` gets. */
  importPaths: readonly string[];
  /** Script elements with the texts that they can hold. */
  scripts: readonly string[];
  /** Imported values that are a part of a script. */
  textSources: readonly TextSource[];
}

export const NO_MODULE_PATHS: ModulePathValues = Object.freeze({
  completed: [],
  passed: [],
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
  /** Default values, and how much of the path leads to each. */
  defaults?: readonly { value: ASTNode | undefined; depth: number }[];
}

/** A place that calls a function, and how to read what it passes. */
interface FunctionCall {
  node: ASTNode;
  owner: ASTNode;
  /** The list whose items the function gets. */
  list?: ASTNode;
  /** The only item that is read. */
  row?: string;
  /** The hook of the state that the function updates. */
  state?: ASTNode;
  read(index: number, path: Path): Texts;
}

/** A test, and whether it has to be true for some code to run. */
type Guard = readonly [test: ASTNode, isTrue: boolean];

/** The call that a function is read for, so that the values of other calls stay out. */
interface CallContext {
  id: number;
  depth: number;
  call: FunctionCall;
  parent: CallContext | null;
}

/** The values that a state gets. */
interface States {
  own: readonly (ASTNode | undefined)[];
  updates: readonly ASTNode[];
  /** Whether the file shows all of them. */
  isKnown: boolean;
}

/** The calls that a text is read for, each inside the next one. */
type Callers = readonly FunctionCall[];

/**
 * What a call leaves of the name of a file. The file does not show a passed or an open one.
 * A passed one comes from the call or from an event. A blank one is empty or left out.
 */
type Name = "passed" | "open" | "fixed" | "blank";

/** The parts of an object or a list. */
interface Items {
  all: readonly ASTNode[];
  named: ReadonlyMap<string, readonly ASTNode[]>;
  /** Parts that can have any name. */
  unnamed: readonly ASTNode[];
  spreads: readonly ASTNode[];
}

interface Binding {
  /** Declared outside of all functions and blocks. */
  isShared: boolean;
  sources: ValueSource[];
  references: ASTNode[];
  /** Whether code changes the value in a way that is not read. */
  isChanged?: boolean;
  /** Whether code changes the items of the value. */
  hasChangedItems?: boolean;
  /** Whether the value can only be an object that is created for this name. */
  isOwnObject?: boolean;
  /** Keys whose values are changed. */
  heldKeys?: Set<string>;
  /** Whether the value is a script element. */
  isScript?: boolean;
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

/** Whether this is a function that starts with `"use server"`. */
function isServerAction(node: ASTNode): boolean {
  return isFunction(node) &&
    children(child(node, "body"), "directives")
      .some((directive) => child(directive, "value")?.value === "use server");
}

function isUndefined(node: ASTNode): boolean {
  return (isType(node, "UnaryExpression") && node.operator === "void") ||
    (isType(node, "Identifier") && node.name === "undefined");
}

/** Whether a value is left out: `null`, `undefined` or `false`, which can be written as `!1`. */
function isLeftOut(node: ASTNode): boolean {
  if (isUndefined(node) || isType(node, "NullLiteral")) return true;
  return isType(node, "UnaryExpression")
    ? node.operator === "!" && child(node, "argument")?.value === 1
    : isType(node, "BooleanLiteral") && node.value === false;
}

/** Choose the name that says most about what a value can be. */
function chooseName(names: readonly Name[]): Name {
  return (["passed", "open", "fixed"] as const).find((name) => names.includes(name)) ?? "blank";
}

function isEmptyList(node: ASTNode): boolean {
  return isType(node, "ArrayExpression") && children(node, "elements").length === 0;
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

/** Whether a key asks for rows or names one. */
function isRowKey(key: string | undefined): key is string {
  return key === LIST_ROWS || key === ALL_ROWS || (key?.startsWith(ROW) ?? false);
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
    if (isInQuery) continue;
    const isNeutral = texts.every((text) => NEUTRAL_TEXT.test(text));
    const hasChoice = texts.length > 1 || part.canBeEmpty ||
      (texts.length > 0 && part.sources.length > 0);
    if (!isNeutral && hasChoice) choices.push(part);
    isInQuery = texts.every((text) => /[?#]/.test(text));
  }
  return choices;
}

function isMissing({ texts, sources, canBeEmpty }: Texts): boolean {
  return texts.size + sources.length === 0 && canBeEmpty === true;
}

function callTextMethod(
  text: string,
  name: string,
  values: readonly (ASTNode | undefined)[],
): string | null {
  const method: unknown = Reflect.get(String.prototype, name);
  try {
    const result: unknown = typeof method === "function"
      ? Reflect.apply(method, text, values.map((item) => item?.value))
      : null;
    return typeof result === "string" ? result : null;
  } catch {
    return null; // Such as `normalize("x")`.
  }
}

/** Call a method on each text. Null when a result is not a short text. */
function callTextMethods(
  texts: ReadonlySet<string>,
  name: string,
  values: readonly (ASTNode | undefined)[],
): Set<string> | null {
  const results = new Set<string>();
  for (const text of texts) {
    const result = callTextMethod(text, name, values);
    if (result === null || result.length > MAX_METHOD_TEXT) return null;
    results.add(result);
  }
  return results;
}

/** Whether a value is empty or left out. */
function isBlank(value: Texts): boolean {
  return isMissing(value) || (value.sources.length === 0 && value.texts.size === 1 &&
    value.texts.has(""));
}

/** Whether a value can be a text that the file does not show. */
function isOpen(value: Texts): boolean {
  if (value.sources.length > 0 || value.texts.size >= MAX_TEXTS) return true;
  return value.texts.size === 0
    ? !isMissing(value)
    : [...value.texts].some((text) => text.includes(UNKNOWN));
}

/** Whether a default can take the place of a value. */
function canUseDefault({ texts, sources, canBeEmpty }: Texts): boolean {
  return canBeEmpty || texts.size === 0 || sources.length > 0 ||
    [...texts].some((text) => text.includes(UNKNOWN));
}

function useDefault(value: Texts, other: Texts): Texts {
  const isUnknown = value.sources.length === 0 &&
    [...value.texts].every((text) => text === UNKNOWN);
  return {
    ...merge([value, other]),
    canBeEmpty: other.canBeEmpty,
    isDefault: isUnknown && other.texts.size === 1 && !other.canBeEmpty,
  };
}

function mergePicks(values: readonly Texts[]): readonly Pick[] | undefined {
  const picks = new Map<ASTNode, Pick>();
  for (const value of values) {
    for (const pick of value.picks ?? []) {
      if (picks.size < MAX_PICKS) picks.set(pick.node, pick);
    }
  }
  return picks.size > 0 ? [...picks.values()] : undefined;
}

function merge(all: readonly Texts[]): Texts {
  const values = all.filter((value) => value !== OTHER_ROW);
  if (values.length <= 1) return values[0] ?? all[0] ?? NONE;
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
  return {
    texts,
    sources,
    // A value that is not known counts as a missing one.
    canBeEmpty: values.some((value) =>
      value.canBeEmpty || value.texts.size + value.sources.length === 0
    ),
    canBeNumber: values.some((value) => value.canBeNumber),
    picks: mergePicks(values),
  };
}

/** The names, functions and values of one file. */
export class CodeValues {
  readonly #parents = new Map<ASTNode, ASTNode>();
  readonly #scopes = new Map<ASTNode, Scope>();
  /** Keeps long chains such as `a.b.c` from being walked once per name. */
  readonly #nearest = new Map<ASTNode, Scope>();
  readonly #returns = new Map<ASTNode, (ASTNode | undefined)[]>();
  readonly #leftSwitches = new Set<ASTNode>();
  readonly #exports = new Map<string, ASTNode>();
  readonly #reexports: { specifier: string; name: string; from: string }[] = [];
  readonly #known = new Map<ASTNode, Map<string, Texts>>();
  readonly #active = new Set<string>();
  readonly #ids = new Map<ASTNode, number>();
  readonly #joins: ASTNode[] = [];
  readonly #calls: ASTNode[] = [];
  readonly #assignments: ASTNode[] = [];
  /** What other changes than `name = value` change, such as `name += value`. */
  readonly #changes: ASTNode[] = [];
  /** Names of properties that code changes in an object that is not known. */
  readonly #changedKeys = new Set<string>();
  /** Each use of `this`. */
  readonly #selves: ASTNode[] = [];
  #changeSteps = 0;
  /** Expressions whose changes are found. The value says whether their items change too. */
  readonly #changedParts = new Map<ASTNode, boolean>();
  readonly #items = new Map<ASTNode, Items>();
  readonly #contexts = new Map<string, CallContext>();
  readonly #functionCalls = new Map<ASTNode, FunctionCall[]>();
  readonly #browserCalls = new Map<ASTNode, readonly FunctionCall[]>();
  readonly #states = new Map<ASTNode, States>();
  readonly #methodCalls = new Map<Binding, Map<string, ASTNode[]>>();
  readonly #joinOwners = new Map<ASTNode, readonly ASTNode[]>();
  readonly #passedOwners = new Map<ASTNode, readonly ASTNode[]>();
  readonly #judged = new Map<ASTNode, Map<number, Name>>();
  /** Whether other code can call each function, and whether it calls itself. */
  readonly #otherUses = new Map<ASTNode, boolean>();
  readonly #selfCalls = new Map<ASTNode, boolean>();
  readonly #guards = new Map<ASTNode, readonly Guard[]>();
  /** The statements of each block that can end it early. */
  readonly #endings = new Map<ASTNode, ASTNode[]>();
  /** The state that each function updates. */
  readonly #updates = new Map<ASTNode, ASTNode>();
  #judging = 0;
  #callers = 0;
  #fixedTexts = 0;
  #context: CallContext | null = null;
  readonly #fixedPicks = new Map<string, FixedPick>();
  /** The declaration at the top of the file that holds each part of the code. */
  readonly #declarations = new Map<ASTNode, ASTNode>();
  /** Declarations that only the data functions of a page use. Browsers never run them. */
  readonly #serverNodes = new Set<ASTNode>();
  #dataDeclarations: ReadonlySet<ASTNode> = new Set();
  readonly #samePicks = new Map<Binding, Map<Binding, ASTNode>>();
  #fixedPick: FixedPick | null = null;
  #steps = 0;
  #joinedLength = 0;
  readonly #code: string;
  /** Counts values that were left out because they use themselves. */
  #cycles = 0;

  private constructor(program: ASTNode, code: string) {
    this.#code = code;
    this.#index(program);
  }

  /** Null when the code is too large or cannot be parsed. */
  static async parse(code: string): Promise<CodeValues | null> {
    const program = await parseCode(code);
    return program && CodeValues.from(program, code);
  }

  /** Null when the code is too deeply nested. */
  static from(program: ASTNode, code: string): CodeValues | null {
    try {
      return new CodeValues(program, code);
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
      if (this.#isDataCode(node)) continue;
      for (const text of this.#read(node, []).texts) {
        if (++texts > MAX_ADDRESSES) return addresses;
        for (const [address] of text.matchAll(ADDRESS)) {
          if (!address.includes(UNKNOWN)) addresses.add(address);
        }
      }
    }
    return addresses;
  }

  /** Write constants, and per call the fixed texts it passes, into the addresses that use them. */
  #inlinePassed(): string[] {
    if (this.#steps > MAX_STEPS) this.#known.clear();
    this.#steps = 0;
    const passed = new Set<string>();
    let length = 0;
    for (const join of this.#joins) {
      if (this.#isDataCode(join)) continue;
      const parts = this.#listVariables(join);
      passed.add(this.#inlineTexts(join, this.#listFixedParts(join, [])));
      if (passed.size > MAX_ADDRESSES) break;
      for (const calls of this.#listCallers(parts.flatMap((part) => this.#listOwners(part)))) {
        length += join.end! - join.start!;
        for (const text of this.#inlineNames(join, calls)) {
          length += text.length;
          if (length > MAX_JOINED_LENGTH || passed.size > MAX_ADDRESSES) break;
          passed.add(text);
        }
        if (length > MAX_JOINED_LENGTH || passed.size > MAX_ADDRESSES) break;
      }
    }
    passed.delete("");
    return [...passed];
  }

  /** Write what a call passes into an address, once for each name that it can choose. */
  *#inlineNames(join: ASTNode, calls: Callers): Generator<string> {
    const context = this.#getInnerContext(calls);
    if (!context || this.#isIncomplete(join, calls) || this.#isSkipped(join, context)) return;
    const fixed = this.#listFixedParts(join, calls);
    const nodes = new Set(fixed.map(([node]) => node));
    const names = this.#listNames(join, nodes);
    const outer = this.#context;
    this.#context = context;
    try {
      const found = names.map((name) => this.#judge(name));
      if (names.length === 0 || found.includes("passed") || found.includes("open")) {
        const hasBlank = found.includes("blank") || fixed.some(([, text]) => text === "");
        const isLeftOut = hasBlank && this.#judgeInputs(join) === "blank";
        if (!isLeftOut) yield this.#inlineTexts(join, fixed);
        return;
      }
      // Such as `name` in `[file].map((name) => …)` without a file.
      if (names.some((name) => name && this.#judgeInputs(name) === "blank")) return;
      yield* this.#inlineChoices(join, fixed, names);
    } finally {
      this.#context = outer;
    }
  }

  /** Whether other calls, which are read on their own, say more about an address. */
  #isIncomplete(join: ASTNode, calls: Callers): boolean {
    const owners = [
      ...this.#listVariables(join).flatMap((part) => this.#listOwners(part)),
      ...calls.flatMap((call) => this.#listPassedOwners(call.node)),
    ];
    // A call can only pass values of the calls around it.
    const isMixed = calls.some((call, at) =>
      this.#listPassedOwners(call.node).some((owner) =>
        calls.slice(0, at).some((inner) => inner.owner === owner)
      )
    );
    return isMixed ||
      owners.some((owner) =>
        !calls.some((call) => call.owner === owner) && this.#hasOnlyKnownCalls(owner)
      );
  }

  /** Whether a function only runs for calls that are read, and not for an event or a list. */
  #hasOnlyKnownCalls(owner: ASTNode): boolean {
    return this.#findBrowserCalls(owner).length > 0 && !this.#hasOtherUses(owner) &&
      !this.#callsItself(owner);
  }

  /** Whether other code can call a function. */
  #hasOtherUses(owner: ASTNode): boolean {
    let isUsed = this.#otherUses.get(owner);
    if (isUsed === undefined) {
      const known = new Set(this.#findCalls(owner).map(({ node }) => node));
      isUsed = this.#findUses(owner).some((use) => {
        const user = this.#parents.get(use);
        if (use === owner || !user || known.has(user)) return false;
        const isName = isType(user, "VariableDeclarator", "FunctionDeclaration") ||
          (isType(user, "AssignmentExpression") && user.right === use);
        return !isName && this.#isUse(use);
      });
      this.#otherUses.set(owner, isUsed);
    }
    return isUsed;
  }

  #callsItself(owner: ASTNode): boolean {
    let isRepeated = this.#selfCalls.get(owner);
    if (isRepeated === undefined) {
      isRepeated = this.#findCalls(owner).some(({ node }) => this.#isInside(node, owner));
      this.#selfCalls.set(owner, isRepeated);
    }
    return isRepeated;
  }

  #isInside(node: ASTNode, owner: ASTNode): boolean {
    return node.start! >= owner.start! && node.end! <= owner.end!;
  }

  /** Write an address for each of the fixed names that a call can choose. */
  *#inlineChoices(
    join: ASTNode,
    fixed: readonly [ASTNode, string | undefined][],
    names: readonly (ASTNode | undefined)[],
  ): Generator<string> {
    const texts = names.map((name) =>
      name
        ? [...this.#read(name, []).texts].filter((text) =>
          !text.includes(UNKNOWN) && ADDRESS_PART.test(text)
        )
        : []
    );
    // Two choices can belong together, so that some pairs of them never load.
    if (texts.filter((choice) => choice.length !== 1).length > 1) return;
    const count = Math.max(...texts.map((choice) => choice.length));
    // A name that some calls leave out does not belong to every folder.
    const canBeLeftOut = names.some((name, at) =>
      texts[at]!.length === 1 && name && this.#read(name, []).canBeEmpty
    );
    if (count > 1 && canBeLeftOut) return;
    for (let index = 0; index < count; index++) {
      const chosen = names.map((name, at): [ASTNode, string | undefined] => [
        name!,
        texts[at]!.length === 1 ? texts[at]![0] : texts[at]![index],
      ]);
      yield this.#inlineTexts(join, [...fixed, ...chosen]);
    }
  }

  /** Whether calls do not get to some code, such as `load(file)` in `file && load(file)`. */
  #isSkipped(node: ASTNode, context: CallContext | null): boolean {
    const isSkipped = this.#readIn(
      context,
      () =>
        this.#listGuards(node).some(([test, isTrue]) =>
          ++this.#steps > MAX_STEPS || (isTrue ? this.#isNever(test) : this.#isAlways(test))
        ),
    );
    return isSkipped || (context !== null && this.#isSkipped(context.call.node, context.parent));
  }

  /** List the tests around some code, and whether each has to be true for it to run. */
  #listGuards(node: ASTNode): readonly Guard[] {
    const known = this.#guards.get(node);
    if (known) return known;
    const guards: Guard[] = [];
    let part = node;
    for (let user = this.#parents.get(part); user; user = this.#parents.get(part)) {
      if (isType(user, "LogicalExpression") && user.operator === "&&" && user.right === part) {
        guards.push([child(user, "left")!, true]);
      } else if (isType(user, "ConditionalExpression", "IfStatement") && user.test !== part) {
        guards.push([child(user, "test")!, user.consequent === part]);
      } else if (isType(user, "BlockStatement")) {
        guards.push(...this.#listEndings(user, part));
      }
      part = user;
    }
    this.#guards.set(node, guards);
    return guards;
  }

  /** List the tests in a block that end it before some code. */
  #listEndings(block: ASTNode, end: ASTNode): Guard[] {
    if (isType(end, "FunctionDeclaration")) return []; // It can run before.
    let endings = this.#endings.get(block);
    if (!endings) {
      endings = children(block, "body").filter((item) => {
        const then = isType(item, "IfStatement") ? child(item, "consequent") : undefined;
        const last = isType(then, "BlockStatement") ? children(then, "body").at(-1) : then;
        return isType(last, "ReturnStatement", "ThrowStatement");
      }) as ASTNode[];
      this.#endings.set(block, endings);
    }
    return endings.filter((item) => item.start! < end.start!)
      .map((item) => [child(item, "test")!, false]);
  }

  /** Whether a test only lets a name through that this call leaves out. */
  #isNever(test: ASTNode | undefined): boolean {
    if (!test) return false;
    if (isType(test, "UnaryExpression") && test.operator === "!") {
      return this.#isAlways(child(test, "argument"));
    }
    if (isType(test, "LogicalExpression")) {
      const parts = [child(test, "left"), child(test, "right")].map((part) => this.#isNever(part));
      return test.operator === "&&" ? parts.includes(true) : !parts.includes(false);
    }
    const source = isType(test, "Identifier", "MemberExpression")
      ? this.#findRoot(test)?.sources.find(({ owner }) => owner)
      : undefined;
    let context = source ? this.#context : null;
    while (context && context.call.owner !== source!.owner) context = context.parent;
    return context !== null && isBlank(this.#read(test, [])) &&
      !this.#callsItself(context.call.owner) && !this.#canBeFilled(test, source!, context.call);
  }

  /** Whether other code can fill what a test reads, such as `ref.current` for a passed ref. */
  #canBeFilled(test: ASTNode, source: ValueSource, call: FunctionCall): boolean {
    if (!isMember(test)) return false;
    const object = child(test, "object")!;
    const isProps = source.path.length === 0 && !isMember(object) &&
      ELEMENT_FACTORIES.has(this.#readCalled(call.node) ?? "");
    const passed = this.#findFixedArgument(object, source, call);
    return !isProps && !isType(passed || undefined, "ObjectExpression");
  }

  #isAlways(test: ASTNode | undefined): boolean {
    if (!test) return false;
    if (isType(test, "UnaryExpression") && test.operator === "!") {
      return this.#isNever(child(test, "argument"));
    }
    if (!isType(test, "LogicalExpression")) return false;
    const parts = [child(test, "left"), child(test, "right")].map((part) => this.#isAlways(part));
    return test.operator === "||" ? parts.includes(true) : !parts.includes(false);
  }

  #getInnerContext(calls: Callers): CallContext | null {
    let context: CallContext | null = null;
    for (const call of calls.toReversed()) {
      context = this.#getContext(call, context);
      if (!context) return null;
    }
    return context;
  }

  /** Write fixed texts into an address. Empty when there are none, or it is no address. */
  #inlineTexts(join: ASTNode, fixed: readonly [ASTNode, string | undefined][]): string {
    let inlined = "";
    let end = join.start ?? 0;
    for (const [node, text] of fixed.toSorted(([a], [b]) => a.start! - b.start!)) {
      if (text === undefined) return ""; // The code does not load anything without this part.
      const isInTemplate = isType(this.#parents.get(node), "TemplateLiteral");
      const start = node.start! - (isInTemplate ? 2 : 0); // `${`
      inlined += this.#code.slice(end, start) + (isInTemplate ? text : `"${text}"`);
      end = node.end! + (isInTemplate ? 1 : 0);
    }
    if (!inlined) return "";
    const next = readNextCode(this.#code, join.end!);
    const address = joinFixedTexts(inlined + this.#code.slice(end, join.end!) + next);
    return address.includes("/_vf_modules/") ? address : "";
  }

  /** List the parts of an address before its query that are not fixed. */
  #listNames(join: ASTNode, fixed: ReadonlySet<ASTNode>): (ASTNode | undefined)[] {
    const parts = this.#listLeaves(join, fixed);
    const end = parts.findIndex((part) => typeof part === "string" && /[?#]/.test(part));
    return parts.slice(0, end < 0 ? undefined : end)
      .filter((part) =>
        typeof part !== "string" && !(part && fixed.has(part))
      ) as (ASTNode | undefined)[];
  }

  /** Judge a part of an address for one call. */
  #judge(node: ASTNode | undefined): Name {
    if (!node) return "fixed";
    return this.#judgeOnce(node, () => this.#judgeValue(node));
  }

  #judgeOnce(node: ASTNode, judge: () => Name): Name {
    const key = this.#context?.id ?? 0;
    let known = this.#judged.get(node);
    if (!known) this.#judged.set(node, known = new Map());
    let name = known.get(key);
    if (!name) {
      if (++this.#steps > MAX_STEPS || this.#judging >= MAX_DEPTH) return "blank";
      known.set(key, "blank"); // A value can use itself.
      this.#judging++;
      name = judge();
      this.#judging--;
      known.set(key, name);
    }
    return name;
  }

  #judgeValue(node: ASTNode): Name {
    const value = this.#read(node, []);
    if (isBlank(value) || isEmptyList(node) || this.#steps > MAX_STEPS) return "blank";
    if (!isOpen(value)) return "fixed";
    const binding = isType(node, "Identifier") ? this.#find(node) : undefined;
    const hook = binding && this.#findStateHook(binding);
    if (hook) return this.#judgeState(hook);
    const choices = this.#listChoices(node);
    return choices ? this.#judgeAll(choices) : this.#judgeInputs(node);
  }

  #judgeAll(nodes: readonly (ASTNode | undefined)[]): Name {
    return chooseName(nodes.map((node) => this.#judge(node)));
  }

  /** Find `useState(…)` for `name` in `const [name, setName] = useState(…)`. */
  #findStateHook({ sources: [source, other] }: Binding): ASTNode | undefined {
    const hook = source?.value;
    const isState = !other && !source?.owner && source?.path[0] === "0" && isCall(hook) &&
      /^use(?:State|Reducer)$/.test(this.#readCalled(hook) ?? "");
    return isState ? hook : undefined;
  }

  /** Judge the first value of a state and those that it is set to. */
  #judgeState(hook: ASTNode): Name {
    const { own, updates, isKnown } = this.#listStates(hook);
    if (!isKnown) return "passed";
    return this.#judgeOnce(hook, () => {
      const [start, ...others] = own;
      const first = this.#judge(start);
      // An update such as `page + 1` uses the state itself.
      this.#judged.get(hook)!.set(this.#context?.id ?? 0, first);
      for (const update of updates) this.#updates.set(this.#findFunction(update) ?? update, hook);
      return chooseName([first, this.#judgeAll([...others, ...updates])]);
    });
  }

  /**
   * Judge a value by the parameters it is made of, whatever the code does with them. It is
   * blank when the call leaves out one of them and passes nothing unknown for the others.
   */
  #judgeInputs(node: ASTNode): Name {
    let name: Name = "open";
    const seen = new Set<ASTNode | Binding>();
    const nodes = [...eachChild(node)];
    if (isType(node, "Identifier")) nodes.push(node);
    for (let next = nodes.pop(); next; next = nodes.pop()) {
      if (seen.has(next)) continue;
      if (++this.#steps > MAX_STEPS) return "blank";
      seen.add(next);
      const binding = this.#findInput(next);
      const input = this.#judgeInput(next, binding, seen);
      if (input === "passed") return input;
      if (input === "blank") name = input;
      if (input) continue;
      nodes.push(...eachChild(next));
      if (!binding || seen.has(binding)) continue;
      seen.add(binding);
      nodes.push(...this.#listOrigins(binding, seen));
    }
    return name;
  }

  /** Find the binding of a name that belongs to a function. */
  #findInput(node: ASTNode): Binding | undefined {
    const binding = isType(node, "Identifier") && this.#isUse(node) ? this.#find(node) : undefined;
    return binding?.isShared && !binding.isChanged && !binding.hasChangedItems
      ? undefined
      : binding;
  }

  /** Judge a choice, a state or a parameter. Undefined for a value that has its own inputs. */
  #judgeInput(
    node: ASTNode,
    binding: Binding | undefined,
    seen: ReadonlySet<ASTNode | Binding>,
  ): Name | undefined {
    if (isType(node, "ConditionalExpression", "LogicalExpression")) {
      return this.#judgeAll(this.#listChoices(node)!);
    }
    if (!binding) return undefined;
    const hook = this.#findStateHook(binding);
    // The parts of a state depend on all that it is set to.
    if (hook) {
      return this.#findMember(node) === node || !this.#listStates(hook).isKnown
        ? this.#judgeState(hook)
        : undefined;
    }
    const source = binding.sources.find(({ owner }) => owner);
    return source && this.#judgeParameter(node, source, seen);
  }

  #judgeParameter(
    node: ASTNode,
    source: ValueSource,
    seen: ReadonlySet<ASTNode | Binding>,
  ): Name | undefined {
    const member = this.#findMember(node);
    const values = [node, member].map((part) => this.#read(part, []));
    if (values.some(isBlank)) return "blank";
    if (!isOpen(values[1]!)) return "fixed";
    let context = this.#context;
    while (context && context.call.owner !== source.owner) context = context.parent;
    if (context) return this.#judgePassed(member, source, context);
    const hook = this.#updates.get(source.owner!);
    // An update gets the state before it, and an action can be anything.
    if (hook) return source.index === 0 ? this.#judgeState(hook) : "passed";
    // What a function gets inside a value depends on the call that is part of the value.
    if (seen.has(source.owner!)) return undefined;
    return this.#listCallParts(source.owner!) ? undefined : "passed";
  }

  /** Judge what a call passes for a parameter. */
  #judgePassed(node: ASTNode, source: ValueSource, { call, parent }: CallContext): Name {
    const value = this.#findFixedArgument(node, source, call);
    if (!value) return value === undefined ? "blank" : "passed";
    const outer = this.#context;
    this.#context = parent;
    try {
      const name = this.#judge(value);
      return name === "open" ? "passed" : name;
    } finally {
      this.#context = outer;
    }
  }

  /** Find `item.meta.file` for `item`, without the method in `item.file.trim()`. */
  #findMember(node: ASTNode): ASTNode {
    const member = this.#parents.get(node);
    if (!isMember(member) || member.object !== node) return node;
    const user = this.#parents.get(member);
    return isCall(user) && user.callee === member ? node : this.#findMember(member);
  }

  /**
   * List what the parameters of a function depend on: what its calls pass, or `file` in
   * `load(file).then((data) => …)`. Undefined when nothing shows it, as for an event.
   */
  #listCallParts(owner: ASTNode): ASTNode[] | undefined {
    const calls = this.#findCalls(owner).map(({ node }) => node);
    const around = this.#parents.get(owner);
    const [first, name] = children(around, "arguments");
    // The compiler writes `setName(load, "load")`.
    const isNamed = first === owner && isType(name, "StringLiteral");
    const isPassed = isCall(around) && around.callee !== owner && !isNamed &&
      !ELEMENT_FACTORIES.has(this.#readCalled(around) ?? "");
    if (isPassed) calls.push(around);
    else if (this.#hasOtherUses(owner)) return undefined;
    if (calls.length === 0) return undefined;
    return calls.flatMap((call) => [child(call, "callee"), ...children(call, "arguments")])
      .filter((part) => part !== undefined && part !== owner) as ASTNode[];
  }

  /** List the values that a name gets, also later, and the lists whose items it stands for. */
  #listOrigins(binding: Binding, seen: ReadonlySet<ASTNode | Binding>): ASTNode[] {
    const values = binding.sources.flatMap(({ value, owner }) => {
      const list = owner && this.#findCalls(owner).find((call) => call.list)?.list;
      const calls = owner && !seen.has(owner) ? this.#listCallParts(owner) ?? [] : [];
      return [value, list, ...calls].filter((item) => item !== undefined);
    });
    const hook = this.#findStateHook(binding);
    if (hook) {
      const { own, updates } = this.#listStates(hook);
      values.push(...[...own, ...updates].filter((item) => item !== undefined));
    }
    return [...values, ...binding.references.flatMap((use) => this.#listChanges(use))];
  }

  /** List what code puts into a name later: `name += file`, `list.push(file)`, `for (name of files)`. */
  #listChanges(use: ASTNode): ASTNode[] {
    let node = use;
    let parent = this.#parents.get(node);
    while (isMember(parent) && parent.object === node) {
      node = parent;
      parent = this.#parents.get(node);
    }
    if (!parent) return [];
    if (parent.left === node && parent.right) return [child(parent, "right")!];
    if (!isCall(parent)) return [];
    const isOwn = parent.callee === node && node !== use;
    const isTarget = children(parent, "arguments")[0] === node &&
      this.#readCalled(parent) === "assign";
    return isOwn || isTarget
      ? children(parent, "arguments").filter((value) => value !== undefined)
      : [];
  }

  /** List what an expression can stand for. */
  #listChoices(node: ASTNode): (ASTNode | undefined)[] | undefined {
    if (isType(node, "ConditionalExpression")) {
      return [child(node, "consequent"), child(node, "alternate")];
    }
    if (isType(node, "LogicalExpression")) {
      return node.operator === "&&"
        ? [child(node, "right")]
        : [child(node, "left"), child(node, "right")];
    }
    const binding = isType(node, "Identifier") ? this.#find(node) : undefined;
    if (!binding || binding.isChanged) return undefined;
    const value = this.#findValue(node);
    return value && [value];
  }

  /** List the parts of an address, also of the joined texts in it that are not fixed. */
  #listLeaves(join: ASTNode, fixed: ReadonlySet<ASTNode>): (string | ASTNode | undefined)[] {
    return (this.#listPartNodes(join) ?? [undefined]).flatMap((part) => {
      if (typeof part === "string" || !part || fixed.has(part)) return [part];
      if (isType(part, "StringLiteral")) return [String(part.value)];
      return isJoin(part) ? this.#listLeaves(part, fixed) : [part];
    });
  }

  /** List the calls in browser code that some functions run for, each with the calls around it. */
  *#listCallers(
    owners: readonly ASTNode[],
    calls: readonly FunctionCall[] = [],
  ): Generator<readonly FunctionCall[]> {
    for (const owner of new Set(owners)) {
      if (calls.length >= MAX_CALL_DEPTH || calls.some((call) => call.owner === owner)) continue;
      for (const call of this.#findBrowserCalls(owner)) {
        if (++this.#callers > MAX_ADDRESSES) return;
        const all = [...calls, call];
        yield all;
        const others = owners.filter((other) => other !== owner);
        yield* this.#listCallers([...others, ...this.#listPassedOwners(call.node)], all);
      }
    }
  }

  #findBrowserCalls(owner: ASTNode): readonly FunctionCall[] {
    let calls = this.#browserCalls.get(owner);
    if (!calls) {
      calls = [...this.#findCalls(owner), ...this.#findMethodCalls(owner)].filter((call) =>
        isCall(call.node) && !call.list && !this.#isDataCode(call.node) &&
        this.#isSteady(call.node)
      );
      this.#browserCalls.set(owner, calls);
    }
    return calls;
  }

  /** Whether a call can only run one function, as its name never gets another value. */
  #isSteady(call: ASTNode): boolean {
    const isElement = ELEMENT_FACTORIES.has(this.#readCalled(call) ?? "");
    const called = isElement ? children(call, "arguments")[0] : child(call, "callee");
    const binding = isType(called, "Identifier") ? this.#find(called) : undefined;
    return !binding || (!binding.isChanged && binding.sources.length <= 1);
  }

  /** Find calls such as `api.load(…)` for a function in `const api = { load: … }`. */
  #findMethodCalls(owner: ASTNode): FunctionCall[] {
    const uses = isType(owner, "ObjectMethod") ? [owner] : this.#findUses(owner);
    return uses.flatMap((use) => {
      const item = use === owner && isType(owner, "ObjectMethod") ? owner : this.#parents.get(use);
      const object = item && this.#parents.get(item);
      if (!item || item.key === use || !isType(object, "ObjectExpression")) return [];
      const key = readKey(item, "key");
      const name = child(this.#parents.get(object), "id");
      const { named, unnamed } = this.#listItems(object);
      const isReplaced = named.get(key)?.at(-1) !== item ||
        unnamed.some((other) => other.start! > item.start!);
      const value = child(item, "value");
      const isChanged = isType(value, "Identifier") && this.#find(value)?.sources.length !== 1;
      const isOwn = this.#findValue(name) === object && this.#onlyReadsItself(object);
      if (isReplaced || isChanged || !isOwn) return [];
      const calls = this.#listMethodCalls(this.#find(name!)!).get(key) ?? [];
      return calls.map((node) => ({
        node,
        owner,
        read: (index, path) => this.#readArgument(children(node, "arguments"), index, path),
      }));
    });
  }

  /** Whether the methods of an object use `this` only for reading, such as `this.base`. */
  #onlyReadsItself(object: ASTNode): boolean {
    return this.#selves.every((self) =>
      self.start! < object.start! || self.end! > object.end! || this.#findReadKey(self) !== ANY
    );
  }

  /** List the calls of each method of an object. None when other code can replace a method. */
  #listMethodCalls(binding: Binding): ReadonlyMap<string, readonly ASTNode[]> {
    let calls = this.#methodCalls.get(binding);
    if (!calls) {
      calls = new Map();
      this.#methodCalls.set(binding, calls);
      const uses = binding.references.filter((use) => !this.#isNameOnly(use));
      if (!uses.every((use) => this.#findReadKey(use) !== ANY)) return calls;
      for (const use of uses) {
        const callee = this.#parents.get(use)!;
        const call = this.#parents.get(callee);
        if (!isCall(call) || call.callee !== callee) continue;
        const key = this.#findReadKey(use);
        if (!calls.get(key)?.push(call)) calls.set(key, [call]);
      }
    }
    return calls;
  }

  /** Whether an identifier declares, exports or labels something, without reading its value. */
  #isNameOnly(node: ASTNode): boolean {
    const parent = this.#parents.get(node);
    return this.#isPropertyName(node) || parent?.id === node || isType(parent, "ExportSpecifier");
  }

  /** Find the key in `api.url`. ANY when the object is used in another way. */
  #findReadKey(use: ASTNode): string {
    const member = this.#parents.get(use);
    if (!isMember(member) || member.object !== use) return ANY;
    const user = this.#parents.get(member);
    const isWritten = user?.left === member || user?.operator === "delete" ||
      isType(user, "UpdateExpression", "ArrayPattern", "RestElement") ||
      (isType(user, "ObjectProperty") && isType(this.#parents.get(user), "ObjectPattern"));
    return isWritten ? ANY : readKey(member, "property");
  }

  /** List the functions whose parameters a call passes on. */
  #listPassedOwners(call: ASTNode): readonly ASTNode[] {
    let owners = this.#passedOwners.get(call);
    if (!owners) {
      const values = children(call, "arguments").flatMap((value) =>
        isType(value, "ObjectExpression")
          ? this.#listItems(value).all.flatMap((item) => child(item, "value") ?? [])
          : [value]
      );
      owners = [...new Set(values.flatMap((value) => value ? this.#listOwners(value) : []))];
      this.#passedOwners.set(call, owners);
    }
    return owners;
  }

  /** List the functions whose parameters a text contains, also through constants. */
  #listOwners(node: ASTNode): readonly ASTNode[] {
    const join = this.#findJoin(node);
    if (!join) {
      const owner = this.#findParameter(node)?.owner;
      return owner ? [owner] : [];
    }
    let owners = this.#joinOwners.get(join);
    if (!owners) {
      this.#joinOwners.set(join, []); // A constant can name itself.
      owners = [...new Set(this.#listVariables(join).flatMap((part) => this.#listOwners(part)))];
      this.#joinOwners.set(join, owners);
    }
    return owners;
  }

  /** The joined text that some code or its constant holds. */
  #findJoin(node: ASTNode): ASTNode | undefined {
    const isChanged = isType(node, "Identifier") && this.#find(node)?.isChanged;
    const value = isChanged ? node : this.#findValue(node) ?? node;
    return isJoin(value) ? value : undefined;
  }

  /** List the names and inner joined texts of an address that are fixed for some calls. */
  #listFixedParts(join: ASTNode, calls: Callers): [ASTNode, string | undefined][] {
    return (this.#listPartNodes(join) ?? []).flatMap((part) => {
      if (typeof part === "string" || !part || isType(part, "StringLiteral")) return [];
      const text = this.#readFixedText(part, calls);
      if (text !== null) return [[part, text] as [ASTNode, string | undefined]];
      return isJoin(part) ? this.#listFixedParts(part, calls) : [];
    });
  }

  /** List the parts of a joined text that are names or their properties. */
  #listVariables(join: ASTNode): ASTNode[] {
    const parts = this.#listPartNodes(join) ?? [];
    return parts.flatMap((part) => {
      if (typeof part === "string" || !part) return [];
      if (isJoin(part)) return this.#listVariables(part);
      return this.#findRoot(part) ? [part] : [];
    });
  }

  /** Find the binding of `a` in `a` or `a.b.c`. */
  #findRoot(node: ASTNode): Binding | undefined {
    let root: ASTNode | undefined = node;
    while (isMember(root)) root = child(root, "object");
    return isType(root, "Identifier") ? this.#find(root) : undefined;
  }

  /** Find the parameter that a name stands for, if it never gets another value. */
  #findParameter(node: ASTNode): ValueSource | undefined {
    const root = this.#findRoot(node);
    const [source, other] = root?.isChanged ? [] : root?.sources ?? [];
    return source?.owner && !source.omitted && !other ? source : undefined;
  }

  /** Read a text that is fixed for some calls. Null when it is not, undefined when it is left out. */
  #readFixedText(node: ASTNode, calls: Callers, depth = 0): string | null | undefined {
    if (++this.#fixedTexts > MAX_STEPS || depth > MAX_DEPTH) return null;
    if (isLeftOut(node)) return undefined;
    const source = this.#findParameter(node);
    if (source) return this.#readFixedArgument(node, source, calls, depth);
    const inner = this.#findInnerValue(node);
    if (inner) {
      const text = this.#readFixedText(inner, calls, depth + 1);
      if (!text && text !== null) return text;
      if (text && !isCall(node)) return text;
    }
    const text = this.#readWrittenText(node, calls, depth);
    if (!text && text !== null) return text;
    return text !== null && ADDRESS_PART.test(text) ? text : this.#readConstant(node);
  }

  #readFixedArgument(
    node: ASTNode,
    source: ValueSource,
    calls: Callers,
    depth: number,
  ): string | null | undefined {
    const index = calls.findIndex((call) => call.owner === source.owner);
    if (index < 0) return null;
    const value = this.#findFixedArgument(node, source, calls[index]!);
    return value ? this.#readFixedText(value, calls.slice(index + 1), depth + 1) : value;
  }

  #readWrittenText(node: ASTNode, calls: Callers, depth: number): string | null | undefined {
    const join = this.#findJoin(node);
    if (join) return this.#readFixedJoin(join, calls, depth);
    return isType(node, "StringLiteral") ? String(node.value) : null;
  }

  /** Find `name` in `const file = name`, `name.trim()` and `encodeURIComponent(name)`. */
  #findInnerValue(node: ASTNode): ASTNode | undefined {
    if (isType(node, "Identifier")) {
      const value = this.#find(node)?.isChanged ? undefined : this.#findValue(node);
      return value === node || isJoin(value) ? undefined : value;
    }
    if (!isCall(node)) return undefined;
    const callee = child(node, "callee");
    if (isMember(callee)) {
      const canAdd = /^(?:concat|pad(?:Start|End))$/.test(readKey(callee, "property"));
      return canAdd ? undefined : child(callee, "object");
    }
    return this.#isTextFunction(callee) ? children(node, "arguments")[0] : undefined;
  }

  #isTextFunction(callee: ASTNode | undefined): boolean {
    return isType(callee, "Identifier") && !this.#find(callee) &&
      /^(?:encodeURI(?:Component)?|String)$/.test(String(callee.name));
  }

  #readFixedJoin(join: ASTNode, calls: Callers, depth: number): string | null | undefined {
    const texts = (this.#listPartNodes(join) ?? [undefined]).map((part) =>
      typeof part === "string" ? part : part ? this.#readFixedText(part, calls, depth + 1) : null
    );
    if (texts.includes(undefined)) return undefined;
    return texts.includes(null) ? null : texts.join("");
  }

  /** Find what a call passes for `dir` or `props.dir`. Null when it is not clear. */
  #findFixedArgument(
    node: ASTNode,
    source: ValueSource,
    call: FunctionCall,
  ): ASTNode | null | undefined {
    const keys: string[] = [];
    for (let part: ASTNode | undefined = node; isMember(part); part = child(part, "object")) {
      keys.unshift(readKey(part, "property"));
    }
    let value = this.#findArgument(call, source.index!);
    for (const key of [...source.path, ...keys]) {
      if (value && !isLeftOut(value)) value = this.#findOnlyItem(value, key);
    }
    const isDefault = source.defaults && (value === undefined || (value && isUndefined(value)));
    return isDefault ? null : value;
  }

  /** Find what a call passes for a parameter. A component gets its props. */
  #findArgument(call: FunctionCall, index: number): ASTNode | null | undefined {
    const values = children(call.node, "arguments");
    if (values.some((value) => isType(value, "SpreadElement"))) return null;
    if (!ELEMENT_FACTORIES.has(this.#readCalled(call.node) ?? "")) return values[index];
    return index === 0 ? values[1] : null;
  }

  /** Find the value of a key in an object. Null when something else can set it. */
  #findOnlyItem(node: ASTNode, key: string): ASTNode | null | undefined {
    if (!isType(node, "ObjectExpression") || this.#changedKeys.has(key)) return null;
    const { named, unnamed } = this.#listItems(node);
    const items = named.get(key) ?? [];
    if (items.length > 1 || unnamed.length > 0) return null;
    return items.length === 0 ? undefined : child(items[0], "value") ?? null;
  }

  /** Read a constant of the file that holds one fixed text. */
  #readConstant(node: ASTNode): string | null {
    const binding = this.#findRoot(node);
    // The value of a parameter differs per call.
    if (binding?.sources.length !== 1 || binding.sources[0]!.owner) return null;
    const { texts, sources, canBeEmpty, picks = [] } = this.#read(node, []);
    const [text = UNKNOWN] = texts;
    const isFixed = texts.size === 1 && sources.length + picks.length === 0 && !canBeEmpty;
    return isFixed && !text.includes(UNKNOWN) && ADDRESS_PART.test(text) ? text : null;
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
      passed: this.#inlinePassed(),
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
      if (isServerAction(node)) this.#serverNodes.add(node);
      if (node.type === "Identifier") identifiers.push(node);
      if (node.type === "ThisExpression") this.#selves.push(node);
      for (const next of eachChild(node)) {
        this.#parents.set(next, node);
        if (this.#serverNodes.has(node)) this.#serverNodes.add(next);
        nodes.push(next);
        const declaration = this.#declarations.get(node) ?? this.#toDeclaration(next, node);
        if (declaration) this.#declarations.set(next, declaration);
      }
    }
    for (const node of identifiers) this.#find(node)?.references.push(node);
    if (this.#serverNodes.size > 0 || DATA_EXPORTS.some((name) => this.#exports.has(name))) {
      const declaredIn = this.#findDeclaredNames();
      this.#joinAssignments(declaredIn);
      this.#dataDeclarations = this.#findDataDeclarations(identifiers, declaredIn);
    }
    for (const node of this.#assignments) {
      const right = child(node, "right");
      this.#bind(child(node, "left"), [], { value: right }, (target, source) => {
        const binding = this.#find(target);
        // What data functions assign stays on the server.
        if (binding?.isShared && this.#isDataCode(node)) binding.isChanged = true;
        else binding?.sources.push(source);
      });
    }
    this.#findChanges();
  }

  // Changes

  #findChanges(): void {
    for (const node of this.#assignments) this.#changeMembers(child(node, "left"));
    for (const node of this.#changes) {
      if (isMember(node)) this.#changeMembers(node);
      else this.#changeValue(node);
    }
    for (const call of this.#calls) {
      const callee = child(call, "callee");
      if (!isMember(callee)) continue;
      const method = readKey(callee, "property");
      if (CHANGING_METHODS.has(method)) this.#changeValue(child(callee, "object"));
      if (method === "assign") this.#changeAssigned(children(call, "arguments"));
    }
  }

  /** Find the properties that an assignment changes, also in `[a.b] = list`. */
  #changeMembers(pattern: ASTNode | undefined): void {
    if (isMember(pattern)) {
      const object = child(pattern, "object");
      this.#changeProperty(object, readKey(pattern, "property"));
    } else if (/(?:Pattern|Property|Element)$/.test(pattern?.type ?? "")) {
      for (const item of eachChild(pattern!)) this.#changeMembers(item);
    }
  }

  #changeProperty(object: ASTNode | undefined, key: string): void {
    if (key === ANY || this.#isOwnObject(object)) this.#changeValue(object);
    else this.#changedKeys.add(key);
  }

  /** `Object.assign(target, …)` */
  #changeAssigned([target, ...values]: readonly (ASTNode | undefined)[]): void {
    for (const value of values) {
      if (!isType(value, "ObjectExpression")) this.#changeValue(target);
      for (const item of children(value, "properties")) {
        this.#changeProperty(target, isType(item, "SpreadElement") ? ANY : readKey(item!, "key"));
      }
    }
  }

  /** Whether a name can only stand for an object that is created for it. */
  #isOwnObject(node: ASTNode | undefined): boolean {
    const binding = isType(node, "Identifier") ? this.#find(node) : undefined;
    if (!binding) return false;
    return binding.isOwnObject ??= this.#hasOwnObjects(binding);
  }

  #hasOwnObjects({ sources }: Binding): boolean {
    return sources.length > 0 && sources.every(({ value, path }) =>
      path.length === 0 && (
        isType(value, "ObjectExpression", "ArrayExpression", "NewExpression") ||
        this.#isNewElement(value) || (isCall(value) && this.#readCalled(value) === "useRef")
      )
    );
  }

  /** Mark what an expression stands for, or the items of its value, as changed. */
  #changeValue(node: ASTNode | undefined, isItem = false): void {
    if (isMember(node)) this.#changeHeld(node, isItem);
    else if (isType(node, "Identifier")) this.#changeName(this.#find(node), isItem);
    else if (node) this.#changeParts(node, isItem);
  }

  #changeHeld(node: ASTNode, isItem: boolean): void {
    const key = readKey(node, "property");
    const object = child(node, "object");
    if (key === ANY) return this.#changeValue(object, true);
    this.#changedKeys.add(key);
    for (const value of this.#findHeld(object, key, isItem)) this.#changeValue(value, isItem);
  }

  #changeParts(node: ASTNode, isItem: boolean): void {
    const known = this.#changedParts.get(node);
    if (known !== undefined && (known || !isItem)) return;
    this.#changedParts.set(node, isItem);
    for (const part of this.#findParts(node, isItem)) this.#changeValue(part, isItem);
  }

  #changeName(binding: Binding | undefined, isItem: boolean): void {
    if (!binding || (binding.isChanged && (binding.hasChangedItems || !isItem))) return;
    binding.isChanged = true;
    binding.hasChangedItems ||= isItem;
    // Other names can stand for the same object.
    for (const source of binding.sources) {
      this.#changeSource(source, isItem || source.path.length > 0);
    }
  }

  /** Find what an expression can stand for, or what the items of its value can. */
  #findParts(node: ASTNode, isItem: boolean): readonly (ASTNode | undefined)[] {
    const keys = VALUE_PARTS[node.type];
    if (keys) return keys.map((key) => child(node, key));
    if (isType(node, "SequenceExpression")) return children(node, "expressions").slice(-1);
    if (isCall(node)) return this.#findCallParts(node, isItem);
    if (!isItem) return [];
    if (isType(node, "ArrayExpression")) return children(node, "elements");
    return children(node, "properties").map((item) =>
      isType(item, "SpreadElement") ? item : child(item, "value")
    );
  }

  #findCallParts(node: ASTNode, isItem: boolean): readonly (ASTNode | undefined)[] {
    const callee = child(node, "callee");
    const values = children(node, "arguments");
    const owner = this.#findFunction(callee);
    if (owner) {
      const body = child(owner, "body");
      return isType(body, "BlockStatement") ? this.#returns.get(owner) ?? [] : [body];
    }
    const isSame = isMember(callee) && SAME_OBJECT_METHODS.has(readKey(callee, "property"));
    if (!isItem) return isSame ? values.slice(0, 1) : [];
    return isMember(callee) ? [child(callee, "object"), ...values] : values;
  }

  #changeSource({ value, owner, index = 0 }: ValueSource, isItem: boolean): void {
    if (value) this.#changeValue(value, isItem);
    if (!owner) return;
    for (const { node, list } of this.#findCalls(owner)) {
      if (list) this.#changeValue(list, true);
      else this.#changeValue(this.#findPassed(node, index), isItem);
    }
  }

  /** Find what a call or an element passes to a parameter. */
  #findPassed(call: ASTNode, index: number): ASTNode | undefined {
    const isElement = ELEMENT_FACTORIES.has(this.#readCalled(call) ?? "");
    return children(call, "arguments")[isElement ? 1 : index];
  }

  /** Find what code puts under a key of the objects that a name stands for. */
  #findHeld(
    object: ASTNode | undefined,
    key: string,
    isItem: boolean,
  ): (ASTNode | undefined)[] {
    const binding = isType(object, "Identifier") ? this.#find(object) : undefined;
    const change = `${key}\0${isItem}`;
    if (!binding || binding.heldKeys?.has(change)) return [];
    (binding.heldKeys ??= new Set()).add(change);
    const objects = binding.sources.filter(({ path }) => path.length === 0).flatMap((source) =>
      source.owner
        ? this.#findCalls(source.owner).map(({ node }) => this.#findPassed(node, source.index ?? 0))
        : [source.value]
    );
    this.#changeSteps += objects.length;
    if (this.#changeSteps > MAX_STEPS) throw new Error("The file changes too many objects.");
    return objects.flatMap((item) =>
      isType(item, "ObjectExpression") ? this.#listItems(item).named.get(key) ?? [] : []
    ).map((item) => child(item, "value"));
  }

  #toDeclaration(node: ASTNode, parent: ASTNode): ASTNode | undefined {
    if (!isType(node, "FunctionDeclaration", "ClassDeclaration", "VariableDeclarator")) return;
    const scope = this.#scopeOf(parent);
    return scope?.parent === null ? node : undefined;
  }

  /** Whether only the server runs this code: data functions and server actions. */
  #isDataCode(node: ASTNode): boolean {
    const declaration = this.#declarations.get(node);
    return this.#serverNodes.has(node) ||
      (declaration !== undefined && this.#dataDeclarations.has(declaration));
  }

  /** Whether an identifier stands for a value, unlike the name of a property. */
  #isUse(node: ASTNode): boolean {
    const parent = this.#parents.get(node);
    if (!parent || parent.computed) return true;
    if (isCall(parent) && isType(this.#parents.get(parent), "ExpressionStatement")) {
      // The compiler adds `setName(load, "load")` after a function.
      const [first, name] = children(parent, "arguments");
      return first !== node || !isType(name, "StringLiteral");
    }
    if (isType(parent, "ExportSpecifier")) {
      const exported = child(parent, "exported");
      return !DATA_EXPORTS.includes(String(exported?.name ?? exported?.value));
    }
    return !this.#isPropertyName(node);
  }

  #isPropertyName(node: ASTNode): boolean {
    const parent = this.#parents.get(node);
    if (!parent || parent.computed) return false;
    return parent.property === node || (parent.key === node && parent.value !== node);
  }

  #findDeclaredNames(): Map<Binding, ASTNode[]> {
    const declaredIn = new Map<Binding, ASTNode[]>();
    for (const declaration of new Set(this.#declarations.values())) {
      this.#bind(child(declaration, "id"), [], {}, (target) => {
        const binding = this.#find(target);
        const known = binding && declaredIn.get(binding);
        if (known) known.push(declaration);
        else if (binding) declaredIn.set(binding, [declaration]);
      });
    }
    return declaredIn;
  }

  /**
   * A statement `load = …` or `load.key = …` belongs to the declaration of
   * `load`. It has no other effect if `load` only holds values of this file.
   */
  #joinAssignments(declaredIn: ReadonlyMap<Binding, readonly ASTNode[]>): void {
    const shared = new Set<Binding | undefined>();
    for (const node of this.#assignments) {
      const target = child(node, "left");
      if (!isType(target, "Identifier") || this.#isOwnValue(child(node, "right"))) continue;
      shared.add(this.#find(target));
    }
    for (const node of this.#assignments) {
      const isStatement = isType(
        this.#parents.get(node),
        "ExpressionStatement",
        "SequenceExpression",
      );
      if (!isStatement || this.#declarations.has(node)) continue;
      let target = child(node, "left");
      while (isMember(target)) target = child(target, "object");
      const binding = isType(target, "Identifier") ? this.#find(target) : undefined;
      const declaration = binding && declaredIn.get(binding)?.[0];
      if (!declaration || shared.has(binding)) continue;
      if (!binding.sources.every(({ value }) => this.#isOwnValue(value))) continue;
      const nodes = [node];
      for (let next = nodes.pop(); next; next = nodes.pop()) {
        this.#declarations.set(next, declaration);
        nodes.push(...eachChild(next));
      }
    }
  }

  /** Whether a value is not set or made in place, unlike `globalThis` or `new Worker(…)`. */
  #isOwnValue(value: ASTNode | undefined): boolean {
    if (!value || isFunction(value)) return true;
    if (isCall(value)) return this.#isNameHelper(child(value, "callee"));
    return isType(value, "ObjectExpression", "ArrayExpression") || value.type.startsWith("Class");
  }

  /** Find the declarations that the browser code of a page does not use. */
  #findDataDeclarations(
    identifiers: readonly ASTNode[],
    declaredIn: Map<Binding, ASTNode[]>,
  ): Set<ASTNode> {
    const unused = new Set(this.#declarations.values());
    const uses = new Map<ASTNode, Set<Binding>>();
    const queue: ASTNode[] = [];
    const add = (declaration: ASTNode | undefined) => {
      if (declaration && unused.delete(declaration)) queue.push(declaration);
    };
    const addName = (binding: Binding) => {
      declaredIn.get(binding)?.forEach(add);
      declaredIn.delete(binding);
    };
    for (const node of identifiers) {
      const binding = this.#isUse(node) ? this.#find(node) : undefined;
      if (!binding?.isShared || this.#serverNodes.has(node)) continue;
      const user = this.#declarations.get(node);
      if (!user) addName(binding);
      else uses.set(user, (uses.get(user) ?? new Set()).add(binding));
    }
    for (const [name, node] of this.#exports) {
      if (!DATA_EXPORTS.includes(name)) add(this.#declarations.get(node));
    }
    for (let used = queue.pop(); used; used = queue.pop()) {
      for (const binding of uses.get(used) ?? []) addName(binding);
    }
    return unused;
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
    const isLoop = isType(parent, "ForOfStatement", "ForInStatement") && parent.left === node;
    const isItem = isLoop && parent.type === "ForOfStatement";
    for (const declarator of children(node, "declarations")) {
      const value = isItem ? child(parent, "right") : child(declarator, "init");
      this.#bind(child(declarator, "id"), isItem ? [ITEM] : [], { value }, (target, source) => {
        const binding = this.#addBinding(scope, String(target.name));
        if (source.value || !isLoop) binding.sources.push(source);
        else binding.isChanged = true;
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
      const value = { value: child(pattern, "right"), depth: path.length };
      const defaults = [...source.defaults ?? [], value];
      this.#bind(child(pattern, "left"), path, { ...source, defaults }, add);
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
    } else if (/^(?:Assignment|Update|Unary)Expression$|^For(?:Of|In)Statement$/.test(node.type)) {
      this.#collectChange(node);
    } else if (node.type === "ReturnStatement") this.#collectReturn(node);
    else if (node.type === "BreakStatement") this.#collectBreak(node);
    else if (/^Export/.test(node.type)) this.#collectExport(node);
  }

  /** Collect what `a += b`, `a++`, `delete a.b` and `for (a of b)` change. */
  #collectChange(node: ASTNode): void {
    if (node.type === "UnaryExpression" && node.operator !== "delete") return;
    const target = child(node, "left") ?? child(node, "argument");
    if (target && target.type !== "VariableDeclaration") this.#changes.push(target);
  }

  /** Code can go on after each `switch` around a `break`. */
  #collectBreak(node: ASTNode): void {
    for (let next = this.#parents.get(node); next; next = this.#parents.get(next)) {
      if (isFunction(next) || this.#leftSwitches.has(next)) return;
      if (next.type === "SwitchStatement") this.#leftSwitches.add(next);
    }
  }

  #collectReturn(node: ASTNode): void {
    const value = child(node, "argument");
    let owner = this.#parents.get(node);
    while (owner && !isFunction(owner)) owner = this.#parents.get(owner);
    if (!owner) return;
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
    if (!node) return EMPTY;
    return this.#readOnce(node, `value ${path.join("\0")}`, () => this.#readNode(node, path));
  }

  #readOnce(node: ASTNode, name: string, read: () => Texts): Texts {
    const key = `${this.#context?.id ?? 0} ${this.#fixedPick?.id ?? 0} ${name}`;
    let known = this.#known.get(node);
    if (!known) this.#known.set(node, known = new Map());
    const found = known.get(key);
    if (found) return found;
    const id = `${this.#ids.get(node)} ${key}`;
    if (this.#active.has(id)) {
      this.#cycles++;
      return NONE;
    }
    this.#steps += 1 + (name.length >> 8);
    if (this.#steps > MAX_STEPS || this.#active.size >= MAX_DEPTH) {
      this.#cycles++;
      return NOT_KNOWN;
    }
    const cycles = this.#cycles;
    this.#active.add(id);
    const value = read();
    this.#steps += value.texts.size >> 3;
    this.#active.delete(id);
    if (cycles === this.#cycles || this.#active.size === 0) known.set(key, value);
    return value;
  }

  #readNode(node: ASTNode, path: Path): Texts {
    switch (node.type) {
      case "StringLiteral":
      case "NumericLiteral":
        return path.length > 0 ? NONE : {
          texts: new Set([String(node.value)]),
          sources: [],
          canBeNumber: node.type === "NumericLiteral",
        };
      case "TemplateLiteral":
      case "BinaryExpression":
        return path.length > 0 ? NONE : this.#readJoin(node);
      case "Identifier":
        return this.#readName(node, path);
      case "MemberExpression":
      case "OptionalMemberExpression":
        return this.#readMember(node, path);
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
        return this.#readLogical(node, path);
      case "AssignmentExpression":
        return this.#read(child(node, "right"), path);
      case "SequenceExpression":
        return this.#read(children(node, "expressions").at(-1), path);
      case "AwaitExpression":
      case "ParenthesizedExpression":
        return this.#read(child(node, "argument") ?? child(node, "expression"), path);
      case "NullLiteral":
      case "BooleanLiteral":
        return EMPTY;
      default:
        return isLeftOut(node) ? EMPTY : NOT_KNOWN;
    }
  }

  #readMember(node: ASTNode, path: Path): Texts {
    const object = child(node, "object");
    const key = readKey(node, "property");
    if (key !== ANY) return this.#read(object, [key, ...path]);
    const only = this.#readOnlyKey(node);
    if (only === null) return EMPTY;
    if (only !== undefined) return this.#read(object, [only, ...path]);
    const pick = this.#findSamePick(node);
    for (let fixed = this.#fixedPick; fixed; fixed = fixed.parent) {
      if (fixed.node !== pick) continue;
      return fixed.row === NO_ROW ? EMPTY : this.#read(object, [fixed.row, ...path]);
    }
    const value = this.#read(object, [ANY, ...path]);
    const own = { ...NONE, picks: [{ node: pick, object, context: this.#context }] };
    return { ...value, picks: mergePicks([own, value]) };
  }

  /** Read the key of `NAMES[key]` when it can only be one fixed text. Null when it is left out. */
  #readOnlyKey(node: ASTNode): string | null | undefined {
    const value = this.#read(child(node, "property"), []);
    if (isMissing(value)) return null;
    const { texts, sources, canBeEmpty } = value;
    const [key, other] = texts;
    const isOnly = other === undefined && sources.length === 0 && !canBeEmpty;
    return isOnly && key !== undefined && /^\w*$/.test(key) ? key : undefined;
  }

  /** Two uses of `rows[index]` pick the same row. */
  #findSamePick(node: ASTNode): ASTNode {
    const names = [child(node, "object"), child(node, "property")];
    const [rows, index] = names.map((name) =>
      isType(name, "Identifier") ? this.#find(name) : undefined
    );
    if (!rows || !index) return node;
    let picks = this.#samePicks.get(rows);
    if (!picks) this.#samePicks.set(rows, picks = new Map());
    const known = picks.get(index);
    if (!known) picks.set(index, node);
    return known ?? node;
  }

  /** Read a value once for each row of a pick that several of its parts come from. */
  #readPicked(node: ASTNode, choices: readonly Texts[]): Texts | null {
    const found = new Set<ASTNode>();
    const pick = choices.flatMap((choice) => choice.picks ?? []).find((item) => {
      const isKnown = found.has(item.node);
      found.add(item.node);
      return isKnown;
    });
    if (!pick || (this.#fixedPick?.depth ?? 0) >= MAX_PICKS) return null;
    const rows = this.#readIn(pick.context, () => this.#read(pick.object, [ALL_ROWS]));
    const names = [...rows.texts].filter((text) => text.startsWith(ROW));
    return names.length === 0
      ? null
      : merge([...names, NO_ROW].map((row) => this.#readFixed(pick.node, row, node)));
  }

  #readFixed(pick: ASTNode, row: string, node: ASTNode): Texts {
    const parent = this.#fixedPick;
    if (++this.#steps > MAX_STEPS) return NOT_KNOWN;
    const key = `${this.#ids.get(pick)} ${row} ${parent?.id ?? 0}`;
    let fixed = this.#fixedPicks.get(key);
    if (!fixed) {
      const id = this.#fixedPicks.size + 1;
      fixed = { id, depth: (parent?.depth ?? 0) + 1, node: pick, row, parent };
      this.#fixedPicks.set(key, fixed);
    }
    this.#fixedPick = fixed;
    try {
      return this.#readSplit(node);
    } finally {
      this.#fixedPick = parent;
    }
  }

  #readLogical(node: ASTNode, path: Path): Texts {
    const right = () => this.#read(child(node, "right"), path);
    if (node.operator === "&&") return merge([EMPTY, right()]);
    const left = this.#read(child(node, "left"), path);
    const hasNoText = node.operator === "||" && left.texts.has("");
    if (!hasNoText && !canUseDefault(left)) return left;
    const texts = hasNoText ? new Set([...left.texts].filter(Boolean)) : left.texts;
    return useDefault({ ...left, texts }, right());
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
    const { sources, picks } = merge(parts);
    return { texts: new Set(texts), sources, picks };
  }

  /** Read a joined text. The parts of a split one must be exact, so that they belong together. */
  #readJoin(node: ASTNode, isSplit = false): Texts {
    const parts = this.#listParts(node);
    const isSum = isType(node, "BinaryExpression") &&
      parts?.slice(0, 2).every((part) => part.canBeNumber);
    if (!parts || isSum) return NOT_KNOWN;
    const choices = findChoices(parts);
    if (choices.length < (isSplit ? 1 : 2)) return this.#join(parts);
    const picked = this.#readPicked(node, choices);
    if (picked) return picked;
    // Read the parts for one call at a time, so that only those of one call are joined.
    const contexts = this.#splitContext(node);
    if (contexts.length > 0) {
      return merge(
        contexts.map((context) => this.#readIn(context, () => this.#readSplit(node))),
      );
    }
    const isSure = choices.every((choice) => choice.isDefault);
    return isSure ? this.#join(parts) : { ...NOT_KNOWN, sources: merge(parts).sources };
  }

  #readSplit(node: ASTNode): Texts {
    return this.#readOnce(node, "split", () => this.#readJoin(node, true));
  }

  #listParts(node: ASTNode): Texts[] | null {
    return this.#listPartNodes(node)?.map((part) =>
      typeof part === "string" ? { texts: new Set([part]), sources: [] } : this.#readPart(part)
    ) ?? null;
  }

  /** List the parts of a joined text. The fixed parts of a template are strings. */
  #listPartNodes(node: ASTNode): (ASTNode | string | undefined)[] | null {
    if (node.type === "BinaryExpression") {
      if (node.operator !== "+") return null;
      // Long chains are nested on the left.
      const parts: (ASTNode | undefined)[] = [];
      let left: ASTNode | undefined = node;
      while (isType(left, "BinaryExpression") && left.operator === "+") {
        parts.push(child(left, "right"));
        left = child(left, "left");
      }
      return [left, ...parts.reverse()];
    }
    const values = children(node, "expressions");
    return children(node, "quasis").flatMap((quasi, index) => {
      const { cooked } = quasi?.value as { cooked?: string };
      const text = cooked ?? UNKNOWN;
      return index < values.length ? [text, values[index]] : [text];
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
    const { list } = call;
    if (!list || call.row !== undefined) return [];
    const { texts } = this.#readIn(parent, () => this.#read(list, [LIST_ROWS]));
    return [...texts].filter((text) => text.startsWith(ROW)).map((row) => ({
      ...call,
      row,
      read: (index, path) => index === 0 ? this.#read(list, [row, ...path]) : NOT_KNOWN,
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
    if (!binding) return isUndefined(node) ? EMPTY : NOT_KNOWN;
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
    const values = binding.sources.map((source) => {
      if (source.omitted && !this.#isInRest(source.omitted, path[0])) return NOT_KNOWN;
      const wanted = [...source.path, ...path];
      let value = source.owner
        ? this.#readParameter(source.owner, source.index!, wanted)
        : this.#read(source.value, wanted);
      for (const { value: other, depth } of source.defaults ?? []) {
        if (canUseDefault(value)) {
          value = useDefault(value, this.#read(other, wanted.slice(depth)));
        }
      }
      return value;
    });
    if (binding.isChanged) {
      const isSameRow = isRowKey(path[0]) && !binding.hasChangedItems;
      values.push(isSameRow ? OTHER_ROW : NOT_KNOWN);
    }
    return merge(values);
  }

  #isInRest(omitted: readonly string[], key: string | undefined): boolean {
    if (omitted.length === 0) return true;
    return key !== undefined && key !== ANY && !omitted.some((name) => matchesKey(key, name));
  }

  #readObject(node: ASTNode, [key, ...path]: Path): Texts {
    if (key === undefined || key === ITEM || key === VALUE || key === LIST_ROWS) return NOT_KNOWN;
    if (isRowKey(key)) return this.#readRow(node, key, path);
    const { all, named, unnamed } = this.#listItems(node);
    const readItem = (item: ASTNode) => this.#readItem(item, key, path);
    if (key === ANY) return merge([EMPTY, ...all.map(readItem)]);
    const last = named.get(key)?.at(-1);
    const later = last ? unnamed.filter((item) => (item.start ?? 0) > (last.start ?? 0)) : unnamed;
    const values: Texts[] = this.#changedKeys.has(key) ? [NOT_KNOWN] : [];
    // What stands last wins, also when it is spread.
    for (const item of later.toReversed()) {
      const value = readItem(item);
      values.push(value);
      if (isType(item, "SpreadElement") && !canUseDefault(value)) return merge(values);
    }
    const value = last ? readItem(last) : EMPTY;
    return { ...merge([value, ...values]), canBeEmpty: value.canBeEmpty };
  }

  #readItem(item: ASTNode, key: string, path: Path): Texts {
    if (isType(item, "ObjectMethod")) return NOT_KNOWN;
    return isType(item, "SpreadElement")
      ? this.#read(child(item, "argument"), [key, ...path])
      : this.#read(child(item, "value"), path);
  }

  /** List the rows of a list or an object, or read one of them. */
  #readRow(node: ASTNode, key: string, path: Path): Texts {
    const { all, spreads } = this.#listItems(node);
    const spread = spreads.map((item) => this.#read(child(item, "argument"), [key, ...path]));
    const start = `${ROW}${this.#ids.get(node)}:`;
    if (!key.startsWith(ROW)) {
      const rows = all.flatMap((item, index) =>
        isType(item, "SpreadElement", "ObjectMethod") ? [] : [start + index]
      );
      return merge([{ texts: new Set(rows), sources: [] }, ...spread]);
    }
    if (!key.startsWith(start)) return merge([OTHER_ROW, ...spread]);
    const item = all[Number(key.slice(start.length))];
    return this.#read(isType(node, "ObjectExpression") ? child(item, "value") : item, path);
  }

  /** Find the parts of a list that a key can name. */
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
      if (!part) return;
      all.push(part);
      const name = isList ? String(index) : readKey(part, "key");
      if (isMoved || name === ANY) unnamed.push(part);
      else if (!named.get(name)?.push(part)) named.set(name, [part]);
    });
    const spreads = all.filter((part) => isType(part, "SpreadElement"));
    const items = { all, named, unnamed, spreads };
    this.#items.set(node, items);
    return items;
  }

  #readList(node: ASTNode, [key, ...path]: Path): Texts {
    if (isRowKey(key)) return this.#readRow(node, key, path);
    if (!isItemKey(key)) return NOT_KNOWN;
    const items = this.#findItems(node, key).map((item) => {
      if (!isType(item, "SpreadElement")) return this.#read(item, path);
      return this.#read(child(item, "argument"), [ITEM, ...path]);
    });
    const isInList = key === ITEM || key === VALUE || this.#listItems(node).named.has(key);
    if (this.#changedKeys.has(key)) items.push(NOT_KNOWN);
    return merge(isInList ? items : [EMPTY, ...items]);
  }

  #readNew(node: ASTNode, path: Path): Texts {
    const name = this.#readCalled(node);
    const [list] = children(node, "arguments");
    if (!isItemKey(path[0]) && !isRowKey(path[0])) return NOT_KNOWN;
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
      const read = (index: number, rest: Path) => this.#readArgument(values, index, rest);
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
    const text = path.length === 0 ? this.#readTextMethod(name, object, values) : null;
    if (text) return text;
    if (name === "get") return merge([EMPTY, this.#read(object, [VALUE, ...path])]);
    if (ITEM_METHODS.has(name)) return merge([EMPTY, this.#read(object, [ITEM, ...path])]);
    if (LIST_METHODS.has(name)) return this.#readListMethod(name, object, values, path);
    if (name !== "map" && name !== "flatMap") return null;
    const [key, ...rest] = path;
    if (isRowKey(key) && name === "map") return this.#readMappedRow(call, object, values[0], path);
    if (!isItemKey(key)) return NOT_KNOWN;
    const callback = this.#findFunction(values[0]);
    if (!callback) return NOT_KNOWN;
    const read = (index: number, part: Path) =>
      index === 0 ? this.#read(object, [ITEM, ...part]) : NOT_KNOWN;
    const readItem = (wanted: Path) =>
      this.#readCallOf({ node: call, owner: callback, list: object, read }, wanted);
    const returned = readItem(rest);
    return name === "map" ? returned : merge([returned, readItem([ITEM, ...rest])]);
  }

  /** Read what a method makes of fixed texts, or of a text that is empty or left out. */
  #readTextMethod(
    name: string,
    object: ASTNode,
    values: readonly (ASTNode | undefined)[],
  ): Texts | null {
    if (!TEXT_METHODS.has(name)) return null;
    const value = this.#read(object, []);
    if (value.texts.size === 0 || isOpen(value)) return isMissing(value) ? value : null;
    const isFixed = values.every((item) => isType(item, "StringLiteral", "NumericLiteral"));
    const all = [...value.texts, ...values.map((item) => String(item?.value))];
    const isPadded = name.startsWith("pad");
    const isLong = value.texts.size > MAX_METHOD_TEXTS ||
      all.some((text) => text.length > MAX_METHOD_TEXT) ||
      (isPadded && Number(values[0]?.value) > MAX_METHOD_TEXT);
    if (!isFixed || isLong) {
      const canAdd = isPadded || name === "concat";
      return isBlank(value) && !canAdd ? value : null;
    }
    const texts = callTextMethods(value.texts, name, values);
    return texts && { ...value, texts };
  }

  /** Read an item that a method such as `slice` or `concat` keeps in its new list. */
  #readListMethod(
    name: string,
    object: ASTNode,
    values: readonly (ASTNode | undefined)[],
    [key, ...rest]: Path,
  ): Texts {
    const added = name === "concat" ? values : [];
    if (isRowKey(key)) {
      return merge([object, ...added].map((list) => this.#read(list, [key!, ...rest])));
    }
    if (!isItemKey(key)) return NOT_KNOWN;
    // An item can have another position in the new list.
    const item = [ITEM, ...rest];
    return merge([
      this.#read(object, name === "values" ? [VALUE, ...rest] : item),
      ...added.flatMap((value) => [this.#read(value, item), this.#read(value, rest)]),
    ]);
  }

  /** List the rows that `map` returns, or read one of them. Each belongs to one row of the list. */
  #readMappedRow(
    call: ASTNode,
    list: ASTNode,
    callback: ASTNode | undefined,
    [key, ...path]: Path,
  ): Texts {
    const owner = this.#findFunction(callback);
    if (!owner) return NOT_KNOWN;
    const start = `${ROW}${this.#ids.get(call)}:`;
    if (!key!.startsWith(ROW)) {
      const { texts, sources } = this.#read(list, [key!]);
      const rows = [...texts].map((text) => text.startsWith(ROW) ? start + text : text);
      return { texts: new Set(rows), sources };
    }
    if (!key!.startsWith(start)) return this.#read(list, [key!, ...path]);
    const row = key!.slice(start.length);
    const read = (index: number, part: Path) =>
      index === 0 ? this.#read(list, [row, ...part]) : NOT_KNOWN;
    return this.#readCallOf({ node: call, owner, list, row, read }, path);
  }

  /** Read what a function of the language returns, such as `Object.values(…)`. */
  #readStatic(
    name: string,
    values: readonly (ASTNode | undefined)[],
    path: Path,
  ): Texts | null {
    const [value] = values;
    if (name === "Object.freeze") return this.#read(value, path);
    const isListKey = isItemKey(path[0]) || (name === "Array.from" && isRowKey(path[0]));
    if (/^Object\.(?:values|keys|entries)$|^Array\.from$/.test(name) && !isListKey) {
      return NOT_KNOWN;
    }
    switch (name) {
      case "Object.values":
        return this.#read(value, [ANY, ...path.slice(1)]);
      case "Array.from":
        return values.length === 1 ? this.#read(value, path) : NOT_KNOWN;
      case "Object.keys":
        return path.length === 1 ? this.#readKeys(value) : NOT_KNOWN;
      case "Object.entries":
        return this.#readEntries(value, path);
      default:
        return null;
    }
  }

  #readEntries(value: ASTNode | undefined, [, part, ...rest]: Path): Texts {
    if (part === undefined) return NOT_KNOWN;
    return merge([
      ...(part !== "1" && rest.length === 0 ? [this.#readKeys(value)] : []),
      ...(part !== "0" ? [this.#read(value, [ANY, ...rest])] : []),
    ]);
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
    if (this.#isTextFunction(child(node, "callee"))) {
      const text = this.#read(value, path);
      return [...text.texts].every((part) => /^[\w.-]*$/.test(part)) ? text : NOT_KNOWN;
    }
    if (name === "useState" || name === "useReducer") {
      return path[0] === "0" ? this.#readStateHook(node, path.slice(1)) : NOT_KNOWN;
    }
    if (name === "useRef") {
      if (path[0] !== "current") return NOT_KNOWN;
      const current = this.#read(value, path.slice(1));
      // The page can put an element there.
      if (path.length > 1 && isMissing(current)) return NOT_KNOWN;
      if (!this.#changedKeys.has("current")) return current;
      return merge([current, isRowKey(path[1]) ? OTHER_ROW : NOT_KNOWN]);
    }
    const callback = name === "useMemo" ? this.#findFunction(value) : undefined;
    return callback ? this.#readReturned(callback, path) : NOT_KNOWN;
  }

  /** Read a state: its own values, and what updates make of them. */
  #readStateHook(node: ASTNode, path: Path): Texts {
    const own = this.#readOwnStates(node, path);
    for (let context = this.#context; context; context = context.parent) {
      if (context.call.state === node) return own; // An update gets the state before it.
    }
    const read = (index: number, part: Path) =>
      index === 0 ? this.#readOwnStates(node, part) : NOT_KNOWN;
    const updates = this.#listStates(node).updates.map((update) => {
      const owner = this.#findFunction(update) ?? update;
      const context = this.#getContext({ node: update, owner, state: node, read }, this.#context);
      return context ? this.#readIn(context, () => this.#readState(update, path)) : NOT_KNOWN;
    });
    return merge([own, ...updates]);
  }

  #readOwnStates(node: ASTNode, path: Path): Texts {
    return this.#readOnce(node, `state ${path.join("\0")}`, () => {
      const { own, isKnown } = this.#listStates(node);
      const values = own.map((state) => this.#readState(state, path));
      if (!isKnown) values.push(isRowKey(path[0]) ? OTHER_ROW : NOT_KNOWN);
      return merge(values);
    });
  }

  /** List the values of a state. An update makes the next value from the last one. */
  #listStates(node: ASTNode): States {
    let states = this.#states.get(node);
    if (!states) {
      const [value, start, init] = children(node, "arguments");
      if (this.#readCalled(node) === "useReducer") {
        states = { own: [start], updates: value ? [value] : [], isKnown: !init };
      } else {
        const sets = this.#findSetStates(node);
        const updates = sets.filter((set) => this.#isUpdate(node, set)) as ASTNode[];
        const changed = new Set<ASTNode | undefined>(updates);
        const own = [value, ...sets.filter((set) => !changed.has(set))];
        states = { own, updates, isKnown: this.#isSetHere(node) };
      }
      this.#states.set(node, states);
    }
    return states;
  }

  /** Whether a new value of a state, such as `list.map(…)`, comes from the state itself. */
  #isUpdate(node: ASTNode, set: ASTNode | undefined): boolean {
    const update = this.#findFunction(set);
    if (children(update, "params").length > 0) return true;
    const code = update ?? this.#findValue(set) ?? set;
    const name = children(child(this.#parents.get(node), "id"), "elements")[0];
    const uses = isType(name, "Identifier") ? this.#find(name)?.references ?? [] : [];
    this.#steps += uses.length;
    return code !== undefined && this.#steps <= MAX_STEPS &&
      uses.some((use) => use.start! >= code.start! && use.end! <= code.end!);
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

  /** Whether all code that can set a state calls `set` itself. */
  #isSetHere(node: ASTNode): boolean {
    const declarator = this.#parents.get(node);
    const names = child(declarator, "id");
    if (!isType(names, "ArrayPattern")) return false;
    const set = children(names, "elements")[1];
    if (!set) return true;
    return isType(set, "Identifier") && (this.#find(set)?.references ?? []).every((use) => {
      const parent = this.#parents.get(use);
      if (use === set || (isCall(parent) && parent.callee === use)) return true;
      // The second argument of a hook lists what its function uses.
      const call = isType(parent, "ArrayExpression") ? this.#parents.get(parent) : undefined;
      return isCall(call) && children(call, "arguments")[1] === parent;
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

  #readIn<T>(context: CallContext | null, read: () => T): T {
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
    const key = [this.#ids.get(call.owner), this.#ids.get(call.node), call.row, parent?.id]
      .join(" ");
    let context = this.#contexts.get(key);
    if (!context) {
      context = { id: this.#contexts.size + 1, depth, call, parent };
      this.#contexts.set(key, context);
    }
    return context;
  }

  #readReturned(node: ASTNode, path: Path): Texts {
    if (this.#isDataCode(node)) return NOT_KNOWN;
    const body = child(node, "body");
    if (!isType(body, "BlockStatement")) return this.#read(body, path);
    const values = (this.#returns.get(node) ?? []).map((value) => this.#read(value, path));
    const isDone = this.#isEnd(body);
    return merge(isDone ? values : [EMPTY, ...values]);
  }

  /** Whether code never goes on after the last statement of a function. */
  #isEnd(node: ASTNode | undefined): boolean {
    if (isType(node, "BlockStatement")) return this.#isEnd(children(node, "body").at(-1));
    if (isType(node, "IfStatement")) {
      return this.#isEnd(child(node, "consequent")) && this.#isEnd(child(node, "alternate"));
    }
    if (!isType(node, "SwitchStatement")) return isType(node, "ReturnStatement", "ThrowStatement");
    const last = children(node, "cases").at(-1);
    return !!last && !child(last, "test") && !this.#leftSwitches.has(node) &&
      this.#isEnd(children(last, "consequent").at(-1));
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
    const calls = this.#findUses(owner).flatMap((use) => {
      const call = this.#findCall(owner, use);
      return call ? [call] : [];
    });
    this.#functionCalls.set(owner, calls);
    return calls;
  }

  #readArgument(values: readonly (ASTNode | undefined)[], index: number, path: Path): Texts {
    const isMoved = values.slice(0, index + 1).some((value) => isType(value, "SpreadElement"));
    return isMoved ? NOT_KNOWN : this.#read(values[index], path);
  }

  /** Find the uses of a function, also under the other names that it gets. */
  #findUses(owner: ASTNode): ASTNode[] {
    const uses = new Set<ASTNode>();
    const names = new Set<Binding>();
    const addName = (name: ASTNode | undefined) => {
      const binding = isType(name, "Identifier") ? this.#find(name) : undefined;
      if (!binding || names.has(binding)) return;
      names.add(binding);
      binding.references.forEach(addUse);
    };
    const addUse = (use: ASTNode) => {
      let value = use;
      let parent = this.#parents.get(value);
      while (parent && this.#isWrapper(parent) && children(parent, "arguments")[0] === value) {
        value = parent;
        parent = this.#parents.get(value);
      }
      uses.add(value);
      if (isType(parent, "VariableDeclarator") && parent.init === value) {
        addName(child(parent, "id"));
      } else if (isType(parent, "AssignmentExpression") && parent.right === value) {
        addName(child(parent, "left"));
      }
    };
    if (isType(owner, "FunctionDeclaration")) addName(child(owner, "id"));
    addUse(owner);
    return [...uses];
  }

  /** Find the call that a use of a function stands for. */
  #findCall(owner: ASTNode, use: ASTNode): FunctionCall | null {
    const node = this.#parents.get(use);
    if (node && this.#isDataCode(node) && !this.#isDataCode(owner)) return null;
    if (!isCall(node)) return null;
    const values = children(node, "arguments");
    if (node.callee === use) {
      return { node, owner, read: (index, path) => this.#readArgument(values, index, path) };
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
    const read = readFirst(list, [method === "forEach" ? VALUE : ITEM]);
    return { node, owner, list, read };
  }

  // Scripts

  #readScripts(): Texts {
    const scripts = this.#calls.flatMap((call) =>
      this.#isDataCode(call) ? [] : this.#readElement(call)
    );
    for (const { left, right } of this.#assignments) {
      const target = left as ASTNode;
      if (
        isMember(target) && this.#isScript(child(target, "object")) &&
        /^(?:textContent|innerHTML|innerText|text)$/.test(readKey(target, "property"))
      ) scripts.push(this.#toScript(this.#read(right as ASTNode, [])));
    }
    const content = ["scripts", ANY, "content"];
    const metadata = this.#exports.get("metadata");
    if (metadata) scripts.push(this.#toScript(this.#read(metadata, content)));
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

  /** Whether this is `document.createElement(…)`. */
  #isNewElement(node: ASTNode | undefined): node is ASTNode {
    const callee = child(node, "callee");
    return isCall(node) && isMember(callee) && readKey(callee, "property") === "createElement";
  }

  /** Whether a name stands for `document.createElement("script")`. */
  #isScript(node: ASTNode | undefined): boolean {
    const binding = isType(node, "Identifier") ? this.#find(node) : undefined;
    if (!binding) return false;
    return binding.isScript ??= binding.sources.some(({ value }) =>
      this.#isNewElement(value) && children(value, "arguments")[0]?.value === "script"
    );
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
