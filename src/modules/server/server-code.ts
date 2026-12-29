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

const LOADS_CODE =
  /\b(?:require|createRequire|Worker|child_process|cluster|Bun|bun|execa|piscina)\b/;
const RUNNER_METHODS =
  /^(?:fork|setupPrimary|setupMaster|spawn|spawnSync|execFile|execFileSync|execa|execaSync|execaNode|piscina)$/;
type Runner = { module: string; name: string | null };

function processModule(node: ASTNode | undefined): string | null {
  const value = node?.type === "AwaitExpression" ? node.argument as ASTNode : node;
  const call = value?.type === "CallExpression" &&
    (isNamed(value.callee, "require") || (value.callee as ASTNode)?.type === "Import");
  const source = readText(value?.source) ??
    (call ? readText((value?.arguments as ASTNode[] | undefined)?.[0]) : null);
  const module = source?.replace(/^npm:/, "").replace(/@[^/]*$/, "").replace(/^node:/, "");
  return module && /^(?:child_process|cluster|bun|execa|piscina)$/.test(module) ? module : null;
}

const WORKER_NAME = /\bWorker(?: as |:\s*)([\w$]+)/g;
const WORKER_MODULE = /\bworker_threads\b/;
/** Code that can load a file by a path in any of its texts. */
const NAMES_PATHS =
  /\bimport\s*\.\s*meta\b|\b(?:__dirname|__filename|child_process|worker_threads|Deno)\b/;
const SCRIPT_PATH = /["'`}]([^\s"'`$\\{}]{1,500})(?=["'`])/g;
const SCRIPT_NAME = /\.(?:[cm]?[jt]s|[jt]sx|json)$/;
const ACTION = /\{(?:["'][^"'\\]{0,100}["'];){0,5}["']use server["']/;
const EXPORTS = /^export\{([^}]*)\};?\s*$/;
const LOAD_CALL = /\b(?:import|require)(?:\?\.)?\s*\(/g;
const FIXED_ARGUMENT = /^\s*(?:"[^"\\\n]*"|'[^'\\\n]*'|`[^`$\\\n]*`)\s*[,)]/;

/** Whether text that does not compile may load a file it does not name. */
export function hasComputedCall(source: string): boolean {
  for (const match of source.matchAll(LOAD_CALL)) {
    if (!FIXED_ARGUMENT.test(source.slice(match.index + match[0].length))) return true;
  }
  return false;
}

function readText(node: unknown): string | null {
  const { type, value, quasis } = (node ?? {}) as ASTNode;
  if (type === "StringLiteral" || type === "Literal") {
    return typeof value === "string" ? value : null;
  }
  if (type !== "TemplateLiteral" || !Array.isArray(quasis) || quasis.length !== 1) return null;
  return (quasis[0] as { value?: { cooked?: string } }).value?.cooked ?? null;
}

function readName(node: unknown): string | null {
  const { type, name } = (node ?? {}) as ASTNode;
  return type === "Identifier" && typeof name === "string" ? name : null;
}

function isNamed(node: unknown, name: string): boolean {
  return readName(node) === name;
}

function isMember({ type }: ASTNode): boolean {
  return /^(?:Optional)?MemberExpression$/.test(type);
}

/** Whether a name is only a property, as in `config.require` or `{ require: true }`. */
function isPropertyName(node: ASTNode, parent: ASTNode | null): boolean {
  if (!parent || parent.computed === true) return false;
  if (isMember(parent)) return parent.property === node && !isNamed(parent.object, "module");
  return /(?:Property|Method)$/.test(parent.type) && parent.key === node &&
    parent.shorthand !== true;
}

/** Collects what the code of one file loads by a call or a worker. */
class LoadedCodeReader {
  readonly specifiers: string[] = [];
  readonly paths: string[] = [];
  unknown = 0;
  /** Whether any text of the code can be the path of a worker. */
  namesPaths = false;
  readonly #workers: ReadonlySet<string>;
  readonly #usesWorkerModule: boolean;
  readonly #runners = new Map<string, Runner>();

