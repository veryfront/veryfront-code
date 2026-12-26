/** Find out whether two exports have the same declaration, without types. */

import { ts } from "#ts-morph/bootstrap";

interface Declared {
  text: string;
  refs: ts.Symbol[];
  computes: boolean;
}

export function resolveAlias(
  checker: ts.TypeChecker,
  symbol: ts.Symbol,
): ts.Symbol {
  const aliasFlag = symbol.flags & ts.SymbolFlags.Alias;
  return aliasFlag === 0 ? symbol : checker.getAliasedSymbol(symbol);
}

/**
 * Compare two symbols by declaration text and, recursively, by every package
 * declaration they refer to. A cycle counts as equal until a difference shows.
 */
export function createDeclarationComparer(
  checker: ts.TypeChecker,
): {
  same: (before: ts.Symbol, after: ts.Symbol) => boolean;
  /** Whether two declarations read the same, whatever they refer to. */
  sameText: (before: ts.Symbol, after: ts.Symbol) => boolean;
  /** Whether a declaration computes a type, such as `T extends X ? A : B`. */
  computes: (symbol: ts.Symbol) => boolean;
} {
  const printer = ts.createPrinter({ removeComments: true });
  const declared = new Map<ts.Symbol, Declared>();
  const ids = new Map<ts.Symbol, number>();
  const pairs = new Map<string, { different: boolean; users: Set<string> }>();

  const id = (symbol: ts.Symbol): number => {
    const value = ids.get(symbol) ?? ids.size;
    ids.set(symbol, value);
    return value;
  };
  const describe = (symbol: ts.Symbol): Declared => {
    const known = declared.get(symbol);
    if (known) return known;
    const result: Declared = { text: "", refs: [], computes: false };
    declared.set(symbol, result);
    const visit = (node: ts.Node): void => {
      result.computes ||= ts.isConditionalTypeNode(node) ||
        ts.isIndexedAccessTypeNode(node) || ts.isMappedTypeNode(node);
      // `typeof import("./a.js")` depends on everything that module exports.
      if (ts.isIdentifier(node) || isModuleType(node)) {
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
      if (ts.isSourceFile(node)) {
        const exports = isPackageDeclaration(symbol)
          ? checker.getExportsOfModule(symbol)
          : [];
        exports.sort((a, b) => a.name < b.name ? -1 : 1);
        const names = exports.map(({ name }) => name).join();
        const path = file.fileName.replace(/^\/(?:old|new)/, "");
        result.text += `${path} ${names}\n`;
        result.refs.push(
          ...exports.map((item) => resolveAlias(checker, item))
            .filter(isPackageDeclaration),
        );
        continue;
      }
      result.text += printer.printNode(ts.EmitHint.Unspecified, node, file) +
        "\n";
      visit(declaration);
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

  const computes = (symbol: ts.Symbol): boolean => {
    const seen = new Set([symbol]);
    for (const item of seen) {
      const { refs, computes } = describe(item);
      if (computes) return true;
      refs.forEach((ref) => seen.add(ref));
    }
    return false;
  };

  const same = (before: ts.Symbol, after: ts.Symbol): boolean => {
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
  const sameText = (before: ts.Symbol, after: ts.Symbol): boolean =>
    describe(before).text === describe(after).text;
  return { same, sameText, computes };
}

/** The path in `import("./a.js")` when the type is the module itself. */
function isModuleType(node: ts.Node): node is ts.StringLiteral {
  const type = node.parent?.parent;
  return ts.isStringLiteral(node) && type !== undefined &&
    ts.isImportTypeNode(type) && !type.qualifier;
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
