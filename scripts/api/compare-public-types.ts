/**
 * Compare the public types of two built `veryfront` npm packages.
 *
 * The comparison runs on the declaration files npm consumers read, in three steps:
 *
 * 1. Pair every export with its previous version and compare the declaration
 *    text, including every package declaration it refers to. Equal pairs are done.
 * 2. Let the TypeScript compiler judge the rest. A value must stay usable where
 *    the previous one was. A type must accept the previous type, and be accepted
 *    where the previous type was expected.
 * 3. Compare the shapes of those pairs, for the breaks that assignability
 *    accepts. See `public-type-shape.ts`.
 *
 * A refactor that only moves or renames private declarations is therefore not a
 * break. A removed export, a new required property or a narrower parameter is.
 */

import { walkSync } from "#std/fs/walk";
import { join, relative } from "#std/path";
import { createProjectSync, type Project, ts } from "#ts-morph/bootstrap";
import {
  createDeclarationComparer,
  resolveAlias,
} from "./declaration-comparer.ts";
import {
  compareShapes,
  PROTECTED_MARKER,
  type ShapeBreakKind,
} from "./public-type-shape.ts";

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
  | "value-changed"
  | "type-changed"
  | "type-requires-more"
  | "type-parameters-changed"
  | ShapeBreakKind
  | "no-longer-stable"
  | "contract-test-changed";

export interface PublicBreak {
  entry: string;
  /** Exported name. Absent when the whole entry point is gone. */
  name?: string;
  kind: BreakKind;
  detail: string;
}

export interface PublicComparison {
  breaks: PublicBreak[];
  comparedEntries: number;
  comparedExports: number;
  /** Exports whose types changed in a compatible way. */
  compatibleChanges: number;
}

const TYPE_FLAGS = ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias |
  ts.SymbolFlags.Class | ts.SymbolFlags.Enum;
const VALUE_FLAGS = ts.SymbolFlags.Variable | ts.SymbolFlags.Function |
  ts.SymbolFlags.Class | ts.SymbolFlags.Enum;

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

/**
 * Remove what makes two copies of one class nominally different. Consumers
 * cannot reach private members, so a change to one is not a public change.
 */
