import { exactSourceUrl } from "#veryfront/modules/loader-shared/exact-source.ts";
import { isAbsolute, join, relative } from "#veryfront/compat/path/index.ts";
import { resolve } from "#veryfront/extensions/contracts.ts";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";
import { hasUseClientDirective } from "../page-island.ts";

export const SERVER_JSX_IMPORT_SOURCE = "veryfront/head";
const DECLARATIONS = new Set(["FunctionDeclaration", "ClassDeclaration"]);

/** A stored file's path can start at the project, whatever folder the server runs in. */
export function projectModuleRelativePath(filePath: string, projectDir: string): string | null {
  const startsAtProject = isAbsolute(projectDir) && !isAbsolute(filePath);
  const file = startsAtProject ? join(projectDir, filePath) : filePath;
  const path = relative(projectDir, file).replaceAll("\\", "/");
  if (!path || path === ".." || path.startsWith("../") || isAbsolute(path)) return null;
  if (path.split("/").includes("node_modules")) return null;
  return path;
}

function name(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const { name, value } = node as { name?: unknown; value?: unknown };
  if (typeof name === "string") return name;
  return typeof value === "string" ? value : undefined;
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

/** Rewrite direct React.createElement calls in server modules. Avoid aliases
 * shadowed by a local binding, and leave all other React imports untouched. */
function instrumentFactoryCalls(source: string, ast: ASTNode, parser: CodeParser): string {
  const factories = new Set<string>();
  const namespaces = new Set<string>();
  const declared = new Set<string>();
  const recordBinding = (pattern: ASTNode | undefined) => {
    if (pattern) { for (const local of bindingNames(pattern)) declared.add(local); }
  };
  const recordFunction = ({ node }: { node: ASTNode }) => {
    recordBinding(node.id as ASTNode | undefined);
    for (const param of (node.params ?? []) as ASTNode[]) recordBinding(param);
  };
  parser.traverse(ast, {
    ImportDeclaration({ node }) {
      if (node.importKind === "type" || name(node.source) !== "react") return;
      for (const specifier of (node.specifiers ?? []) as ASTNode[]) {
        const local = name(specifier.local);
        if (!local || specifier.importKind === "type") continue;
        if (
          specifier.type === "ImportNamespaceSpecifier" ||
          specifier.type === "ImportDefaultSpecifier"
        ) {
          namespaces.add(local);
        } else if (name(specifier.imported) === "createElement") {
          factories.add(local);
        }
      }
    },
    VariableDeclarator({ node }) {
      recordBinding(node.id as ASTNode);
    },
    FunctionDeclaration: recordFunction,
    FunctionExpression: recordFunction,
    ArrowFunctionExpression: recordFunction,
    ObjectMethod: recordFunction,
    ClassMethod: recordFunction,
    ClassPrivateMethod: recordFunction,
    ClassDeclaration({ node }) {
      recordBinding(node.id as ASTNode);
    },
    ClassExpression({ node }) {
      recordBinding(node.id as ASTNode);
    },
    CatchClause({ node }) {
      recordBinding(node.param as ASTNode | undefined);
    },
  });
  for (const local of declared) {
    factories.delete(local);
    namespaces.delete(local);
  }
  if (!factories.size && !namespaces.size) return source;
  const calls: ASTNode[] = [];
  parser.traverse(ast, {
    CallExpression({ node }) {
      const callee = node.callee as ASTNode;
      const local = name(callee);
      if (callee.type === "Identifier" && local && factories.has(local)) {
        calls.push(callee);
      } else if (callee.type === "MemberExpression" && name(callee.property) === "createElement") {
        const object = callee.object as ASTNode;
        const namespace = name(object);
        if (
          object.type === "Identifier" && namespace && namespaces.has(namespace) &&
          (!callee.computed || (callee.property as ASTNode).type === "StringLiteral")
        ) {
          calls.push(callee);
        }
      }
    },
  });
  if (!calls.length) return source;
  let suffix = 0;
  let alias: string;
  do alias = `__vfCreateElement${suffix++}`; while (source.includes(alias));
  let edited = source;
  for (const call of calls.toSorted((a, b) => b.start! - a.start!)) {
    edited = edited.slice(0, call.start) + alias + edited.slice(call.end);
  }
  return `${edited}\nimport { createBoundaryElement as ${alias} } from ${
    JSON.stringify(SERVER_JSX_IMPORT_SOURCE)
  };\n`;
}

function collectRuntimeImports(
  statement: ASTNode,
  importedBindings: Map<string, { source: string; exported: string }>,
) {
  if (statement.type !== "ImportDeclaration" || statement.importKind === "type") return;
  const source = name(statement.source);
  if (!source) return;
  for (const specifier of (statement.specifiers ?? []) as ASTNode[]) {
    if (specifier.importKind === "type") continue;
    const local = name(specifier.local);
    const exported = specifier.type === "ImportDefaultSpecifier"
      ? "default"
      : name(specifier.imported);
    if (local && exported) importedBindings.set(local, { source, exported });
  }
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
  if (!path) return source;
  const clientModule = hasUseClientDirective(source, filePath);
  if (!clientModule && !source.includes("createElement")) return source;
  await ensureDefaultParserContracts();
  const parser = resolve<CodeParser>("CodeParser");
  const ast = await parser.parse({ code: source, filePath });
  if (!clientModule) return instrumentFactoryCalls(source, ast, parser);
  const exports = new Map<string, string>();
  let namedDefaultDeclaration: ASTNode | undefined;
  let edited = source;
  let suffix = 0;
  const unique = () => {
    let candidate: string;
    do candidate = `__vfClientExport${suffix++}`; while (source.includes(candidate));
    return candidate;
  };
  const register = unique();
  const registerStar = unique();
  const namespaces = new Map<string, string>();
  const starNamespaces: string[] = [];
  const forwardedExports = new Set<string>();
  const importedBindings = new Map<string, { source: string; exported: string }>();
  function namespaceFor(specifier: string): string {
    const existing = namespaces.get(specifier);
    if (existing) return existing;
    const alias = unique();
    namespaces.set(specifier, alias);
    return alias;
  }
  function importedValue(specifier: string, exported: string): string {
    return `${namespaceFor(specifier)}[${JSON.stringify(exported)}]`;
  }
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
        collectRuntimeImports(statement, importedBindings);
      }
    },
  });
  parser.traverse(ast, {
    ExportNamedDeclaration({ node }) {
      if (node.exportKind === "type") return;
      const source = name(node.source);
      for (const local of declaredValues(node.declaration as ASTNode | undefined)) {
        exports.set(local, local);
      }
      for (const specifier of (node.specifiers ?? []) as ASTNode[]) {
        if (specifier.exportKind === "type") continue;
        const local = name(specifier.local);
        const exported = name(specifier.exported);
        if (!local || !exported) continue;
        if (source) {
          forwardedExports.add(exported);
          exports.set(exported, importedValue(source, local));
        } else if (runtimeBindings.has(local)) {
          exports.set(exported, local);
        } else {
          const imported = importedBindings.get(local);
          if (imported) {
            forwardedExports.add(exported);
            exports.set(exported, importedValue(imported.source, imported.exported));
          }
        }
      }
    },
    ExportAllDeclaration({ node }) {
      const source = name(node.source);
      if (source && node.exportKind !== "type") starNamespaces.push(namespaceFor(source));
    },
    ExportDefaultDeclaration({ node }) {
      const declaration = node.declaration as ASTNode;
      if (declaration.type === "TSInterfaceDeclaration" || declaration.declare === true) return;
      const local = DECLARATIONS.has(declaration.type) ? name(declaration.id) : undefined;
      if (local) {
        exports.set("default", local);
        return;
      }
      const binding = unique();
      exports.set("default", binding);
      if (DECLARATIONS.has(declaration.type)) {
        // Keep function declarations hoisted for circular ESM imports.
        namedDefaultDeclaration = { ...declaration, id: { type: "Identifier", name: binding } };
        return;
      }
      // Give anonymous default expressions a binding without evaluating them twice.
      edited = source.slice(0, node.start) + `const ${binding} = ` +
        source.slice(declaration.start, declaration.end) + `; export default ${binding};` +
        source.slice(node.end);
    },
  });
  if (namedDefaultDeclaration) {
    const { code } = await parser.generate(namedDefaultDeclaration);
    edited = source.slice(0, namedDefaultDeclaration.start) + code +
      source.slice(namedDefaultDeclaration.end);
  }
  // JSX authored in a client module belongs to that component's own React
  // tree. Register its exports for server callers, but keep its JSX types intact.
  edited = `/** @jsxImportSource react */\n${edited}`;
  if (exports.size === 0 && starNamespaces.length === 0) return edited;
  const moduleUrl = exactSourceUrl(path);
  const imports = [...namespaces].map(([specifier, alias]) =>
    `import * as ${alias} from ${JSON.stringify(specifier)};`
  );
  const calls: string[] = [];
  const forwarded: string[] = [];
  for (const [exported, local] of exports) {
    const ref = JSON.stringify(`${moduleUrl}#${exported}`);
    const target = forwardedExports.has(exported) ? forwarded : calls;
    target.push(`${register}(${local}, ${ref}, ${JSON.stringify(scope)});`);
  }
  if (starNamespaces.length) {
    forwarded.push(
      `${registerStar}([${starNamespaces.join(", ")}], ${JSON.stringify([...exports.keys()])}, ${
        JSON.stringify(moduleUrl)
      }, ${JSON.stringify(scope)});`,
    );
  }
  const defer = unique();
  if (forwarded.length) {
    calls.push(`${defer}(() => {\n${forwarded.join("\n")}\n});`);
  }
  return `${edited}\nimport { registerClientComponent as ${register}, registerClientStarExports as ${registerStar}, deferClientReExports as ${defer} } from ${
    JSON.stringify(SERVER_JSX_IMPORT_SOURCE)
  };\n${imports.join("\n")}\n${calls.join("\n")}\n`;
}
