import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { comparePublicTypes, packageTree } from "./compare-public-types.ts";

function tree(files: Record<string, string>, version = "0.1.0") {
  return packageTree(
    new Map([
      [
        "/package.json",
        JSON.stringify({
          name: "veryfront",
          version,
          exports: Object.fromEntries(
            Object.keys(files).filter((path) => !path.includes("private"))
              .map((path) => [
                `./${path}`,
                { import: `./esm/${path}.js`, types: `./esm/${path}.d.ts` },
              ]),
          ),
        }),
      ],
      ...Object.entries(files).map(([path, text]) =>
        [`/esm/${path}.d.ts`, text] as [string, string]
      ),
    ]),
  );
}

function kinds(before: string, after: string): string[] {
  return comparePublicTypes(tree({ a: before }), tree({ a: after }, "0.1.1"), {
    entries: ["./a"],
  }).breaks.map(({ name, kind }) => `${name} ${kind}`);
}

describe("comparePublicTypes", () => {
  it("accepts equal and extended types", () => {
    assertEquals(
      kinds("export declare const a: 1;", "export declare const a: 1;"),
      [],
    );
    assertEquals(
      kinds(
        "export interface A { x: string }\nexport declare function f(a: A): void;",
        "export interface A { x: string; y?: number }\nexport declare function f(a: A, b?: number): void;\nexport declare const added: 1;",
      ),
      [],
    );
  });

  it("reports removed entry points and exports", () => {
    assertEquals(
      comparePublicTypes(
        tree({ a: "export {};", b: "export {};" }),
        tree({ a: "export {};" }),
        { entries: ["./a", "./b"] },
      ).breaks.map(({ entry, kind }) => [entry, kind]),
      [["./b", "entry-removed"]],
    );
    assertEquals(
      kinds("export declare const a: 1, b: 2;", "export declare const a: 1;"),
      ["b export-removed"],
    );
  });

  it("reports a value that became only a type", () => {
    assertEquals(
      kinds("export declare class A { x: 1 }", "export interface A { x: 1 }"),
      ["A export-removed"],
    );
  });

  it("reports narrower parameters, wider results and new requirements", () => {
    assertEquals(
      kinds(
        "export declare function f(a: string | number): string;",
        "export declare function f(a: string): string;",
      ),
      ["f value-changed"],
    );
    assertEquals(
      kinds(
        "export declare function f(): string;",
        "export declare function f(): string | undefined;",
      ),
      ["f value-changed"],
    );
    assertEquals(
      kinds("export interface A { x: 1 }", "export interface A { x: 1; y: 2 }"),
      ["A type-requires-more"],
    );
  });

  it("reports a type that turned into any", () => {
    assertEquals(
      kinds("export declare const a: string;", "export declare const a: any;"),
      ["a became-any"],
    );
  });

  it("reports a new required type parameter, but not a new default one", () => {
    assertEquals(
      kinds("export type A<T> = T[];", "export type A<T, U> = [T, U][];"),
      ["A type-parameters-changed"],
    );
    assertEquals(
      kinds(
        "export type A<T> = T[];",
        "export type A<T, U = 1> = T[] & { u?: U };",
      )
        .filter((kind) => kind.includes("parameters")),
      [],
    );
  });

  it("follows a private declaration to the export that uses it", () => {
    const entry =
      'import type { P } from "./private.js";\nexport declare function f(): P;';
    const compare = (after: string) =>
      comparePublicTypes(
        tree({ a: entry, private: "export interface P { x: 1; y: 2 }" }),
        tree({ a: entry, private: after }),
        { entries: ["./a"] },
      );
    assertEquals(
      compare("export interface P { x: 1 }").breaks.map(({ name, kind }) =>
        `${name} ${kind}`
      ),
      ["f member-removed", "f value-changed"],
    );
    const compatible = compare("export interface P { x: 1; y: 2; z: 3 }");
    assertEquals(compatible.breaks, []);
    assertEquals(compatible.compatibleChanges, 1);
  });

  it("ignores private class members, unique symbols and the version", () => {
    assertEquals(
      kinds(
        'export declare const VERSION: "0.1.0";\ndeclare const brand: unique symbol;\nexport declare class A {\n    #private;\n    private x;\n    private get y();\n    [brand]: 1;\n    run(): void;\n}',
        'export declare const VERSION: "0.1.1";\ndeclare const brand: unique symbol;\nexport declare class A {\n    #private;\n    private z;\n    [brand]: 1;\n    run(): void;\n    stop(): void;\n}',
      ),
      [],
    );
  });

  // TypeScript assignability alone accepts every change below.
  const accepted: Array<[string, string, string, string[]]> = [
    [
      "a removed optional property",
      "export interface A { x: 1; y?: number }",
      "export interface A { x: 1 }",
      ["A member-removed"],
    ],
    [
      "a removed option of a function",
      "export declare function f(o: { a?: 1; b?: { c?: 1 } }): void;",
      "export declare function f(o: { a?: 1; b?: {} }): void;",
      ["f member-removed"],
    ],
    [
      "a property removed from one member of a union",
      'export type A = { type: "a"; x?: 1 } | { type: "b"; y?: 1 } | undefined;',
      'export type A = { type: "a"; x?: 1 } | { type: "b" } | undefined;',
      ["A member-removed"],
    ],
    [
      "a property removed inside a promise",
      "export declare function f(): Promise<{ x?: 1 }[]>;",
      "export declare function f(): Promise<{}[]>;",
      ["f member-removed"],
    ],
    [
      "a removed parameter",
      "export declare function f(a: 1, b?: 2): void;",
      "export declare function f(a: 1): void;",
      ["f parameters-changed"],
    ],
    [
      "a removed parameter of a callback",
      "export interface A { run: (a: 1, b: 2) => void }",
      "export interface A { run: (a: 1) => void }",
      ["A parameters-changed", "A type-requires-more"],
    ],
    [
      "a narrower method parameter",
      "export interface A { f(x: string | number): void }",
      "export interface A { f(x: string): void }",
      ["A parameters-changed"],
    ],
    [
      "a narrower class method and constructor parameter",
      "export declare class A { constructor(x: 1 | 2); f(x: 1 | 2): void }",
      "export declare class A { constructor(x: 1); f(x: 1): void }",
      ["A parameters-changed"],
    ],
    [
      "a wider argument for a method that the project writes",
      "export declare function f(o: { on(x: 1): void }): void;",
      "export declare function f(o: { on(x: 1 | 2): void }): void;",
      ["f parameters-changed"],
    ],
    [
      "a generic type that uses its argument differently",
      "export interface A<T> { v: T }",
      "export interface A<T> { v: T[] }",
      ["A type-changed", "A type-requires-more"],
    ],
    [
      "a tighter type parameter constraint",
      "export interface A<T> { v: T }",
      "export interface A<T extends string> { v: T }",
      ["A type-parameters-changed"],
    ],
    [
      "a changed type parameter default",
      "export interface A<T, U = string> { v: T; u: U }",
      "export interface A<T, U = number> { v: T; u: U }",
      ["A type-parameters-changed"],
    ],
    [
      "a type parameter that is no longer used",
      "export type A<T> = { value: T };",
      "export type A<T> = { value: string };",
      ["A type-changed", "A type-requires-more"],
    ],
    [
      "a member that became protected",
      "export declare class A {\n    x: string;\n    f(): void;\n}",
      "export declare class A {\n    protected x: string;\n    protected f(): void;\n}",
      ["A member-removed"],
    ],
    [
      "a constructor that became protected",
      "export declare class A {\n    constructor();\n}",
      "export declare class A {\n    protected constructor();\n}",
      ["A member-removed"],
    ],
    [
      "an index signature that became readonly",
      "export interface A { [k: string]: number }",
      "export interface A { readonly [k: string]: number }",
      ["A became-readonly"],
    ],
    [
      "a symbol index that a string index replaced",
      "export declare function f(): { [k: symbol]: number };",
      "export declare function f(): { [k: string]: number };",
      ["f member-removed"],
    ],
    [
      "a property that a readonly index signature replaced",
      "export declare function f(): { x?: string };",
      "export declare function f(): { readonly [k: string]: string | undefined };",
      ["f became-readonly"],
    ],
    [
      "another default type of a generic function",
      "export declare function f<T = string>(): T;",
      "export declare function f<T = number>(): T;",
      ["f default-changed"],
    ],
    [
      "a removed default type of a generic method",
      "export interface A { f<T = string>(): T }",
      "export interface A { f<T>(): T }",
      ["A default-changed"],
    ],
    [
      "a removed type parameter of a function",
      "export declare function f<T>(): void;",
      "export declare function f(): void;",
      ["f parameters-changed"],
    ],
    [
      "a new required type parameter of a method",
      "export interface A { f<T>(): void }",
      "export interface A { f<T, U>(): void }",
      ["A parameters-changed"],
    ],
    [
      "a removed protected member",
      "export declare class A {\n    protected x: 1;\n    y: 1;\n}",
      "export declare class A {\n    y: 1;\n}",
      ["A member-removed", "A type-changed", "A value-changed"],
    ],
    [
      "a removed property that is always null",
      "export declare function f(): { x?: null };",
      "export declare function f(): {};",
      ["f member-removed"],
    ],
    [
      "a removed index signature",
      "export declare function f(): { x: 1; [k: string]: number };",
      "export declare function f(): { x: 1 };",
      ["f member-removed"],
    ],
    [
      "a property removed from a union member with a number tag",
      "export declare function f(): { kind: 1; x?: 1 } | { kind: 2; y?: 1 };",
      "export declare function f(): { kind: 1 } | { kind: 2; y?: 1 };",
      ["f member-removed"],
    ],
    [
      "a property removed from a union member with a boolean tag",
      "export type A = { v: 1; ok: true; x?: 1 } | { v: 1; ok: false; y?: 1 };",
      "export type A = { v: 1; ok: true } | { v: 1; ok: false; y?: 1 };",
      ["A member-removed"],
    ],
    [
      "a narrower rest parameter of a method",
      "export interface A { f(...args: (1 | 2)[]): void }",
      "export interface A { f(...args: 1[]): void }",
      ["A parameters-changed"],
    ],
    [
      "a property that a new number index does not cover",
      "export declare function f(): { x?: string };",
      "export declare function f(): { [k: number]: number };",
      ["f member-removed"],
    ],
    [
      "an assertion that is gone",
      "export declare function f(x: unknown): asserts x is string;",
      "export declare function f(x: unknown): void;",
      ["f assertion-changed"],
    ],
    [
      "an assertion that proves less",
      "export declare function f(x: unknown): asserts x is string;",
      "export declare function f(x: unknown): asserts x;",
      ["f assertion-changed"],
    ],
    [
      "a class property that accepts fewer values",
      "export declare class A { x: string | number }",
      "export declare class A { x: string }",
      ["A write-narrowed"],
    ],
    [
      "a narrower parameter of a generic method",
      "export interface A { f<T>(x: T, y: 1 | 2): void }",
      "export interface A { f<T>(x: T, y: 1): void }",
      ["A parameters-changed"],
    ],
    [
      "a change in a union member that nothing identifies",
      "export type A = { x: string; y?: 1 } | { z: string };",
      "export type A = { x: string } | { z: string };",
      ["A member-removed"],
    ],
    [
      "a conditional type that it cannot judge",
      "export type A<T> = T extends string ? 1 : 2 | 3;",
      "export type A<T> = T extends number ? 1 : 2 | 3;",
      ["A not-compared"],
    ],
    [
      "a removed optional tuple element",
      "export declare function f(): [x?: string, y?: number];",
      "export declare function f(): [x?: string];",
      ["f member-removed"],
    ],
    [
      "a result that became any",
      "export declare function f(): string;",
      "export declare function f(): any;",
      ["f became-any"],
    ],
    [
      "a property that became any",
      "export interface A { x: string }",
      "export interface A { x: any }",
      ["A became-any"],
    ],
    [
      "a property that became readonly",
      "export interface A { x: string }",
      "export interface A { readonly x: string }",
      ["A became-readonly"],
    ],
    [
      "properties that became readonly together",
      "type P = { x: 1 };\nexport type A = P;",
      "type P = { x: 1 };\nexport type A = Readonly<P>;",
      ["A became-readonly"],
    ],
    [
      "a type removed from a namespace",
      "export declare namespace n { const v: 1; interface T { x: 1 } }",
      "export declare namespace n { const v: 1 }",
      ["n.T export-removed"],
    ],
  ];
  for (const [title, before, after, expected] of accepted) {
    it(`reports ${title}`, () => {
      assertEquals([...new Set(kinds(before, after))].sort(), expected);
    });
  }

  it("reports a class that is only exported as a type", () => {
    const privateFile = "export declare class C { x: 1 }";
    const compare = (before: string, after: string) =>
      comparePublicTypes(
        tree({ a: before, private: privateFile }),
        tree({ a: after, private: privateFile }),
        { entries: ["./a"] },
      ).breaks.map(({ name, kind }) => `${name} ${kind}`);
    const values = 'export { C } from "./private.js";';
    const types = 'export type { C } from "./private.js";';
    assertEquals(compare(values, types), ["C export-removed"]);
    assertEquals(compare(types, values), []);
    assertEquals(compare(types, types + "\nexport type D = 1;"), []);
    assertEquals(
      compare(values, 'export type * from "./private.js";'),
      ["C export-removed"],
    );
    assertEquals(
      compare(
        'export * as n from "./private.js";',
        'export type * as n from "./private.js";',
      ),
      ["n.C export-removed", "n export-removed"],
    );
  });

  it("compares the module in a module type", () => {
    const entry = 'export declare function f(): typeof import("./private.js");';
    const compare = (before: string, after: string) =>
      comparePublicTypes(
        tree({ a: entry, private: before }),
        tree({ a: entry, private: after }),
        { entries: ["./a"] },
      ).breaks.map(({ name, kind }) => `${name} ${kind}`);
    const old = "export declare const x: string;";
    assertEquals(compare(old, old), []);
    assertEquals(compare(old, old + "\nexport declare const y: 1;"), []);
    assertEquals(
      compare(old, "export declare const x: number;"),
      ["f value-changed"],
    );
  });

  it("compares the exports of a re-exported module", () => {
    const compare = (after: string) =>
      comparePublicTypes(
        tree({
          a: 'export * as n from "./private.js";',
          private: "export type T = 1;",
        }),
        tree({ a: 'export * as n from "./private.js";', private: after }),
        { entries: ["./a"] },
      ).breaks.map(({ name, kind }) => `${name} ${kind}`);
    assertEquals(compare("export type T = 1;\nexport type U = 1;"), []);
    assertEquals(compare("export type U = 1;"), ["n.T export-removed"]);
  });

  it("accepts compatible changes to options, methods and generics", () => {
    for (
      const [before, after] of [
        // The method still accepts each earlier call.
        [
          "export declare class A { constructor(x: 1); f(x: 1): void; g(x: 1, y?: 2): void }",
          "export declare class A { constructor(...x: 1[]); f(...x: 1[]): void; g(...x: [1, 2?]): void }",
        ],
        [
          "export declare function f(): { [k: number]: 1 };",
          "export declare function f(): { [k: string]: 1 };",
        ],
        // A new overload does not change the ones after it.
        [
          "export declare function f(x: string): { s?: 1 };\nexport declare function f(x: number): { n?: 1 };",
          "export declare function f(x: boolean): { b?: 1 };\nexport declare function f(x: string): { s?: 1 };\nexport declare function f(x: number): { n?: 1 };",
        ],
        // Open type parameters do not decide which overload is which.
        [
          "interface R { r: 1 }\nexport declare function f<T>(x: { s?: T }): Partial<T> & R;\nexport declare function f<T, U extends string>(x: { s?: T; u?: U }): { [k: string]: T } & R;",
          "interface R { r: 1; q?: 1 }\nexport declare function f<T>(x: { s?: T }): Partial<T> & R;\nexport declare function f<T, U extends string>(x: { s?: T; u?: U }): { [k: string]: T } & R;",
        ],
        [
          "export declare class A { readonly x: 1 | 2; y: { a: 1 } }",
          "export declare class A { readonly x: 1; y: { a: 1; b?: 1 } }",
        ],
        [
          "export declare function f<T>(x: T): asserts x is NonNullable<T>;",
          "export declare function f<T>(x: T, y?: 1): asserts x is NonNullable<T>;",
        ],
        [
          "export type A = { x: string } | { z: string };",
          "export type A = { z: string; w?: 1 } | { x: string; y?: 1 };",
        ],
        [
          "export declare function f<T = { a: 1 }, U = T>(): U;",
          "export declare function f<T = { a: 1; b: 2 }, U = T>(x?: 1): U;",
        ],
        [
          "export declare function f<T>(x: T): T;",
          "export declare function f<T, U = 1>(x: T, y?: U): T;",
        ],
        // Nobody can pass a forbidden key.
        [
          "export interface A { x: 1; y?: never }",
          "export interface A { x: 1 }",
        ],
        // A project does not change the options it passes.
        [
          "export declare function f(o: { a?: 1 }): void;",
          "export declare function f(o: { readonly a?: 1; b?: 2 }): void;",
        ],
        [
          "export declare class A { f(x: 1): void }",
          "export declare class A { f(x: 1 | 2, y?: 3): void }",
        ],
        [
          "interface C { c: 1 }\nexport interface A<T extends C, U = T> { v: T; u?: U }",
          "interface C { c: 1 }\nexport interface A<T extends C, U = T> { v: T; u?: U; w?: T }",
        ],
        // The compiler cannot compare a conditional type with an open `T`.
        [
          "interface O { a: 1 }\nexport type A<K extends keyof O> = O[K] extends 1 ? K : never;\nexport {};",
          "interface O { a: 1; b: 2 }\nexport type A<K extends keyof O> = O[K] extends 1 ? K : never;\nexport {};",
        ],
        [
          "export interface S<T> { part(): S<Partial<T>>; v: T }\nexport declare const s: S<{ a: 1 }>;",
          "export interface S<T> { part(): S<Partial<T>>; v: T; w?: 1 }\nexport declare const s: S<{ a: 1 }>;",
        ],
        [
          "export declare function f<T>(x: T): Promise<T>;",
          "export declare function f<T>(x: T, y?: 1): Promise<T>;",
        ],
        [
          "export declare class A {\n    protected x: 1;\n}",
          "export declare class A {\n    x: 1;\n    protected y: 1;\n}",
        ],
        [
          "export interface A { next?: A; x: 1 }",
          "export interface A { next?: A; x: 1; y?: 1 }",
        ],
      ] as const
    ) {
      assertEquals(kinds(before, after), []);
    }
  });

  // Known gaps. Move a case up when the comparison learns to report it.
  const missed: Array<[string, string, string]> = [
    [
      "a wider parameter of a method on an interface that projects write",
      "export interface A { on(x: 1): void }",
      "export interface A { on(x: 1 | 2): void }",
    ],
    [
      "a narrower property of a result that projects write to",
      "export declare function f(): { x: 1 | 2 };",
      "export declare function f(): { x: 1 };",
    ],
    [
      "a narrower alias inside a method with type parameters",
      "type P = 1 | 2;\nexport interface A { f<T>(x: T, y: P): void }\nexport {};",
      "type P = 1;\nexport interface A { f<T>(x: T, y: P): void }\nexport {};",
    ],
  ];
  for (const [title, before, after] of missed) {
    it(`does not report ${title}`, () => {
      assertEquals(kinds(before, after), []);
    });
  }
});
