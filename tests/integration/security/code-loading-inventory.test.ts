import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { parse } from "npm:@babel/parser@7.29.2";

/**
 * Repository-wide inventory of the calls that load code chosen at run time. It complements
 * `execution-surface-inventory.test.ts`, which lists the decisions about who may run code.
 *
 * A new call, in a new file or in a listed one, fails until a reviewer accepts it here.
 *
 * Counted per file, from the syntax tree, so comments and strings never count:
 * - `import(x)` where `x` is not a string literal;
 * - every value reference to `eval`, `Function` as a constructor, `Worker`, `createRequire`
 *   and the `dynamicImport` helper. References count, not only calls, so an alias counts too;
 * - every import, export or `import()` of `node:vm`, `node:worker_threads` and `node:module`.
 *
 * Not seen: names built at run time (`globalThis[name]`) and `value.constructor("code")`.
 * The compiled server refuses code built from strings.
 */

const REPO_ROOT = fromFileUrl(new URL("../../../", import.meta.url));
const SCANNED_ROOTS = ["src/", "cli/", "extensions/"];
const LOADER_NAMES = new Set(["eval", "Function", "Worker", "createRequire", "dynamicImport"]);
const GLOBAL_OBJECTS = new Set(["globalThis", "self", "window", "global"]);
const LOADER_MODULES = new Set([
  "vm",
  "node:vm",
  "worker_threads",
  "node:worker_threads",
  "module",
  "node:module",
]);

/**
 * Each file that loads code at run time, whose code it is, what it loads, and its number of
 * loading calls:
 * - `framework`: this repository's modules, its packages or Node built-ins;
 * - `project`: a project's modules;
 * - `local`: a developer's own machine or this repository's tools;
 * - `browser`: runs in the browser only.
 *
 * A project's modules also say where they run: `server` when the server process can load them
 * itself, `project process` when only the project's own process does.
 */
type CodeLoader =
  & { loads: string; count: number }
  & (
    | { code: "framework" | "local" | "browser" }
    | { code: "project"; runsIn: "server" | "project process" }
  );

/** Project loaders that run in the server process. A new one runs in the project process. */
const MAX_PROJECT_LOADERS_IN_SERVER = 14;

