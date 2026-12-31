import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

const extensionUrl = import.meta.resolve("@veryfront/ext-content-mdx");

// Every server start loads the extension entry, including projects without any
// Markdown. The compilers and their syntax highlighters load on first compile.
describe("content extension startup graph", () => {
  it("loads the MDX and Markdown compilers only on first compile", async () => {
    const output = await new Deno.Command(Deno.execPath(), {
      args: ["info", "--json", extensionUrl],
      stdout: "piped",
      stderr: "piped",
    }).output();

    assertEquals(output.success, true, new TextDecoder().decode(output.stderr));
    const info: unknown = JSON.parse(new TextDecoder().decode(output.stdout));
    const { modules, packages } = staticGraph(info);
    const everything = allModuleSpecifiers(info);

    for (const compiler of ["compiler/mdx-compile.ts", "compiler/markdown-compile.ts"]) {
      assertEquals(modules.some((specifier) => specifier.endsWith(compiler)), false, compiler);
      // `deno compile` embeds only imports it can see, so the dynamic edge must stay.
      assertEquals(everything.some((specifier) => specifier.endsWith(compiler)), true, compiler);
    }
    assertEquals(packages.has("@mdx-js/mdx"), false);
    assertEquals(packages.has("rehype-starry-night"), false);
    assertEquals(packages.has("@wooorm/starry-night"), false);
    // The synchronous plugin getters stay static; this also proves the walk follows npm edges.
    assertEquals(packages.has("rehype-highlight"), true);
  });
});

function objectProperty(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function infoModules(info: unknown): unknown[] {
  const modules = objectProperty(info, "modules");
  return Array.isArray(modules) ? modules : [];
}

function allModuleSpecifiers(info: unknown): string[] {
  return infoModules(info).flatMap((module) => {
    const specifier = objectProperty(module, "specifier");
    return typeof specifier === "string" ? [specifier] : [];
  });
}

/** Modules and npm package names reachable from the root without dynamic imports. */
function staticGraph(info: unknown): { modules: string[]; packages: Set<string> } {
  const bySpecifier = moduleIndex(info);
  const roots = objectProperty(info, "roots");
  const pending = Array.isArray(roots) ? roots.filter((r) => typeof r === "string") : [];
  const visited = new Set<string>();
  const npmRoots: string[] = [];

  while (pending.length > 0) {
    const specifier = pending.pop()!;
    if (visited.has(specifier)) continue;
    visited.add(specifier);
    const module = findModule(bySpecifier, specifier);
    const npmPackage = objectProperty(module, "npmPackage");
    if (typeof npmPackage === "string") npmRoots.push(npmPackage);
    pending.push(...staticDependencies(module));
  }

  return { modules: [...visited], packages: npmPackageClosure(info, npmRoots) };
}

function moduleIndex(info: unknown): Map<string, unknown> {
  const bySpecifier = new Map<string, unknown>();
  for (const module of infoModules(info)) {
    const specifier = objectProperty(module, "specifier");
    if (typeof specifier === "string") bySpecifier.set(specifier, module);
  }
  return bySpecifier;
}

// Dependencies name npm modules as `npm:pkg@1.0.0`; the module list as `npm:/pkg@1.0.0`.
function findModule(bySpecifier: Map<string, unknown>, specifier: string): unknown {
  return bySpecifier.get(specifier) ?? bySpecifier.get(specifier.replace(/^npm:(?!\/)/, "npm:/"));
}

function staticDependencies(module: unknown): string[] {
  const dependencies = objectProperty(module, "dependencies");
  if (!Array.isArray(dependencies)) return [];
  return dependencies.flatMap((dependency) => {
    if (objectProperty(dependency, "isDynamic") === true) return [];
    const code = objectProperty(objectProperty(dependency, "code"), "specifier");
    return typeof code === "string" ? [code] : [];
  });
}

function npmPackageClosure(info: unknown, roots: string[]): Set<string> {
  const npmPackages = objectProperty(info, "npmPackages");
  const pending = [...roots];
  const visited = new Set<string>();
  const names = new Set<string>();
  while (pending.length > 0) {
    const packageId = pending.pop()!;
    if (visited.has(packageId)) continue;
    visited.add(packageId);
    const npmPackage = objectProperty(npmPackages, packageId);
    const name = objectProperty(npmPackage, "name");
    if (typeof name === "string") names.add(name);
    const dependencies = objectProperty(npmPackage, "dependencies");
    if (Array.isArray(dependencies)) {
      for (const dependency of dependencies) {
        if (typeof dependency === "string") pending.push(dependency);
      }
    }
  }
  return names;
}
