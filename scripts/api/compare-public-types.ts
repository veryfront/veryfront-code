/**
 * Compare the public types of two built `veryfront` npm packages.
 *
 * The comparison runs on the declaration files npm consumers read, in two steps:
 *
 * 1. Pair every export with its previous version and compare the declaration
 *    text, including every package declaration it refers to. Equal pairs are done.
 * 2. Let the TypeScript compiler judge the rest. A value must stay usable where
 *    the previous one was. A type must accept the previous type, and be accepted
 *    where the previous type was expected.
 *
 * A refactor that only moves or renames private declarations is therefore not a
 * break. A removed export, a new required property or a narrower parameter is.
 */

import { walkSync } from "#std/fs/walk";
import { join, relative } from "#std/path";
import { createProjectSync, ts } from "#ts-morph/bootstrap";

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
  | "became-any"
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
  ts.SymbolFlags.Class | ts.SymbolFlags.Enum | ts.SymbolFlags.ValueModule;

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
    .replace(/^(\s*)protected /gm, "$1")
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

interface Declared {
  text: string;
  refs: ts.Symbol[];
}

/** Compare the given entry points of two packages. */
export function comparePublicTypes(
  previous: PackageTree,
  next: PackageTree,
  options: {
    entries: Iterable<string>;
    /** Absolute path to content, for the types of external packages. */
    externalTypes?: Map<string, string>;
  },
): PublicComparison {
  const project = createProjectSync({ useInMemoryFileSystem: true });
  const uniqueSymbols = new Set<string>();
  const unchanged = unchangedModules(previous.files, next.files);
  for (const [prefix, tree] of [["/old", previous], ["/new", next]] as const) {
    for (const [path, text] of tree.files) {
      project.fileSystem.writeFileSync(
        prefix + path,
        !path.endsWith(".d.ts")
          ? text
          : prefix === "/new" && unchanged.has(path)
          ? reexport("/old" + path, text)
          : normalizeDeclarations(text, uniqueSymbols, tree.version),
      );
    }
  }
  project.fileSystem.writeFileSync(
    "/shared/symbols.d.ts",
    [...uniqueSymbols].map((name) =>
      `export declare const ${name}: unique symbol;`
    ).join("\n") + "\nexport {};\n",
  );
  for (const [path, text] of options.externalTypes ?? []) {
    project.fileSystem.writeFileSync(path, text);
  }

  const breaks: PublicBreak[] = [];
  const entries: Array<{ entry: string; before: string; after: string }> = [];
  for (const entry of options.entries) {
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

  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.esnext.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    noEmit: true,
    types: [],
  };
  const rootNames = entries.flatMap(({ before, after }) => [before, after]);
  const program = project.createProgram({
    rootNames,
    options: compilerOptions,
  });
  const checker = program.getTypeChecker();

  const exportsOf = (path: string): Map<string, ts.Symbol> => {
    const file = program.getSourceFile(path);
    if (!file) throw new Error(`Missing declaration file ${path}`);
    const symbol = checker.getSymbolAtLocation(file);
    return new Map(
      (symbol ? checker.getExportsOfModule(symbol) : [])
        .map((item) => [item.getName(), resolveAlias(checker, item)]),
    );
  };

  const samePublicType = createDeclarationComparer(checker);
  const statements: string[] = [];
  const checks: Array<{ entry: string; name: string; kind: BreakKind }> = [];
  const anyChecks: Array<{ entry: string; name: string; line: number }> = [];
  let comparedExports = 0;
  const changed = new Set<string>();
  const check = (
    entry: string,
    name: string,
    kind: BreakKind,
    from: string,
    to: string,
  ) => {
    const index = statements.length;
    statements.push(
      `export const c${index}: ${to} = null! as ${from};`,
    );
    checks.push({ entry, name, kind });
    return index;
  };

  for (const { entry, before, after } of entries) {
    const oldExports = exportsOf(before);
    const newExports = exportsOf(after);
    for (const [name, oldSymbol] of oldExports) {
      comparedExports++;
      const newSymbol = newExports.get(name);
      if (!newSymbol) {
        breaks.push({
          entry,
          name,
          kind: "export-removed",
          detail: "The export is gone.",
        });
        continue;
      }
      if (samePublicType(oldSymbol, newSymbol)) continue;
      changed.add(`${entry}#${name}`);

      const oldRef = `import("${before.replace(/\.d\.ts$/, "")}").${name}`;
      const newRef = `import("${after.replace(/\.d\.ts$/, "")}").${name}`;
      if (oldSymbol.flags & VALUE_FLAGS) {
        if (!(newSymbol.flags & VALUE_FLAGS)) {
          breaks.push({
            entry,
            name,
            kind: "export-removed",
            detail: "The export is now only a type.",
          });
          continue;
        }
        const line = check(
          entry,
          name,
          "value-changed",
          `typeof ${newRef}`,
          `typeof ${oldRef}`,
        );
        anyChecks.push({ entry, name, line });
      }
      if (oldSymbol.flags & TYPE_FLAGS) {
        if (!(newSymbol.flags & TYPE_FLAGS)) {
          breaks.push({
            entry,
            name,
            kind: "export-removed",
            detail: "The export is no longer a type.",
          });
          continue;
        }
        const oldParams = typeParameters(oldSymbol);
        const newParams = typeParameters(newSymbol);
        if (
          newParams.required > oldParams.total ||
          newParams.required > oldParams.required ||
          newParams.total < oldParams.total
        ) {
          breaks.push({
            entry,
            name,
            kind: "type-parameters-changed",
            detail:
              `Takes ${newParams.required} to ${newParams.total} type parameters, was ${oldParams.required} to ${oldParams.total}.`,
          });
          continue;
        }
        const args = oldParams.total > 0
          ? `<${Array(oldParams.total).fill("any").join(", ")}>`
          : "";
        const line = check(
          entry,
          name,
          "type-changed",
          newRef + args,
          oldRef + args,
        );
        anyChecks.push({ entry, name, line });
        // Consumers receive class instances from the package; they do not
        // build them, so a new member is not a new requirement.
        if (!(oldSymbol.flags & ts.SymbolFlags.Class)) {
          check(
            entry,
            name,
            "type-requires-more",
            oldRef + args,
            newRef + args,
          );
        }
      }
    }
  }

  if (statements.length > 0) {
    project.fileSystem.writeFileSync("/check.ts", statements.join("\n") + "\n");
    const judged = project.createProgram({
      rootNames: ["/check.ts", ...rootNames],
      options: compilerOptions,
      oldProgram: program,
    });
    const file = judged.getSourceFile("/check.ts")!;
    const syntax = judged.getSyntacticDiagnostics(file);
    if (syntax.length > 0) {
      throw new Error(
        "The generated comparison does not parse: " +
          ts.flattenDiagnosticMessageText(syntax[0]!.messageText, "\n"),
      );
    }
    for (const diagnostic of judged.getSemanticDiagnostics(file)) {
      const line = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0)
        .line;
      const target = checks[line];
      if (!target) throw new Error(`No comparison on line ${line + 1}`);
      breaks.push({
        ...target,
        detail: describeDiagnostic(diagnostic.messageText),
      });
    }
    const judge = judged.getTypeChecker();
    for (const { entry, name, line } of anyChecks) {
      const declaration = (file.statements[line] as ts.VariableStatement)
        .declarationList.declarations[0]!;
      const to = judge.getTypeAtLocation(declaration.type!);
      const from = judge.getTypeAtLocation(
        (declaration.initializer as ts.AsExpression).type,
      );
      if (
        (from.flags & ts.TypeFlags.Any) && !(to.flags & ts.TypeFlags.Any)
      ) {
        breaks.push({
          entry,
          name,
          kind: "became-any",
          detail: "The type is now `any`, so callers lose type checking.",
        });
      }
    }
  }

  const broken = new Set(breaks.map(({ entry, name }) => `${entry}#${name}`));
  return {
    breaks: breaks.sort((a, b) =>
      `${a.entry}#${a.name}#${a.kind}`.localeCompare(
        `${b.entry}#${b.name}#${b.kind}`,
      )
    ),
    comparedEntries: entries.length,
    comparedExports,
    compatibleChanges: [...changed].filter((key) => !broken.has(key)).length,
  };
}

