import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import { register, tryResolve } from "#veryfront/extensions/contracts.ts";
import type {
  ASTNode,
  CodeParser,
  FunctionDirectiveOptions,
  GenerateResult,
  NodePath,
  TraverseVisitor,
} from "#veryfront/extensions/parser/index.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";
import { inspectBrowserModuleBoundary, stripServerFunctions } from "./browser-module-boundary.ts";
import { getBrowserPageCode } from "./page-module-source.ts";

const babelParser = tryResolve<CodeParser>("CodeParser");
if (!babelParser) throw new Error("CodeParser test setup failed");

interface EstreeDirectiveStatement extends ASTNode {
  type: "ExpressionStatement";
  directive: string;
}

interface EstreeFunctionNode extends ASTNode {
  type: "FunctionDeclaration";
  body: ASTNode & { body: EstreeDirectiveStatement[] };
}

function createEstreeParser(options: { semanticCapability: boolean }): CodeParser {
  const functionNode: EstreeFunctionNode = {
    type: "FunctionDeclaration",
    body: {
      type: "BlockStatement",
      body: [{ type: "ExpressionStatement", directive: "use server" }],
    },
  };
  const parser: CodeParser & {
    hasFunctionDirective?: (options: FunctionDirectiveOptions) => Promise<boolean>;
  } = {
    parse: () => Promise.resolve({ type: "Program", body: [functionNode] }),
    traverse: (_ast: ASTNode, visitor: TraverseVisitor) => {
      const callback = visitor.FunctionDeclaration;
      const path: NodePath = {
        node: functionNode,
        parent: undefined,
        replaceWith: () => {},
        remove: () => {},
      };
      if (typeof callback === "function") callback(path);
      else callback?.enter?.(path);
    },
    generate: (): Promise<GenerateResult> => Promise.resolve({ code: "" }),
    injectJsxNodePositions: (source: string) => source,
  };
  if (options.semanticCapability) {
    parser.hasFunctionDirective = ({ directive }) =>
      Promise.resolve(
        functionNode.body.body.some((statement) => statement.directive === directive),
      );
  }
  return parser;
}

