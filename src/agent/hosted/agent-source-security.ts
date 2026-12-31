/**
 * Find out whether an agent's code sets `security`, without evaluating it.
 *
 * @module agent/hosted/agent-source-security
 */
import type { ASTNode } from "#veryfront/extensions/parser/code-parser.ts";
import { loadDefaultCodeParser } from "#veryfront/extensions/parser/defaults.ts";

/**
 * - `readable`: `security` is a literal, so its value can be seen in the code.
 * - `unreadable`: `security` is set to something else, such as a constant.
 * - `unknown`: `security` is not visible, but another object can supply it.
 * - `absent`: the agent does not set `security`.
 */
export type AgentSourceSecurity = "readable" | "unreadable" | "unknown" | "absent";

const LITERAL_TYPES = new Set(["BooleanLiteral", "NullLiteral", "NumericLiteral", "StringLiteral"]);
const TYPE_WRAPPERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression"]);

let parser: ReturnType<typeof loadDefaultCodeParser> | undefined;

function isNode(value: unknown): value is ASTNode {
  return value !== null && typeof value === "object" && "type" in value;
}

function listNodes(root: ASTNode): ASTNode[] {
  const nodes: ASTNode[] = [];
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== "object") continue;
    if (isNode(value)) nodes.push(value);
    for (const child of Object.values(value)) pending.push(child);
  }
  return nodes;
}

/** Skip type-only syntax such as `as const`. */
function unwrap(value: unknown): ASTNode | undefined {
  let node = value;
  while (isNode(node) && TYPE_WRAPPERS.has(node.type)) node = node.expression;
  return isNode(node) ? node : undefined;
}

function isIdentifier(value: unknown, name: string): boolean {
  return isNode(value) && value.type === "Identifier" && value.name === name;
}

/** The property's name, or undefined for a spread or a computed key. */
function propertyName(property: ASTNode): unknown {
  const key = property.key;
  if (!isNode(key)) return undefined;
  if (key.type === "StringLiteral") return key.value;
  return property.computed ? undefined : key.name;
}

function isLiteral(value: unknown): boolean {
  const node = unwrap(value);
  if (!node) return false;
  if (LITERAL_TYPES.has(node.type) || isIdentifier(node, "undefined")) return true;
  if (node.type === "ArrayExpression") return (node.elements as unknown[]).every(isLiteral);
  if (node.type !== "ObjectExpression") return false;
  return (node.properties as ASTNode[]).every((property) =>
    propertyName(property) !== undefined && isLiteral(property.value)
  );
}

function readProperty(property: ASTNode): AgentSourceSecurity {
  const name = propertyName(property);
  if (name === undefined) return "unknown";
  if (name !== "security") return "absent";
  return isLiteral(property.value) ? "readable" : "unreadable";
}

/** What the properties of all `agent()` calls in the code say. */
function readAgentCalls(nodes: ASTNode[]): AgentSourceSecurity[] {
  const calls = nodes.filter((node) =>
    node.type === "CallExpression" && isIdentifier(node.callee, "agent")
  );
  if (calls.length === 0) return ["unknown"];
  return calls.flatMap((call) => {
    const config = unwrap((call.arguments as unknown[])[0]);
    if (config?.type !== "ObjectExpression") return ["unknown" as const];
    return (config.properties as ASTNode[]).map(readProperty);
  });
}

/** Whether the node gives something named `security` a value. */
function setsSecurity(node: ASTNode): boolean {
  switch (node.type) {
    case "ObjectProperty":
    case "ObjectMethod":
      return propertyName(node) === "security";
    case "VariableDeclarator":
      return isIdentifier(node.id, "security");
    case "ImportSpecifier":
      return isIdentifier(node.local, "security");
    case "AssignmentExpression": {
      const target = node.left;
      return isIdentifier(target, "security") ||
        (isNode(target) && isIdentifier(target.property, "security"));
    }
    default:
      return false;
  }
}

async function parse(source: string, filePath: string | undefined): Promise<ASTNode | undefined> {
  parser ??= loadDefaultCodeParser();
  try {
    return await (await parser)?.parse({ code: source, filePath });
  } catch {
    // The code is not valid, or the parser cannot be loaded.
    return undefined;
  }
}

export async function readAgentSourceSecurity(
  source: string,
  filePath?: string,
): Promise<AgentSourceSecurity> {
  const program = await parse(source, filePath);
  if (!program) return source.includes("security") ? "unreadable" : "unknown";
  const nodes = listNodes(program);
  const found = readAgentCalls(nodes);
  if (found.includes("unreadable")) return "unreadable";
  // The configuration is built elsewhere, so look for the setting in all of the code.
  if (found.includes("unknown")) return nodes.some(setsSecurity) ? "unreadable" : "unknown";
  return found.includes("readable") ? "readable" : "absent";
}
