/**
 * Bundle the framework modules that `veryfront serve` loads during startup.
 *
 * Node resolves, reads and links every ES module separately, which costs more
 * than running them. This step moves about 2,200 modules into a few files:
 *
 * - `esm/_bundle/` holds each bundled module exactly once.
 * - The module's own file becomes a stub that re-exports from the bundle, so
 *   every import path reaches the same state.
 * - Its original text moves to `esm/dist/framework-src/`, where the framework
 *   reads sources to transform them.
 *
 * Code that browsers, workers and extension packages import stays as files.
 */

import { walk } from "#std/fs";
import { dirname, join, relative, toFileUrl } from "#std/path.ts";
import {
  BROWSER_MODULE_REPLACEMENTS,
  BROWSER_SAFE_CLIENT_MODULES,
  BROWSER_SAFE_EXPORTS,
  BROWSER_SAFE_TRANSITIVE_MODULES,
} from "./browser-safe-exports.mjs";
import { ROOT_BUNDLED_EXTENSION_SOURCES } from "../../src/extensions/root-bundled-sources.ts";
import { NPM_WORKER_ENTRYPOINTS } from "./npm-worker-entrypoints.ts";

const BUNDLE_DIRECTORY = "_bundle";
const EMBEDDED_SOURCE_DIRECTORY = "dist/framework-src";
const VERIFY_CONCURRENCY = 8;

/** dnt's replacement for `import.meta`, which a bundle must answer per module. */
const IMPORT_META = 'globalThis[Symbol.for("import-meta-ponyfill-esmodule")](import.meta)';

/** Modules that are loaded by every command, then by `veryfront serve`. */
const CLI_ROOTS = ["cli/router.js"];
const SERVER_ROOTS = [
  "src/public.js",
  "src/server/index.js",
  "src/server/production-server.js",
  "src/server/production-error-reporting.js",
  "cli/commands/serve/command.js",
];

/**
 * Modules that wait for another module while they load. Inside a bundle that
 * wait can never end, because the awaited module is part of the same bundle or
 * imports it back. These and everything they import stay as files.
 */
const TOP_LEVEL_AWAIT_ROOTS = [
  "src/agent/runtime/skill-metadata.js",
  "src/build/production-build/client-runtime.js",
  "src/build/production-build/templates.js",
  "src/extensions/package-version.js",
  "src/platform/compat/esbuild-init.js",
  "src/platform/compat/std/yaml.js",
];

/** Modules that start a worker thread or a restricted child process. */
const WORKER_ROOTS = [
  ...NPM_WORKER_ENTRYPOINTS.map(({ path }) => toEmittedPath(path)),
  "src/security/guarded-worker-threads.js",
  "src/security/sandbox/project-runner-main.js",
];

export interface ModuleImport {
  /** The imported module, relative to `esm/`. */
  path: string;
  dynamic: boolean;
}

/** Modules relative to `esm/`, with their imports inside the package. */
export type ModuleGraph = ReadonlyMap<string, readonly ModuleImport[]>;