function normalizeDeclarations(
  text: string,
  symbols: Set<string>,
  version: string,
): string {
  return text
    // The exported version constant changes with every release.
    .replaceAll(JSON.stringify(version), "string")
    .replace(/^\s*#private;\s*$/gm, "")
    .replace(
      /^\s*private (?:static )?(?:readonly )?(?:accessor )?[\w$]+\??;\s*$/gm,
      "",
    )
    .replace(/^\s*private (?:static )?(?:get|set) [\w$]+\(.*\);\s*$/gm, "")
    // Two copies of a protected member are different to the compiler. Make it
    // public, and leave a marker so that losing access is still a difference.
    .replace(
      /^(\s*)protected ((?:(?:static|abstract|readonly|override|accessor|get|set) )*)([\w$]+)/gm,
      (_match, indent: string, modifiers: string, name: string) => {
        const scope = modifiers.includes("static ") || name === "constructor"
          ? "static "
          : "";
        const marker = `${scope}"${PROTECTED_MARKER}${name}"?: never;`;
        return `${indent}${marker}\n${indent}${modifiers}${name}`;
      },
    )
    .replace(
      /\bconst ([\w$]+): unique symbol;/g,
      (_match, name: string) => {
        symbols.add(name);
        return `const ${name}: typeof import("/shared/symbols").${name};`;
      },
    );
}

/**
 * Modules that are byte-equal in both packages, as is every module they import.
 * Sharing one copy keeps their classes and unique symbols nominally identical.
 */
function unchangedModules(
  before: Map<string, string>,
  after: Map<string, string>,
): Set<string> {
  const importers = new Map<string, Set<string>>();
  const changed: string[] = [];
  const paths = new Set([...before.keys(), ...after.keys()]);
  for (const path of paths) {
    if (!path.endsWith(".d.ts")) continue;
    const text = after.get(path);
    if (text === undefined || before.get(path) !== text) changed.push(path);
    for (const match of (text ?? "").matchAll(/["'](\.\.?\/[^"']+)["']/g)) {
      const target = new URL(match[1]!, `file://${path}`).pathname
        .replace(/\.js$/, ".d.ts");
      const users = importers.get(target);
      if (users) users.add(path);
      else importers.set(target, new Set([path]));
    }
  }
  const different = new Set<string>();
  for (let path = changed.pop(); path !== undefined; path = changed.pop()) {
    if (different.has(path)) continue;
    different.add(path);
    changed.push(...importers.get(path) ?? []);
  }
  return new Set(
    [...paths].filter((path) => path.endsWith(".d.ts") && !different.has(path)),
  );
}

function reexport(path: string, text: string): string {
  const target = path.replace(/\.d\.ts$/, "");
  return `export * from "${target}";\n` +
    (/\bexport default\b|\bas default\b/.test(text)
      ? `export { default } from "${target}";\n`
      : "");
}

interface ComparisonOptions {
  entries: Iterable<string>;
  /** Absolute path to content, for the types of external packages. */
  externalTypes?: Map<string, string>;
}

const COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ["lib.esnext.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
  jsx: ts.JsxEmit.ReactJSX,
  strict: true,
  noEmit: true,
  types: [],
};

/** Compare the given entry points of two packages. */
export function comparePublicTypes(
  previous: PackageTree,
  next: PackageTree,
  options: ComparisonOptions,
): PublicComparison {
  const project = createProjectSync({ useInMemoryFileSystem: true });
  writePackages(project, previous, next, options.externalTypes);
  const { entries, breaks } = pairEntries(previous, next, options.entries);
  const rootNames = entries.flatMap(({ before, after }) => [before, after]);
  const program = project.createProgram({
    rootNames,
    options: COMPILER_OPTIONS,
  });
  const pairs = new ExportPairs(program.getTypeChecker(), breaks);
  for (const { entry, before, after } of entries) {
    pairs.compareModules(
      entry,
      "",
      moduleSymbol(program, before),
      moduleSymbol(program, after),
      [moduleReference(before), moduleReference(after)],
    );
  }
  judgeChecks(project, program, rootNames, pairs);
  judgeValues(project, rootNames, pairs);

  const broken = new Set(breaks.map(({ entry, name }) => `${entry}#${name}`));
  const sortKey = ({ entry, name, kind }: PublicBreak) =>
    `${entry}#${name}#${kind}`;
  breaks.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  return {
    breaks,
    comparedEntries: entries.length,
    comparedExports: pairs.compared,
    compatibleChanges:
      [...pairs.changed].filter((key) => !broken.has(key)).length,
  };
}

/** Put both packages in one file system, as `/old` and `/new`. */
function writePackages(
  project: Project,
  previous: PackageTree,
  next: PackageTree,
  externalTypes: Map<string, string> | undefined,
): void {
  const uniqueSymbols = new Set<string>();
  const unchanged = unchangedModules(previous.files, next.files);
  const content = (prefix: string, path: string, tree: PackageTree): string => {
    const text = tree.files.get(path)!;
    if (!path.endsWith(".d.ts")) return text;
    if (prefix === "/new" && unchanged.has(path)) {
      return reexport("/old" + path, text);
    }
    return normalizeDeclarations(text, uniqueSymbols, tree.version);
  };
  for (const [prefix, tree] of [["/old", previous], ["/new", next]] as const) {
    for (const path of tree.files.keys()) {
      project.fileSystem.writeFileSync(
        prefix + path,
        content(prefix, path, tree),
      );
    }
  }
  const symbols = [...uniqueSymbols]
    .map((name) => `export declare const ${name}: unique symbol;`);
  project.fileSystem.writeFileSync(
    "/shared/symbols.d.ts",
    [...symbols, "export {};", ""].join("\n"),
  );
  for (const [path, text] of externalTypes ?? []) {
    project.fileSystem.writeFileSync(path, text);
  }
}

interface EntryPair {
  entry: string;
  before: string;
  after: string;
}

function pairEntries(
  previous: PackageTree,
  next: PackageTree,
  names: Iterable<string>,
): { entries: EntryPair[]; breaks: PublicBreak[] } {
  const breaks: PublicBreak[] = [];
  const entries: EntryPair[] = [];
  for (const entry of names) {
    const before = previous.entries.get(entry);
    if (before === undefined) continue; // New since the previous release.
    const after = next.entries.get(entry);
    if (after === undefined) {
      breaks.push({
        entry,
        kind: "entry-removed",
        detail: "The entry point is no longer exported.",
      });
      continue;
    }
    entries.push({ entry, before: "/old" + before, after: "/new" + after });
  }
  return { entries, breaks };
}

function moduleSymbol(
  program: ts.Program,
  path: string,
): ts.Symbol | undefined {
  const file = program.getSourceFile(path);
  if (!file) throw new Error(`Missing declaration file ${path}`);
  return program.getTypeChecker().getSymbolAtLocation(file);
}

function moduleReference(path: string): string {
  return `import("${path.replace(/\.d\.ts$/, "")}")`;
}

/** One line of the generated comparison: is `from` usable as `to`? */
interface Check {
  entry: string;
  name: string;
  kind: BreakKind;
  /** `from` is the new type, so its shape is compared as well. */
  forward: boolean;
  /** Ignore the types themselves; another line compares them. */
  onlyConstraints?: boolean;
}

/** An export that is a value, and its reference in both packages. */
interface ValueCheck {
  entry: string;
  name: string;
  refs: [string, string];
}

/** Pairs the exports of two modules and collects what the compiler must judge. */
class ExportPairs {
  readonly checks: Check[] = [];
  readonly statements: string[] = [];
  /** Declarations to add to an old module, by path. */
  readonly additions = new Map<string, string[]>();
  readonly changed = new Set<string>();
  readonly values: ValueCheck[] = [];
  compared = 0;
  readonly #same: (before: ts.Symbol, after: ts.Symbol) => boolean;
  readonly #sameText: (before: ts.Symbol, after: ts.Symbol) => boolean;
  readonly #computes: (symbol: ts.Symbol) => boolean;

  constructor(
    readonly checker: ts.TypeChecker,
    readonly breaks: PublicBreak[],
  ) {
    const { same, sameText, computes } = createDeclarationComparer(checker);
    this.#same = same;
    this.#sameText = sameText;
    this.#computes = computes;
  }

  compareModules(
    entry: string,
    prefix: string,
    before: ts.Symbol | undefined,
    after: ts.Symbol | undefined,
    references: [string, string],
    parents: ts.Symbol[] = [],
  ): void {
    if (!before || before === after || parents.includes(before)) return;
    const newExports = this.#exports(after);
    for (const [key, oldSymbol] of this.#exports(before)) {
      const name = prefix + key;
      this.compared++;
      const newSymbol = newExports.get(key);
      if (!newSymbol) {
        this.#removed(entry, name, "The export is gone.");
        continue;
      }
      const refs: [string, string] = [
        `${references[0]}.${key}`,
        `${references[1]}.${key}`,
      ];
      if (oldSymbol.flags & ts.SymbolFlags.Module) {
        this.compareModules(entry, `${name}.`, oldSymbol, newSymbol, refs, [
          ...parents,
          before,
        ]);
      }
      const isValue = VALUE_FLAGS | ts.SymbolFlags.ValueModule;
      if ((oldSymbol.flags & newSymbol.flags & isValue) !== 0) {
        this.values.push({ entry, name, refs });
      }
      if (this.#same(oldSymbol, newSymbol)) continue;
      this.changed.add(`${entry}#${name}`);
      this.#compareValue(entry, name, oldSymbol, newSymbol, refs);
      this.#compareType(entry, name, oldSymbol, newSymbol, refs);
    }
  }

  #exports(symbol: ts.Symbol | undefined): Map<string, ts.Symbol> {
    return new Map(
      (symbol ? this.checker.getExportsOfModule(symbol) : [])
        .map((item) => [item.getName(), resolveAlias(this.checker, item)]),
    );
  }

  #removed(entry: string, name: string, detail: string): void {
    this.breaks.push({ entry, name, kind: "export-removed", detail });
  }

  #check(check: Check, parameters: string, from: string, to: string): void {
    this.statements.push(
      `export const c${this.checks.length} = ${parameters}(value: ${from}): ${to} => value;`,
    );
    this.checks.push({ ...check });
  }

  #compareValue(
    entry: string,
    name: string,
    before: ts.Symbol,
    after: ts.Symbol,
    [oldRef, newRef]: [string, string],
  ): void {
    if (!(before.flags & VALUE_FLAGS)) return;
    if (!(after.flags & VALUE_FLAGS)) {
      this.#removed(entry, name, "The export is now only a type.");
      return;
    }
    this.#check(
      { entry, name, kind: "value-changed", forward: true },
      "",
      `typeof ${newRef}`,
      `typeof ${oldRef}`,
    );
  }

  #compareType(
    entry: string,
    name: string,
    before: ts.Symbol,
    after: ts.Symbol,
    [oldRef, newRef]: [string, string],
  ): void {
    if (!(before.flags & TYPE_FLAGS)) return;
    if (!(after.flags & TYPE_FLAGS)) {
      this.#removed(entry, name, "The export is no longer a type.");
      return;
    }
    const oldParams = typeParameters(before);
    const newParams = typeParameters(after);
    if (
      required(newParams) > required(oldParams) ||
      newParams.length < oldParams.length
    ) {
      this.breaks.push({
        entry,
        name,
        kind: "type-parameters-changed",
        detail: `Takes ${required(newParams)} to ${newParams.length} type ` +
          `parameters, was ${required(oldParams)} to ${oldParams.length}.`,
      });
      return;
    }
    const names = oldParams.map((param) => param.name.text);
    const args = names.length > 0 ? `<${names.join(", ")}>` : "";
    const parameters = this.#typeParameterList(oldParams, args);
    const forward = {
      entry,
      name,
      kind: "type-changed",
      forward: true,
    } as const;
    this.#check(forward, parameters, newRef + args, oldRef + args);
    const isOpen = names.length > 0 && [before, after].some(this.#computes);
    // The compiler cannot compare `T extends X ? A : B` while `T` is open, so
    // the line above only judges the constraints. `any` settles the rest.
    const settled = isOpen ? `<${names.map(() => "any").join(", ")}>` : args;
    if (isOpen) {
      if (!this.#sameText(before, after)) {
        this.breaks.push({
          entry,
          name,
          kind: "not-compared",
          detail: "The type is computed from its arguments and has changed.",
        });
      }
      this.checks.at(-1)!.onlyConstraints = true;
      this.#check(forward, "", newRef + settled, oldRef + settled);
    }
    const defaults = (params: readonly ts.TypeParameterDeclaration[]) =>
      params.slice(0, names.length).map((param) => param.default?.getText());
    if (defaults(oldParams).join() !== defaults(newParams).join()) {
      this.#compareDefaults(entry, name, oldParams, parameters, [
        oldRef,
        newRef,
      ]);
    }
    // Consumers receive class instances from the package; they do not
    // build them, so a new member is not a new requirement.
    if (before.flags & ts.SymbolFlags.Class) return;
    this.#check(
      { entry, name, kind: "type-requires-more", forward: false },
      isOpen ? "" : parameters,
      oldRef + settled,
      newRef + settled,
    );
  }

  /** Compare the types a project gets when it leaves out optional arguments. */
  #compareDefaults(
    entry: string,
    name: string,
    params: readonly ts.TypeParameterDeclaration[],
    parameters: string,
    [oldRef, newRef]: [string, string],
  ): void {
    const names = params.filter((param) => !param.default)
      .map((param) => param.name.text);
    const args = names.length > 0 ? `<${names.join(", ")}>` : "";
    const check = {
      entry,
      name,
      kind: "type-parameters-changed",
      forward: false,
    } as const;
    this.#check(check, parameters, newRef + args, oldRef + args);
    this.#check(check, parameters, oldRef + args, newRef + args);
  }

  /**
   * Keep type parameters open in the comparison, with the constraints of the
   * previous release. A constraint can use names that its module does not
   * export, so the module gets an exported alias for each one.
   */
  #typeParameterList(
    params: readonly ts.TypeParameterDeclaration[],
    args: string,
  ): string {
    if (params.length === 0) return "";
    const list = params.map((param) => {
      if (!param.constraint) return param.name.text;
      const file = param.getSourceFile();
      const added = this.additions.get(file.fileName) ?? [];
      this.additions.set(file.fileName, added);
      const alias = `VeryfrontConstraint${added.length}`;
      added.push(
        `export type ${alias}${args} = ${param.constraint.getText(file)};`,
      );
      return `${param.name.text} extends ${
        moduleReference(file.fileName)
      }.${alias}${args}`;
    });
    return `<${list.join(", ")}>`;
  }
}

