import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { VERSION } from "#cli/utils";
import { runKnowledgeParser } from "../../../../../../cli/commands/knowledge/parser.ts";

describe("knowledge parser cancellation", () => {
  it("forwards signal and refuses late extraction output after abort", async () => {
    const directory = await makeTempDir();
    const filePath = `${directory}/report.pdf`;
    const outputDir = `${directory}/output`;
    await Deno.writeTextFile(filePath, "%PDF-1.4");
    const controller = new AbortController();
    const reason = new Error("cancel parser before output");
    let observed: AbortSignal | undefined;
    let rejected: unknown;
    try {
      try {
        await runKnowledgeParser({ filePath, outputDir }, {
          signal: controller.signal,
          extractDocumentText: async (input) => {
            observed = input.signal;
            controller.abort(reason);
            return "late extraction output";
          },
        });
      } catch (error) {
        rejected = error;
      }
      assertEquals(observed, controller.signal);
      assertEquals(rejected, reason);
      const outputs = [];
      for await (const output of Deno.readDir(outputDir)) outputs.push(output.name);
      assertEquals(outputs, []);
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  });
});

describe("knowledge parser document extension install hint", () => {
  // The install command follows the project's package manager; the spec is pinned either way.
  const INSTALL = `@veryfront/ext-document-kreuzberg@${VERSION}`;
  const NPX = `npx -p veryfront@${VERSION} -p ${INSTALL} veryfront knowledge ingest`;

  function missingPackage(specifier: string): Error {
    const error = new Error(
      `Cannot find package '${specifier}' imported from /app/node_modules/veryfront/esm/cli.js`,
    );
    (error as Error & { code: string }).code = "ERR_MODULE_NOT_FOUND";
    return error;
  }

  async function parsePdfWith(loadError: Error): Promise<Error> {
    const directory = await makeTempDir();
    const filePath = `${directory}/book.pdf`;
    await Deno.writeTextFile(filePath, "%PDF-1.4");
    try {
      await runKnowledgeParser({ filePath, outputDir: `${directory}/output` }, {
        loadDocumentExtractor: () => Promise.reject(loadError),
      });
    } catch (error) {
      return error as Error;
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
    throw new Error("expected the parser to fail");
  }

  it("names the install commands when the Kreuzberg package is missing", async () => {
    const missing = missingPackage("@veryfront/ext-document-kreuzberg");
    const error = await parsePdfWith(missing);
    assertStringIncludes(error.message, INSTALL);
    assertStringIncludes(error.message, NPX);
  });

  it("names the install commands for the wrapped first-party import error", async () => {
    const missing = missingPackage("@veryfront/ext-document-kreuzberg");
    const wrapped = new Error(
      `${missing.message} First-party extension "ext-document-kreuzberg" is not installed; install @veryfront/ext-document-kreuzberg alongside veryfront to enable it.`,
      { cause: new AggregateError([missing], missing.message) },
    );
    const error = await parsePdfWith(wrapped);
    assertStringIncludes(error.message, INSTALL);
    assertStringIncludes(error.message, NPX);
  });

  it("passes a broken dependency inside the installed extension through unchanged", async () => {
    const error = await parsePdfWith(missingPackage("jose"));
    assertEquals(
      error.message,
      "knowledge ingest parser failed: Cannot find package 'jose' imported from /app/node_modules/veryfront/esm/cli.js",
    );
  });
});
