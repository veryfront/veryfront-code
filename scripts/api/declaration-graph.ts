/**
 * The declarations of a built `veryfront` npm package, as text that can be
 * compared between two releases.
 *
 * Every declaration gets a name that includes its module, and its text spells
 * out those names for everything it refers to. Two declarations therefore have
 * equal text only when they say the same thing about the same symbols.
 */

import { createProjectSync, ts } from "#ts-morph/bootstrap";

export interface Declaration {
  text: string;
  /** Names of the package declarations that the text refers to. */
  refersTo: Set<string>;
}

/** The name for everything the package adds to global types or other modules. */
export const GLOBAL_TYPES = "global types";

export interface DeclarationGraph {
  declarations: Map<string, Declaration>;
  /** The exports of one module: export name to declaration name. */
  exportsOf(path: string): Map<string, string>;
}

// No default library: names such as `Promise` stay plain text.
const COMPILER_OPTIONS: ts.CompilerOptions = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ESNext,
  noLib: true,
  types: [],
};

const DECLARED = ts.SymbolFlags.Class | ts.SymbolFlags.Interface |
  ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Enum | ts.SymbolFlags.Function |
  ts.SymbolFlags.Variable | ts.SymbolFlags.Module;

/** Read the declarations that the given modules reach. */
export function readDeclarations(
  files: Map<string, string>,
  rootNames: string[],
): DeclarationGraph {
  const project = createProjectSync({ useInMemoryFileSystem: true });
  for (const [path, text] of files) {
    project.fileSystem.writeFileSync(path, text);
  }
  const program = project.createProgram({
    rootNames,
    options: COMPILER_OPTIONS,
  });
  return new GraphReader(program);
}

class GraphReader implements DeclarationGraph {
  readonly declarations = new Map<string, Declaration>();
  readonly #program: ts.Program;
  readonly #checker: ts.TypeChecker;
  readonly #names = new Map<ts.Symbol, string>();
  readonly #owners = new Map<string, ts.Symbol>();

  constructor(program: ts.Program) {
    this.#program = program;
    this.#checker = program.getTypeChecker();
    this.#readGlobalTypes();
  }

  exportsOf(path: string): Map<string, string> {
    const file = this.#program.getSourceFile(path);
    if (!file) throw new Error(`Missing declaration file ${path}`);
    const module = this.#checker.getSymbolAtLocation(file);
    return module ? this.#exports(module) : new Map();
  }

