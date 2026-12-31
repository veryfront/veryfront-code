import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import denoConfig from "#deno-config" with { type: "json" };

const REPOSITORY_ROOT = new URL("../../../", import.meta.url);
const EXPORTED = new Set(
  Object.keys(denoConfig.exports).map((key) => key.replace(/^\./, "veryfront")),
);
const EXAMPLE_IMPORT = /\b(?:from|import)\s*\(?\s*["'](veryfront(?:\/[^"'\s]*)?)["']/g;

async function* sourceFiles(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(new URL(dir, REPOSITORY_ROOT))) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory) yield* sourceFiles(path);
    else if (/\.(?:md|mdx|tsx?)$/.test(path) && !/\.test\.|\.generated\./.test(path)) yield path;
  }
}

/** The lines a reader copies: all of a document, and the import lines of a source file's comments. */
function exampleLines(path: string, text: string): string[] {
  const lines = text.split("\n");
  return /\.mdx?$/.test(path)
    ? lines
    : lines.filter((line) => /^\s*\*\s+(?:import\b|\} from\b)/.test(line));
}

describe("example import paths", () => {
  it("import only paths the package exports", async () => {
    const unexported: string[] = [];
    let checked = 0;
    for (const dir of ["src", "docs"]) {
      for await (const path of sourceFiles(dir)) {
        const text = await Deno.readTextFile(new URL(path, REPOSITORY_ROOT));
        for (const line of exampleLines(path, text)) {
          for (const [, specifier] of line.matchAll(EXAMPLE_IMPORT)) {
            checked++;
            if (!EXPORTED.has(specifier)) unexported.push(`${path}: ${specifier}`);
          }
        }
      }
    }
    assert(checked > 100, `found only ${checked} example imports`);
    assertEquals(unexported, []);
  });
});
