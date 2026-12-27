import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";

// Only parser-owned nodes enter this adapter. Never evaluate project expressions
// or import their modules. Validate both branches before the evaluator chooses one.
function requireSyntax(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unsupported declarative agent syntax");
}

function node(value: unknown, type: string): ASTNode {
  requireSyntax(value && typeof value === "object" && "type" in value && value.type === type);
  return value as ASTNode;
}

function only(value: unknown): unknown {
  requireSyntax(Array.isArray(value) && value.length === 1);
  return value[0];
}

function checkImport(value: unknown, source: string, name: string) {
  const declaration = node(value, "ImportDeclaration");
  requireSyntax(
    node(declaration.source, "StringLiteral").value === source &&
      declaration.importKind === "value" && !declaration.phase &&
      (!declaration.attributes ||
        (Array.isArray(declaration.attributes) && !declaration.attributes.length)),
  );
  const spec = node(only(declaration.specifiers), "ImportSpecifier");
  requireSyntax(
    spec.importKind === "value" && node(spec.imported, "Identifier").name === name &&
      node(spec.local, "Identifier").name === name,
  );
}

// Inspect both arms before evaluating the environment. Only literal paths and
// boolean values are eligible, never spreads, accessors or computed keys.
function checkPathMap(value: unknown) {
  const fields = node(value, "ObjectExpression").properties;
  requireSyntax(Array.isArray(fields) && fields.length > 0 && fields.length <= 1024);
  const seen = new Set<string>();
  for (const item of fields) {
    const field = node(item, "ObjectProperty");
    const path = node(field.key, "StringLiteral").value;
    requireSyntax(
      !field.computed && !field.shorthand && typeof path === "string" &&
        path.length > 0 && path.length <= 4096 && path === path.trim() &&
        path !== "__proto__" && !/\p{Cc}/u.test(path) && !path.startsWith("./") &&
        !path.startsWith("/") && !path.startsWith("!") &&
        !path.startsWith("collection:") && !path.includes("\\") &&
        !path.split("/").includes("..") &&
        !/^[A-Za-z]:/.test(path) && !seen.has(path) &&
        typeof node(field.value, "BooleanLiteral").value === "boolean",
    );
    seen.add(path);
  }
}

function checkSelector(value: unknown) {
  if (value && typeof value === "object" && "type" in value && value.type === "ObjectExpression") {
    return checkPathMap(value);
  }
  if (value && typeof value === "object" && "type" in value && value.type === "BooleanLiteral") {
    requireSyntax(node(value, "BooleanLiteral").value === false);
    return;
  }
  const expression = node(value, "ConditionalExpression");
  const test = node(expression.test, "CallExpression");
  requireSyntax(node(test.callee, "Identifier").name === "getEnv");
  node(only(test.arguments), "StringLiteral");
  requireSyntax(node(expression.alternate, "BooleanLiteral").value === false);
  const rule = expression.consequent;
  if (rule && typeof rule === "object" && "type" in rule && rule.type === "ObjectExpression") {
    return checkPathMap(rule);
  }
  requireSyntax(typeof node(rule, "StringLiteral").value === "string");
}

function checkFields(value: unknown) {
  requireSyntax(Array.isArray(value) && value.length <= 4);
  const remaining = new Set(["id", "model", "system", "knowledge"]);
  for (const property of value) {
    const field = node(property, "ObjectProperty");
    const key = node(field.key, "Identifier").name;
    requireSyntax(
      !field.computed && !field.shorthand && typeof key === "string" && remaining.delete(key),
    );
    if (key === "knowledge") checkSelector(field.value);
    else node(field.value, "StringLiteral");
  }
  requireSyntax(remaining.size === 0 || (remaining.size === 1 && remaining.has("knowledge")));
}

/** Accept only the direct SDK factory, then reuse the existing bounded evaluator on its data argument. */
export function declarativeAgentParser(
  parser: Pick<CodeParser, "parse">,
): Pick<CodeParser, "parse"> {
  return {
    async parse(options) {
      const ast = await parser.parse(options);
      const program = node(ast.program, "Program");
      const { body, directives } = program;
      requireSyntax(
        Array.isArray(body) && body.length === 3 && Array.isArray(directives) &&
          !directives.length && !program.interpreter,
      );
      checkImport(body[0], "veryfront/agent", "agent");
      checkImport(body[1], "veryfront", "getEnv");
      const exported = node(body[2], "ExportDefaultDeclaration");
      const factory = node(exported.declaration, "CallExpression");
      requireSyntax(node(factory.callee, "Identifier").name === "agent");
      const config = node(only(factory.arguments), "ObjectExpression");
      checkFields(config.properties);
      program.body = [body[1], { ...exported, declaration: config }];
      return ast;
    },
  };
}
