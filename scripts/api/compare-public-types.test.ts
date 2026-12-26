import {
  assertEquals,
  assertNotEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  comparePublicTypes,
  type PackageTree,
  packageTree,
} from "./compare-public-types.ts";

type Modules = Record<string, string>;

/** A package whose entry point is `entry.d.ts`. */
function tree(modules: Modules, version = "0.1.0"): PackageTree {
  const files = new Map([[
    "/package.json",
    JSON.stringify({
      version,
      exports: { "./a": { types: "./esm/entry.d.ts" } },
    }),
  ]]);
  for (const [name, text] of Object.entries(modules)) {
    files.set(`/esm/${name}.d.ts`, text);
  }
  return packageTree(files);
}

function changes(before: string | Modules, after: string | Modules): string[] {
  const modules = (value: string | Modules) =>
    typeof value === "string" ? { entry: value } : value;
  return comparePublicTypes(
    tree(modules(before)),
    tree(modules(after), "0.1.1"),
    ["./a"],
  ).breaks.map(({ entry, name, kind }) =>
    name ? `${entry}#${name} ${kind}` : `${entry} ${kind}`
  );
}

describe("comparePublicTypes", () => {
  it("accepts what says the same", () => {
    assertEquals(
      changes(
        '/** Old text. */\nexport interface A { x: string }\nexport declare const VERSION: "0.1.0";',
        '/** New text. */\nexport interface A {\n    x: string;\n}\nexport declare const VERSION: "0.1.1";'
          .replace("x: string;", "x: string"),
      ),
      [],
    );
  });

  it("accepts new exports, and changes that no export reaches", () => {
    assertEquals(
      changes(
        {
          entry: 'export { A } from "./a.js";',
          a: "export interface A { x: 1 }\nexport interface Unused { x: 1 }",
        },
        {
          entry: 'export { A } from "./a.js";\nexport declare const b: 1;',
          a: "export interface A { x: 1 }\nexport interface Unused { x: 2 }",
        },
      ),
      [],
    );
  });

  it("reports a removed or renamed export and entry point", () => {
    assertEquals(
      changes("export declare const a: 1;", "export declare const b: 1;"),
      ["./a#a export-removed"],
    );
    const empty = new Map([[
      "/package.json",
      '{"version":"0.1.1","exports":{"./b":{"types":"./esm/b.d.ts"}}}',
    ], ["/esm/b.d.ts", "export {};"]]);
    assertEquals(
      comparePublicTypes(
        tree({ entry: "export {};" }),
        packageTree(empty),
        ["./a", "./b"],
      ).breaks.map(({ entry, kind }) => [entry, kind]),
      [["./a", "entry-removed"]],
    );
  });

  // Each of these looks compatible to the compiler, or is easy to misjudge.
  const reported: Array<[string, string, string]> = [
    ["a new optional property", "{ x: 1 }", "{ x: 1; y?: 1 }"],
    ["a removed optional property", "{ x: 1; y?: 1 }", "{ x: 1 }"],
    ["a method parameter", "{ f(x: 1 | 2): void }", "{ f(x: 1): void }"],
    [
      "a method receiver",
      "{ f(this: { x: 1 | 2 }): void }",
      "{ f(this: { x: 1 }): void }",
    ],
    ["a type parameter", "{ f<T>(): void }", "{ f<T, U>(): void }"],
    ["a constraint", "{ f<T>(): void }", "{ f<T extends 1>(): void }"],
    [
      "an overload that comes first",
      "{ f(x: 1): 1 }",
      "{ f(x: unknown): 2; f(x: 1): 1 }",
    ],
  ];
  for (const [title, before, after] of reported) {
    it(`reports ${title}`, () => {
      assertEquals(
        changes(`export interface A ${before}`, `export interface A ${after}`),
        ["./a#A changed"],
      );
    });
  }

  it("reports overloads in another order", () => {
    const [first, second] = [
      "export declare function f(x: 1): 1;",
      "export declare function f(x: unknown): 2;",
    ];
    assertEquals(
      changes(`${first}\n${second}`, `${second}\n${first}`),
      ["./a#f changed"],
    );
  });

  it("reports the default of a type parameter", () => {
    assertEquals(
      changes(
        "export interface A<T = 1, U = T> { x: U }",
        "export interface A<T = 1, U = 1> { x: U }",
      ),
      ["./a#A changed"],
    );
  });

  it("reports a private type once, where it changes", () => {
    const entry = 'import type { P } from "./p.js";\n' +
      "export type A<T> = T extends P ? 1 : 2;\nexport declare const b: P;";
    const result = comparePublicTypes(
      tree({ entry, p: "export type P = string;" }),
      tree({ entry, p: "export type P = number;" }),
      ["./a"],
    );
    assertEquals(
      result.breaks.map(({ entry, name, detail }) => [entry, name, detail]),
      [[
        "p",
        "P",
        "Was: export type /esm/p#P = string ;\n    Now: export type /esm/p#P = number ;\n    Reaches ./a#A, ./a#b.",
      ]],
    );
  });

  it("keeps symbols with the same name in different modules apart", () => {
    const modules = {
      x: "export declare const tag: unique symbol;",
      y: "export declare const tag: unique symbol;",
    };
    const entry = (name: string) =>
      'export { tag as X } from "./x.js";\nexport { tag as Y } from "./y.js";\n' +
      `import { tag } from "./${name}.js";\n` +
      "export declare function f(x: typeof tag): void;";
    assertEquals(
      changes(
        { ...modules, entry: entry("x") },
        { ...modules, entry: entry("y") },
      ),
      ["./a#f changed"],
    );
  });

  it("reports an export that now has another source", () => {
    const cases: Array<[Modules, Modules]> = [
      [
        { entry: 'export { A } from "one";' },
        { entry: 'export { A } from "two";' },
      ],
      [
        {
          entry: 'export { A } from "./p.js";',
          p: "export declare class A {}",
        },
        {
          entry: 'export type { A } from "./p.js";',
          p: "export declare class A {}",
        },
      ],
      [
        { entry: 'import { B } from "one";\nexport type A = B;' },
        { entry: 'import { C as B } from "one";\nexport type A = B;' },
      ],
    ];
    for (const [before, after] of cases) {
      assertEquals(changes(before, after), ["./a#A changed"]);
    }
  });

  it("follows modules that are used as a whole", () => {
    const before = "export declare const x: 1;";
    const after = "export declare const x: 2;";
    for (
      const entry of [
        'export * as ns from "./p.js";',
        'export declare const ns: typeof import("./p.js");',
        'import * as p from "./p.js";\nexport declare const ns: typeof p;',
        'import * as p from "./p.js";\nexport declare const ns: typeof p.x;',
      ]
    ) {
      assertEquals(
        changes({ entry, p: before }, { entry, p: after }),
        ["p#x changed"],
      );
    }
  });

  it("reports a star export that the compiler cannot list", () => {
    assertEquals(
      changes('export * from "one";', "export {};"),
      ['./a#export * from "one"; export-removed'],
    );
  });

  it("reports a change to global types", () => {
    assertEquals(
      changes(
        "export {};\ndeclare global { interface Window { x: 1 } }",
        "export {};\ndeclare global { interface Window { x: 2 } }",
      ),
      [
        "entry#global.Window changed",
        "entry#global changed",
        "global types changed",
      ],
    );
  });

  it("gives a change another digest when a new private type changes", () => {
    const old = tree({ entry: "export interface A { x: 1 }" });
    const digest = (p: string) => {
      const next = tree({
        entry: 'import { P } from "./p.js";\nexport interface A { x: P }',
        p: `export type P = ${p};`,
      });
      return comparePublicTypes(old, next, ["./a"]).breaks
        .find(({ name }) => name === "A")?.digest;
    };
    assertEquals(digest("1"), digest("1"));
    assertNotEquals(digest("1"), digest("2"));
  });

  it("gives a moved export another digest when its declaration changes", () => {
    const old = tree({
      entry: 'export { A } from "./old.js";',
      old: "export interface A { x: 1 }",
    });
    const digests = ["1", "2"].map((type) =>
      comparePublicTypes(
        old,
        tree({
          entry: 'export { A } from "./new.js";',
          new: `export interface A { x: ${type} }`,
        }),
        ["./a"],
      ).breaks.map(({ digest }) => digest)
    );
    assertEquals(digests.map(({ length }) => length), [1, 1]);
    assertNotEquals(digests[0], digests[1]);
  });

  it("reports a moved export and its old declaration under two names", () => {
    const p = (type: string) =>
      `export interface A { x: ${type} }\nexport interface B { a: A }`;
    assertEquals(
      changes(
        {
          entry: 'export { A, B } from "./old.js";',
          old: p("1"),
        },
        {
          entry: 'export { A } from "./new.js";\nexport { B } from "./old.js";',
          old: p("2"),
          new: "export interface A { x: 1 }",
        },
      ),
      ["./a#A changed", "old#A changed"],
    );
  });

  it("compares only guarded exports", () => {
    const result = comparePublicTypes(
      tree({ entry: "export declare const a: 1;\nexport declare const b: 1;" }),
      tree({ entry: "export declare const a: 2;\nexport declare const b: 2;" }),
      ["./a"],
      (_entry, name) => name === "b",
    );
    assertEquals(result.comparedExports, 1);
    assertEquals(result.breaks.map(({ name }) => name), ["b"]);
  });

  it("refuses a package with a broken import", () => {
    const broken = tree({
      entry: 'import { P } from "./gone.js";\nexport type A = P;',
    });
    assertThrows(() => comparePublicTypes(broken, broken, ["./a"]));
  });
});
