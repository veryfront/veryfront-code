import { resolve } from "#veryfront/extensions/contracts.ts";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";
import { isContentModulePath } from "#veryfront/routing/api/module-loader/isolated-page-entry.ts";
import { awaitAbortable, throwIfAborted } from "#veryfront/utils/abort.ts";
import { findAppComponent } from "./isolated-render-blockers/app-component.ts";
import type { IsolatedRenderSupportInput } from "./isolated-render-blockers/types.ts";

type Destination = Pick<
  IsolatedRenderSupportInput,
  "pageInfo" | "nestedLayouts" | "projectDir" | "adapter" | "config"
>;

// Parsing runs on the request thread. Larger components take the document path.
const MAX_COMPONENT_LENGTH = 20_000;

function isFragment(node: ASTNode, props?: ASTNode): boolean {
  switch (node.type) {
    case "JSXElement": {
      const tag = (node.openingElement as ASTNode).name as ASTNode;
      return tag.type === "JSXIdentifier" && typeof tag.name === "string" &&
        /^[a-z]/.test(tag.name) && tag.name.toLowerCase() !== "html";
    }
    case "JSXFragment":
      return (node.children as ASTNode[]).every((child) => isFragment(child, props));
    case "JSXText":
    case "JSXEmptyExpression":
    case "NullLiteral":
      return true;
    case "JSXExpressionContainer":
      return isFragment(node.expression as ASTNode, props);
    case "Identifier":
      return props?.type === "ObjectPattern" &&
        (props.properties as ASTNode[]).some((prop) =>
          prop.type === "ObjectProperty" && !prop.computed &&
          (prop.key as ASTNode).name === "children" && (prop.value as ASTNode).name === node.name
        );
    case "MemberExpression":
      return props?.type === "Identifier" && (node.object as ASTNode).name === props.name &&
        !node.computed && (node.property as ASTNode).name === "children";
    case "ConditionalExpression":
      return isFragment(node.consequent as ASTNode, props) &&
        isFragment(node.alternate as ASTNode, props);
    default:
      return false;
  }
}

function defaultComponent(ast: ASTNode): ASTNode | undefined {
  const statements = (ast.program as ASTNode).body as ASTNode[];
  const component = statements.find((s) => s.type === "ExportDefaultDeclaration")
    ?.declaration as ASTNode | undefined;
  if (component?.type !== "Identifier") return component;
  for (const statement of statements) {
    if (
      statement.type === "FunctionDeclaration" && (statement.id as ASTNode).name === component.name
    ) {
      return statement;
    }
    if (statement.type === "VariableDeclaration" && statement.kind === "const") {
      const match = (statement.declarations as ASTNode[]).find((declaration) =>
        (declaration.id as ASTNode).name === component.name
      );
      if (match) return match.init as ASTNode;
    }
  }
  return undefined;
}

/** Only accept roots whose shape is known without calling another component. */
function returnsFragment(ast: ASTNode): boolean {
  const component = defaultComponent(ast);
  if (component?.type !== "FunctionDeclaration" && component?.type !== "ArrowFunctionExpression") {
    return false;
  }
  const body = component.body as ASTNode;
  const props = (component.params as ASTNode[])[0];
  if (body.type !== "BlockStatement") return isFragment(body, props);
  const statements = body.body as ASTNode[];
  for (const statement of statements) {
    if (statement.type === "ReturnStatement") {
      // An earlier statement could have reassigned the parameter.
      return !!statement.argument &&
        isFragment(statement.argument as ASTNode, statement === statements[0] ? props : undefined);
    }
    // A branch or loop can return a different root before the final return.
    if (statement.type !== "VariableDeclaration" && statement.type !== "ExpressionStatement") {
      return false;
    }
  }
  return false;
}

async function isOrdinaryRoot(
  parser: CodeParser,
  filePath: string,
  code: string,
): Promise<boolean> {
  return !isContentModulePath(filePath) && code.length <= MAX_COMPONENT_LENGTH &&
    returnsFragment(await parser.parse({ code, filePath }));
}

/** Decide before middleware, without importing or rendering project code. */
export async function destinationNeedsDocument(
  destination: Destination,
  signal?: AbortSignal,
): Promise<boolean> {
  const { pageInfo: { entity }, nestedLayouts, adapter: { fs } } = destination;
  try {
    throwIfAborted(signal);
    await ensureDefaultParserContracts();
    const parser = resolve<CodeParser>("CodeParser");
    if (!await isOrdinaryRoot(parser, entity.path, entity.content)) return true;

    for (const layout of nestedLayouts) {
      const filePath = layout.componentPath ?? layout.path;
      if (!filePath || layout.kind !== "tsx") return true;
      if (!await isOrdinaryRoot(parser, filePath, await fs.readFile(filePath, { signal }))) {
        return true;
      }
    }
    const app = await awaitAbortable(findAppComponent(destination), signal);
    return !!app && !await isOrdinaryRoot(parser, app, await fs.readFile(app, { signal }));
  } catch {
    throwIfAborted(signal);
    return true;
  }
}
