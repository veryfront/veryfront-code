import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VERSION } from "#cli/utils";
import {
  type LoadDocumentExtractor,
  loadDocumentExtractorWithInstallHint,
  projectInstallFormatter,
} from "./parser.ts";

const PACKAGE = "@veryfront/ext-document-kreuzberg";
const PINNED = `${PACKAGE}@${VERSION}`;
const NPX = `prefixed with npx -p veryfront@${VERSION} -p ${PINNED}`;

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

  it("names the project's install command pinned to the running version", async () => {
    const missing = missingPackage(PACKAGE);
    const requested: string[] = [];
    const error = await assertRejects(() =>
      loadDocumentExtractorWithInstallHint(failingLoad(missing), (spec) => {
        requested.push(spec);
        return `pnpm add ${spec}`;
      })
    );
    assertEquals(requested, [PINNED]);
    assertStringIncludes((error as Error).message, `pnpm add ${PINNED}`);
    assertStringIncludes((error as Error).message, NPX);
    assertStringIncludes((error as Error).message, `npm install -g ${PINNED}`);
    assertStrictEquals((error as Error).cause, missing);
  });

  it("formats the pinned spec with the project's package manager by default", async () => {
    const error = await assertRejects(() =>
      loadDocumentExtractorWithInstallHint(failingLoad(missingPackage(PACKAGE)))
    );
    const { formatInstallCommand } = await import("veryfront/extensions");
    assertStringIncludes((error as Error).message, formatInstallCommand(PINNED));
  });

  it("uses the runtime's client for a project directory without a manifest", async () => {
    const { formatInstallCommand, runtimeInstallTarget } = await import("veryfront/extensions");
    assertEquals(
      await projectInstallFormatter("/nonexistent/veryfront-project")(PINNED),
      formatInstallCommand(PINNED, runtimeInstallTarget()),
    );
  });

  it("passes a broken dependency inside the installed extension through unchanged", async () => {
    const broken = missingPackage("jose");
    const error = await assertRejects(() =>
      loadDocumentExtractorWithInstallHint(failingLoad(broken), () => {
        throw new Error("must not format an install command");
      })
    );
    assertStrictEquals(error, broken);
  });
});
