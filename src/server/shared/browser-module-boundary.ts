import { SERVER_MARKER } from "#veryfront/transforms/shared/package-specifier.ts";
import { tryResolve } from "#veryfront/extensions/contracts.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";
import {
  hasUseClientDirective,
  hasUseServerDirective,
} from "#veryfront/rendering/rsc/page-island.ts";
import { stripServerOnlyExportsWhereSupported } from "#veryfront/transforms/pipeline/stages/browser-server-exports-strip.ts";

export type BrowserModuleBoundaryViolation =
  | { kind: "conflicting" }
  | { kind: "module-server" }
  | { kind: "function-server" }
  | { kind: "server-marker" }
  | { kind: "parse-error" };

/**
 * Find server-only boundaries that cannot be emitted in a browser bundle.
 * Function directive semantics belong to the active parser implementation so
 * this check does not depend on one provider's AST shape. Syntax or parser
 * capabilities that cannot be analyzed fail closed.
 */
export async function inspectBrowserModuleBoundary(
  source: string,
  path: string,
): Promise<BrowserModuleBoundaryViolation | null> {
  const hasModuleServerDirective = hasUseServerDirective(source);
  if (hasModuleServerDirective) {
    return hasUseClientDirective(source, path)
      ? { kind: "conflicting" }
      : { kind: "module-server" };
  }

  if (await hasServerOnlyMarker(source, path)) return { kind: "server-marker" };

  const parser = tryResolve<CodeParser>("CodeParser");
  if (!parser?.hasFunctionDirective) return { kind: "parse-error" };

  try {
    return await parser.hasFunctionDirective({
        code: source,
        filePath: path,
        directive: "use server",
      })
      ? { kind: "function-server" }
      : null;
  } catch {
    return { kind: "parse-error" };
  }
}

/** True when the source imports or re-exports the `server-only` marker package. */
export async function hasServerOnlyMarker(source: string, path: string): Promise<boolean> {
  if (!source.includes("server-only")) return false;
  const parser = tryResolve<CodeParser>("CodeParser");
  if (!parser) return true;
  let found = false;
  const visit = ({ node }: { node: ASTNode }) => {
    // Erased declarations do not load the marker. Empty value imports still do.
    if (node.importKind === "type" || node.exportKind === "type") return;
    const specifiers = node.specifiers as ASTNode[] | undefined;
    if (
      specifiers?.length &&
      specifiers.every((specifier) =>
        specifier.importKind === "type" || specifier.exportKind === "type"
      )
    ) return;
    const value = (node.source as ASTNode | undefined)?.value;
    if (typeof value === "string" && SERVER_MARKER.test(value)) found = true;
  };
  try {
    parser.traverse(await parser.parse({ code: source, filePath: path }), {
      ImportDeclaration: visit,
      ExportNamedDeclaration: visit,
      ExportAllDeclaration: visit,
    });
  } catch {
    return true;
  }
  return found;
}

export function describeBrowserModuleBoundaryViolation(
  violation: BrowserModuleBoundaryViolation,
): string {
  switch (violation.kind) {
    case "conflicting":
      return "Browser module has conflicting client and server directives";
    case "module-server":
      return "Browser module declares use server";
    case "function-server":
      return "Browser module contains a function-local use server directive";
    case "server-marker":
      return 'Browser module imports "server-only"; move it behind a server component or data function';
    case "parse-error":
      return "Browser module could not be safely analyzed";
  }
}

/** The source without its server data functions and what only they use. */
export function stripServerFunctions(source: string, path: string): Promise<string> {
  // The bundler erases the unused imports of a TypeScript file itself.
  return stripServerOnlyExportsWhereSupported(source, path, {
    preserveUnownedUnusedImports: /\.[cm]?tsx?$/i.test(path),
    dropServerDestructuring: true,
  });
}