const CODE_LOADERS: Record<string, CodeLoader> = {
  "cli/commands/extension/validate-command.ts": {
    code: "local",
    loads: "The extension a developer validates",
    count: 1,
  },
  "cli/shared/config.ts": {
    code: "local",
    loads: "A developer's own project config",
    count: 1,
  },
  "extensions/ext-bundler-esbuild/src/esbuild-bundler.ts": {
    code: "framework",
    loads: "The esbuild package",
    count: 2,
  },
  "extensions/ext-bundler-swc/src/swc-bundler.ts": {
    code: "framework",
    loads: "The SWC package",
    count: 2,
  },
  "extensions/ext-css-tailwind/src/index.ts": {
    code: "framework",
    loads: "The Tailwind package",
    count: 2,
  },
  "extensions/ext-document-kreuzberg/src/index.ts": {
    code: "framework",
    loads: "The document extraction worker",
    count: 1,
  },
  "extensions/ext-document-kreuzberg/src/kreuzberg.ts": {
    code: "framework",
    loads: "The PDF library",
    count: 1,
  },
  "extensions/ext-document-kreuzberg/src/pdfium-text-extraction.ts": {
    code: "framework",
    loads: "The PDF library",
    count: 1,
  },
  "extensions/ext-node-websocket-ws/src/portable-runtime.generated.js": {
    code: "framework",
    loads: "Node modules for the bundled ws package",
    count: 2,
  },
  "extensions/ext-parser-babel/src/index.ts": {
    code: "framework",
    loads: "Nothing: lists built-in constructors",
    count: 1,
  },
  "extensions/ext-react-ssr/src/worker-renderer.ts": {
    code: "framework",
    loads: "The renderer bundle, inside the project worker",
    count: 1,
  },
  "extensions/ext-schema-zod/src/adapter.ts": {
    code: "framework",
    loads: "Nothing: checks whether code from strings is allowed",
    count: 1,
  },
  "src/client/spa/component-loader.ts": {
    code: "browser",
    loads: "Page components",
    count: 1,
  },
  "src/config/declarative-evaluator-worker-entry.ts": {
    code: "framework",
    loads: "The Node worker port",
    count: 1,
  },
  "src/config/declarative-evaluator-worker-runner.ts": {
    code: "framework",
    loads: "The declarative config worker",
    count: 4,
  },
  "src/config/loader.ts": {
    code: "project",
    runsIn: "server",
    loads: "Project config and its imports",
    count: 16,
  },
  "src/discovery/transpiler.ts": {
    code: "project",
    runsIn: "server",
    loads: "Agents, tools and other discovered modules",
    count: 1,
  },
  "src/events/ag-ui/upstream-oracle.mjs": {
    code: "local",
    loads: "Pinned AG-UI packages, for a repository check",
    count: 2,
  },
  "src/extensions/bundler/typescript-config.ts": {
    code: "framework",
    loads: "Nothing: resolves TypeScript config paths",
    count: 2,
  },
  "src/extensions/factory-loader.ts": {
    code: "project",
    runsIn: "server",
    loads: "Extensions named by config",
    count: 1,
  },
  "src/extensions/first-party-import.ts": {
    code: "framework",
    loads: "First-party extensions",
    count: 2,
  },
  "src/html/hydration-script-builder/runtime/main.ts": {
    code: "browser",
    loads: "Page modules",
    count: 1,
  },
  "src/internal-agents/runtime-owner.ts": {
    code: "framework",
    loads: "node:os",
    count: 2,
  },
  "src/modules/import-map/loader-primordial-poisoning.worker.ts": {
    code: "local",
    loads: "The Node worker port, in a test worker",
    count: 1,
  },
  "src/modules/import-map/preloader-primordial-poisoning.worker.ts": {
    code: "local",
    loads: "The Node worker port, in a test worker",
    count: 1,
  },
  "src/modules/package-copies.ts": {
    code: "framework",
    loads: "Nothing: a hook that sends page imports to a project's copy, `data:` modules as files",
    count: 1,
  },
  "src/modules/react-loader/ssr-module-loader/loader.ts": {
    code: "project",
    runsIn: "server",
    loads: "Page components",
    count: 3,
  },
  "src/modules/react-loader/transformed-module-coordinator.ts": {
    code: "project",
    runsIn: "server",
    loads: "Transformed page components",
    count: 1,
  },
  "src/modules/react-loader/unified-loader.ts": {
    code: "project",
    runsIn: "server",
    loads: "Bundled page components",
    count: 1,
  },
  "src/platform/adapters/fs/veryfront/default-invalidation-callbacks.ts": {
    code: "framework",
    loads: "Framework cache modules",
    count: 1,
  },
  "src/platform/compat/dynamic-import.ts": {
    code: "framework",
    loads: "The helper itself; its callers are listed too",
    count: 2,
  },
  "src/platform/compat/import-context.ts": {
    code: "framework",
    loads: "An empty data URL module generated by the framework to reset the import context",
    count: 1,
  },
  "src/platform/compat/index.ts": {
    code: "framework",
    loads: "Nothing: re-exports the dynamicImport helper",
    count: 1,
  },
  "src/platform/compat/opaque-deps.ts": {
    code: "framework",
    loads: "Optional framework packages",
    count: 2,
  },
  "src/platform/compat/process/command.ts": {
    code: "framework",
    loads: "node:child_process",
    count: 1,
  },
  "src/platform/compat/react-paths.ts": {
    code: "framework",
    loads: "Nothing: resolves React package paths",
    count: 3,
  },
  "src/platform/compat/std/expect.ts": {
    code: "local",
    loads: "bun:test",
    count: 1,
  },
  "src/react/compat/ssr-adapter/server-loader.ts": {
    code: "framework",
    loads: "React's server renderer",
    count: 2,
  },
  "src/rendering/orchestrator/module-loader/index.ts": {
    code: "project",
    runsIn: "server",
    loads: "Pages and layouts",
    count: 3,
  },
  "src/rendering/rsc/client-boot.ts": {
    code: "browser",
    loads: "React and client components",
    count: 3,
  },
  "src/rendering/rsc/hydrate-client.ts": {
    code: "browser",
    loads: "React and client components",
    count: 3,
  },
  "src/rendering/rsc/hydration-router.ts": {
    code: "browser",
    loads: "The router provider",
    count: 1,
  },
  "src/rendering/script-page-handling.ts": {
    code: "project",
    runsIn: "server",
    loads: "Script pages",
    count: 3,
  },
  "src/rendering/ssr/mdx-module-loader.ts": {
    code: "project",
    runsIn: "server",
    loads: "Compiled MDX pages",
    count: 2,
  },
  "src/routing/api/module-loader/external-import-rewriter.ts": {
    code: "framework",
    loads: "Nothing: resolves installed package paths for API routes",
    count: 3,
  },
  "src/routing/api/module-loader/loader.ts": {
    code: "project",
    runsIn: "server",
    loads: "API routes",
    count: 4,
  },
  "src/routing/api/module-loader/source-analysis-pool.ts": {
    code: "framework",
    loads: "The source analysis worker",
    count: 1,
  },
  "src/routing/api/module-loader/thread-memory.ts": {
    code: "framework",
    loads: "A fixed expression that reads the engine's garbage collector",
    count: 1,
  },
  "src/security/guarded-worker-threads.ts": {
    code: "framework",
    loads: "Nothing: re-exports node:worker_threads with a guarded Worker",
    count: 5,
  },
  "src/security/module-load-guard.ts": {
    code: "framework",
    loads: "Node built-ins, to check every other load",
    count: 7,
  },
  "src/security/sandbox/deno-sandbox.ts": {
    code: "project",
    runsIn: "server",
    loads: "Sandboxed code, in a restricted worker",
    count: 1,
  },
  "src/security/sandbox/project-runner-main.ts": {
    code: "framework",
    loads: "The project worker script, inside the project process",
    count: 1,
  },
  "src/security/sandbox/project-worker.ts": {
    code: "framework",
    loads: "The project worker script",
    count: 1,
  },
  "src/security/sandbox/worker-module-loader.ts": {
    code: "project",
    runsIn: "project process",
    loads: "Project modules, inside the project worker",
    count: 2,
  },
  "src/security/sandbox/worker-ssr-renderer.ts": {
    code: "project",
    runsIn: "project process",
    loads:
      "The isolated SSR renderer, or the React that the server prepared, inside the project worker",
    count: 2,
  },
  "src/server/dev-server/middleware.ts": {
    code: "project",
    runsIn: "server",
    loads: "Project middleware",
    count: 2,
  },
  "src/server/handlers/request/api/app-router-handler.ts": {
    code: "project",
    runsIn: "server",
    loads: "App Router API routes",
    count: 1,
  },
  "src/server/native-global.ts": {
    code: "framework",
    loads: "Nothing: returns the global object",
    count: 1,
  },
  "src/testing/bdd.ts": {
    code: "local",
    loads: "bun:test and node:test",
    count: 2,
  },
  "src/transforms/esm/link-render-modules.ts": {
    code: "framework",
    loads: "Nothing: checks for built-in module names",
    count: 1,
  },
  "src/transforms/esm/render-artifacts.ts": {
    code: "framework",
    loads: "Nothing: checks for built-in module names",
    count: 1,
  },
  "src/transforms/mdx/esm-module-loader/import-transformer.ts": {
    code: "framework",
    loads: "A fixed module that reports what an import finds from the MDX cache folder",
    count: 1,
  },
  "src/transforms/mdx/esm-module-loader/module-writer.ts": {
    code: "project",
    runsIn: "server",
    loads: "Compiled MDX modules",
    count: 1,
  },
  "src/utils/cache-dir.ts": {
    code: "framework",
    loads: "Nothing: resolves the package directory",
    count: 3,
  },
};

