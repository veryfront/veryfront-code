import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import {
  bundledPackageDirectory,
  collectBundledLicenses,
} from "../../../scripts/build/npm-extension-prebundle.ts";

async function withPackages(
  packages: Record<string, Record<string, string>>,
  run: (directory: string) => Promise<void>,
): Promise<void> {
  await withTempDir(async (directory) => {
    for (const [name, files] of Object.entries(packages)) {
      await Deno.mkdir(`${directory}/${name}`, { recursive: true });
      for (const [file, content] of Object.entries(files)) {
        await Deno.writeTextFile(`${directory}/${name}/${file}`, content);
      }
    }
    await run(directory);
  });
}

describe("bundledPackageDirectory", () => {
  it("finds packages in Deno's npm cache and in node_modules", () => {
    for (
      const [source, expected] of [
        [
          "/cache/npm/registry.npmjs.org/@babel/traverse/7.29.0/lib/path/index.js",
          "/cache/npm/registry.npmjs.org/@babel/traverse/7.29.0",
        ],
        [
          "/cache/npm/registry.npmjs.org/ms/2.1.3/index.js",
          "/cache/npm/registry.npmjs.org/ms/2.1.3",
        ],
        [
          "/cache/npm/npm.example.com/ms/2.1.3/index.js",
          "/cache/npm/npm.example.com/ms/2.1.3",
        ],
        [
          "/repo/node_modules/.deno/@babel+parser@7.29.2/node_modules/@babel/parser/lib/index.js",
          "/repo/node_modules/.deno/@babel+parser@7.29.2/node_modules/@babel/parser",
        ],
      ] as const
    ) assertEquals(bundledPackageDirectory(source), expected);
  });

  it("ignores the extension's own files", () => {
    assertEquals(
      bundledPackageDirectory("/repo/npm/extensions/ext-parser-babel/esm/index.js"),
      undefined,
    );
  });
});

describe("collectBundledLicenses", () => {
  it("lists each bundled package once in a stable order", async () => {
    await withPackages({
      b: { "package.json": '{"name":"b","version":"2.0.0"}', "LICENSE.md": "B terms\n" },
      a: { "package.json": '{"name":"a","version":"1.0.0"}', LICENSE: "A terms\n" },
      "a-copy": { "package.json": '{"name":"a","version":"1.0.0"}', LICENSE: "A terms\n" },
    }, async (directory) => {
      const text = await collectBundledLicenses(
        ["b", "a", "a-copy", "missing"].map((name) => `${directory}/${name}`),
      );
      assertEquals(
        text,
        `a@1.0.0\n\nA terms\n\n${"-".repeat(72)}\n\nb@2.0.0\n\nB terms\n`,
      );
    });
  });

  it("fails when a bundled package has no license file", async () => {
    await withPackages({
      a: { "package.json": '{"name":"a","version":"1.0.0"}' },
    }, async (directory) => {
      await assertRejects(
        () => collectBundledLicenses([`${directory}/a`]),
        Error,
        "a@1.0.0 has no license file",
      );
    });
  });

  it("fails when a bundled dependency is not the pinned version", async () => {
    await withPackages({
      a: { "package.json": '{"name":"a","version":"1.0.1"}', LICENSE: "A terms\n" },
    }, async (directory) => {
      await assertRejects(
        () => collectBundledLicenses([`${directory}/a`], { a: "1.0.0" }),
        Error,
        "does not contain the pinned a@1.0.0",
      );
    });
  });

  it("fails when no bundled package is found", async () => {
    await assertRejects(() => collectBundledLicenses([]), Error, "No bundled npm package");
  });
});