  constructor(code: string) {
    // The compiler can rename the class, as in `import { Worker as t }` or `{ Worker: t }`.
    this.#workers = new Set([
      "Worker",
      ...Array.from(code.matchAll(WORKER_NAME), (match) => match[1]!),
    ]);
    this.#usesWorkerModule = WORKER_MODULE.test(code);
  }

  read(program: ASTNode): LoadedCode {
    this.#readBindings(program);
    const nodes: [node: ASTNode, parent: ASTNode | null][] = [[program, null]];
    for (let next = nodes.pop(); next; next = nodes.pop()) {
      const [node, parent] = next;
      const parts = this.#readLoad(node);
      if (!parts && this.#isLoader(node, parent)) this.unknown++;
      for (const part of parts ?? listNodes(node)) nodes.push([part, node]);
    }
    return { specifiers: this.specifiers, unknown: this.unknown, paths: this.paths };
  }

  #readBindings(program: ASTNode): void {
    const nodes = [program];
    const bindings: ASTNode[] = [];
    for (let node = nodes.pop(); node; node = nodes.pop()) {
      if (node.type === "ImportDeclaration" || node.type === "VariableDeclarator") {
        bindings.push(node);
      }
      nodes.push(...listNodes(node));
    }
    // Declarations may appear before the module or alias they reference.
    for (let pass = 0; pass <= bindings.length; pass++) {
      const size = this.#runners.size;
      for (const node of bindings) this.#bindNode(node);
      if (size === this.#runners.size) break;
    }
  }

  #bindNode(node: ASTNode): void {
    const module = processModule(node);
    if (module) {
      for (const binding of node.specifiers as ASTNode[] ?? []) {
        const local = readName(binding.local);
        const name = readName(binding.imported);
        if (local) this.#runners.set(local, { module, name: name === "default" ? null : name });
      }
    }
    const runner = this.#resolveRunner(node.init as ASTNode);
    if (runner) this.#bindPattern(node.id as ASTNode, runner);
  }

  #bindPattern(pattern: ASTNode | undefined, runner: Runner): void {
    const name = readName(pattern);
    if (name) this.#runners.set(name, runner);
    for (const property of pattern?.properties as ASTNode[] ?? []) {
      const local = readName(property.value);
      const key = property.computed
        ? readText(property.key)
        : readName(property.key) ?? readText(property.key);
      if (local && key) this.#runners.set(local, { module: runner.module, name: key });
    }
  }

  #resolveRunner(node: ASTNode | undefined): Runner | null {
    if (!node) return null;
    if (isNamed(node, "Bun")) return { module: "bun", name: null };
    const binding = this.#runners.get(readName(node) ?? "");
    if (binding) return binding;
    const module = processModule(node);
    if (module) return { module, name: null };
    if (!isMember(node)) return null;
    const owner = this.#resolveRunner(node.object as ASTNode);
    const name = node.computed
      ? readText(node.property)
      : readName(node.property) ?? readText(node.property);
    if (name && /^(?:bind|call|apply)$/.test(name)) return null;
    return owner && owner.name === null && name
      ? { module: owner.module, name: name === "default" ? null : name }
      : null;
  }

  #runnerKind(runner: Runner): string | null {
    const kind = runner.name ?? runner.module;
    if (runner.module === "cluster" && kind === "fork") return null;
    if (runner.module === "piscina" && kind === "Piscina") return "piscina";
    return RUNNER_METHODS.test(kind) ? kind : null;
  }

  #hasUnknownPattern(pattern: ASTNode): boolean {
    if (pattern.type === "Identifier") return false;
    if (pattern.type !== "ObjectPattern") return true;
    return (pattern.properties as ASTNode[]).some((property) => {
      if (property.type === "RestElement") return true;
      if (property.computed && readText(property.key) === null) return true;
      return readName(property.value) === null;
    });
  }

  /** Read a call or a worker that loads a file. Returns the nodes to read next. */
  #readLoad(node: ASTNode): ASTNode[] | null {
    if (node.type === "VariableDeclarator" && this.#resolveRunner(node.init as ASTNode)) {
      if (this.#hasUnknownPattern(node.id as ASTNode)) this.unknown++;
      return [node.init as ASTNode];
    }
    const parts = Array.isArray(node.arguments) ? node.arguments as ASTNode[] : [];
    if (node.type === "CallExpression" && isNamed(node.callee, "require")) {
      const text = readText(parts[0]);
      if (text === null) this.unknown++;
      else this.specifiers.push(text);
      return parts;
    }
    if (/^(?:Call|New)Expression$/.test(node.type)) {
      const callee = node.callee as ASTNode;
      const runner = this.#resolveRunner(callee);
      if (runner) {
        if (runner.module === "cluster" && runner.name === "fork") return parts;
        const kind = this.#runnerKind(runner);
        if (kind) {
          this.#readProcess(kind, parts);
          return parts;
        }
      }
    }
    if (node.type === "ObjectPattern") return this.#readPattern(node.properties as ASTNode[]);
    if (node.type !== "NewExpression") return null;
    const callee = node.callee as ASTNode;
    if (!this.#isWorker(isMember(callee) ? callee.property : callee)) return null;
    this.#readWorker(parts[0]);
    return isMember(callee) ? [callee.object as ASTNode, ...parts] : parts;
  }

  #readProcess(kind: string, parts: ASTNode[]): void {
    if (
      /^(?:setupPrimary|setupMaster|piscina)$/.test(kind) || parts[0]?.type === "ObjectExpression"
    ) {
      this.#readProcessOptions(kind, parts);
      return;
    }
    if (kind === "fork" || kind === "execaNode") this.#readTargets(parts[0], true);
    else if (parts[0]?.type === "ArrayExpression") this.#readTargets(parts[0], false);
    else {
      this.#readTargets(parts[0], false);
      if (parts[1] && parts[1].type !== "ObjectExpression") this.#readTargets(parts[1], false);
    }
  }

  #readProcessOptions(kind: string, parts: ASTNode[]): void {
    let target: unknown = parts[0];
    const properties = (parts[0]?.properties as ASTNode[] | undefined) ?? [];
    if (properties.some((p) => p.computed === true || p.type === "SpreadElement")) {
      this.unknown++;
      return;
    }
    if (/^(?:setupPrimary|setupMaster|piscina)$/.test(kind)) {
      const key = kind === "piscina" ? "filename" : "exec";
      const property = properties.findLast((p) => (readName(p.key) ?? readText(p.key)) === key);
      target = property?.value;
      if (!property && kind !== "piscina" && parts[0]?.type === "ObjectExpression") return;
    } else if (parts[0]?.type === "ObjectExpression" && /^(?:spawn|spawnSync)$/.test(kind)) {
      const properties = parts[0].properties as ASTNode[];
      target = properties.findLast((p) => (readName(p.key) ?? readText(p.key)) === "cmd")?.value;
    }
    this.#readTargets(target, /^(?:fork|setupPrimary|setupMaster|piscina|execaNode)$/.test(kind));
  }

  #readTargets(target: unknown, direct: boolean): void {
    const values = (target as ASTNode | undefined)?.type === "ArrayExpression"
      ? (target as ASTNode).elements as unknown[]
      : [target];
    for (const value of values) {
      const text = readText(value);
      if (text === null) this.unknown++;
      else if (direct || SCRIPT_NAME.test(text)) this.paths.push(text);
    }
  }

  /** A class from `const { Worker } = await import("node:worker_threads")` has a known name. */
  #readPattern(properties: ASTNode[]): ASTNode[] {
    const others = properties.filter(({ key, value }) =>
      !isNamed(key, "Worker") || readName(value) === null
    );
    if (others.length < properties.length) this.namesPaths = true;
    return others;
  }

  #readWorker(first: ASTNode | undefined): void {
    const text = readText(first);
    if (text !== null) this.paths.push(text);
    // The path is one of the texts of the file.
    else if (isNamed(first?.callee, "URL")) this.namesPaths = true;
    else if (first && first.type !== "ObjectExpression") this.unknown++;
  }

  /** Whether code passes on something that can load a file by any name. */
  #isLoader(node: ASTNode, parent: ASTNode | null): boolean {
    if (parent?.type === "UnaryExpression" && parent.operator === "typeof") return false;
    // A resolved alias is read at its uses rather than counted as an escape here.
    if (
      parent?.type === "VariableDeclarator" && parent.init === node && this.#resolveRunner(node)
    ) return false;
    if (parent && isMember(parent) && parent.object === node && this.#resolveRunner(parent)) {
      return false;
    }
    // Any object can hold it, as after `import * as anyName from "node:module"`.
    if (!/^(?:Import|Export)/.test(parent?.type ?? "") && this.#isProcessReference(node)) {
      return true;
    }
    if (isNamed(node, "createRequire")) return true;
    if (isNamed(node, "require")) return !isPropertyName(node, parent);
    if (!this.#isWorker(node) || /^(?:Import|Export|Binary)/.test(parent?.type ?? "")) return false;
    this.namesPaths = true;
    return this.#usesWorkerModule;
  }

  #isProcessReference(node: ASTNode): boolean {
    if (node.type !== "Identifier" && !isMember(node)) return false;
    if (
      isMember(node) && node.computed && readText(node.property) === null &&
      this.#resolveRunner(node.object as ASTNode)
    ) return true;
    const runner = this.#resolveRunner(node);
    return runner !== null && this.#runnerKind(runner) !== null;
  }

  #isWorker(node: unknown): boolean {
    const name = readName(node);
    return name !== null && this.#workers.has(name);
  }
}

/** Read compiled server code. */
export async function readServerCode(code: string): Promise<ServerCode> {
  let loaded: LoadedCode = { specifiers: [], unknown: 0, paths: [] };
  let namesPaths = NAMES_PATHS.test(code);
  if (LOADS_CODE.test(code)) {
    const program = await parseCode(code);
    const reader = new LoadedCodeReader(code);
    loaded = program ? reader.read(program) : { specifiers: [], unknown: 1, paths: [] };
    namesPaths ||= reader.namesPaths;
  }
  const paths = namesPaths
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