type SyntaxNode = { type: string; [key: string]: unknown };

function isNode(value: unknown): value is SyntaxNode {
  return value !== null && typeof value === "object" &&
    typeof (value as SyntaxNode).type === "string";
}

const SKIPPED_KEYS = new Set([
  "loc",
  "extra",
  "errors",
  "comments",
  "tokens",
  "leadingComments",
  "trailingComments",
  "innerComments",
]);

/** Expressions that TypeScript wraps around a value; the value inside still runs. */
const TYPESCRIPT_VALUE_NODES = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "TSExportAssignment",
  "TSEnumDeclaration",
  "TSEnumBody",
  "TSEnumMember",
  "TSModuleDeclaration",
  "TSModuleBlock",
  "TSParameterProperty",
]);

/** A string literal, or a template without substitutions. */
function literalText(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "StringLiteral") return node.value as string;
  if (node.type !== "TemplateLiteral") return undefined;
  const quasis = node.quasis as Array<{ value: { cooked?: string } }>;
  return quasis.length === 1 ? quasis[0]!.value.cooked : undefined;
}

/** Whether an identifier in this position names something instead of reading its value. */
function isNameOnly(node: SyntaxNode, parent: SyntaxNode, key: string): boolean {
  switch (parent.type) {
    case "MemberExpression":
    case "OptionalMemberExpression":
      // `Function.prototype` reads a property and builds nothing. `redis.eval(script)` runs
      // code in Redis, not here, so `eval` counts only on the global object.
      return key === "object"
        ? node.name === "Function" && !parent.computed &&
          (parent.property as SyntaxNode).name === "prototype"
        : node.name === "eval" && !parent.computed &&
          !GLOBAL_OBJECTS.has((parent.object as SyntaxNode).name as string);
    case "ObjectProperty":
      // A shorthand `{ Worker }` counts once, through its value.
      return key === "key" && !parent.computed;
    case "ObjectMethod":
    case "ClassMethod":
    case "ClassProperty":
      return key === "key" && !parent.computed;
    case "BinaryExpression":
      return parent.operator === "instanceof" && key === "right";
    case "UnaryExpression":
      return parent.operator === "typeof";
    case "ImportSpecifier":
    case "ExportSpecifier":
    case "ImportDefaultSpecifier":
      return true;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ClassDeclaration":
      return key === "id";
    default:
      return false;
  }
}

