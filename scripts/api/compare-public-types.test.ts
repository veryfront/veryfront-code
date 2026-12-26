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
      compare("export interface P { x: 1 }").breaks.map(({ name }) => name),
      ["f"],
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
});