describe("server/shared/browser-module-boundary", () => {
  it("detects function-local server directives in supported script variants", async () => {
    const sources = [
      `export async function save() { "use server"; return true; }`,
      `export const save = async function () { 'use server'; return true; };`,
      `export const save = async () => { /* boundary */ "use server"; return true; };`,
      `export const actions = { async save() { "use server"; return true; } };`,
      `export class Actions { async save() { "use server"; return true; } }`,
    ];

    for (const source of sources) {
      assertEquals(await inspectBrowserModuleBoundary(source, "/project/app/actions.tsx"), {
        kind: "function-server",
      });
    }
  });

  it("parses function-local boundaries across standard module extensions", async () => {
    for (
      const extension of [
        ".ts",
        ".tsx",
        ".mts",
        ".cts",
        ".js",
        ".jsx",
        ".mjs",
        ".cjs",
      ]
    ) {
      const typeAnnotation = extension.includes("t") ? ": Promise<string>" : "";
      const source = [
        `async function save()${typeAnnotation} {`,
        '  "use server";',
        '  return "private";',
        "}",
      ].join("\n");

      assertEquals(await inspectBrowserModuleBoundary(source, `/project/app/actions${extension}`), {
        kind: "function-server",
      });
    }
  });

  it("ignores directive-like text outside a function directive prologue", async () => {
    const sources = [
      `export function save() { /* "use server" */ return true; }`,
      ["export function save() {", "  const text = `", "'use server';", "`;", "}"].join(
        "\n",
      ),
      `export function save() { const ready = true; "use server"; return ready; }`,
      `if (ready) { "use server"; run(); }`,
      `export const value = { directive: "use server" };`,
    ];

    for (const source of sources) {
      assertEquals(await inspectBrowserModuleBoundary(source, "/project/app/shared.tsx"), null);
    }
  });

  it("distinguishes module boundaries, conflicts, and parse failures", async () => {
    assertEquals(
      await inspectBrowserModuleBoundary(`"use server"; export const value = true;`, "/app/a.ts"),
      { kind: "module-server" },
    );
    assertEquals(
      await inspectBrowserModuleBoundary(
        `"use client"; "use server"; export const value = true;`,
        "/app/a.ts",
      ),
      { kind: "conflicting" },
    );
    assertEquals(
      await inspectBrowserModuleBoundary(`export const broken = ;`, "/app/a.ts"),
      { kind: "parse-error" },
    );
  });

  it("fails closed for a non-Babel parser without directive semantics", async () => {
    register("CodeParser", createEstreeParser({ semanticCapability: false }));
    try {
      assertEquals(
        await inspectBrowserModuleBoundary(
          `export async function save() { "use server"; return "private"; }`,
          "/app/actions.ts",
        ),
        { kind: "parse-error" },
      );
    } finally {
      register("CodeParser", babelParser);
    }
  });

  it("uses provider-owned directive semantics for non-Babel ASTs", async () => {
    register("CodeParser", createEstreeParser({ semanticCapability: true }));
    try {
      assertEquals(
        await inspectBrowserModuleBoundary(
          `export async function save() { "use server"; return "private"; }`,
          "/app/actions.ts",
        ),
        { kind: "function-server" },
      );
    } finally {
      register("CodeParser", babelParser);
    }
  });

  it("accepts bundler-compatible syntax through the browser boundary", async () => {
    const sources = [
      {
        path: "/app/shared.cjs",
        source: "if (module.parent) return; module.exports = true;",
      },
      {
        path: "/app/shared.mjs",
        source: 'import data from "./data.json" assert { type: "json" }; export { data };',
      },
      {
        path: "/app/shared.ts",
        source: "class Store { @logged accessor value = 1; } export { Store };",
      },
    ];

    for (const { path, source } of sources) {
      assertEquals(await inspectBrowserModuleBoundary(source, path), null);
    }
  });

  it("serves a module unchanged when its data functions cannot be taken out", async () => {
    const helper = `Object.defineProperty`;
    const code = `var dp = ${helper};
var dp = ${helper};
var __name = (target, value) => dp(target, "name", { value, configurable: true });
const load = () => 1;
__name(load, "load");
export function getServerData() { return load(); }
export default function Page() { return null; }`;

    const decorated = `class Shop { open(@log name: string = "x") { return name; } }
export function getServerData() { return 1; }
export default function Page() { return new Shop().open(); }`;

    for (const source of [code, decorated]) {
      assertEquals(await stripServerFunctions(source, "/project/app/page.tsx"), source);
    }
    assertEquals(
      await getBrowserPageCode({ slug: "text", code, type: "mdx" }),
      code,
    );
  });

  it("names a module in the log without the folders of the server", async () => {
    const code = `class Shop { open(@log name: string = "x") { return name; } }
export function getServerData() { return 1; }`;
    const files: unknown[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((record) => files.push(record.context?.file));
    try {
      await stripServerFunctions(code, "/app/helpers.ts");
      await stripServerFunctions(code, "C:\\app\\helpers.ts");
      await stripServerFunctions(code, "/page.tsx");
      await stripServerFunctions(code, "\\\\host\\share\\page.tsx");
      await stripServerFunctions(code, "/srv/data/shop/app/cart/page.tsx");
      await stripServerFunctions(code, "app/helpers.ts");
      await getBrowserPageCode({ slug: "users/ada", code, type: "mdx" });
    } finally {
      unsubscribe();
    }

    assertEquals(files, [
      "helpers.ts",
      "helpers.ts",
      "page.tsx",
      "page.tsx",
      "app/cart/page.tsx",
      "app/helpers.ts",
      "page.mdx",
    ]);
  });
});
