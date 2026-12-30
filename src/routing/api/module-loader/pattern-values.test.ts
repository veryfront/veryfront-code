import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type SourceAnalyzer, validateHTTPImports } from "./http-validator.ts";
import {
  analyzeSourceCapabilities,
  type SourceParseOptions,
} from "./source-capability-analyzer.ts";

/**
 * Each form takes `VALUE` out with a pattern, next to the same code written
 * with property reads. `v` holds the value in both.
 */
const FORMS: Record<string, readonly [pattern: string, reads: string]> = {
  "a property": ["const { a: v } = { a: VALUE }; USE", "const v = ({ a: VALUE }).a; USE"],
  "a quoted property": [
    "const { 'a': v } = { a: VALUE }; USE",
    "const v = ({ a: VALUE })['a']; USE",
  ],
  "a template property": [
    "const { [`a`]: v } = { a: VALUE }; USE",
    "const v = ({ a: VALUE })[`a`]; USE",
  ],
  "a nested property": [
    "const { a: { b: v } } = { a: { b: VALUE } }; USE",
    "const v = ({ a: { b: VALUE } }).a.b; USE",
  ],
  "a default value": ["const { a: v = VALUE } = o; USE", "const v = o.a ?? (VALUE); USE"],
  "a nested default value": [
    "const { a: { b: v = VALUE } } = o; USE",
    "const v = o.a.b ?? (VALUE); USE",
  ],
  "a default object": [
    "const { a: { b: v } = { b: VALUE } } = o; USE",
    "const t = o.a ?? { b: VALUE }; const v = t.b; USE",
  ],
  "a default in the rest of the parameters": [
    "((...[v = VALUE]) => { USE })(o)",
    "((...p) => { const v = p[0] ?? (VALUE); USE })(o)",
  ],
  "a list item": ["const [v] = [VALUE]; USE", "const v = [VALUE][0]; USE"],
  "a list item's default": ["const [v = VALUE] = o; USE", "const v = o[0] ?? (VALUE); USE"],
  "the rest of a list": ["const [...[v]] = [VALUE]; USE", "const v = [...[VALUE]][0]; USE"],
  "a later rest of a list": [
    "const [...r] = [0, VALUE]; const v = r[1]; USE",
    "const r = [...[0, VALUE]]; const v = r[1]; USE",
  ],
  "a property of a list item": [
    "const [{ a: v }] = [{ a: VALUE }]; USE",
    "const v = [{ a: VALUE }][0].a; USE",
  ],
  "a list item of a property": [
    "const { a: [v] } = { a: [VALUE] }; USE",
    "const v = ({ a: [VALUE] }).a[0]; USE",
  ],
  "the rest of an object": [
    "const { ...r } = { a: VALUE }; const v = r.a; USE",
    "const r = { ...{ a: VALUE } }; const v = r.a; USE",
  ],
  "a repeated declaration": [
    "var v = {}; var { a: v } = { a: VALUE }; USE",
    "var v = {}; var v = ({ a: VALUE }).a; USE",
  ],
  "an assignment": [
    "let v = {}; ({ a: v } = { a: VALUE }); USE",
    "let v = {}; v = ({ a: VALUE }).a; USE",
  ],
  "an assignment with a type": [
    "let v: any = {}; ({ a: (v as any) } = { a: VALUE }); USE",
    "let v: any = {}; (v as any) = ({ a: VALUE }).a; USE",
  ],
  "a nested assignment": [
    "let v = {}; ({ a: { b: v } } = { a: { b: VALUE } }); USE",
    "let v = {}; v = ({ a: { b: VALUE } }).a.b; USE",
  ],
  "an assignment's default": [
    "let v = {}; ({ a: v = VALUE } = o); USE",
    "let v = {}; v = o.a ?? (VALUE); USE",
  ],
  "a list assignment": ["let v = {}; [v] = [VALUE]; USE", "let v = {}; v = [VALUE][0]; USE"],
  "an assignment in an inner block": [
    "let v = {}; { const s = { a: VALUE }; ({ a: v } = s); } USE",
    "let v = {}; { const s = { a: VALUE }; v = s.a; } USE",
  ],
  "an assignment to a property": [
    "const t = {}; ({ a: t.p } = { a: VALUE }); const v = t.p; USE",
    "const t = {}; t.p = ({ a: VALUE }).a; const v = t.p; USE",
  ],
  "a parameter's default": [
    "return (({ a: v = VALUE }) => { USE })(o);",
    "return ((p) => { const v = p.a ?? (VALUE); USE })(o);",
  ],
  "a nested parameter's default": [
    "return (({ a: { b: v } = { b: VALUE } }) => { USE })(o);",
    "return ((p) => { const t = p.a ?? { b: VALUE }; const v = t.b; USE })(o);",
  ],
  "a whole parameter's default": [
    "return (({ a: v } = { a: VALUE }) => { USE })();",
    "return ((p) => { const t = p ?? { a: VALUE }; const v = t.a; USE })();",
  ],
  "a caught error": [
    "try { o(); } catch ({ a: v = VALUE }) { USE }",
    "try { o(); } catch (e) { const v = e.a ?? (VALUE); USE }",
  ],
  "a loop": [
    "for (const { a: v } of [{ a: VALUE }]) { USE }",
    "for (const i of [0]) { const v = [{ a: VALUE }][0].a; USE }",
  ],
  "a loop's default": [
    "for (const { a: v = VALUE } of o) { USE }",
    "for (const i of o) { const v = i.a ?? (VALUE); USE }",
  ],
  "a loop that assigns": [
    "let v = {}; for ({ a: v = VALUE } of o) { USE }",
    "let v = {}; for (const i of o) { v = i.a ?? (VALUE); USE }",
  ],
  "a variable key": [
    "const { [k]: v } = { a: VALUE }; USE",
    "const v = ({ a: VALUE })[k]; USE",
  ],
  "a nested variable key": [
    "const { a: { [k]: v } } = { a: { b: VALUE } }; USE",
    "const v = ({ a: { b: VALUE } }).a[k]; USE",
  ],
};