function syntaxPlugins(path: string): Array<"jsx" | "typescript"> {
  if (/\.[cm]?jsx?$/.test(path)) return ["jsx"];
  return path.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"];
}

const MODULE_DECLARATIONS = new Set([
  "ImportDeclaration",
  "ExportNamedDeclaration",
  "ExportAllDeclaration",
]);

/** A runtime import or re-export of a module that can load code. */
function isLoaderModuleDeclaration(node: SyntaxNode): boolean {
  if (!MODULE_DECLARATIONS.has(node.type)) return false;
  if (node.importKind === "type" || node.exportKind === "type") return false;
  return LOADER_MODULES.has(literalText(node.source) ?? "");
}

/** `import(x)` of a computed target, or of a module that can load code. */
function isLoadingImportCall(node: SyntaxNode): boolean {
  if (node.type !== "CallExpression") return false;
  if (!isNode(node.callee) || node.callee.type !== "Import") return false;
  const target = literalText((node.arguments as unknown[])[0]);
  return target === undefined || LOADER_MODULES.has(target);
}

/** `{ Worker: Thread }` in a pattern, or `{ dynamicImport as load }` in an import or export. */
function isRenamedLoader(node: SyntaxNode, parent: SyntaxNode): boolean {
  if (node.type === "ObjectProperty") {
    if (parent.type !== "ObjectPattern" || node.shorthand) return false;
    const name = node.computed ? undefined : (node.key as SyntaxNode).name as string | undefined;
    return LOADER_NAMES.has(name ?? literalText(node.key) ?? "");
  }
  if (node.type === "ImportSpecifier") {
    if (node.importKind === "type" || parent.importKind === "type") return false;
    const name = moduleExportName(node.imported);
    return LOADER_NAMES.has(name) && name !== moduleExportName(node.local);
  }
  // A loader that leaves its file can be used under any name.
  return node.type === "ExportSpecifier" && node.exportKind !== "type" &&
    parent.exportKind !== "type" && LOADER_NAMES.has(moduleExportName(node.local));
}

/** The name in an import or export specifier, written as an identifier or a string. */
function moduleExportName(node: unknown): string {
  if (!isNode(node)) return "";
  return node.type === "Identifier" ? node.name as string : literalText(node) ?? "";
}

/** A value reference to a loader, or `globalThis["Worker"]`. */
function isLoaderReference(node: SyntaxNode, parent: SyntaxNode, key: string): boolean {
  if (node.type === "Identifier") {
    return LOADER_NAMES.has(node.name as string) && !isNameOnly(node, parent, key);
  }
  if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return false;
  return node.computed === true && LOADER_NAMES.has(literalText(node.property) ?? "");
}

function* childNodes(node: SyntaxNode): Generator<[SyntaxNode, string]> {
  for (const [key, value] of Object.entries(node)) {
    if (SKIPPED_KEYS.has(key)) continue;
    for (const child of [value].flat()) {
      if (isNode(child)) yield [child, key];
    }
  }
}

function countLoaders(source: string, path = "source.ts"): number {
  const program = parse(source, {
    sourceType: "module",
    errorRecovery: true,
    plugins: syntaxPlugins(path),
  }).program as unknown as SyntaxNode;

  function visit(node: SyntaxNode, parent: SyntaxNode, key: string): number {
    if (node.type.startsWith("TS") && !TYPESCRIPT_VALUE_NODES.has(node.type)) return 0;
    let count = isLoaderModuleDeclaration(node) || isLoadingImportCall(node) ||
        isRenamedLoader(node, parent) || isLoaderReference(node, parent, key)
      ? 1
      : 0;
    for (const [child, childKey] of childNodes(node)) count += visit(child, node, childKey);
    return count;
  }
  return visit(program, program, "program");
}

