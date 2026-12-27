import { parse } from "#babel/parser";
import { walkSync } from "#std/fs/walk";

/**
 * DNT indents deeply nested generated data and type declarations by dozens
 * of spaces. Strip indentation only in the gaps between tokens. This keeps
 * line numbers, comments, template raw text and continued strings intact.
 */
export function compactNpmIndentation(esmRoot: string): void {
  for (
    const { path } of walkSync(esmRoot, {
      includeDirs: false,
      match: [/\.(?:js|d\.ts)$/],
    })
  ) {
    const source = Deno.readTextFileSync(path);
    if (!/^[ \t]+/m.test(source)) continue;
    const { tokens } = parse(source, {
      sourceType: "module",
      sourceFilename: path,
      plugins: path.endsWith(".d.ts") ? [["typescript", { dts: true }]] : [],
      tokens: true,
      attachComment: false,
    });
    if (!tokens) throw new Error(`Missing npm output tokens for ${path}`);

    let compact = "";
    let cursor = 0;
    for (const { start, end } of tokens) {
      if (start > cursor) {
        compact += source.slice(cursor, start).replace(/(\n)[ \t]+/g, "$1");
      }
      compact += source.slice(start, end);
      cursor = end;
    }
    compact += source.slice(cursor);
    if (compact.length < source.length) Deno.writeTextFileSync(path, compact);
  }
}