/** Let the compiler judge the collected pairs, then compare their shapes. */
function judgeChecks(
  project: Project,
  program: ts.Program,
  rootNames: string[],
  { checks, statements, additions, breaks }: ExportPairs,
): void {
  if (checks.length === 0) return;
  for (const [path, added] of additions) {
    const text = program.getSourceFile(path)!.text;
    project.updateSourceFile(path, `${text}\n${added.join("\n")}\n`);
  }
  project.createSourceFile("/check.ts", statements.join("\n") + "\n");
  const judged = project.createProgram({
    rootNames: ["/check.ts", ...rootNames],
    options: COMPILER_OPTIONS,
  });
  const file = judged.getSourceFile("/check.ts")!;
  const syntax = judged.getSyntacticDiagnostics(file);
  if (syntax.length > 0) {
    throw new Error(
      "The generated comparison does not parse: " +
        ts.flattenDiagnosticMessageText(syntax[0]!.messageText, "\n"),
    );
  }
  const arrows = file.statements.map((statement) =>
    (statement as ts.VariableStatement).declarationList.declarations[0]!
      .initializer as ts.ArrowFunction
  );
  for (const diagnostic of judged.getSemanticDiagnostics(file)) {
    const start = diagnostic.start ?? 0;
    const line = file.getLineAndCharacterOfPosition(start).line;
    const kind = diagnosedKind(checks[line]!, arrows[line]!, start);
    if (!kind) continue;
    const { entry, name } = checks[line]!;
    if (breaks.some((b) => keyOf(b) === keyOf({ entry, name, kind }))) continue;
    const detail = describeDiagnostic(diagnostic.messageText);
    breaks.push({ entry, name, kind, detail });
  }
  const checker = judged.getTypeChecker();
  checks.forEach(({ entry, name, forward, onlyConstraints }, line) => {
    if (!forward || onlyConstraints) return;
    const arrow = arrows[line]!;
    const found = compareShapes(
      checker,
      checker.getTypeAtLocation(arrow.type!),
      checker.getTypeAtLocation(arrow.parameters[0]!.type!),
      arrow,
    );
    for (const [kind, details] of found) {
      if (breaks.some((b) => keyOf(b) === keyOf({ entry, name, kind }))) {
        continue;
      }
      const more = details.length > 3 ? ` And ${details.length - 3} more.` : "";
      const detail = details.slice(0, 3).join(" ") + more;
      breaks.push({ entry, name, kind, detail });
    }
  });
}