function resolveAlias(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  return symbol.flags & ts.SymbolFlags.Alias
    ? checker.getAliasedSymbol(symbol)
    : symbol;
}

function typeParameters(
  symbol: ts.Symbol,
): { required: number; total: number } {
  for (const declaration of symbol.declarations ?? []) {
    if (
      ts.isInterfaceDeclaration(declaration) ||
      ts.isTypeAliasDeclaration(declaration) ||
      ts.isClassDeclaration(declaration)
    ) {
      const params = declaration.typeParameters ?? [];
      return {
        total: params.length,
        required: params.filter((param) => !param.default).length,
      };
    }
  }
  return { required: 0, total: 0 };
}

/**
 * Compare two symbols by declaration text and, recursively, by every package
 * declaration they refer to. A cycle counts as equal until a difference shows.
 */
function createDeclarationComparer(
  checker: ts.TypeChecker,
): (before: ts.Symbol, after: ts.Symbol) => boolean {
  const printer = ts.createPrinter({ removeComments: true });
  const declared = new Map<ts.Symbol, Declared>();
  const ids = new Map<ts.Symbol, number>();
  const pairs = new Map<string, { different: boolean; users: Set<string> }>();

  const id = (symbol: ts.Symbol): number => {
    let value = ids.get(symbol);
    if (value === undefined) ids.set(symbol, value = ids.size);
    return value;
  };
  const describe = (symbol: ts.Symbol): Declared => {
    const known = declared.get(symbol);
    if (known) return known;
    const result: Declared = { text: "", refs: [] };
    declared.set(symbol, result);
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        const found = checker.getSymbolAtLocation(node);
        const target = found && resolveAlias(checker, found);
        if (target && target !== symbol && isPackageDeclaration(target)) {
          result.refs.push(target);
        }
      }
      ts.forEachChild(node, visit);
    };
    for (const declaration of symbol.declarations ?? []) {
      // `const` is on the list, two levels above the declaration.
      const node = ts.isVariableDeclaration(declaration)
        ? declaration.parent.parent
        : declaration;
      const file = node.getSourceFile();
      result.text += ts.isSourceFile(node)
        ? file.fileName.replace(/^\/(?:old|new)/, "")
        : printer.printNode(ts.EmitHint.Unspecified, node, file) + "\n";
      if (!ts.isSourceFile(node)) visit(declaration);
    }
    return result;
  };
  const markDifferent = (key: string): void => {
    const queue = [key];
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      const pair = pairs.get(next)!;
      if (pair.different) continue;
      pair.different = true;
      queue.push(...pair.users);
    }
  };

  return (before, after) => {
    if (before === after) return true;
    const rootKey = `${id(before)}:${id(after)}`;
    const queue: Array<[ts.Symbol, ts.Symbol]> = [];
    const visitPair = (
      left: ts.Symbol,
      right: ts.Symbol,
      user?: string,
    ): void => {
      if (left === right) return;
      const key = `${id(left)}:${id(right)}`;
      const known = pairs.get(key);
      if (known) {
        if (user === undefined) return;
        known.users.add(user);
        if (known.different) markDifferent(user);
        return;
      }
      pairs.set(key, {
        different: false,
        users: new Set(user === undefined ? [] : [user]),
      });
      queue.push([left, right]);
    };
    visitPair(before, after);
    for (let pair = queue.pop(); pair; pair = queue.pop()) {
      const key = `${id(pair[0])}:${id(pair[1])}`;
      const left = describe(pair[0]);
      const right = describe(pair[1]);
      if (left.text !== right.text || left.refs.length !== right.refs.length) {
        markDifferent(key);
        continue;
      }
      left.refs.forEach((ref, index) =>
        visitPair(ref, right.refs[index]!, key)
      );
    }
    return !pairs.get(rootKey)!.different;
  };
}

/** A top-level declaration inside one of the two packages. */
function isPackageDeclaration(symbol: ts.Symbol): boolean {
  return (symbol.declarations ?? []).some((declaration) => {
    if (!/^\/(?:old|new)\//.test(declaration.getSourceFile().fileName)) {
      return false;
    }
    const node = ts.isVariableDeclaration(declaration)
      ? declaration.parent.parent
      : declaration;
    return ts.isSourceFile(node) || ts.isSourceFile(node.parent) ||
      ts.isModuleBlock(node.parent);
  });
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
