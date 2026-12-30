/** Require an explicit logger context choice for server timers. */
import { parseSource, walkAst } from "./style-conventions/ast.ts";
import type { AstNodeLike } from "./style-conventions/types.ts";

export interface TimerSite {
  start: number;
  end: number;
  line: number;
  timer: string;
  scoped: boolean;
  source: string;
}

const timers = new Set(["setInterval", "setTimeout"]);
function name(node: AstNodeLike | undefined): string | undefined {
  if (node?.type === "Identifier") return node.name as string;
  if (node?.type === "MemberExpression") {
    const property = node.property as AstNodeLike;
    return node.computed ? property.value as string : property.name as string;
  }
  return undefined;
}

function timerCallName(
  callee: AstNodeLike,
  scoped: boolean,
  aliases: ReadonlySet<string>,
): string | undefined {
  const callName = name(callee);
  if (!scoped || callName !== "bind") return callName;
  const boundName = name(callee.object as AstNodeLike);
  return aliases.has(boundName ?? "") ? boundName : callName;
}

export function timerSites(file: string, source: string): TimerSite[] {
  const ast = parseSource(file, source);
  const aliases = new Set(timers);
  let previousSize = -1;
  while (previousSize !== aliases.size) {
    previousSize = aliases.size;
    walkAst(ast, (node) => {
      if (node.type !== "VariableDeclarator") return;
      const init = node.init as AstNodeLike | undefined;
      const id = node.id as AstNodeLike;
      const target = init?.type === "CallExpression" &&
          name(init.callee as AstNodeLike) === "bind"
        ? (init.callee as AstNodeLike).object as AstNodeLike
        : init;
      if (id.type === "Identifier" && aliases.has(name(target) ?? "")) {
        aliases.add(id.name as string);
      }
      if (id.type === "ObjectPattern") {
        for (const property of id.properties as AstNodeLike[]) {
          if (aliases.has(name(property.key as AstNodeLike) ?? "")) {
            aliases.add(name(property.value as AstNodeLike)!);
          }
        }
      }
    });
  }
  const sites: TimerSite[] = [];
  function visit(node: unknown, scoped = false): void {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, scoped);
      return;
    }
    const n = node as AstNodeLike;
    if (n.type === "CallExpression") {
      const callee = n.callee as AstNodeLike;
      const callName = timerCallName(callee, scoped, aliases);
      scoped ||= callName === "runOutsideRequests" ||
        (callee.type === "CallExpression" &&
          name(callee.callee as AstNodeLike) === "captureRequestContext");
      if (aliases.has(callName ?? "")) {
        const start = n.start as number;
        const end = n.end as number;
        sites.push({
          start,
          end,
          line: n.loc?.start?.line ?? 1,
          timer: callName!,
          scoped,
          source: source.slice(start, end),
        });
      }
    }
    for (const [key, child] of Object.entries(n)) {
      if (
        [
          "loc",
          "start",
          "end",
          "leadingComments",
          "trailingComments",
          "innerComments",
        ].includes(key)
      ) continue;
      visit(child, scoped);
    }
  }
  visit(ast);
  return sites;
}

// Browser entrypoints and test helpers never schedule work in the server.
export function isServerSource(path: string): boolean {
  return /\.[cm]?[jt]sx?$/.test(path) &&
    !/(?:\.test[.-]|\.generated\.|\/testing\/|\.test-helpers\.)/.test(path) &&
    !/^(?:src\/(?:react\/(?!compat\/)|studio\/bridge\/|html\/hydration-script-builder\/runtime\/|routing\/client\/|rendering\/client\/|workflow\/(?:react\/|claude-code\/react\/))|extensions\/ext-dev-ui-react\/)/
      .test(path);
}

export async function serverSources(root = "."): Promise<string[]> {
  const paths: string[] = [];
  async function walk(dir: string): Promise<void> {
    for await (const entry of Deno.readDir(`${root}/${dir}`)) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory) await walk(path);
      else if (isServerSource(path)) paths.push(path);
    }
  }
  await walk("src");
  await walk("extensions");
  return paths.sort((left, right) => left.localeCompare(right));
}

export interface TimerException {
  file: string;
  source: string;
  reason: string;
}
export function unscopedTimers(
  file: string,
  source: string,
  exceptions: TimerException[] = [],
): TimerSite[] {
  // Match exact call text, including literals and callback behavior.
  const normalize = (text: string) => text.trim();
  const remaining = exceptions.filter((e) => e.file === file && e.reason.trim())
    .map((e) => normalize(e.source));
  return timerSites(file, source).filter((site) => {
    if (site.scoped) return false;
    const index = remaining.indexOf(normalize(site.source));
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
}

if (import.meta.main) {
  const exceptions: TimerException[] = JSON.parse(
    await Deno.readTextFile("scripts/lint/timer-context-exceptions.json"),
  );
  const failures: string[] = [];
  for (const file of await serverSources()) {
    const source = await Deno.readTextFile(file);
    if (!/set(?:Interval|Timeout)/.test(source)) continue;
    for (const site of unscopedTimers(file, source, exceptions)) {
      failures.push(
        `${file}:${site.line}: ${site.timer} needs runOutsideRequests, captureRequestContext or a reasoned exception`,
      );
    }
  }
  if (failures.length) {
    console.error(failures.join("\n"));
    Deno.exit(1);
  }
  console.log("Server timer context choices checked");
}