const VALUES = [
  "require",
  "process",
  "process.getBuiltinModule",
  "Deno",
  "Object.assign",
  "Object.getOwnPropertyDescriptor",
  "Object.setPrototypeOf",
  "Reflect",
  "Reflect.get",
  "globalThis",
  "Worker",
  "() => 1",
  "{ x: 1 }",
  "[1]",
  "'text'",
  "1",
];

/** Plain data leads nowhere, so another value of a variable may be accepted. */
const DATA = new Set(["{ x: 1 }", "[1]", "'text'", "1"]);
const ANOTHER_VALUE = new Set([
  "a repeated declaration",
  "an assignment",
  "an assignment with a type",
  "a nested assignment",
  "an assignment's default",
  "a list assignment",
  "an assignment in an inner block",
  "a loop that assigns",
]);

const USES = [
  "return v;",
  "return v.x;",
  "return v[k];",
  "return v[0];",
  "return v('node:path');",
  "return v.constructor;",
  "return new v.Command('ls');",
  "return new v(k);",
  "return v(k, 'constructor');",
  "return v.get(k, 'constructor');",
  "return v.getBuiltinModule('path');",
  "return n[v];",
];

function moduleSource(form: string, value: string, use: string): string {
  const body = form.replaceAll("VALUE", () => value).replaceAll("USE", () => use);
  return `export const read = (o, k, n) => { ${body} };`;
}

/** Runs the first check alone. */
const FIRST_CHECK_ONLY: SourceAnalyzer = Object.assign(
  (source: string, options: SourceParseOptions) => analyzeSourceCapabilities(source, options),
  { analyzePatterns: () => Promise.resolve(null) },
);

async function isAccepted(
  source: string,
  acceptVariableKeys: boolean,
  analyze?: SourceAnalyzer,
): Promise<boolean> {
  try {
    await validateHTTPImports(source, [], { acceptVariableKeys, analyze });
    return true;
  } catch (error) {
    // Only a refusal is an answer: a module that does not parse proves nothing.
    assert(error instanceof Error && !error.message.includes("could not parse"), source);
    return false;
  }
}

