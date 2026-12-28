/**
 * Finds the paths that flow into an expression of compiled code.
 *
 * Follows constants, parameters and properties of the same file, such as
 * `names` in `names.map((name) => "/_vf_modules/" + name)`. Strings that code
 * uses for something else are left out.
 *
 * @module modules/server/module-path-values
 */

export type Range = readonly [start: number, end: number];

/** A string or template, up to the end of the text when it is not closed, or a call. */
const PATH_TOKEN =
  /"([^"\\]*(?:\\.[^"\\]*)*)(?:"|$)|'([^'\\]*(?:\\.[^'\\]*)*)(?:'|$)|`([^`\\]*(?:\\.[^`\\]*)*)(?:`|$)|(?:[\w$]+|[)\]])?\s{0,5}\(|\)/gs;
/** Calls that keep the values they get. */
const LIST_CALL = /^(?:Map|Set|freeze|return)\s*\($/;
const WRITTEN_PATH = /^[\w@~#./-]{1,200}$/;
/** Where the text of a string or template can start, end or hold code. */
const TEXT_TOKEN = /\\.|["'`{}]|\$\{/gs;
/** A name that code uses, and the property that it reads from the value. */
const USED_NAME =
  /(?<![\w$.]|\.\s)([A-Za-z_$][\w$]*)(?:\s?\.\s?([A-Za-z_$][\w$]*)(?![\w$]|\s?\())?/g;
const ASSIGNMENT = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g;
/** A function with its name, or the list method that calls it. esbuild wraps some in `__name(…)`. */
const FUNCTION =
  /(?:(?<![\w$.])([A-Za-z_$][\w$]*)\s{0,5}=\s{0,5}(?:\/\*[^*]{0,20}\*\/\s{0,5})?(?:__name\()?|\.(?:map|flatMap|forEach)\s{0,5}(\()\s{0,5})?(?<![\w$.])(?:async\s{0,5})?(?:function\b\s{0,5}([\w$]*)\s{0,5}\(([^()]{0,500})\)|(?:\(([^()]{0,500})\)|([A-Za-z_$][\w$]*))\s{0,5}=>)/g;
const CALL = /(?<![\w$.]|function\s)([A-Za-z_$][\w$]*)\s{0,5}\(/g;
/** A component with its props, as in `jsx(Widget, { name })`. */
const COMPONENT_CALL = /\(\s{0,5}([A-Z][\w$]*)\s{0,5},/g;

/** How many constants and parameters a value is followed through. */
const MAX_STEPS = 5;
const MAX_PATHS = 1_000;
const MAX_FUNCTION_LENGTH = 50_000;
const MAX_PARAMETERS = 20;
/** How much code of a file is read in all to follow values. */
const MAX_READ_LENGTH = 5_000_000;

export function findObjectEnd(code: string, start: number): number {
  let depth = 0;
  let quote = "";
  // Escaped characters match as a pair, so an escaped quote is skipped.
  for (const { 0: token, index } of code.slice(start).matchAll(/\\.|["'`{}]/gs)) {
    if (quote) {
      if (token === quote) quote = "";
    } else if (/["'`]/.test(token)) quote = token;
    else if (token === "{") depth++;
    else if (token === "}" && --depth === 0) return start + index;
  }
  return start;
}

/** Find the end of the expression at `start`. */
export function findExpressionEnd(code: string, start: number): number | null {
  let depth = 0;
  let quote = "";
  // Escaped characters match as a pair, so an escaped quote is skipped.
  for (const { 0: token, index } of code.slice(start).matchAll(/\\.|["'`()[\]{},;]/gs)) {
    if (quote) {
      if (token === quote) quote = "";
    } else if (/["'`]/.test(token)) quote = token;
    else if (/[([{]/.test(token)) depth++;
    else if (/[)\]}]/.test(token)) {
      if (depth-- === 0) return start + index;
    } else if (depth === 0 && /[,;]/.test(token)) return start + index;
  }
  return null;
}

/** Remove the text of strings and templates, but keep the code in templates. */
function removeText(code: string): string {
  const kept: string[] = [];
  /** What is open: a quote, or a block of code. */
  const open: string[] = [];
  let start = 0;
  for (const { 0: token, index } of code.matchAll(TEXT_TOKEN)) {
    const last = open.at(-1);
    const isText = last !== undefined && last !== "{";
    if (isText) {
      if (token !== last && !(token === "${" && last === "`")) continue;
      if (token === last) open.pop();
      else open.push("{");
      start = index + token.length;
    } else if (/^["'`]$/.test(token)) {
      kept.push(code.slice(start, index));
      open.push(token);
    } else if (token === "}") {
      open.pop();
      if (open.at(-1) === "`") kept.push(code.slice(start, index));
    } else if (/[{]$/.test(token)) {
      open.push("{");
    }
  }
  const isText = open.length > 0 && open.at(-1) !== "{";
  return (isText ? kept : [...kept, code.slice(start)]).join(" ");
}

export function readUsedNames(code: string): string[] {
  return Array.from(removeText(code).matchAll(USED_NAME), (match) => match[1]!);
}

/** Read the paths in a value, without the arguments of calls, which can name anything. */
function readPathStrings(code: string): string[] {
  const paths: string[] = [];
  const calls: boolean[] = [];
  for (const match of code.matchAll(PATH_TOKEN)) {
    const token = match[0];
    if (token === ")") {
      calls.pop();
    } else if (token.endsWith("(")) {
      calls.push(calls.at(-1) === true || (token !== "(" && !LIST_CALL.test(token)));
    } else if (calls.at(-1) !== true) {
      const path = match[1] ?? match[2] ?? match[3] ?? "";
      const end = match.index + token.length;
      const isCompared = /[=!]=\s?$/.test(code.slice(Math.max(0, match.index - 3), match.index)) ||
        /^\s?[=!]=/.test(code.slice(end, end + 3));
      if (!isCompared && WRITTEN_PATH.test(path)) paths.push(path);
    }
  }
  return paths;
}

interface Parameter {
  name: string;
  position: number;
  /** The property that a pattern takes, as in `({ name }) => …`. */
  property?: string;
  /** The code of the default value. */
  fallback: string;
}

function parseParameters(text: string): Parameter[] {
  const parameters: Parameter[] = [];
  let position = 0;
  let start = 0;
  let isPattern = false;
  const add = (end: number) => {
    const item = /^\s*(?:([\w$]+)\s*:\s*)?([A-Za-z_$][\w$]*)\s*(?:=(.*))?$/s
      .exec(text.slice(start, end));
    if (!item || parameters.length >= MAX_PARAMETERS) return;
    const property = isPattern ? item[1] ?? item[2]! : undefined;
    parameters.push({ name: item[2]!, position, property, fallback: item[3] ?? "" });
  };
  for (const { 0: token, index } of text.matchAll(/[{},]/g)) {
    if (token === "{") isPattern = true;
    else {
      add(index);
      if (token === "}") isPattern = false;
      else if (!isPattern) position++;
    }
    start = index + 1;
  }
  add(text.length);
  return parameters;
}

interface FunctionCode {
  /** Where the body starts. */
  start: number;
  end: number;
  name?: string;
  /** The end of the list whose method calls the function. */
  listEnd?: number;
  parameters: Parameter[];
}

function findFunctions(code: string): FunctionCode[] {
  const functions: FunctionCode[] = [];
  for (const match of code.matchAll(FUNCTION)) {
    const parameters = parseParameters(match[4] ?? match[5] ?? match[6] ?? "");
    if (parameters.length === 0) continue;
    const start = match.index + match[0].length;
    const body = code.slice(start, start + MAX_FUNCTION_LENGTH);
    const end = match[4] === undefined ? findExpressionEnd(body, 0) : findObjectEnd(body, 0);
    functions.push({
      start,
      end: start + (end || body.length),
      name: match[1] ?? (match[3] || undefined),
      listEnd: match[2] ? match.index : undefined,
      parameters,
    });
  }
  return functions;
}

/** Find the start of the list that ends at `end`, such as `["a", "b"]` or `Object.keys(names)`. */
function findListStart(code: string, end: number): number {
  const first = Math.max(0, end - MAX_FUNCTION_LENGTH);
  let depth = 0;
  let quote = "";
  for (let index = end - 1; index >= first; index--) {
    const token = code[index]!;
    if (quote) {
      if (token === quote) quote = "";
    } else if (/["'`]/.test(token)) quote = token;
    else if (/[)\]}]/.test(token)) depth++;
    else if (/[([{]/.test(token)) {
      if (depth-- === 0) return index + 1;
    } else if (depth === 0 && !/[\w$.?]/.test(token)) return index + 1;
  }
  return first === 0 ? 0 : end;
}

function findArguments(code: string, start: number): Range[] {
  const found: Range[] = [];
  while (found.length < MAX_PARAMETERS) {
    const end = findExpressionEnd(code, start);
    if (end === null) break;
    found.push([start, end]);
    if (code[end] !== ",") break;
    start = end + 1;
  }
  return found;
}

/** Find the values that objects in the code give a property. */
function findProperties(code: string, [start, end]: Range, property: string): Range[] {
  const key = new RegExp(
    `(?<![\\w$.])["']?${property.replaceAll("$", "\\$")}["']?\\s{0,5}:`,
    "g",
  );
  return Array.from(code.slice(start, end).matchAll(key), (match): Range => {
    const valueStart = start + match.index + match[0].length;
    return [valueStart, Math.min(end, findExpressionEnd(code, valueStart) ?? end)];
  });
}

function groupByName(found: Iterable<readonly [name: string, start: number]>) {
  const groups = new Map<string, number[]>();
  for (const [name, start] of found) {
    const group = groups.get(name);
    if (group) group.push(start);
    else groups.set(name, [start]);
  }
  return groups;
}

/** Follows the values of one file. */
class PathValues {
  readonly #code: string;
  readonly #functions: ReadonlyMap<string, FunctionCode[]>;
  readonly #assignments: ReadonlyMap<string, number[]>;
  readonly #calls: ReadonlyMap<string, number[]>;
  readonly #known = new Map<string, readonly string[]>();
  #readLength = 0;

  constructor(code: string) {
    this.#code = code;
    const functions = new Map<string, FunctionCode[]>();
    for (const item of findFunctions(code)) {
      for (const { name } of item.parameters) {
        const group = functions.get(name);
        if (group) group.push(item);
        else functions.set(name, [item]);
      }
    }
    this.#functions = functions;
    const locate = (match: RegExpMatchArray) =>
      [match[1]!, match.index! + match[0].length] as const;
    this.#assignments = groupByName(Array.from(code.matchAll(ASSIGNMENT), locate));
    this.#calls = groupByName([
      ...Array.from(code.matchAll(CALL), locate),
      ...Array.from(code.matchAll(COMPONENT_CALL), locate),
    ]);
  }

  read(range: Range): readonly string[] {
    const expression = this.#code.slice(...range);
    const bindings = readUsedNames(expression).map((name) =>
      this.#findFunction(name, range[0])?.start ?? ""
    );
    const key = [expression, ...bindings].join("\0");
    const known = this.#known.get(key);
    if (known) return known;
    const paths = new Set<string>();
    this.#follow(range, undefined, 0, paths, new Set());
    const found = [...paths];
    this.#known.set(key, found);
    return found;
  }

  /** Find the innermost function around a position that has the name as a parameter. */
  #findFunction(name: string, position: number): FunctionCode | undefined {
    return this.#functions.get(name)?.findLast(({ start, end }) =>
      start <= position && position < end
    );
  }

  #follow(
    range: Range,
    property: string | undefined,
    step: number,
    paths: Set<string>,
    seen: Set<string>,
  ): void {
    const key = `${range[0]}:${range[1]}:${property ?? ""}`;
    if (seen.has(key) || step > MAX_STEPS || paths.size >= MAX_PATHS) return;
    seen.add(key);
    this.#readLength += range[1] - range[0];
    if (this.#readLength > MAX_READ_LENGTH) return;
    const values = property === undefined ? [] : findProperties(this.#code, range, property);
    if (values.length > 0) {
      for (const value of values) this.#follow(value, undefined, step, paths, seen);
      return;
    }
    const code = this.#code.slice(...range);
    this.#addPaths(code, paths);
    for (const [, name, read] of removeText(code).matchAll(USED_NAME)) {
      this.#followName(name!, read ?? property, range[0], step + 1, paths, seen);
    }
  }

  #followName(
    name: string,
    property: string | undefined,
    position: number,
    step: number,
    paths: Set<string>,
    seen: Set<string>,
  ): void {
    const owner = this.#findFunction(name, position);
    if (!owner) {
      for (const start of this.#assignments.get(name) ?? []) {
        this.#follow([start, this.#findEnd(start)], property, step, paths, seen);
      }
      return;
    }
    const parameter = owner.parameters.find((item) => item.name === name)!;
    this.#addPaths(parameter.fallback, paths);
    for (const value of this.#findPassed(owner, parameter.position)) {
      this.#follow(value, parameter.property ?? property, step, paths, seen);
    }
  }

  /** Find what the file passes to a parameter. */
  #findPassed({ name, listEnd }: FunctionCode, position: number): Range[] {
    if (listEnd !== undefined) {
      return position === 0 ? [[findListStart(this.#code, listEnd), listEnd]] : [];
    }
    return (this.#calls.get(name ?? "") ?? []).flatMap((start) => {
      const passed = findArguments(this.#code, start)[position];
      return passed ? [passed] : [];
    });
  }

  #findEnd(start: number): number {
    return findExpressionEnd(this.#code, start) ?? start;
  }

  #addPaths(code: string, paths: Set<string>): void {
    for (const path of readPathStrings(code)) {
      if (paths.size < MAX_PATHS) paths.add(path);
    }
  }
}

/** Create a function that finds the paths that flow into an expression of the code. */
export function createPathReader(code: string): (range: Range) => readonly string[] {
  let values: PathValues | undefined;
  return (range) => (values ??= new PathValues(code)).read(range);
}
