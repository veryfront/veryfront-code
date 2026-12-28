import { isAbsolute, relative } from "#veryfront/compat/path/index.ts";
import { resolve } from "#veryfront/extensions/contracts.ts";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";
import { hasUseClientDirective } from "../page-island.ts";

export const SERVER_JSX_IMPORT_SOURCE = "veryfront/head";
const DECLARATIONS = new Set(["FunctionDeclaration", "ClassDeclaration"]);

export function projectModuleRelativePath(filePath: string, projectDir: string): string | null {
  const path = relative(projectDir, filePath).replaceAll("\\", "/");
  if (!path || path === ".." || path.startsWith("../") || isAbsolute(path)) return null;
  if (path.split("/").includes("node_modules")) return null;
  return path;
}

function name(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const { name, value } = node as { name?: unknown; value?: unknown };
  return typeof name === "string" ? name : typeof value === "string" ? value : undefined;
}

function bindingNames(pattern: ASTNode): string[] {
  switch (pattern.type) {
    case "Identifier":
      return [name(pattern)!];
    case "ObjectPattern":
      return (pattern.properties as ASTNode[]).flatMap((property) =>
        bindingNames((property.value ?? property.argument) as ASTNode)
      );
    case "ArrayPattern":
      return (pattern.elements as (ASTNode | null)[]).flatMap((element) =>
        element ? bindingNames(element) : []
      );
    case "AssignmentPattern":
      return bindingNames(pattern.left as ASTNode);
    case "RestElement":
      return bindingNames(pattern.argument as ASTNode);
    default:
      return [];
  }
}

function declaredValues(declaration: ASTNode | undefined): string[] {
  if (!declaration || declaration.declare === true) return [];
  if (DECLARATIONS.has(declaration.type)) {
    const local = name(declaration.id);
    return local ? [local] : [];
  }
  if (declaration.type === "VariableDeclaration") {
    return (declaration.declarations as ASTNode[]).flatMap((binding) =>
      bindingNames(binding.id as ASTNode)
    );
  }
  return [];
}

/**
 * Register the actual exported values without replacing them. The SSR JSX
 * runtime can then recognize a client component even through a re-export or
 * a renamed import, while hooks, constants and ordinary calls keep their
 * original semantics. Browser builds continue to compile the authored source.
 */
export async function registerClientExports(
  source: string,
  filePath: string,
  projectDir: string,
  scope: string,
): Promise<string> {
  const path = projectModuleRelativePath(filePath, projectDir);
  if (!path || !hasUseClientDirective(source, filePath)) return source;
  await ensureDefaultParserContracts();
  const parser = resolve<CodeParser>("CodeParser");
  const ast = await parser.parse({ code: source, filePath });
  const exports = new Map<string, string>();
  let edited = source;
  let suffix = 0;
  const unique = () => {
    let candidate: string;
    do candidate = `__vfClientExport${suffix++}`; while (source.includes(candidate));
    return candidate;
  };
  const register = unique();
  // A local export clause can also name an erased TypeScript type. Collect
  // runtime declarations before adding references to their bindings.
  const runtimeBindings = new Set<string>();
  parser.traverse(ast, {
    Program({ node }) {
      for (const statement of node.body as ASTNode[]) {
        const declaration = statement.type === "ExportNamedDeclaration" ||
            statement.type === "ExportDefaultDeclaration"
          ? statement.declaration as ASTNode | undefined
          : statement;
        for (const local of declaredValues(declaration)) runtimeBindings.add(local);
      }
    },
  });
  parser.traverse(ast, {
    ExportNamedDeclaration({ node }) {
      if (node.exportKind === "type" || node.source) return;
      for (const local of declaredValues(node.declaration as ASTNode | undefined)) {
        exports.set(local, local);
      }
      for (const specifier of (node.specifiers ?? []) as ASTNode[]) {
        if (specifier.exportKind === "type") continue;
        const local = name(specifier.local);
        const exported = name(specifier.exported);
        if (local && exported && runtimeBindings.has(local)) exports.set(exported, local);
      }
    },
    ExportDefaultDeclaration({ node }) {
      const declaration = node.declaration as ASTNode;
      if (declaration.type === "TSInterfaceDeclaration" || declaration.declare === true) return;
      const local = DECLARATIONS.has(declaration.type) ? name(declaration.id) : undefined;
      if (local) {
        exports.set("default", local);
        return;
      }
      // Give anonymous default expressions a binding without evaluating them
      // twice. A source module has only one default export.
      const binding = unique();
      edited = source.slice(0, node.start) + `const ${binding} = ` +
        source.slice(declaration.start, declaration.end) + `; export default ${binding};` +
        source.slice(node.end);
      exports.set("default", binding);
    },
  });
  if (exports.size === 0) return source;
  const moduleUrl = `/_vf_modules/${path.replace(/\.(tsx?|jsx)$/, ".js")}`;
  return `${edited}\nimport { registerClientComponent as ${register} } from ${
    JSON.stringify(SERVER_JSX_IMPORT_SOURCE)
  };\n${
    [...exports].map(([exported, local]) =>
      `${register}(${local}, ${JSON.stringify(`${moduleUrl}#${exported}`)}, ${
        JSON.stringify(scope)
      });`
    ).join("\n")
  }\n`;
}
