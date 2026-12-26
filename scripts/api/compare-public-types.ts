/**
 * Compare the public types of two built `veryfront` npm packages.
 *
 * The rule is strict on purpose. A stable export passes only when its
 * declaration, and every package declaration it refers to, says exactly what it
 * said in the previous release. The check does not try to prove that a changed
 * type is compatible: a wrong proof would let a break through, while a harmless
 * change only costs an approval. New exports and new entry points pass.
 *
 * A change is reported once, where it is made, not for every export it reaches.
 */

import { createHash } from "node:crypto";
import { walkSync } from "#std/fs/walk";
import { join, relative } from "#std/path";
import {
  type DeclarationGraph,
  GLOBAL_TYPES,
  readDeclarations,
} from "./declaration-graph.ts";

export interface PackageTree {
  /** Absolute posix path to file content, for `package.json` and every `.d.ts`. */
  files: Map<string, string>;
  /** Export path such as `./agent` to its declaration path. */
  entries: Map<string, string>;
  version: string;
}

export type BreakKind =
  | "entry-removed"
  | "export-removed"
  | "changed"
  | "no-longer-stable"
  | "contract-test-changed";

export interface PublicBreak {
  /** An entry point such as `./agent`, or the module of a private declaration. */
  entry: string;
  /** Absent when the whole entry point is gone. */
  name?: string;
  kind: BreakKind;
  detail: string;
  /** Identifies the new declaration, so an approval covers no later change. */
  digest?: string;
}

export interface PublicComparison {
  breaks: PublicBreak[];
  comparedEntries: number;
  comparedExports: number;
}

/** Read a built package directory: `package.json` and its declaration files. */
export function readPackageTree(root: string): PackageTree {
  const files = new Map<string, string>();
  const manifest = Deno.readTextFileSync(join(root, "package.json"));
  files.set("/package.json", manifest);
  for (
    const file of walkSync(join(root, "esm"), {
      exts: [".d.ts"],
      includeDirs: false,
    })
  ) {
    files.set(
      "/" + relative(root, file.path).replaceAll("\\", "/"),
      Deno.readTextFileSync(file.path),
    );
  }
  return packageTree(files);
}

/** Build a package tree from in-memory files. */
export function packageTree(files: Map<string, string>): PackageTree {
  const pkg = JSON.parse(files.get("/package.json") ?? "{}");
  const entries = new Map<string, string>();
  for (const [entry, target] of Object.entries(pkg.exports ?? {})) {
    const types = (target as { types?: unknown } | null)?.types;
    if (typeof types === "string") entries.set(entry, types.replace(/^\./, ""));
  }
  if (entries.size === 0) {
    throw new Error("The package declares no typed entry points");
  }
  return { files, entries, version: String(pkg.version) };
}

interface GuardedExport {
  entry: string;
  name: string;
  /** Name of the declaration in the previous release. */
  before: string;
  /** Name of the declaration now. Absent when the export is gone. */
  after: string | undefined;
}

/** Compare the exports of the given entry points that `isGuarded` accepts. */
export function comparePublicTypes(
  previous: PackageTree,
  next: PackageTree,
  entries: Iterable<string>,
  isGuarded: (entry: string, name: string) => boolean = () => true,
): PublicComparison {
  const breaks: PublicBreak[] = [];
  const compared: string[] = [];
  for (const entry of entries) {
    if (!previous.entries.has(entry)) continue; // New since that release.
    if (next.entries.has(entry)) compared.push(entry);
    else {
      breaks.push({
        entry,
        kind: "entry-removed",
        detail: "The entry point is no longer exported.",
      });
    }
  }
  const before = readTree(previous, compared);
  const after = readTree(next, compared);
  const guarded: GuardedExport[] = compared.flatMap((entry) => {
    const now = after.exportsOf(next.entries.get(entry)!);
    return [...before.exportsOf(previous.entries.get(entry)!)]
      .filter(([name]) => isGuarded(entry, name))
      .map(([name, target]) => ({
        entry,
        name,
        before: target,
        after: now.get(name),
      }));
  });
  breaks.push(...changedExports(guarded, before, after));
  const sortKey = ({ entry, name, kind }: PublicBreak) =>
    `${entry}#${name}#${kind}`;
  breaks.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  return {
    breaks,
    comparedEntries: compared.length,
    comparedExports: guarded.length,
  };
}

