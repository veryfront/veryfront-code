import "#veryfront/schemas/_test-setup.ts";
import { VERSION } from "#veryfront/utils/version-constant.ts";
import {
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { orchestrateExtensions } from "#veryfront/extensions/orchestrate.ts";
import { checkResolvedExtensionVersion } from "#veryfront/extensions/package-version.ts";
import { join, toFileUrl } from "#veryfront/compat/path";

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

it("reports the incompatible first-party package before invoking its factory", async () => {
  await withTempDir(async (projectDir) => {
    const name = "@veryfront/ext-blob-s3";
    const dir = join(projectDir, "node_modules", name);

    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      join(dir, "package.json"),
      JSON.stringify({
        name,
        version: "99.9.9",
        exports: "./index.js",
        veryfront: { extension: true },
      }),
    );
    await Deno.writeTextFile(join(dir, "index.js"), "throw new Error('imported too early');");
    const error = await assertRejects(
      () => orchestrateExtensions({ projectDir, config: {}, logger: noopLogger }),
      Error,
      `${name}@99.9.9`,
    );
    assertInstanceOf(error, Error);
    assertStringIncludes(error.message, `veryfront@${VERSION}`);
    assertStringIncludes(error.message, `deno add npm:${name}@${VERSION}`);
    const loader = await orchestrateExtensions({
      projectDir,
      config: { extensions: [{ name, enabled: false }] },
      logger: noopLogger,
    });
    await loader.teardownAll();
  });
});

it("checks a subpath past an unnamed ESM manifest and stops at another package", async () => {
  await withTempDir(async (root) => {
    const name = "@veryfront/ext-observability-sentry";
    const dir = join(root, "node_modules", name);
    const esm = join(dir, "esm");
    const entry = join(esm, "src", "node.js");
    await Deno.mkdir(join(esm, "src"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "package.json"),
      JSON.stringify({ name, version: "99.9.9" }),
    );
    await Deno.writeTextFile(join(esm, "package.json"), '{"type":"module"}');
    await assertRejects(
      () => checkResolvedExtensionVersion(name, toFileUrl(entry).href),
      Error,
      `${name}@99.9.9`,
    );
    await Deno.writeTextFile(join(esm, "package.json"), '{"name":"another-package"}');
    await checkResolvedExtensionVersion(name, entry);
  });
});