/**
 * `export type { C }` keeps the declaration of a class but not its value, and
 * `typeof` accepts it. So use every value the way a project does.
 */
function judgeValues(
  project: Project,
  rootNames: string[],
  { values, breaks }: ExportPairs,
): void {
  const modules = new Map<string, string>();
  const expression = (reference: string): string => {
    const [, path, rest] = /^import\("([^"]+)"\)(.*)$/.exec(reference)!;
    const alias = modules.get(path!) ?? `m${modules.size}`;
    modules.set(path!, alias);
    return `${alias}${rest};`;
  };
  const uses = values.flatMap(({ refs }) => refs.map(expression));
  const imports = [...modules].map(([path, alias]) =>
    `import * as ${alias} from "${path}";`
  );
  project.createSourceFile("/values.ts", [...imports, ...uses, ""].join("\n"));
  const program = project.createProgram({
    rootNames: ["/values.ts", ...rootNames],
    options: COMPILER_OPTIONS,
  });
  const file = program.getSourceFile("/values.ts")!;
  const unusable = new Set(
    program.getSemanticDiagnostics(file).map(({ start = 0 }) =>
      file.getLineAndCharacterOfPosition(start).line - imports.length
    ),
  );
  values.forEach(({ entry, name }, index) => {
    if (unusable.has(2 * index) || !unusable.has(2 * index + 1)) return;
    const detail = "The export is now only a type.";
    breaks.push({ entry, name, kind: "export-removed", detail });
  });
}