  #exports(module: ts.Symbol): Map<string, string> {
    const names = new Map<string, string>();
    for (const symbol of this.#checker.getExportsOfModule(module)) {
      names.set(symbol.name, this.#refer(symbol));
    }
    for (const text of this.#starExports(module)) names.set(text, text);
    return names;
  }

  /** `export *` lines whose names the compiler does not list, or only as types. */
  #starExports(module: ts.Symbol, seen = new Set<ts.Symbol>()): string[] {
    if (seen.has(module)) return [];
    seen.add(module);
    return (module.declarations ?? []).filter(ts.isSourceFile).flatMap((file) =>
      file.statements.flatMap((statement) => {
        if (
          !ts.isExportDeclaration(statement) || statement.exportClause ||
          !statement.moduleSpecifier
        ) return [];
        const target = this.#checker.getSymbolAtLocation(
          statement.moduleSpecifier,
        );
        const nested = target ? this.#starExports(target, seen) : [];
        return target && !statement.isTypeOnly
          ? nested
          : [...nested, normalize(statement.getText())];
      })
    );
  }

  /** The text for a symbol. Reads the declaration of a package symbol. */
  #refer(symbol: ts.Symbol): string {
    const { target, outside, typeOnly } = this.#follow(symbol);
    if (outside) return typeOnly + outside;
    return typeOnly + this.#declare(target);
  }

  /** Follow imports and re-exports to a declaration or to another package. */
  #follow(symbol: ts.Symbol) {
    let target = symbol;
    let typeOnly = "";
    while (target.flags & ts.SymbolFlags.Alias) {
      const alias = target.declarations?.[0];
      if (alias && ts.isTypeOnlyImportOrExportDeclaration(alias)) {
        typeOnly = "type ";
      }
      const next = this.#checker.getImmediateAliasedSymbol(target);
      if (!next?.declarations?.length) {
        return { target, outside: outsideName(target), typeOnly };
      }
      target = next;
    }
    return { target, outside: undefined, typeOnly };
  }

  #readGlobalTypes(): void {
    const refersTo = new Set<string>();
    const text = this.#program.getSourceFiles().flatMap((file) =>
      file.statements.filter((statement) =>
        ts.isModuleDeclaration(statement) &&
        (statement.flags & ts.NodeFlags.GlobalAugmentation ||
          ts.isStringLiteral(statement.name))
      )
    ).map((statement) => this.#print(statement, refersTo)).join("\n");
    this.declarations.set(GLOBAL_TYPES, { text, refersTo });
  }

  #declare(symbol: ts.Symbol): string {
    const known = this.#names.get(symbol);
    if (known) return known;
    const nodes = symbol.declarations ?? [];
    const first = nodes[0];
    if (!first) throw new Error(`No declaration for ${symbol.name}`);
    const file = first.getSourceFile().fileName.replace(/\.d\.ts$/, "");
    const path = ts.isSourceFile(first)
      ? "*"
      : this.#checker.getFullyQualifiedName(symbol).replace(/^"[^"]*"\./, "");
    const name = `${file}#${path}`;
    if (this.#owners.has(name)) throw new Error(`Two declarations of ${name}`);
    this.#owners.set(name, symbol);
    this.#names.set(symbol, name);
    const refersTo = new Set<string>();
    const declaration = { text: "", refersTo };
    this.declarations.set(name, declaration);
    // Keep the order: it decides which overload a call uses.
    declaration.text = nodes.map((node) => {
      if (!ts.isSourceFile(node)) return this.#print(node, refersTo);
      return [...this.#exports(symbol)].map(([exported, target]) => {
        refersTo.add(target.replace(/^type /, ""));
        return `${exported}: ${target}`;
      }).join("\n");
    }).join("\n");
    return name;
  }

  #print(node: ts.Node, refersTo: Set<string>): string {
    const file = node.getSourceFile();
    const words: string[] = [];
    if (ts.isVariableDeclaration(node)) {
      words.push(node.parent.flags & ts.NodeFlags.Const ? "const" : "let");
    }
    const visit = (child: ts.Node): void => {
      if (ts.isJSDoc(child)) return;
      if (ts.isIdentifier(child)) {
        words.push(this.#identifier(child, refersTo));
        return;
      }
      if (ts.isStringLiteral(child)) this.#importedModule(child, refersTo);
      const children = child.getChildren(file);
      if (children.length === 0) words.push(child.getText(file));
      else children.forEach(visit);
    };
    visit(node);
    return words.filter(Boolean).join(" ");
  }

  #identifier(node: ts.Identifier, refersTo: Set<string>): string {
    const symbol = this.#checker.getSymbolAtLocation(node);
    if (!symbol) return node.text;
    const { target, outside } = this.#follow(symbol);
    if (outside) return outside;
    if (!isDeclared(target)) return node.text;
    // In `module.Name` only the name matters, not the rest of the module.
    if (target.declarations?.every(ts.isSourceFile)) {
      const member = qualifiedMember(node);
      if (member && this.#checker.getSymbolAtLocation(member)) return "";
    }
    const name = this.#declare(target);
    refersTo.add(name);
    return name;
  }

  /** `typeof import("./module")` refers to every export of the module. */
  #importedModule(node: ts.StringLiteral, refersTo: Set<string>): void {
    const type = node.parent.parent;
    if (!ts.isImportTypeNode(type)) return;
    const module = this.#checker.getSymbolAtLocation(node);
    if (!module && node.text.startsWith(".")) {
      throw new Error(
        `${node.getSourceFile().fileName} imports ${node.text}, which does not exist`,
      );
    }
    if (module && !type.qualifier) refersTo.add(this.#declare(module));
  }
}

function isDeclared(symbol: ts.Symbol): boolean {
  const nodes = symbol.declarations ?? [];
  return Boolean(symbol.flags & DECLARED) && nodes.length > 0 &&
    // A declaration file has a binding only in a destructured parameter.
    !nodes.some((node) => ts.isParameter(node) || ts.isBindingElement(node));
}

/** `Name` in `module.Name`, for the identifier `module`. */
function qualifiedMember(node: ts.Identifier): ts.Node | undefined {
  const { parent } = node;
  if (ts.isQualifiedName(parent) && parent.left === node) return parent.right;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    return parent.name;
  }
}

/** The name of an import from another package, such as `"react"#ReactNode`. */
function outsideName(symbol: ts.Symbol): string {
  const node = symbol.declarations?.[0];
  let parent: ts.Node | undefined = node;
  while (
    parent && !ts.isImportDeclaration(parent) && !ts.isExportDeclaration(parent)
  ) parent = parent.parent;
  const from = parent?.moduleSpecifier;
  if (!node || !from || !ts.isStringLiteral(from)) {
    throw new Error(`Cannot follow the import of ${symbol.name}`);
  }
  if (from.text.startsWith(".")) {
    throw new Error(
      `${node.getSourceFile().fileName} imports ${symbol.name} from ${from.text}, which does not declare it`,
    );
  }
  let imported = "default";
  if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
    imported = (node.propertyName ?? node.name).text;
  } else if (ts.isNamespaceImport(node) || ts.isNamespaceExport(node)) {
    imported = "*";
  }
  return `"${from.text}"#${imported}`;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ");
}
