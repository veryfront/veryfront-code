/**
 * Reads what only server code can load, from the compiled code of one file.
 *
 * @module modules/server/server-code
 */

import type { ASTNode } from "#veryfront/extensions/parser/index.ts";
import { getEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import { SERVER_ONLY_EXPORTS } from "#veryfront/transforms/pipeline/stages/browser-server-exports-strip.ts";
import { listNodes, parseCode } from "./module-path-constants.ts";

export interface ServerCode {
  /** What `require("./a")` names. */
  specifiers: readonly string[];
  /** Number of calls that can load a file this module can't tell. */
  unknown: number;
  /** Paths of workers, and of scripts in a file that can load a path. */
  paths: readonly string[];
  /** True when a function of the file runs on the server for the browser. */
  hasAction: boolean;
}

type LoadedCode = Omit<ServerCode, "hasAction">;

const LOADS_CODE = /\b(?:require|createRequire|Worker)\b/;
const WORKER_NAME = /\bWorker as ([\w$]+)/g;
/** Code that can load a file by a path in any of its texts. */
const NAMES_PATHS = /\bimport\s*\.\s*meta\b|\b(?:__dirname|__filename|child_process|Deno)\b/;
const SCRIPT_PATH = /["'`}]([^\s"'`$\\{}]{1,500})(?=["'`])/g;
const SCRIPT_NAME = /\.(?:[cm]?[jt]s|[jt]sx|json)$/;
const ACTION = /\{(?:["'][^"'\\]{0,100}["'];){0,5}["']use server["']/;
const EXPORTS = /^export\{([^}]*)\};?\s*$/;
/** An import whose path isn't one fixed text. */
const COMPUTED_CALL =
  /\b(?:import|require)(?:\?\.)?\s*\((?!\s*(?:"[^"\\\n]*"|'[^'\\\n]*'|`[^`$\\\n]*`)\s*[,)])/;

/** Whether text that does not compile may load a file it does not name. */
export function hasComputedCall(source: string): boolean {
  return COMPUTED_CALL.test(source);
}

function readText(node: unknown): string | null {
  const { type, value, quasis } = (node ?? {}) as ASTNode;
  if (type === "StringLiteral" || type === "Literal") {
    return typeof value === "string" ? value : null;
  }
  if (type !== "TemplateLiteral" || !Array.isArray(quasis) || quasis.length !== 1) return null;
  return (quasis[0] as { value?: { cooked?: string } }).value?.cooked ?? null;
}

function isNamed(node: unknown, name: string): boolean {
  const { type, name: found } = (node ?? {}) as ASTNode;
  return type === "Identifier" && found === name;
}

/** Whether a name is only a property, as in `config.require` or `{ require: true }`. */
function isPropertyName(node: ASTNode, parent: ASTNode | null): boolean {
  if (!parent || parent.computed === true) return false;
  if (/^(?:Optional)?MemberExpression$/.test(parent.type)) {
    return parent.property === node && !isNamed(parent.object, "module");
  }
  return /(?:Property|Method)$/.test(parent.type) && parent.key === node &&
    parent.shorthand !== true;
}

function readLoadedCode(
  program: ASTNode,
  workers: readonly string[],
): LoadedCode {
  const specifiers: string[] = [];
  const paths: string[] = [];
  let unknown = 0;
  const nodes: [node: ASTNode, parent: ASTNode | null][] = [[program, null]];
  for (let next = nodes.pop(); next; next = nodes.pop()) {
    const [node, parent] = next;
    const [first] = Array.isArray(node.arguments) ? node.arguments : [];
    if (node.type === "CallExpression" && isNamed(node.callee, "require")) {
      const text = readText(first);
      if (text === null) unknown++;
      else specifiers.push(text);
      if (first) nodes.push([first as ASTNode, node]);
      continue;
    }
    if (node.type === "NewExpression" && workers.some((name) => isNamed(node.callee, name))) {
      const text = readText(first);
      if (text !== null) paths.push(text);
      else if (!isNamed((first as ASTNode | undefined)?.callee, "URL")) unknown++;
    } else if (
      (isNamed(node, "require") || isNamed(node, "createRequire")) &&
      !isPropertyName(node, parent) &&
      !(parent?.type === "UnaryExpression" && parent.operator === "typeof")
    ) unknown++;
    for (const part of listNodes(node)) nodes.push([part, node]);
  }
  return { specifiers, unknown, paths };
}

/** Read compiled server code. */
export async function readServerCode(code: string): Promise<ServerCode> {
  let loaded: LoadedCode = { specifiers: [], unknown: 0, paths: [] };
  if (LOADS_CODE.test(code)) {
    const program = await parseCode(code);
    // The compiler can rename the class of an import.
    const workers = ["Worker", ...Array.from(code.matchAll(WORKER_NAME), (match) => match[1]!)];
    loaded = program ? readLoadedCode(program, workers) : { specifiers: [], unknown: 1, paths: [] };
  }
  const paths = NAMES_PATHS.test(code)
    ? Array.from(code.matchAll(SCRIPT_PATH), (match) => match[1]!)
      .filter((path) => SCRIPT_NAME.test(path))
    : [];
  return { ...loaded, paths: [...loaded.paths, ...paths], hasAction: ACTION.test(code) };
}

/**
 * Keep the data functions of a page and the code that they use. Code that may have
 * effects of its own stays, too.
 */
export async function keepDataFunctions(code: string): Promise<string> {
  const { transform } = getEsbuild();
  const options = {
    format: "esm",
    target: "es2022",
    minifySyntax: true,
    minifyWhitespace: true,
    treeShaking: true,
    logLevel: "silent",
  } as const;
  const { code: compiled } = await transform(code, { ...options, loader: "js" });
  // The compiler writes one list of exports, at the end.
  const start = Math.max(0, compiled.lastIndexOf("export{"));
  const exports = compiled.slice(start).replace(EXPORTS, (_, list: string) => {
    const names = list.split(",").filter((entry) =>
      SERVER_ONLY_EXPORTS.includes(entry.split(" as ").at(-1)!.trim().replace(/["']/g, ""))
    );
    return `export{${names.join(",")}};`;
  });
  const kept = compiled.slice(0, start) + exports;
  const { code: used } = await transform(kept, { ...options, loader: "js" });
  // JavaScript keeps imports without a use. TypeScript drops them.
  return (await transform(used, { ...options, loader: "ts" })).code;
}
