import type { Program } from "acorn";

export interface RecmaLocalDefaultExportOptions {
  /** Receives the local name of the former default export. */
  onLocalName?: (name: string) => void;
}

type Statement = Program["body"][number];

function exportedName(name: { type: string; name?: string; value?: unknown }): unknown {
  return name.type === "Identifier" ? name.name : name.value;
}

/** Unwrap `export default function Name` or `export default class Name`. */
function unwrapDefaultDeclaration(node: Statement): { node: Statement; name: string } | undefined {
  if (node.type !== "ExportDefaultDeclaration") return undefined;
  const declaration = node.declaration;
  if (
    (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") &&
    declaration.id
  ) {
    return { node: declaration, name: declaration.id.name };
  }
  return undefined;
}

/**
 * Keep the module's default export as a plain local binding, so a module that
 * wraps the compiled MDX can declare its own default export.
 *
 * Handles `export default function Name`, `export default class Name` and
 * `export { Name as default }`. Reports the local name only when the default
 * export was removed; any other form is left as it was.
 */
export function recmaLocalDefaultExport(
  options: RecmaLocalDefaultExportOptions = {},
): (program: Program) => void {
  return (program) => {
    let localName: string | undefined;
    const body: Statement[] = [];
    for (const node of program.body) {
      const unwrapped = unwrapDefaultDeclaration(node);
      if (unwrapped) {
        localName = unwrapped.name;
        body.push(unwrapped.node);
        continue;
      }
      if (node.type !== "ExportNamedDeclaration" || node.source) {
        body.push(node);
        continue;
      }
      const specifiers = node.specifiers.filter((specifier) => {
        if (exportedName(specifier.exported) !== "default") return true;
        localName = String(exportedName(specifier.local));
        return false;
      });
      if (specifiers.length > 0 || node.declaration) body.push({ ...node, specifiers });
    }
    if (localName === undefined) return;
    program.body = body;
    options.onLocalName?.(localName);
  };
}
