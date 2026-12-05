import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type LoadDocumentExtractor, loadDocumentExtractorWithInstallHint } from "./parser.ts";

const INSTALL = "npm install @veryfront/ext-document-kreuzberg";
const NPX = "npx -p veryfront -p @veryfront/ext-document-kreuzberg veryfront knowledge ingest";

function missingPackage(specifier: string): Error {
  const error = new Error(
    `Cannot find package '${specifier}' imported from /app/node_modules/veryfront/esm/cli.js`,
  );
  (error as Error & { code: string }).code = "ERR_MODULE_NOT_FOUND";
  return error;
}

function failingLoad(error: Error): LoadDocumentExtractor {
  return () => Promise.reject(error);
}

describe("loadDocumentExtractorWithInstallHint", () => {
  it("returns the loaded extension module", async () => {
    const module = { KreuzbergDocumentExtractor: class {} } as unknown as Awaited<
      ReturnType<LoadDocumentExtractor>
    >;
    assertStrictEquals(
      await loadDocumentExtractorWithInstallHint(() => Promise.resolve(module)),
      module,
    );
  });

  it("names the install commands and keeps the cause when the package is missing", async () => {
    const missing = missingPackage("@veryfront/ext-document-kreuzberg");
    const error = await assertRejects(() =>
      loadDocumentExtractorWithInstallHint(failingLoad(missing))
    );
    assertStringIncludes((error as Error).message, INSTALL);
    assertStringIncludes((error as Error).message, NPX);
    assertStrictEquals((error as Error).cause, missing);
  });

  it("passes a broken dependency inside the installed extension through unchanged", async () => {
    const broken = missingPackage("jose");
    const error = await assertRejects(() =>
      loadDocumentExtractorWithInstallHint(failingLoad(broken))
    );
    assertStrictEquals(error, broken);
    assertEquals((error as Error).message.includes(INSTALL), false);
  });
});