/** Order by code unit, which does not depend on the locale of the machine. */
function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function toEmittedPath(sourcePath: string): string {
  return sourcePath.replace(/^\.\//, "").replace(/\.tsx?$/, ".js");
}

/** The roots and everything they import statically. */
export function staticClosure(
  graph: ModuleGraph,
  roots: Iterable<string>,
): Set<string> {
  const reached = new Set<string>();
  const pending = [...roots];
  while (pending.length > 0) {
    const path = pending.pop()!;
    if (reached.has(path)) continue;
    const imports = graph.get(path);
    if (!imports) {
      throw new Error(`Framework bundle root or import is missing: ${path}`);
    }
    reached.add(path);
    for (const entry of imports) if (!entry.dynamic) pending.push(entry.path);
  }
  return reached;
}

/**
 * Group the modules that startup loads by the exact set of entry points that
 * reach them. Loading a group then never loads a module that the importing
 * entry point does not need. Modules in the closure of `keepRoots` are left
 * out, so a file that is kept never pulls in a bundle.
 */
export function planBundleGroups(
  graph: ModuleGraph,
  input: {
    startupRoots: readonly string[];
    entryPoints: readonly string[];
    keepRoots: readonly string[];
  },
): Map<string, string[]> {
  const kept = staticClosure(graph, input.keepRoots);
  const reachedBy = new Map<string, string[]>();
  for (const path of staticClosure(graph, input.startupRoots)) {
    if (!kept.has(path)) reachedBy.set(path, []);
  }
  for (const root of new Set(input.entryPoints)) {
    for (const path of staticClosure(graph, [root])) reachedBy.get(path)?.push(root);
  }
  const groups = new Map<string, string[]>();
  for (
    const [path, names] of [...reachedBy].sort(([left], [right]) => compareText(left, right))
  ) {
    const key = names.join("\n");
    const modules = groups.get(key);
    if (modules) modules.push(path);
    else groups.set(key, [path]);
  }
  return new Map(
    [...groups.values()].map((modules, index) => [`group-${index}`, modules]),
  );
}

/** Give a bundled module the `import.meta` of its original file. */
export function bindImportMeta(source: string, path: string): string {
  if (!source.includes(IMPORT_META)) return source;
  const original = JSON.stringify(`../${path}`);
  return [
    `const __vfUrl = new URL(${original}, import.meta.url).href;`,
    `const __vfImportMeta = { url: __vfUrl, main: false, resolve: (specifier) =>`,
    `/^\\.{0,2}\\//.test(specifier) ? new URL(specifier, __vfUrl).href : import.meta.resolve(specifier) };`,
  ].join(" ") + "\n" + source.replaceAll(IMPORT_META, "__vfImportMeta");
}

/** Mark copyright lines as legal comments, which esbuild keeps. */
export function keepCopyrightLines(source: string): string {
  return source.replace(/^\/\/ (?=Copyright\b)/gm, "//! ");
}

/** `importFirstPartyExtensionModule` imports a path relative to its own file. */
function bindComputedImport(source: string, path: string): string {
  if (path !== "src/extensions/first-party-import.js") return source;
  const computed = "await import(sourceSpecifier)";
  if (!source.includes(computed)) {
    throw new Error(
      `Framework bundle expected ${JSON.stringify(computed)} in ${path}`,
    );
  }
  return source.replace(
    computed,
    "await import(new URL(sourceSpecifier, __vfImportMeta.url).href)",
  );
}

/** Re-export a module's names from the bundle that now holds it. */
export function createStub(
  path: string,
  bundleFile: string,
  id: number,
  names: readonly string[],
): string {
  const target = relative(dirname(path), bundleFile).replaceAll("\\", "/");
  const specifier = JSON.stringify(
    target.startsWith(".") ? target : `./${target}`,
  );
  if (names.length === 0) return `import ${specifier};\nexport {};\n`;
  const exported = names.map((name) => `m${id}_${name} as ${name}`).join(", ");
  return `export { ${exported} } from ${specifier};\n`;
}

async function listModules(esmDirectory: string): Promise<string[]> {
  const modules: string[] = [];
  for await (
    const entry of walk(esmDirectory, { exts: ["js"], includeDirs: false })
  ) {
    modules.push(relative(esmDirectory, entry.path).replaceAll("\\", "/"));
  }
  return modules.sort(compareText);
}

type Esbuild = typeof import("npm:esbuild@0.28.1");

async function readModuleGraph(
  esbuild: Esbuild,
  esmDirectory: string,
): Promise<ModuleGraph> {
  const modules = await listModules(esmDirectory);
  const { metafile } = await esbuild.build({
    stdin: {
      contents: modules.map((path) => `import ${JSON.stringify("./" + path)};`).join("\n"),
      resolveDir: esmDirectory,
    },
    absWorkingDir: esmDirectory,
    bundle: true,
    format: "esm",
    logLevel: "error",
    metafile: true,
    outfile: "unused.js",
    packages: "external",
    platform: "node",
    write: false,
  });
  const graph = new Map<string, ModuleImport[]>();
  for (const [path, input] of Object.entries(metafile.inputs)) {
    if (path === "<stdin>") continue;
    graph.set(
      path,
      input.imports.filter((entry) => !entry.external).map((entry) => ({
        path: entry.path,
        dynamic: entry.kind === "dynamic-import",
      })),
    );
  }
  return graph;
}

/** Export names of every module, with `export *` resolved. */
async function readExportNames(
  esbuild: Esbuild,
  esmDirectory: string,
  modules: readonly string[],
): Promise<Map<string, string[]>> {
  const { metafile } = await esbuild.build({
    entryPoints: [...modules],
    absWorkingDir: esmDirectory,
    bundle: true,
    format: "esm",
    logLevel: "error",
    metafile: true,
    outdir: "unused",
    packages: "external",
    platform: "node",
    splitting: true,
    write: false,
  });
  const names = new Map<string, string[]>();
  for (const output of Object.values(metafile.outputs)) {
    if (output.entryPoint) {
      names.set(output.entryPoint, output.exports.toSorted());
    }
  }
  return names;
}

function groupEntry(
  modules: readonly string[],
  ids: ReadonlyMap<string, number>,
  names: ReadonlyMap<string, readonly string[]>,
): string {
  return modules.map((path) => {
    const specifier = JSON.stringify(`./${path}`);
    const exported = names.get(path)!.map((name) => `${name} as m${ids.get(path)}_${name}`);
    return exported.length === 0
      ? `import ${specifier};`
      : `export { ${exported.join(", ")} } from ${specifier};`;
  }).join("\n");
}

async function writeGroups(
  esbuild: Esbuild,
  esmDirectory: string,
  plan: ReadonlyMap<string, readonly string[]>,
  ids: ReadonlyMap<string, number>,
  names: ReadonlyMap<string, readonly string[]>,
): Promise<void> {
  const { metafile } = await esbuild.build({
    entryPoints: Object.fromEntries(
      [...plan.keys()].map((name) => [name, `group:${name}`]),
    ),
    absWorkingDir: esmDirectory,
    bundle: true,
    format: "esm",
    keepNames: true,
    legalComments: "eof",
    logLevel: "error",
    metafile: true,
    outdir: BUNDLE_DIRECTORY,
    platform: "node",
    splitting: true,
    target: "node22",
    plugins: [{
      name: "veryfront-framework-bundle",
      setup(build) {
        build.onResolve({ filter: /^group:/ }, ({ path }) => ({
          path: path.slice("group:".length),
          namespace: "group",
        }));
        build.onLoad({ filter: /.*/, namespace: "group" }, ({ path }) => ({
          contents: groupEntry(plan.get(path)!, ids, names),
          resolveDir: esmDirectory,
        }));
        build.onResolve({ filter: /.*/ }, (args) => {
          if (!args.path.startsWith(".")) {
            return { path: args.path, external: true };
          }
          const path = relative(esmDirectory, join(args.resolveDir, args.path))
            .replaceAll("\\", "/");
          // A dynamic import keeps loading through the module's own file.
          return ids.has(path) && args.kind !== "dynamic-import"
            ? { path: join(esmDirectory, path) }
            : { path: `../${path}`, external: true };
        });
        build.onLoad({ filter: /\.js$/, namespace: "file" }, async (args) => {
          const path = relative(esmDirectory, args.path).replaceAll("\\", "/");
          const source = await Deno.readTextFile(args.path);
          const bound = bindComputedImport(bindImportMeta(source, path), path);
          return { contents: keepCopyrightLines(bound), loader: "js" };
        });
      },
    }],
  });
  const holders = Object.values(metafile.outputs).flatMap(({ inputs }) => Object.keys(inputs));
  if (new Set(holders).size !== holders.length) {
    throw new Error("A framework module landed in more than one bundle file");
  }
}

function keptRoots(
  graph: ModuleGraph,
  exports: Readonly<Record<string, string>>,
): string[] {
  const browser = [
    ...BROWSER_SAFE_EXPORTS.map((name) => toEmittedPath(exports[name]!)),
    ...BROWSER_SAFE_CLIENT_MODULES,
    ...BROWSER_SAFE_TRANSITIVE_MODULES,
    ...Object.values(BROWSER_MODULE_REPLACEMENTS).map(toEmittedPath),
  ];
  // The framework transforms these from their own files, outside `src/`.
  const extensions = Object.values(ROOT_BUNDLED_EXTENSION_SOURCES).map(
    toEmittedPath,
  );
  return [...browser, ...extensions, ...WORKER_ROOTS, ...TOP_LEVEL_AWAIT_ROOTS]
    .filter((path) => {
      if (graph.has(path)) return true;
      throw new Error(`Framework bundle cannot find ${path}`);
    });
}

/**
 * Import each bundle entry of an installed package in its own process, which
 * exposes a module that waits for its own bundle.
 */
export async function verifyNpmFrameworkBundle(
  packageDirectory: string,
): Promise<void> {
  const bundleDirectory = join(
    await Deno.realPath(packageDirectory),
    "esm",
    BUNDLE_DIRECTORY,
  );
  const entries: string[] = [];
  for await (const { name } of Deno.readDir(bundleDirectory)) {
    if (!name.startsWith("chunk-")) entries.push(name);
  }
  if (entries.length === 0) {
    throw new Error("The npm package has no framework bundle");
  }
  const verifyEntry = async (name: string): Promise<void> => {
    const url = JSON.stringify(toFileUrl(join(bundleDirectory, name)).href);
    const result = await new Deno.Command("node", {
      args: [
        "--input-type=module",
        "--eval",
        `await import(${url}); process.exit(0);`,
      ],
      stderr: "piped",
      stdout: "null",
    }).output();
    if (result.success) return;
    // Node exits with 13 when a top-level await never settles.
    const reason = result.code === 13
      ? "a module waits at the top level for its own bundle. Add it to TOP_LEVEL_AWAIT_ROOTS."
      : new TextDecoder().decode(result.stderr).trim();
    throw new Error(`Framework bundle ${name} does not load: ${reason}`);
  };
  const count = entries.length;
  await Promise.all(Array.from({ length: VERIFY_CONCURRENCY }, async () => {
    for (let name = entries.pop(); name; name = entries.pop()) await verifyEntry(name);
  }));
  console.log(`✅ Verified ${count} framework bundle entries`);
}

/**
 * Bundle the built package in place. `extensionDirectories` are the built
 * extension packages, whose `veryfront/*` imports must stay as files.
 */
export async function bundleNpmFramework(input: {
  packageDirectory: string;
  exports: Readonly<Record<string, string>>;
  extensionDirectories: readonly string[];
}): Promise<void> {
  const esbuild = await import("npm:esbuild@0.28.1");
  const esmDirectory = await Deno.realPath(join(input.packageDirectory, "esm"));
  try {
    const graph = await readModuleGraph(esbuild, esmDirectory);
    const entryPoint = (name: string) => {
      const source = input.exports[name];
      if (!source) {
        throw new Error(`Framework bundle names an unknown export: ${name}`);
      }
      return toEmittedPath(source);
    };
    const extensionImports = await readExtensionImports(
      input.extensionDirectories,
    );
    const plan = planBundleGroups(graph, {
      startupRoots: [...CLI_ROOTS, ...SERVER_ROOTS],
      entryPoints: [
        ...Object.values(input.exports).map(toEmittedPath),
        ...CLI_ROOTS,
        ...SERVER_ROOTS,
      ],
      keepRoots: [
        ...keptRoots(graph, input.exports),
        ...extensionImports.map(entryPoint),
        ...[...graph.keys()].filter((path) => path.startsWith("_dnt.")),
      ],
    });
    const modules = [...plan.values()].flat();
    const ids = new Map(modules.map((path, index) => [path, index]));
    const names = await readExportNames(esbuild, esmDirectory, modules);
    await writeGroups(esbuild, esmDirectory, plan, ids, names);

    for (const [group, paths] of plan) {
      await Promise.all(paths.map(async (path) => {
        const file = join(esmDirectory, path);
        if (path.startsWith("src/")) {
          const embedded = join(
            esmDirectory,
            EMBEDDED_SOURCE_DIRECTORY,
            `${path.slice("src/".length)}.src`,
          );
          await Deno.mkdir(dirname(embedded), { recursive: true });
          await Deno.copyFile(file, embedded);
        }
        await Deno.writeTextFile(
          file,
          createStub(
            path,
            `${BUNDLE_DIRECTORY}/${group}.js`,
            ids.get(path)!,
            names.get(path)!,
          ),
        );
      }));
    }
    console.log(
      `📦 Bundled ${modules.length} of ${graph.size} framework modules`,
    );
  } finally {
    await esbuild.stop();
  }
}

async function readExtensionImports(
  directories: readonly string[],
): Promise<string[]> {
  const imports = new Set<string>();
  for (const directory of directories) {
    for (const path of await listModules(join(directory, "esm"))) {
      const source = await Deno.readTextFile(join(directory, "esm", path));
      for (
        const match of source.matchAll(
          /(?:from|import\()\s*["']veryfront(\/[^"']+)?["']/g,
        )
      ) {
        imports.add(match[1] ? `.${match[1]}` : ".");
      }
    }
  }
  return [...imports].sort(compareText);
}