/** Modules that declare `env` inside and outside the function that uses it. */
function environmentModules(declared: string, use: string): string[] {
  const inside = declared.startsWith("import")
    ? declared.replace(/;(.*)$/, `; export function f(k) { $1 ${use} }`)
    : `export function f(k) { ${declared} ${use} }`;
  return [inside, `${declared} export function f(k) { ${use} }`];
}

describe("routing/api/module-loader values taken out by a pattern", () => {
  for (const [name, [pattern, reads]] of Object.entries(FORMS)) {
    it(`treats ${name} like the same property read`, async () => {
      const differences: string[] = [];
      const values = VALUES.filter((value) => !ANOTHER_VALUE.has(name) || !DATA.has(value));
      const cases = values.flatMap((value) =>
        USES.flatMap((use) => [false, true].map((keys) => ({ value, use, keys })))
      );
      for (const { value, use, keys } of cases) {
        const source = moduleSource(pattern, value, use);
        if (!await isAccepted(source, keys)) continue;
        if (!await isAccepted(moduleSource(reads, value, use), keys)) differences.push(source);
      }
      assertEquals(differences, []);
    });
  }

  const EXPORTS: Record<string, readonly [pattern: string, reads: string]> = {
    "a property": ["export const { a: v } = { a: VALUE };", "export const v = ({ a: VALUE }).a;"],
    "a default value": [
      "const o = {}; export const { a: v = VALUE } = o;",
      "const o = {}; export const v = o.a ?? (VALUE);",
    ],
    "a nested default value": [
      "const o = {}; export const { a: { b: v } = { b: VALUE } } = o;",
      "const o = {}; const t = o.a ?? { b: VALUE }; export const v = t.b;",
    ],
    "a list item's default": [
      "const o = []; export const [v = VALUE] = o;",
      "const o = []; export const v = o[0] ?? (VALUE);",
    ],
    "a name declared before": [
      "const { a: { b: v } } = { a: { b: VALUE } }; export { v };",
      "const v = ({ a: { b: VALUE } }).a.b; export { v };",
    ],
  };
  for (const [name, [pattern, reads]] of Object.entries(EXPORTS)) {
    it(`treats ${name} in an export like the same property read`, async () => {
      const differences: string[] = [];
      for (const value of VALUES) {
        const source = pattern.replaceAll("VALUE", () => value);
        if (
          await isAccepted(source, false) &&
          !await isAccepted(reads.replaceAll("VALUE", () => value), false)
        ) differences.push(source);
      }
      assertEquals(differences, []);
    });
  }

  const REFUSED: Record<string, readonly string[]> = {
    "a class given to a variable that holds an object": [
      "let o = { run: require }; ({ a: o = class {} } = {}); o.run('q');",
      "export const f = (o = class {}) => { o = { run: require }; o.run('q'); };",
    ],
    "two values of one variable from one object": [
      "const o = { b: require }; let v; ({ a: v } = o); v = o.b; v('q');",
      "const o = { b: require }; var { a: v } = o; var v = o.b; v('q');",
      "const o = { b: require }; export const f = (v = o.a) => { v = o.b; v('q'); };",
      "const o = { b: eval }; let v; ({ a: v } = o); v = o.b; v('q');",
    ],
    "a default from the same object": [
      "const o = { b: require }; const { a: v = o.b } = o; v('q');",
      "const o = { b: require }; let v; ({ a: v = o.b } = o); v('q');",
      "const o = [0, require]; const [v = o[1]] = o; v('q');",
      "const o = { b: require }; const { a: { z: v = o.b } } = o; v('q');",
    ],
    "a write inside a pattern": [
      "const o = { b: require }; const { b: v, a = (o.b = 1) } = o; v('q');",
      "const o = { b: require }; const { x = (o.b = 1) } = { x: 2 }; o.b('q');",
      "const o = { b: require }; const { b: v, [(o.b = 1, 'c')]: w } = o; v('q');",
      "const o = { b: require }; const [x = (o.b = 1)] = [2]; o.b('q');",
      "const o = { b: require }; let x; ({ x = (o.b = 1) } = { x: 2 }); o.b('q');",
      "const o = { b: require }; export const f = ({ x = (o.b = 1) }) => o.b('q');",
      "const o = { b: require }; const { x = Object.defineProperty(o, 'b', { value: 1 }) } = { x: 2 }; o.b('q');",
    ],
    "a constant from a value that is not written next to it": [
      "const g = () => ({ a: require }); const { a: v } = g(); v('q');",
      "class K { static r = require; } const { r: v } = K; v('q');",
      "let l; l = { a: require }; const { a: v } = l; v('q');",
    ],
    "a named function that is written into the pattern's source": [
      "function g() {} let v = {}; ({ a: v } = { a: g }); v.constructor('q')();",
      "function g() {} const o = { a: g }; let v = {}; ({ a: v } = o); v.constructor('q')();",
      "function g() {} let v = {}; [v] = [g]; v.constructor('q')();",
      "function g() {} let v = {}; ({ a: { b: v } } = { a: { b: g } }); v.constructor('q')();",
      "function g() {} let v = {}; ({ a: v = g } = {}); v.constructor('q')();",
    ],
    "a function that a property is given later": [
      "const o = {}; o.a = () => 1; let v = {}; ({ a: v } = o); v.constructor('q')();",
      "const o = { a: {} }; o.a = require; let { a: v } = o; v('q');",
      "const o = { b() {} }; o.a = require; let v; ({ a: v } = o); v('q');",
      "class K { static r = require; } let { r: v } = K; v('q');",
      "function g() {} g.a = require; let { a: v } = g; v('q');",
    ],
    "a name taken out of plain data": [
      "var n = 'x'; var { a: n } = { a: 'constructor' }; (() => 1)[n]('q')();",
      "const o = {}; const { constructor: { constructor: f } } = o; f('q')();",
    ],
    "the extensions of require": [
      "const { extensions: e } = require; e['.js'] = 1;",
      "const { a: { extensions: e } } = { a: require }; e['.js'] = 1;",
      "const { a: { extensions: e } = require } = {}; e['.js'] = 1;",
      "export const f = ({ extensions: e } = require) => { e['.js'] = 1; };",
      "let e; ({ extensions: e } = require); e['.js'] = 1;",
    ],
    "a method that defines accessors": [
      "const i = {}; const { __defineGetter__: d } = i; d.call(i, 'constructor', () => 1); i.constructor('q');",
      "const i = {}; const { a: { __defineSetter__: d } } = { a: i }; d.call(i, 'constructor', () => 1); i.constructor('q');",
    ],
  };
  for (const [name, sources] of Object.entries(REFUSED)) {
    it(`follows ${name}`, async () => {
      const accepted: string[] = [];
      for (const source of sources) if (await isAccepted(source, false)) accepted.push(source);
      assertEquals(accepted, []);
    });
  }

  const ORDINARY: Record<string, string> = {
    "named properties":
      `export const f = ({ a, b: { c = 1 } = {}, ...rest }) => ({ a, c, d: rest.d });`,
    "a list": `export const f = (o) => { const [first, ...others] = o; return [first, others]; };`,
    "entries in a loop":
      `export const f = (o) => { const out = []; for (const [k, v] of Object.entries(o)) out.push(k + v); return out; };`,
    "swapped variables": `export const f = (a, b) => { [a, b] = [b, a]; return a.x + b.x; };`,
    "a callback's default": `export const f = ({ onDone = () => {} } = {}) => { onDone(); };`,
    "a number from a list":
      `export const f = (items) => { let [i, n] = [0, items.length]; for (; i < n; i++) items.at(i); return i; };`,
    "exported names": `const o = { a: 1, b: { c: 2 } }; export const { a, b: { c = 3 } } = o;`,
    "a variable named like a parameter":
      `export const f = ({ n = 1 }, i = 0) => { var n = n + 1; var i; for (i = 0; i < n; i++) n--; return n; };`,
    "a default next to other extensions":
      `export const f = ({ extensions = [".ts"] }) => extensions.map((e) => e.slice(1));`,
    "the rest merged into a new object":
      `export const f = (r) => { let { end = {}, ...target } = r || {}; target = { ...target, ...end }; const out = []; for (const key in target) out.push(target[key]); return out; };`,
    "a parameter with a fallback": `export const f = (o, k) => { if (!o) o = {}; return o[k]; };`,
    "a parameter copied into itself":
      `export const f = async (o, names) => { if (names.some((n) => !o[n])) { o = { ...o, a: 1 }; } return o; };`,
    "a parameter's property with a new value":
      `export const f = ({ x }, k) => { x = {}; return x[k]; };`,
    "a default parameter with a new value":
      `export const f = (o = {}, k) => { o = { ...o }; return o[k]; };`,
    "a parameter's nested default with a new value":
      `export const f = ({ a: { x = {} } = {} }, k) => { x = {}; return x[k]; };`,
    "a declared property with a new value":
      `export const f = (l, k) => { let { o } = l; if (!o) o = {}; return o[k]; };`,
    "a declared property copied into itself":
      `export const f = (l, k) => { let { o = {}, n = 1 } = l; o = { ...o, n }; return o[k]; };`,
    "a nested property with a new value":
      `import { l } from "./l.ts"; export const f = (k) => { let { a: { o } } = l; o = {}; return o[k]; };`,
    "a default that reads a replaced property":
      `const o = { b: Object }; o.b = 1; const { x = o.b } = {}; const [y = o.b] = []; export { x, y };`,
    "a variable that starts as its parameter":
      `export const f = (o = {}, k) => { var o; o = {}; return o[k]; };`,
    "a variable that replaces its parameter":
      `export const f = (o = {}, k) => { var o = {}; return o[k]; };`,
    "a caught property with a new value":
      `export const f = (k) => { try { k(); } catch ({ x }) { x = {}; return x[k]; } };`,
    "a loop variable with a new value":
      `export const f = (l, k) => { for (let x of l) { x = {}; return x[k]; } };`,
    "the rest without a removed property":
      `const { meta: _, ...data } = { meta: Object, count: 1 }; export { data };`,
    "the rest without a removed item": `const [_, ...data] = [Object, 1]; export { data };`,
    "the rest of a named object without a removed property":
      `const field = { type: Object, label: "a" }; const { type, ...shown } = field; export { shown };`,
    "the rest of a named object with a spread without a removed property":
      `export function field(options) { const field = { type: Object, ...options }; const { type, ...shown } = field; return shown; }`,
    "the rest of an object with two names without a removed property":
      `const first = { type: Object, label: "a" }; const field = first; const { type, ...shown } = field; export { shown };`,
    "the rest of a nested object without a removed property":
      `const all = { name: { type: Object, label: "a" } }; const { name: { type, ...shown } } = all; export { shown };`,
    "the rest of an object that spreads a named one":
      `const base = { type: Object, label: "a" }; const field = { ...base }; const { type, ...shown } = field; export { shown };`,
    "the rest of an object with a replaced property":
      `const field = { type: Object, internal: true }; field.type = "object"; const { internal, ...shown } = field; export { shown };`,
    "the rest of a parameter named like an object":
      `const options = { type: Object }; export function f(options) { const { id, ...rest } = options; return rest; } export const n = options.n;`,
    "the rest of an object that is replaced":
      `let field = { type: Object, n: 1 }; field = { type: "object", n: 1 }; const { n, ...shown } = field; export { shown };`,
    "a property of a parameter with a type and a new value":
      `export function f(data, k) { let { o } = data as any; if (!o) o = {}; return o[k]; }`,
    "a property of one of two parameters with a new value":
      `export function f(a, b, k) { let { o } = k ? a : b?.c!; if (!o) o = {}; return o[k]; }`,
    "a property of a parameter with a fallback and a new value":
      `export function f(data, k) { let { o } = data ? data : {}; if (!o) o = {}; return o[k]; }`,
    "a property of a parameter with a default and a new value":
      `export function f(data, k) { let { o } = data || { o: { n: 1 } }; if (!o) o = {}; return o[k]; }`,
    "a property of a copy with a new value":
      `export function f(data, k) { let { o } = { ...data }; if (!o) o = {}; return o[k]; }`,
    "a property with a data default and a new value":
      `export function f(data, k) { let { o = { n: 1 } } = data; o = { ...o, n: 2 }; return o[k]; }`,
    "an assigned property with a new value":
      `export function f(data, k) { let o; ({ o } = data || {}); o = { ...o }; return o[k]; }`,
    "an assigned property with a default and a new value":
      `export function f(data, k) { let o; const all = ({ o = { n: 1 } } = data); o = { ...o, all }; return o[k]; }`,
    "a property with a named default and a new value":
      `const defaults = {}; export function f(data, k) { let { o = defaults } = data; o = { ...o, n: 1 }; return o[k]; }`,
    "a property with a default from a named object and a new value":
      `const all = { o: {} }; export function f(data, k) { let { o = all.o } = data; o = { ...o, n: 1 }; return o[k]; }`,
    "a property with a default next to a function":
      `const defaults = { o: {}, onError() {} }; export function f(data, k) { let { o = defaults.o } = data; o = { ...o }; return o[k]; }`,
    "a property next to a function":
      `const defaults = { o: {}, onError() {} }; export function f(k) { let { o } = defaults; o = { ...o }; return o[k]; }`,
    "a property that may be given next to a function":
      `function onError() {} export function f(data, k) { let { o } = { onError, ...data }; if (!o) o = {}; return o[k]; }`,
    "a property of a function":
      `function C() {} C.o = { a: 1 }; export function f(k) { let { o } = C; if (!o) o = {}; return o[k]; }`,
    "a property of a class":
      `class C { static o = { a: 1 }; run() {} } export function f(k) { let { o } = C; o = { ...o }; return o[k]; }`,
    "a property with a default that is assigned later":
      `const defaults = {}; defaults.o = {}; export function f(data, k) { let { o = defaults.o } = data; o = { ...o }; return o[k]; }`,
    "a value from a call that is written into the source":
      `import { g } from "./g.ts"; export function f(k) { let { o } = { o: g() }; o = { ...o }; return o[k]; }`,
    "the versions of a process":
      `export function f(k) { let { versions } = process; if (!versions) versions = {}; return versions[k]; }`,
    "a property that another object is given a function for":
      `const s = { o: {} }; export function f(button, k) { button.o = () => 1; let { o } = s; o = { ...o }; return o[k]; }`,
    "a property with an imported default and a new value":
      `import { defaults } from "./d.ts"; export function f(data, k) { let { o = defaults } = data; o = { ...o, n: 1 }; return o[k]; }`,
    "an assigned property with a type and a new value":
      `export function f(data, k) { let o; ({ o: (o as any) } = data); o = {}; return o[k]; }`,
    "the rest of a named list without a removed item":
      `const list = [Object, 1]; const [_, ...shown] = list; export { shown };`,
    "a removed property": `export const f = (o) => { const { id: _, ...rest } = o; return rest; };`,
  };
  for (const [name, source] of Object.entries(ORDINARY)) {
    it(`accepts ${name}`, async () => {
      assertEquals(await isAccepted(source, false), true);
    });
  }

  const ENVIRONMENT: Record<string, string> = {
    "a property of process": "let { env } = process;",
    "a constant property of process": "const { env } = process;",
    "a property of the global process": "let { env } = globalThis.process;",
    "a property of a named process": "const p = process; let { env } = p;",
    "a property of a grouped process": "let { env } = (0, process);",
    "a property of a process in an object": "const c = { process }; let { env } = c.process;",
    "a property of a process in a nested object":
      "const c = { a: { p: globalThis.process } }; let { env } = c.a.p;",
    "a property of a chosen process":
      "let { env } = typeof process === 'undefined' ? { env: {} } : process;",
    "a property of a process that may be missing": "let { env } = globalThis.process ?? {};",
    "a property taken out twice":
      "const c = { process }; const { process: p } = c; let { env } = p;",
    "a property taken out in one pattern": "let { process: { env } } = globalThis;",
    "a property of an object that names it": "const c = { env: process.env }; let { env } = c;",
    "a property of an object with more": "const c = { env: process.env, f() {} }; let { env } = c;",
    "a property of a process that is chosen last":
      "let { env } = typeof process !== 'undefined' ? process : { env: {} };",
    "a property with a fallback in an object": "let { a: env } = { a: process.env || {} };",
    "a property of a copied process": "let { env } = { ...process };",
    "a property of defaults and options":
      "const defaults = { env: process.env, log() {} }; let { env } = { ...defaults, ...globalThis.o };",
    "a property next to a function":
      "function run() {} let { env } = { env: process.env || {}, run, ...globalThis.o };",
    "a property of an imported process":
      "import process from 'node:process'; let { a: env } = { a: process.env };",
    "imported variables": "import { env as e } from 'node:process'; let { a: env } = { a: e };",
    "a named property in an object": "const { env: e } = process; let { a: env } = { a: e };",
    "a renamed property": "const { env: vars } = process; let env = vars;",
    "a renamed property of another name": "let { env: vars, argv } = process; let env = vars;",
    "a property with a default": "let { env = {} } = process;",
    "an assigned property": "let env = {}; ({ env } = process);",
    "a nested property": "let { env: { ...env } } = process;",
    "the rest of the variables": "let { KEY, ...env } = process.env;",
    "the constant rest of the variables": "const { KEY, ...rest } = process.env; let env = rest;",
    "the rest of the renamed variables":
      "const { env: vars } = process; let { KEY = 'x', ...env } = vars;",
    "one variable": "let { HOST: env = 'h' } = process.env;",
    "a value written next to it": "let { a: env } = { a: process.env };",
  };
  const ENVIRONMENT_USES = [
    "return env.KEY;",
    "return env[k];",
    "env = { ...env }; return env[k];",
    "if (!env) env = {}; return env[k];",
    "const { [k]: one } = env; return one;",
    "const { A, B = env.C } = env; return A + B;",
    "return Object.keys(env).map((name) => env[name]);",
    "return { ...env };",
  ];
  for (const [name, declared] of Object.entries(ENVIRONMENT)) {
    it(`leaves environment variables from ${name} to the first check`, async () => {
      const differences: string[] = [];
      let accepted = 0;
      const cases = ENVIRONMENT_USES.flatMap((use) => environmentModules(declared, use))
        .flatMap((source) => [false, true].map((keys) => ({ source, keys })));
      for (const { source, keys } of cases) {
        if (!await isAccepted(source, keys, FIRST_CHECK_ONLY)) continue;
        accepted++;
        if (!await isAccepted(source, keys)) differences.push(source);
      }
      assertEquals(differences, []);
      assert(accepted > 0);
    });
  }

  it("accepts environment variables that are copied before they are read", async () => {
    const source =
      "export const f = (k) => { let { env } = process; env = { ...env }; return env[k]; };";
    assertEquals(await isAccepted(source, false), true);
  });

  it("still follows other values next to environment variables", async () => {
    for (
      const source of [
        `let { env: v } = { env: require }; v("q");`,
        `let v = {}; ({ env: v } = { env: () => 1 }); v.constructor("q")();`,
        `const process = { env: () => 1 }; let v = {}; ({ env: v } = process); v.constructor("q")();`,
        `let { HOST: v = require } = process.env; v("q");`,
        `let { env: v } = { env: require } || process; v("q");`,
        `const { env: { constructor: { constructor: v } } } = process; v("q")();`,
      ]
    ) assertEquals(await isAccepted(source, false), false, source);
  });

  it("finds a value behind functions that return each other", async () => {
    const source = (last: string) =>
      `function a() { return [b, a, c]; } function b() { return [a, c]; } function c() { return [b, a, ${last}]; } export { a, b, c };`;
    assertEquals(await isAccepted(source("1"), false), true);
    assertEquals(await isAccepted(source("Reflect"), false), false);
  });

  it("looks at a shared result once, however many functions return it", async () => {
    const steps = Array.from(
      { length: 40 },
      (_, i) =>
        `function f${i}(e) { let { x: v, p } = f${i + 1}(e); if (p) { let { x: w } = f${
          i + 1
        }(e); v = { l: v, r: w }; } return { x: v, p }; }`,
    );
    const chain = `${steps.join("\n")}\nfunction f40(e) { return { x: e.x, p: e.p }; }`;
    const started = performance.now();
    assertEquals(await isAccepted(`${chain}\nexport { f0 };`, false), true);
    assert(performance.now() - started < 5_000);
  });

  it("proves nothing about the rest of an unknown value", async () => {
    for (
      const source of [
        `export const f = (o, k) => { const { a, ...r } = o; return r[k]; };`,
        `export const f = (o) => { const { a, ...r } = o; return r.constructor("x"); };`,
        `export const f = (o, k) => { const [a, ...r] = o; return r[k]; };`,
        `export const f = (o) => { const [a, ...r] = o; return r.constructor("x"); };`,
        `export const f = (o, k) => { let [a, ...r] = o; r = []; return r[k]; };`,
      ]
    ) assertEquals(await isAccepted(source, false), false, source);
  });

  it("follows what a default writes to a parameter that the body declares again", async () => {
    for (
      const source of [
        `export const f = (k, v, g = (v = () => 1)) => { var v; const c = v.constructor(k); v = {}; return c(); };`,
        `export const f = (k, v, g = () => { v = () => 1; }) => { var v; g(); const c = v.constructor(k); v = {}; return c(); };`,
        `export const f = (k, v, { a } = (v = () => 1)) => { var v; const { constructor: c } = v; v = {}; return c(k); };`,
        `export const f = (k, S, g = (S = () => "constructor")) => { const c = (() => 1)[S()](k); var S = Symbol; return c(); };`,
      ]
    ) assertEquals(await isAccepted(source, false), false, source);
  });

  it("judges the rest written to a variable like a copy written to it", async () => {
    for (
      const [declared, use] of [
        ["let r = [];", "r.constructor(k)()"],
        ["let r = 0;", "k[r]"],
      ] as const
    ) {
      for (const write of ["({ ...r } = o);", "r = { ...o };"]) {
        const source = `export const f = (k, o) => { ${declared} ${write} return ${use}; };`;
        assertEquals(await isAccepted(source, false), false, source);
      }
    }
  });

  it("lets a default see what the pattern's source writes", async () => {
    for (
      const source of [
        `const o = {}; o.b = 1; let x; ({ x = o.b } = (o.b = require, {})); x("q");`,
        `const o = {}; o.b = 1; const { x = o.b, y } = { y: (o.b = require) }; x("q");`,
        `const o = {}; o.b = 1; const [x = o.b, y] = [, (o.b = require)]; x("q");`,
        `const o = {}; o.b = 1; const { a: { x = o.b } = (o.b = require, {}) } = {}; x("q");`,
        `const o = {}; o.b = 1; let x; for ({ x = o.b } of [{}, {}]) { o.b = require; } x("q");`,
        `const o = {}; const { x = (o.b = require, o.b("q")) } = { y: o.b = 1 };`,
        `const o = {}; const { y = (o.b = require), x = o.b("q") } = (o.b = 1, {});`,
        `const o = {}; const [y = (o.b = require), x = o.b] = (o.b = 1, []); x("q");`,
        `const o = {}; const { a: { x = o.b("q") } = (o.b = require, {}) } = (o.b = 1, {});`,
      ]
    ) assertEquals(await isAccepted(source, false), false, source);
  });

  it("finds what is left in the rest of a named value", async () => {
    for (
      const source of [
        `const o = { a: 1, b: require }; const { a, ...r } = o; r.b("q");`,
        `const o = { a: 1, b: 2 }; o.b = require; const { a, ...r } = o; r.b("q");`,
        `const o = { a: 1, b: require } as const; const p = o; const { a, ...r } = p; r.b("q");`,
        `const o = { c: { a: 1, b: require } }; const { c: { a, ...r } } = o; r.b("q");`,
        `const o = [1, require]; const [a, ...r] = o; r[0]("q");`,
      ]
    ) assertEquals(await isAccepted(source, false), false, source);
  });

  it("finds a value in the rest of a list that has a spread", async () => {
    const source = (list: string) => `const [_, ...data] = ${list}; export { data };`;
    assertEquals(await isAccepted(source("[1, ...[Object]]"), false), false);
  });

  it("reads nested defaults once per level", async () => {
    let pattern = "{ a: v = 1 }";
    for (let depth = 0; depth < 24; depth++) pattern = `{ a: ${pattern} = {} }`;
    const started = performance.now();
    assertEquals(
      await isAccepted(`export const f = (${pattern}) => v;`, false),
      true,
    );
    assert(performance.now() - started < 5_000);
  });
});
