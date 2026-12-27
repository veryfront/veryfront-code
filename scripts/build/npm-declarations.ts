import { walkSync } from "#std/fs/walk";
import { join, relative } from "#std/path";
import { createProjectSync, ts } from "#ts-morph/bootstrap";

/** DNT emits a declaration for every implementation module, including private workers. */
export function prunePrivateDeclarations(
  root: string,
  pkg: { types: string; exports: Record<string, unknown> },
): void {
  // Resolve only within the emitted tree, independently of locally installed peers.
  const project = createProjectSync({
    useInMemoryFileSystem: true,
  });
  const files = new Map<string, string>();
  for (
    const file of walkSync(join(root, "esm"), {
      exts: [".ts"],
      includeDirs: false,
    })
  ) {
    const path = "/" + relative(root, file.path).replaceAll("\\", "/");
    project.fileSystem.writeFileSync(path, Deno.readTextFileSync(file.path));
    if (path.endsWith(".d.ts")) files.set(path, file.path);
  }

  const roots = new Set<string>();
  function collect(target: unknown) {
    if (target && typeof target === "object") {
      Object.values(target).forEach(collect);
    } else if (typeof target === "string" && target.startsWith("./esm/")) {
      const path = target.slice(1).replace(/\.js$/, ".d.ts");
      if (!files.has(path)) {
        throw new Error(`Missing npm declaration for ${target}`);
      }
      roots.add(path);
    }
  }
  collect(pkg.types);
  collect(pkg.exports);
  if (!roots.size) throw new Error("Missing npm declaration entry points");

  // Follow re-exports, import types and triple-slash references with DNT's
  // TypeScript compiler. Keep every reachable file byte-for-byte.
  const program = project.createProgram({
    rootNames: [...roots],
    options: {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      noLib: true,
      types: [],
    },
  });
  for (const [path, file] of files) {
    if (!program.getSourceFile(path)) Deno.removeSync(file);
  }
}
