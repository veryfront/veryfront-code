import { type Expression, Parser, type Pattern, type Program } from "acorn";

/**
 * How a compiled module binds `frontmatter` at its top level: `exported`
 * when the module exports that name, `local` when it binds it without
 * exporting it.
 */
export type FrontmatterBinding = "exported" | "local";

export interface RecmaFrontmatterBindingOptions {
  frontmatter: Record<string, unknown>;
  /** Receives the module's top-level `frontmatter` binding after the plugin runs. */
  onBinding?: (binding: FrontmatterBinding) => void;
}

type Statement = Program["body"][number];

function collectPatternNames(pattern: Pattern | null | undefined, names: Set<string>): void {
  if (!pattern) return;
  switch (pattern.type) {
    case "Identifier":
      names.add(pattern.name);
      return;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        collectPatternNames(
          property.type === "RestElement" ? property.argument : property.value,
          names,
        );
      }
      return;
    case "ArrayPattern":
      for (const element of pattern.elements) collectPatternNames(element, names);
      return;
    case "RestElement":
      collectPatternNames(pattern.argument, names);
      return;
    case "AssignmentPattern":
      collectPatternNames(pattern.left, names);
      return;
  }
}

function addStatementBindings(statement: Statement, names: Set<string>): void {
  switch (statement.type) {
    case "ImportDeclaration":
      for (const specifier of statement.specifiers) names.add(specifier.local.name);
      return;
    case "VariableDeclaration":
      for (const declarator of statement.declarations) collectPatternNames(declarator.id, names);
      return;
    case "FunctionDeclaration":
    case "ClassDeclaration":
      if (statement.id) names.add(statement.id.name);
      return;
    default:
      return;
  }
}

/** The statement a top-level node declares, unwrapping `export` forms. */
function declaredStatement(node: Statement): Statement | null | undefined {
  if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") {
    return node.declaration as Statement | null | undefined;
  }
  return node;
}

function exportedName(name: { type: string; name?: string; value?: unknown }): string {
  return String(name.type === "Identifier" ? name.name : name.value);
}

/** Names the module exports, read from its top-level export statements. */
function collectExportedNames(program: Program): Set<string> {
  const exported = new Set<string>();
  for (const node of program.body) {
    if (node.type === "ExportAllDeclaration") {
      if (node.exported) exported.add(exportedName(node.exported));
    } else if (node.type === "ExportNamedDeclaration") {
      if (node.declaration) addStatementBindings(node.declaration, exported);
      for (const specifier of node.specifiers) exported.add(exportedName(specifier.exported));
    }
  }
  return exported;
}

/** Names bound at the top level of the module, including imports. */
export function collectTopLevelBindings(program: Program): Set<string> {
  const names = new Set<string>();
  for (const node of program.body) {
    const statement = declaredStatement(node);
    if (statement) addStatementBindings(statement, names);
  }
  return names;
}

function toLiteralExpression(value: Record<string, unknown>): Expression {
  // JSON keeps the literal free of executable code. Values JSON cannot
  // represent change on the way: YAML dates become ISO strings, and
  // `undefined` and functions are dropped.
  const source = `(${JSON.stringify(value)})`;
  const program = Parser.parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const statement = program.body[0];
  if (statement?.type !== "ExpressionStatement") {
    throw new TypeError("Frontmatter did not serialize to an object literal");
  }
  return statement.expression;
}

function isPrologueOrImport(node: Program["body"][number] | undefined): boolean {
  if (!node) return false;
  if (node.type === "ImportDeclaration") return true;
  return node.type === "ExpressionStatement" && "directive" in node &&
    typeof node.directive === "string";
}

/**
 * Declare `frontmatter` so MDX body expressions such as `{frontmatter.title}`
 * resolve to the page's own frontmatter.
 *
 * The binding is a plain `const`, not an export: the module's exports stay as
 * they were, so layout resolution and head metadata keep reading the
 * frontmatter that the compiler returns alongside the module. A page that
 * declares or imports its own top-level `frontmatter` keeps that binding.
 */
export function recmaFrontmatterBinding(
  options: RecmaFrontmatterBindingOptions,
): (program: Program) => void {
  return (program) => {
    const binding = collectExportedNames(program).has("frontmatter") ? "exported" : "local";
    if (!collectTopLevelBindings(program).has("frontmatter")) {
      declareFrontmatter(program, options.frontmatter ?? {});
    }
    options.onBinding?.(binding);
  };
}

function declareFrontmatter(program: Program, frontmatter: Record<string, unknown>): void {
  const init = toLiteralExpression(frontmatter);
  // Keep the directive prologue (function-body output starts with
  // "use strict") and the imports ahead of the binding: a statement before
  // a directive turns it into a plain string expression.
  let insertAt = 0;
  while (isPrologueOrImport(program.body[insertAt])) insertAt++;

  program.body.splice(insertAt, 0, {
    type: "VariableDeclaration",
    kind: "const",
    declarations: [{
      type: "VariableDeclarator",
      id: { type: "Identifier", name: "frontmatter", start: 0, end: 0 },
      init,
      start: 0,
      end: 0,
    }],
    start: 0,
    end: 0,
  });
}
