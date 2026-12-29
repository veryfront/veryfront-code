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

  it("refuses a file that imports the server-only marker", async () => {
    for (
      const statement of [
        `import "server-only";`,
        `import "npm:server-only";`,
        `import "server-only@0.0.1";`,
        `export * from "server-only";`,
      ]
    ) {
      assertEquals(
        await inspectBrowserModuleBoundary(`${statement}\nexport const a = 1;`, "/p/app/a.ts"),
        { kind: "server-marker" },
      );
    }
    assertEquals(
      await inspectBrowserModuleBoundary(`export const a = "server-only";`, "/p/app/a.ts"),
      null,
    );
  });

  it("keeps erased marker imports and exports browser-safe", async () => {
    for (
      const statement of [
        'import type {} from "server-only";',
        'import type { T } from "server-only";',
        'export type { T } from "server-only";',
        'export type * from "server-only";',
        'import { type T } from "server-only";',
        'export { type T } from "server-only";',
      ]
    ) {
      assertEquals(
        await inspectBrowserModuleBoundary(`${statement} export default "VIEW";`, "/p/view.ts"),
        null,
        statement,
      );
    }
    for (
      const statement of [
        'import "server-only";',
        'import {} from "server-only";',
        'export {} from "server-only";',
        'import { type T, value } from "server-only";',
        'export { type T, value } from "server-only";',
      ]
    ) {
      assertEquals(
        await inspectBrowserModuleBoundary(`${statement} export default "VIEW";`, "/p/view.ts"),
        { kind: "server-marker" },
        statement,
      );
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

  it("leaves out only the code of the data functions when a module cannot be taken apart", async () => {
    const stub = `() { throw "server-only"; }`;
    const named = (load: string) =>
      `var dp = Object.defineProperty;
var dp = Object.defineProperty;
var __name = (target, value) => dp(target, "name", { value, configurable: true });
const load = () => 1;
__name(load, "load");
${load}
export default function Page() { return null; }`;
    const shop = (load: string) =>
      `import { read } from "./read.ts";
class Shop { open(@log name: string = "x") { return name; } }
${load}
export default function Page() { return new Shop().open(); }`;

    const source = named("export function getServerData() { return load(); }");
    const expected = named(`export function getServerData${stub}`);
    assertEquals(await stripServerFunctions(source, "/project/app/page.tsx"), expected);
    assertEquals(await getBrowserPageCode({ slug: "text", code: source, type: "mdx" }), expected);

    for (
      const [load, emptied] of [
        [
          "export async function getServerData({ id = read() }: Ctx): Promise<Data> { return read(id); }",
          `export function getServerData${stub}`,
        ],
        [
          "export const getServerData: Loader = async () => read(), limit = 5;",
          `export const getServerData: Loader = () => { throw "server-only"; }, limit = 5;`,
        ],
        [
          "export const getServerData = (async function () { return read(); }) satisfies Loader;",
          `export const getServerData = (function () { throw "server-only"; }) satisfies Loader;`,
        ],
        [
          "export const getServerData = async function () { return read(); } satisfies Loader;",
          `export const getServerData = function () { throw "server-only"; } satisfies Loader;`,
        ],
        [
          "function load() { return read(); }\nexport { load as getServerData };",
          `function load${stub}\nexport { load as getServerData };`,
        ],
        [
          "export function getServerData() { return read(); }\nexport function getStaticPaths() { return getServerData(); }",
          `export function getServerData${stub}\nexport function getStaticPaths${stub}`,
        ],
      ] as const
    ) {
      assertEquals(await stripServerFunctions(shop(load), "/project/app/page.tsx"), shop(emptied));
    }
  });

  it("keeps a data function that the page can use when a module cannot be taken apart", async () => {
    for (
      const load of [
        "export function getServerData() { return 1; }\nexport const first = getServerData();",
        "function load() { return 1; }\nexport { load as getServerData, load };",
        "export function load() { return 1; }\nexport { load as getServerData };",
        "export const load = () => 1;\nexport { load as getServerData };",
        "export let getServerData = () => 1;\ngetServerData = wrap(getServerData);",
        "export const getServerData = wrap(() => 1);",
        "export function getServerData() { return 1; }\nexport const run = (code: string) => eval(code);",
        "export function getServerData() { return /** @jsx h */ 1; }",
        `export { getServerData } from "./data.ts";`,
        "export const getStaticPaths = () => 1;\nexport function getStaticData(value = getStaticPaths()) { return value; }\nexport function getServerData() { return getStaticData(); }\nexport const first = getServerData();",
        "export function getStaticData() { return 1; }\nexport function getServerData(code: string) { return eval(code); }\nexport const first = getServerData('getStaticData()');",
        "/** @jsxRuntime classic @jsx h @jsx getServerData */\nexport function getServerData() { return 1; }\nexport const text = <p />;",
        "/** @jsxRuntime classic @jsxFrag @jsx getServerData */\nexport function getServerData() { return 1; }\nexport const text = <p />;",
        "/** @jsxRuntime automatic @jsxRuntime classic @jsxFrag getServerData.text */\nexport function getServerData() { return 1; }\nexport const text = <></>;",
        "/** @jsxRuntime classic */\n/** @jsx getServerData */\nexport function getServerData() { return 1; }\nexport const text = <p />;",
      ]
    ) {
      const source = `class Shop { open(@log name: string = "x") { return name; } }
${load}
export default function Page() { return new Shop().open(); }`;
      assertEquals(await stripServerFunctions(source, "/project/app/page.tsx"), source);
    }
  });

  it("adds no use of a name that the module imports", async () => {
    const code = await stripServerFunctions(
      `import Error from "./errors.ts";
class Shop { open(@log name: string = "x") { return name; } }
export function getServerData(): Error { return load(); }
export const getStaticData = (): Error => load();
export const getStaticPaths = function (): Error { return load(); };
export default function Page() { return new Shop().open(); }`,
      "/project/app/page.tsx",
    );
    assertEquals(code.match(/\bError\b/g)?.length, 1);
    assertEquals(code.includes("load()"), false);
  });

  it("leaves out a source map with the code of a data function", async () => {
    const source = `class Shop { open(@log name: string = "x") { return name; } }
export default function Page() { return new Shop().open(); }`;
    const hook = "export function getServerData() { return 1; }";
    const line = "//# sourceMappingURL=data:application/json;base64,e30=";
    for (
      const map of [`\n${line}`, `\n${line}\n\n`, `\n${line}\nlog();`, `\n/*${line.slice(2)} */`]
    ) {
      const code = await stripServerFunctions(`${source}\n${hook}${map}`, "/project/app/page.tsx");
      assertEquals(code.includes("sourceMappingURL"), false, map);
      assertEquals(await stripServerFunctions(source + map, "/project/app/page.tsx"), source + map);
    }
    const code = await stripServerFunctions(
      `${source}\n${hook}\nexport const a = 1/*${line.slice(2)}\n*/export const b = 2;`,
      "/project/app/page.tsx",
    );
    assertEquals(code.endsWith("export const a = 1\nexport const b = 2;"), true);
    // Text that only looks like such a comment stays.
    for (const text of [`/*\n${line}*/`, `export const text = <p>\n${line}</p>;`]) {
      const code = await stripServerFunctions(
        `${source}\n${hook}\n${text}`,
        "/project/app/page.tsx",
      );
      assertEquals(code.includes("return 1"), false);
      assertEquals(code.endsWith(text), true, text);
    }
  });

  it("logs which data functions stay in a module", async () => {
    const logged: unknown[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((record) =>
      logged.push(record.context?.functions)
    );
    const shop = `class Shop { open(@log name: string = "x") { return name; } }`;
    const paths = "export function getStaticPaths() { return 1; }";
    try {
      await stripServerFunctions(
        `${shop}\nexport const getServerData = withAuth(() => 1);\n${paths}`,
        "app/kept.tsx",
      );
      await stripServerFunctions(
        `${shop}\nexport { load as getServerData } from "./load.ts";\n${paths}`,
        "app/other.tsx",
      );
      await stripServerFunctions(`${shop}\n${paths}`, "app/none.tsx");
    } finally {
      unsubscribe();
    }
    assertEquals(logged, [
      ["getServerData"],
      ["export { … as getServerData } from …"],
      undefined,
    ]);
  });

  it("logs why a module cannot be taken apart, without its text", async () => {
    const reasons: unknown[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((record) =>
      reasons.push([record.context?.file, record.context?.reason])
    );
    const hook = "export function getServerData() { return 1; }";
    try {
      await stripServerFunctions(
        `class Shop { open(@log name: string = "x") { return name; } }\n${hook}`,
        "app/shop.tsx",
      );
      await stripServerFunctions(`${hook}\nconst text = "secret" "value";`, "app/broken.tsx");
    } finally {
      unsubscribe();
    }
    assertEquals(reasons, [
      ["app/shop.tsx", "a parameter with a type and a default value has a decorator"],
      ["app/broken.tsx", "the file has a syntax error on line 2"],
    ]);
  });

  it("names the setup that only a data function uses and that stays", async () => {
    const logs: unknown[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((record) =>
      logs.push([record.level, record.context?.file, record.context?.names])
    );
    try {
      await stripServerFunctions(
        `import { connect, make } from "./setup.ts";
const client = connect("text");
const limit = 5;
const shown = make();
export async function getServerData() { return client.read(limit, shown); }
export default function Page() { return shown; }`,
        "app/page.tsx",
      );
      await stripServerFunctions(
        "const limit = 5;\nexport function getServerData() { return limit; }",
        "app/plain.tsx",
      );
      await stripServerFunctions(
        `/** @jsxRuntime classic @jsx h */
import { make } from "./setup.ts";
const h = make();
export function getServerData() { return h; }
export default function Page() { return <p />; }`,
        "app/factory.tsx",
      );
      await stripServerFunctions(
        `import { make } from "./setup.ts";
const h = make();
export function getServerData() { return h; }
export const run = (code: string) => eval(code);`,
        "app/text.tsx",
      );
    } finally {
      unsubscribe();
    }
    assertEquals(logs, [["info", "app/page.tsx", ["client"]]]);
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
