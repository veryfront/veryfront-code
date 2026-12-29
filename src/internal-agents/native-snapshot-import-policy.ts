import { createPrivateSet } from "#veryfront/security/private-set.ts";
import type { Plugin } from "veryfront/extensions/bundler";
import { DISCOVERY_GLOBAL_VERYFRONT_MODULES } from "#veryfront/discovery/import-rewriter.ts";
import { loadDefaultCodeParser } from "#veryfront/extensions/parser/defaults.ts";

const frameworkModules: ReadonlySet<string> = createPrivateSet(DISCOVERY_GLOBAL_VERYFRONT_MODULES);
const missing = () => new Error("Execution snapshot dependency is not an immutable source member");
let parser: ReturnType<typeof loadDefaultCodeParser> | undefined;

/** Native source graphs never delegate dependency resolution to a host or network. */
export function createNativeSnapshotImportPolicy(): Plugin {
  return {
    name: "native-snapshot-import-policy",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (
          args.path.startsWith("./") || args.path.startsWith("../") || args.path.startsWith("@/")
        ) {
          return undefined;
        }
        // These exact exports are supplied by the installed framework artifact.
        // A package prefix does not authenticate arbitrary subpaths.
        if (frameworkModules.has(args.path)) return { path: args.path, external: true };
        return { errors: [{ text: missing().message }] };
      });
    },
  };
}

/** Reject unresolved/computed loading before any project module is evaluated. */
export async function assertNativeSnapshotModuleImports(source: string, filePath: string) {
  if (filePath.endsWith(".json")) return;
  parser ??= loadDefaultCodeParser();
  const firstParty = await parser;
  if (!firstParty) throw missing();
  const ast = await firstParty.parse({ code: source, filePath });
  const pending: unknown[] = [ast];
  while (pending.length) {
    const node = pending.pop();
    if (node === null || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      pending.push(...node);
      continue;
    }
    assertStaticDependency(node);
    pending.push(...Object.values(node));
  }
}

function assertStaticDependency(node: object) {
  if ("type" in node) {
    if (node.type === "Import" || node.type === "ImportExpression") throw missing();
    // CommonJS/global loading cannot be proven part of this captured graph.
    if (node.type === "Identifier" && "name" in node && node.name === "require") throw missing();
  }
}
