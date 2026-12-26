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
  /** Identifies the new state, so an approval covers no later change. */
  digest: string;
}

/** The digest of something that is gone: it cannot change any further. */
export const REMOVED = "removed";

export function textDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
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
        digest: REMOVED,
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
  const kept = guarded.filter((item) => item.after !== undefined);
  return [
    ...guarded.filter((item) => item.after === undefined).map((
      { entry, name },
    ) => ({
      entry,
      name,
      kind: "export-removed" as const,
      detail: "The export is gone.",
      digest: REMOVED,
    })),
    ...kept.filter((item) => item.after !== item.before).map((item) => ({
      entry: item.entry,
      name: item.name,
      kind: "changed" as const,
      detail: `It is now ${item.after}, was ${item.before}.`,
      digest: digest(item.after!, before, after),
    })),
    ...changedDeclarations(kept, before, after),
  ];
}

/** Report each changed declaration once, with the exports it reaches. */
function changedDeclarations(
  guarded: GuardedExport[],
  before: DeclarationGraph,
  after: DeclarationGraph,
): PublicBreak[] {
  const roots = new Map([[GLOBAL_TYPES, GLOBAL_TYPES]]);
  const publicName = new Map<string, GuardedExport>();
  for (const item of guarded) {
    roots.set(`${item.entry}#${item.name}`, item.before);
    // A moved export is reported under its own name already.
    if (item.after !== item.before) continue;
    const declaration = declarationName(item.before);
    if (!publicName.has(declaration)) publicName.set(declaration, item);
  }
  const changed = new Map<string, string[]>();
  for (const [label, target] of roots) {
    for (const name of reachable(before, target)) {
      // Whatever referred to a missing declaration has changed as well.
      if (!after.declarations.has(name) || isSame(name, before, after)) {
        continue;
      }
      changed.set(name, [...changed.get(name) ?? [], label]);
    }
  }
  return [...changed].map(([declaration, reached]) => {
    const [module, name] = declaration.split("#");
    const { entry, name: exported } = publicName.get(declaration) ??
      { entry: module!.replace(/^\/esm\//, ""), name };
    const others = reached.length > 3 ? ` and ${reached.length - 3} more` : "";
    const difference = firstDifference(
      before.declarations.get(declaration)!.text,
      after.declarations.get(declaration)!.text,
    );
    return {
      entry,
      name: exported,
      kind: "changed",
      detail: `${difference}\n    Reaches ${
        reached.slice(0, 3).join(", ")
      }${others}.`,
      digest: digest(declaration, before, after),
    };
  });
}

function isSame(
  name: string,
  before: DeclarationGraph,
  after: DeclarationGraph,
): boolean {
  return before.declarations.get(name)?.text ===
    after.declarations.get(name)?.text;
}

/** Covers a declaration and everything new or changed that it refers to. */
function digest(
  target: string,
  before: DeclarationGraph,
  after: DeclarationGraph,
): string {
  const texts = [...reachable(after, target)]
    .filter((name) => !isSame(name, before, after))
    .map((name) => `${name}\n${after.declarations.get(name)!.text}`);
  return textDigest([target, ...texts].join("\n"));
}

/** Where two declarations start to differ, with a little context. */
function firstDifference(was: string, now: string): string {
  const [old, current] = [was.split(" "), now.split(" ")];
  const index = old.findIndex((word, position) => word !== current[position]);
  const start = Math.max(0, (index < 0 ? old.length : index) - 4);
  const show = (words: string[]) => words.slice(start, start + 12).join(" ");
  return `Was: ${show(old)}\n    Now: ${show(current)}`;
}

/** A type-only export refers to the same declaration. */
function declarationName(target: string): string {
  return target.replace(/^type /, "");
}

function reachable(graph: DeclarationGraph, target: string): Set<string> {
  const seen = new Set<string>();
  const queue = [declarationName(target)];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    const declaration = graph.declarations.get(name);
    if (!declaration || seen.has(name)) continue; // `react`, for example.
    seen.add(name);
    queue.push(...declaration.refersTo);
  }
  return seen;
}
