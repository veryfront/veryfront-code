import type { ASTNode } from "#veryfront/extensions/parser/index.ts";
import {
  ArrayIsArray,
  getOwnPropertyDescriptor,
  ownKeys,
  stringIncludes,
} from "./loader-intrinsics.ts";

export interface ConfigParseOnlyParser {
  parse(options: { code: string; filePath?: string }): Promise<ASTNode>;
}

function configAstNodeType(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const descriptor = getOwnPropertyDescriptor(value, "type");
  return descriptor && "value" in descriptor && typeof descriptor.value === "string"
    ? descriptor.value
    : undefined;
}

function isConfigFunctionAstNode(type: string): boolean {
  return type === "FunctionDeclaration" || type === "FunctionExpression" ||
    type === "ArrowFunctionExpression" || type === "ObjectMethod" ||
    type === "ClassMethod" || type === "ClassPrivateMethod" ||
    type === "TSDeclareFunction";
}

function configAstHasTopLevelAwait(root: ASTNode): boolean { // NOSONAR: intrinsic AST scan is intentionally explicit and covered by loader tests.
  const queue: unknown[] = [root];
  const functionDepths = [0];
  for (let queueIndex = 0; queueIndex < queue.length; queueIndex++) {
    const node = queue[queueIndex];
    const functionDepth = functionDepths[queueIndex] ?? 0;
    const type = configAstNodeType(node);
    if (type === undefined) continue;
    if (type === "AwaitExpression" && functionDepth === 0) return true;
    if (type === "ForOfStatement" && functionDepth === 0) {
      const awaitDescriptor = getOwnPropertyDescriptor(node as object, "await");
      if (awaitDescriptor && "value" in awaitDescriptor && awaitDescriptor.value === true) {
        return true;
      }
    }
    if (type === "VariableDeclaration" && functionDepth === 0) {
      const kindDescriptor = getOwnPropertyDescriptor(node as object, "kind");
      if (
        kindDescriptor && "value" in kindDescriptor && kindDescriptor.value === "await using"
      ) {
        return true;
      }
    }

    const functionNode = isConfigFunctionAstNode(type);
    const keys = ownKeys(node as object);
    for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) { // NOSONAR: ownKeys traversal must not invoke iterator hooks from project config.
      const key = keys[keyIndex];
      if (key === "type") continue;
      // Computed method keys and decorators run while the containing object or
      // class is initialized. Parameters and bodies run only when called.
      const childFunctionDepth = functionNode && key !== "key" && key !== "decorators"
        ? functionDepth + 1
        : functionDepth;
      const descriptor = getOwnPropertyDescriptor(node as object, key!);
      if (!descriptor || !("value" in descriptor)) continue;
      const child = descriptor.value;
      if (configAstNodeType(child) !== undefined) {
        queue[queue.length] = child;
        functionDepths[functionDepths.length] = childFunctionDepth;
      } else if (ArrayIsArray(child)) {
        for (let childIndex = 0; childIndex < child.length; childIndex++) { // NOSONAR: array traversal must stay index-based under poisoned primordials.
          const item = child[childIndex];
          if (configAstNodeType(item) !== undefined) {
            queue[queue.length] = item;
            functionDepths[functionDepths.length] = childFunctionDepth;
          }
        }
      }
    }
  }
  return false;
}

export async function bunConfigHasTopLevelAwait(
  source: string,
  configPath: string,
  getParser: () => Promise<ConfigParseOnlyParser>,
): Promise<boolean> {
  if (!stringIncludes(source, "await")) return false;
  try {
    const ast = await (await getParser()).parse({
      code: source,
      filePath: configPath,
    });
    const programDescriptor = getOwnPropertyDescriptor(ast, "program");
    const root = programDescriptor && "value" in programDescriptor &&
        configAstNodeType(programDescriptor.value) === "Program"
      ? programDescriptor.value as ASTNode
      : ast;
    return configAstHasTopLevelAwait(root);
  } catch {
    // If the pinned parser cannot classify an await-bearing config, avoid the
    // destructive require-then-import probe. The fallback will evaluate it at
    // most once and preserve the original syntax error if it is invalid.
    return true;
  }
}
