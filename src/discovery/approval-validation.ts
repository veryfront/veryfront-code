import type { VeryfrontConfig } from "../config/index.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import type { ASTNode, CodeParser } from "../extensions/parser/code-parser.ts";
import { loadDefaultCodeParser } from "../extensions/parser/defaults.ts";
import { detectPlatform } from "../platform/core-platform.ts";
import { isNotFoundError, realPath } from "../platform/compat/fs.ts";
import { isAbsolute, join, relative } from "#veryfront/compat/path";
import { namesNoApproversDetail } from "../tool/approval.ts";
import { filenameToId } from "./discovery-utils.ts";
import { findTypeScriptFiles, readDiscoveryTextFile } from "./file-discovery.ts";
import { createProjectDiscoveryConfig } from "./project-discovery-config.ts";

// Use the first-party Babel parser's binding information. A local function
// named tool (including a shadowed import) is not a Veryfront definition.
interface SourcePath {
  node: ASTNode;
  get(key: string): SourcePath;
  referencesImport(source: string, name: string): boolean;
  scope: {
    getBinding(name: string): {
      kind: string;
      path: SourcePath;
      references: number;
    } | undefined;
  };
}

function literal(path: SourcePath): SourcePath {
  const seen = new Set<ASTNode>();
  while (path.node && !seen.has(path.node)) {
    seen.add(path.node);
    if (
      ["TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion", "TSNonNullExpression"]
        .includes(path.node.type)
    ) {
      path = path.get("expression");
      continue;
    }
    if (path.node.type !== "Identifier") break;
    const binding = path.scope.getBinding(String(path.node.name));
    // Other references can populate the policy before the factory runs.
    if (
      binding?.kind !== "const" || binding.references !== 1 ||
      binding.path.node.type !== "VariableDeclarator" ||
      binding.path.get("id").node.type !== "Identifier"
    ) break;
    path = binding.path.get("init");
  }
  return path;
}

// undefined means absent. null means a computed key or spread could supply
// the value. Only a definitely missing list should stop a build.
function property(object: SourcePath, key: string): SourcePath | null | undefined {
  if (object.node?.type !== "ObjectExpression") return null;
  const properties = object.node.properties as ASTNode[];
  for (let i = properties.length - 1; i >= 0; i--) {
    const member = properties[i]!;
    if (member.type === "SpreadElement") return null;
    const name = member.key as ASTNode;
    if (member.computed && name.type !== "StringLiteral") return null;
    if ((name.name ?? name.value) !== key) continue;
    if (member.type !== "ObjectProperty") return null;
    return literal(object.get(`properties.${i}.value`));
  }
  return undefined;
}

function checkPolicy(policy: SourcePath | null | undefined, subject: string): void {
  if (policy?.node?.type !== "ObjectExpression") return;
  const approvers = property(policy, "approvers");
  if (
    approvers === undefined ||
    (approvers?.node?.type === "ArrayExpression" &&
      (approvers.node.elements as unknown[]).length === 0) ||
    (approvers?.node?.type === "Identifier" && approvers.node.name === "undefined" &&
      !approvers.scope.getBinding("undefined")) ||
    approvers?.node?.type === "NullLiteral"
  ) {
    throw INVALID_ARGUMENT.create({ detail: namesNoApproversDetail(subject) });
  }
}

function checkDefinition(call: SourcePath, path: string): void {
  const callee = call.get("callee");
  const isAgent = callee.referencesImport("veryfront/agent", "agent") ||
    callee.referencesImport("veryfront", "agent");
  if (
    !isAgent &&
    !["tool", "dynamicTool"].some((name) =>
      callee.referencesImport("veryfront/tool", name) || callee.referencesImport("veryfront", name)
    )
  ) return;

  const config = literal(call.get("arguments.0"));
  const id = property(config, "id")?.node;
  const name = JSON.stringify(id?.type === "StringLiteral" ? id.value : filenameToId(path));
  if (!isAgent) {
    checkPolicy(property(config, "approval"), `Tool ${name} approval`);
    return;
  }
  const rules = property(config, "toolApproval");
  if (rules?.node?.type !== "ArrayExpression") return;
  (rules.node.elements as unknown[]).forEach((_, index) => {
    checkPolicy(literal(rules.get(`elements.${index}`)), `Agent ${name} toolApproval[${index}]`);
  });
}

type Source = { path: string; content: string };

/** Check the exact source snapshot, without importing or running project modules. */
export async function validateSourceApprovals(
  files: Iterable<Source> | AsyncIterable<Source>,
): Promise<void> {
  let parser: CodeParser | undefined;
  for await (const { path, content } of files) {
    if (
      !/\.[cm]?[jt]sx?$/.test(path) || /\.(?:spec|test)\.[cm]?[jt]sx?$/.test(path) ||
      !content.includes("veryfront") || !/approval|toolApproval/.test(content)
    ) continue;
    parser ??= await loadDefaultCodeParser();
    if (!parser) {
      throw INVALID_ARGUMENT.create({
        detail: "Install @veryfront/ext-parser-babel to check tool approvals.",
      });
    }
    let ast: ASTNode;
    try {
      ast = await parser.parse({ code: content, filePath: path });
    } catch (error) {
      // Syntax diagnostics belong to the compiler. A push can include work in progress.
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    parser.traverse(ast, {
      CallExpression(call) {
        checkDefinition(call as unknown as SourcePath, path);
      },
    });
  }
}

async function* discoverySources(
  projectDir: string,
  config: VeryfrontConfig,
): AsyncGenerator<Source> {
  const { toolDirs, agentDirs } = createProjectDiscoveryConfig({ projectDir, config });
  const context = { platform: detectPlatform() };
  const root = await realPath(projectDir);
  for (const dir of new Set([...toolDirs, ...agentDirs])) {
    let directory: string;
    try {
      directory = await realPath(join(root, dir));
    } catch (error) {
      if (isNotFoundError(error)) continue;
      throw error;
    }
    const local = relative(root, directory).replaceAll("\\", "/");
    if (isAbsolute(local) || local === ".." || local.startsWith("../")) continue;
    for (const file of await findTypeScriptFiles(directory, context)) {
      yield { path: file, content: await readDiscoveryTextFile(file, context) };
    }
  }
}

/** Validate both build presets before either writes output. */
export function validateBuildApprovals(projectDir: string, config: VeryfrontConfig): Promise<void> {
  return validateSourceApprovals(discoverySources(projectDir, config));
}