function keyOf(
  { entry, name, kind }: Pick<PublicBreak, "entry" | "name" | "kind">,
): string {
  return `${entry}#${name} ${kind}`;
}

/** What a compiler error on a generated line means, if anything. */
function diagnosedKind(
  check: Check,
  arrow: ts.ArrowFunction,
  start: number,
): BreakKind | undefined {
  if (start >= arrow.body.getStart()) {
    return check.onlyConstraints ? undefined : check.kind;
  }
  // An old type argument no longer satisfies the constraint of the new type.
  const from = arrow.parameters[0]!;
  const inFrom = start >= from.getStart() && start < from.getEnd();
  return check.forward && inFrom ? "type-parameters-changed" : undefined;
}

function typeParameters(
  symbol: ts.Symbol,
): readonly ts.TypeParameterDeclaration[] {
  for (const declaration of symbol.declarations ?? []) {
    if (
      ts.isInterfaceDeclaration(declaration) ||
      ts.isTypeAliasDeclaration(declaration) ||
      ts.isClassDeclaration(declaration)
    ) {
      return declaration.typeParameters ?? [];
    }
  }
  return [];
}

function required(params: readonly ts.TypeParameterDeclaration[]): number {
  return params.filter((param) => !param.default).length;
}

/** Keep the outer message and the deepest cause; the levels between repeat. */
function describeDiagnostic(
  message: string | ts.DiagnosticMessageChain,
): string {
  const shorten = (text: string): string =>
    text.replace(/import\("\/(?:old|new)\/[^"]*"\)\./g, "").slice(0, 300);
  if (typeof message === "string") return shorten(message);
  let deepest = message;
  while (deepest.next?.[0]) deepest = deepest.next[0];
  return deepest === message
    ? shorten(message.messageText)
    : `${shorten(message.messageText)} ${shorten(deepest.messageText)}`;
}