function readTree(tree: PackageTree, entries: string[]): DeclarationGraph {
  const files = new Map<string, string>();
  for (const [path, text] of tree.files) {
    // The exported version constant changes with every release.
    files.set(path, text.replaceAll(JSON.stringify(tree.version), "string"));
  }
  return readDeclarations(
    files,
    entries.map((entry) => tree.entries.get(entry)!),
  );
}

function changedExports(
  guarded: GuardedExport[],
  before: DeclarationGraph,
  after: DeclarationGraph,
): PublicBreak[] {
  const breaks: PublicBreak[] = [];
  /** Changed declaration to the exports it reaches. */
  const changed = new Map<string, string[]>();
  const publicName = new Map<string, GuardedExport>();
  const roots = [
    ...guarded,
    { entry: GLOBAL_TYPES, before: GLOBAL_TYPES, after: GLOBAL_TYPES },
  ];
  for (const item of roots) {
    const { entry, before: target } = item;
    const isExport = "name" in item;
    const label = isExport ? `${entry}#${item.name}` : entry;
    if (isExport) {
      const declaration = target.replace(/^type /, "");
      if (!publicName.has(declaration)) publicName.set(declaration, item);
      if (item.after === undefined) {
        breaks.push({
          entry,
          name: item.name,
          kind: "export-removed",
          detail: "The export is gone.",
        });
        continue;
      }
      if (item.after !== target) {
        breaks.push({
          entry,
          name: item.name,
          kind: "changed",
          detail: `It is now ${item.after}, was ${target}.`,
          digest: digest(item.after),
        });
      }
    }
    for (const name of reachable(before, target)) {
      const now = after.declarations.get(name);
      // Whatever referred to a missing declaration has changed as well.
      if (!now || now.text === before.declarations.get(name)!.text) continue;
      const reached = changed.get(name);
      if (reached) reached.push(label);
      else changed.set(name, [label]);
    }
  }
  for (const [declaration, reached] of changed) {
    const [module, name] = declaration.split("#");
    const { entry, name: exported } = publicName.get(declaration) ??
      { entry: module!.replace(/^\/esm\//, ""), name };
    const others = reached.length > 3 ? ` and ${reached.length - 3} more` : "";
    const was = before.declarations.get(declaration)!.text;
    const now = after.declarations.get(declaration)!.text;
    breaks.push({
      entry,
      name: exported,
      kind: "changed",
      detail: `${firstDifference(was, now)}\n    Reaches ${
        reached.slice(0, 3).join(", ")
      }${others}.`,
      digest: digest(now),
    });
  }
  return breaks;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** Where two declarations start to differ, with a little context. */
function firstDifference(was: string, now: string): string {
  const [old, current] = [was.split(" "), now.split(" ")];
  const index = old.findIndex((word, position) => word !== current[position]);
  const start = Math.max(0, (index < 0 ? old.length : index) - 4);
  const show = (words: string[]) => words.slice(start, start + 12).join(" ");
  return `Was: ${show(old)}\n    Now: ${show(current)}`;
}

function reachable(graph: DeclarationGraph, target: string): Set<string> {
  const seen = new Set<string>();
  const queue = [target.replace(/^type /, "")];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    const declaration = graph.declarations.get(name);
    if (!declaration || seen.has(name)) continue; // `react`, for example.
    seen.add(name);
    queue.push(...declaration.refersTo);
  }
  return seen;
}