function isScannedFile(name: string): boolean {
  return /\.[cm]?[jt]sx?$/.test(name) && !name.endsWith(".d.ts") &&
    !/\.(?:test|test-helpers)\.[cm]?[jt]sx?$/.test(name);
}

async function* sourcePaths(relativeDir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(`${REPO_ROOT}${relativeDir}`)) {
    const path = `${relativeDir}${entry.name}`;
    if (!entry.isDirectory) {
      if (isScannedFile(entry.name)) yield path;
    } else if (entry.name !== "node_modules" && entry.name !== "dist") {
      yield* sourcePaths(`${path}/`);
    }
  }
}

/** A cheap text check, so that files without any loader are not parsed. */
function mayLoadCode(text: string): boolean {
  return /\bimport\b|worker_threads|["'](?:node:)?(?:vm|module)["']/.test(text) ||
    [...LOADER_NAMES].some((name) => text.includes(name));
}

async function readLoaders(): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  for (const root of SCANNED_ROOTS) {
    for await (const path of sourcePaths(root)) {
      const text = await Deno.readTextFile(`${REPO_ROOT}${path}`);
      if (!mayLoadCode(text)) continue;
      try {
        const count = countLoaders(text, path);
        if (count > 0) found.set(path, count);
      } catch (error) {
        throw new Error(`Could not parse ${path}`, { cause: error });
      }
    }
  }
  return found;
}

describe("code loading inventory", () => {
  it("lists every call that loads code chosen at run time", async () => {
    const found = await readLoaders();
    assertEquals(
      Object.fromEntries([...found].toSorted(([a], [b]) => a < b ? -1 : 1)),
      Object.fromEntries(
        Object.entries(CODE_LOADERS).map(([path, entry]) => [path, entry.count] as const)
          .toSorted(([a], [b]) => a < b ? -1 : 1),
      ),
      "The code that loads modules at run time changed. Review where the loaded code comes from " +
        "and which process runs it, then update CODE_LOADERS.",
    );
  });

  it("does not add a project loader to the server process", () => {
    const inServer = Object.entries(CODE_LOADERS)
      .filter(([, entry]) => entry.code === "project" && entry.runsIn === "server");
    assertEquals(
      inServer.length,
      MAX_PROJECT_LOADERS_IN_SERVER,
      "Load project modules in the project process. When a loader moves there, lower the limit.",
    );
  });

  it("counts each way to load code, also through an alias", () => {
    for (
      const source of [
        "await import(url);",
        "await import(`./${name}.ts`);",
        "const load = (url: string) => import(url);",
        'eval("1");',
        "const run = eval;",
        'globalThis.eval("1");',
        'new Function("return 1");',
        'Function("return 1");',
        "const Build = Function;",
        'Reflect.construct(Function, ["return 1"]);',
        "new Worker(url);",
        "const { Worker: Thread } = globalThis; new Thread(url);",
        'const { "Worker": Thread } = globalThis; new Thread(url);',
        "const { Worker } = globalThis;",
        'import { dynamicImport as load } from "./dynamic-import.ts"; load(url);',
        'export { dynamicImport as load } from "./dynamic-import.ts";',
        "Function.call(null, code);",
        "Function.apply(null, [code]);",
        "Function.bind(null, code)();",
        "await import /* ; */ (url);",
        "globalThis.Worker;",
        'globalThis["Worker"];',
        "createRequire(url);",
        "const make = createRequire as unknown;",
        "await dynamicImport(url);",
        'import vm from "node:vm";',
        'export * from "node:vm";',
        'await import("node:vm");',
      ]
    ) {
      assertEquals(mayLoadCode(source), true, source);
      assertEquals(countLoaders(source), 1, source);
    }
  });

  it("ignores fixed imports, types, comments, strings and other uses of a name", () => {
    for (
      const source of [
        'await import("./fixed.ts");',
        "await import(`./fixed.ts`);",
        "// import(url); eval(code)",
        'const text = "new Worker(url)";',
        "type Load = typeof import('./fixed.ts'); let w: Worker; let f: Function;",
        'import { type Worker as Thread } from "./types.ts";',
        'import type { Worker } from "node:worker_threads";',
        "value instanceof Function;",
        "Function.prototype.call;",
        'typeof Worker === "undefined";',
        "await redis.eval(script, options);",
        "const names = { eval: 1, Worker: 2 };",
      ]
    ) assertEquals(countLoaders(source), 0, source);
  });
});
