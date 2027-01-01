import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { dirname, join, relative } from "#veryfront/compat/path/index.ts";
import { getLocalAdapter } from "#veryfront/platform/adapters/registry.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { FileCache } from "#veryfront/platform/adapters/fs/cache/file-cache.ts";
import { PathNormalizer } from "#veryfront/platform/adapters/fs/veryfront/path-normalizer.ts";
import { StatOperations } from "#veryfront/platform/adapters/fs/veryfront/stat-operations.ts";
import type { VeryfrontApiClient } from "#veryfront/platform/adapters/veryfront-api-client/index.ts";
import { register, unregister } from "#veryfront/extensions/contracts.ts";
import { stop as stopEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import { importParserInternals, parseLocalImports } from "./import-parser.ts";
import { isProjectSourceDiagnostic } from "../shared/source-diagnostics.ts";
import { rewriteBodyImports } from "../mdx/compiler/import-rewriter.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";

/**
 * Stand in for the MDX extension, which is not loaded in unit tests. It turns
 * MDX into a JSX module carrying the source's import statements, and rewrites
 * those imports with the same `rewriteBodyImports` the real extension calls,
 * for the target it was given. That rewrite is the whole point: at the "server"
 * target it turns `./Child.tsx` into an absolute `file://` URL, and a stub that
 * skipped it could not see what the parser does with the result.
 *
 * `compileMarkdown` mirrors the real extension too: Markdown becomes a fixed
 * template whose only import is the bare JSX runtime, so a `.md` file can never
 * contribute a dependency and must not be compiled to find that out.
 */
function withStubContentProcessor(): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  register("ContentProcessor", {
    compileMdx: (opts: Record<string, unknown>) => {
      const content = String(opts.content ?? "");
      const filePath = String(opts.filePath ?? "");
      calls.push(filePath);

      const imports = content.split("\n").filter((line) => line.startsWith("import "));
      const body = filePath
        ? rewriteBodyImports(imports.join("\n"), {
          filePath,
          target: (opts.target as "browser" | "server") ?? "server",
        })
        : imports.join("\n");

      return Promise.resolve({
        compiledCode: `${body}\nexport default function MDXContent() { return null; }`,
        frontmatter: undefined,
      });
    },
    compileMarkdown: (opts: Record<string, unknown>) => {
      calls.push(String(opts.filePath ?? ""));

      return Promise.resolve({
        compiledCode: [
          `import { jsx as _jsx } from "react/jsx-runtime";`,
          `export default function MDContent() { return _jsx("div", {}); }`,
        ].join("\n"),
        frontmatter: undefined,
      });
    },
  });
  return { calls, restore: () => unregister("ContentProcessor") };
}

async function withProject<T>(
  files: Record<string, string>,
  test: (projectDir: string) => Promise<T>,
): Promise<T> {
  const projectDir = await makeTempDir({ prefix: "vf-import-parser-" });
  try {
    for (const [relativePath, content] of Object.entries(files)) {
      const absolutePath = join(projectDir, relativePath);
      await Deno.mkdir(dirname(absolutePath), { recursive: true });
      await Deno.writeTextFile(absolutePath, content);
    }
    return await test(projectDir);
  } finally {
    await Deno.remove(projectDir, { recursive: true }).catch(() => undefined);
  }
}

describe("transforms/esm/import-parser", () => {
  afterAll(async () => {
    await stopEsbuild();
  });

  it("parses imports from a .tsx file", async () => {
    await withProject(
      {
        "pages/index.tsx":
          `import { Button } from "@/components/Button";\nexport default () => Button;`,
        "components/Button.tsx": `export const Button = "b";`,
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "pages/index.tsx");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.missing.length, 0);
        assertEquals(result.imports.length, 1);
      },
    );
  });

  it("tracks relative and aliased JSON imports as local dependencies", async () => {
    await withProject(
      {
        "package.json": `{ "name": "adapter-project" }`,
        "data/site.json": `{ "title": "Adapter data" }`,
        "pages/index.tsx": [
          `import manifest from "../package.json" with { type: "json" };`,
          `import site from "@/data/site.json" with { type: "json" };`,
          `export default () => manifest.name + site.title;`,
        ].join("\n"),
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "pages/index.tsx");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.missing, []);
        assertEquals(
          result.imports.map(({ specifier }) => specifier).sort(),
          ["../package.json", "@/data/site.json"],
        );
      },
    );
  });

  it("checks explicit relative paths before adapter extension probes", async () => {
    const probes: string[] = [];
    const adapter = {
      fs: {
        symlinkSemantics: "none" as const,
        stat: (path: string) =>
          Promise.resolve({
            isFile: path === "/app/app/markdown-renderer.tsx" || path === "/app/app/globals.css",
          }),
        resolveFile: (path: string) => {
          probes.push(path);
          return Promise.resolve(null);
        },
      },
    } as unknown as RuntimeAdapter;
    const result = await parseLocalImports(
      'import "./globals.css"; import "./markdown-renderer.tsx";',
      "/app/app/page.tsx",
      "/app",
      adapter,
    );
    assertEquals(result.missing, []);
    assertEquals(result.imports.map((entry) => entry.absolutePath), [
      "/app/app/markdown-renderer.tsx",
    ]);
    assertEquals(result.cssImports.map((entry) => entry.absolutePath), ["/app/app/globals.css"]);
    assertEquals(probes, [], "exact existing files need no extension or index probes");
  });

  it("keeps exact JavaScript files ahead of source-extension fallbacks", async () => {
    const adapter = {
      fs: {
        symlinkSemantics: "none" as const,
        stat: (path: string) => Promise.resolve({ isFile: path === "/app/app/helper.js" }),
        resolveFile: () => Promise.resolve("app/helper.ts"),
      },
    } as unknown as RuntimeAdapter;
    const result = await parseLocalImports(
      'import "./helper.js";',
      "/app/app/page.tsx",
      "/app",
      adapter,
    );
    assertEquals(result.imports.map((entry) => entry.absolutePath), ["/app/app/helper.js"]);
  });

  it("retains adapter resolution when an explicit relative file is absent", async () => {
    const probes: string[] = [];
    const adapter = {
      fs: {
        symlinkSemantics: "none" as const,
        stat: () => Promise.resolve({ isFile: false }),
        resolveFile: (path: string) => {
          probes.push(path);
          return Promise.resolve("app/helper.ts");
        },
      },
    } as unknown as RuntimeAdapter;
    const result = await parseLocalImports(
      'import "./helper.js";',
      "/app/app/page.tsx",
      "/app",
      adapter,
    );
    assertEquals(result.missing, []);
    assertEquals(result.imports.map((entry) => entry.absolutePath), ["app/helper.ts"]);
    assertEquals(probes, ["/app/app/helper.js"]);
  });

  function hostedIndex(root: string, paths: string[]) {
    const searches: string[] = [];
    const files = paths.map((path) => ({ path, size: 10, type: "component" }));
    const client = {
      getRequestBranch: () => "main",
      searchFiles: (pattern: string) => {
        searches.push(pattern);
        return Promise.resolve([]);
      },
    } as unknown as VeryfrontApiClient;
    const ops = new StatOperations(
      client,
      new FileCache({ enabled: true, ttl: 1000, maxSize: 100 }),
      new PathNormalizer(root),
      {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => ({ sourceType: "branch", projectSlug: "test", branch: "main" }),
        getFileList: () => Promise.resolve(files),
        hasCachedFileList: () => Promise.resolve(true),
      },
    );
    const adapter = {
      fs: {
        symlinkSemantics: "none",
        stat: (path: string) => ops.stat(path),
        resolveFile: (path: string) => ops.resolveFile(path),
      },
    } as unknown as RuntimeAdapter;
    return { adapter, searches };
  }

  it("distinguishes a hosted index failure from absent files in the same page", async () => {
    const { adapter } = hostedIndex("/app", ["app/alias/page.tsx"]);
    const resolveFile = adapter.fs.resolveFile!;
    adapter.fs.resolveFile = (path, options) =>
      path === "Unavailable.tsx"
        ? Promise.reject(new Error("Index unavailable"))
        : resolveFile(path, options);
    const { missing } = await parseLocalImports(
      'import "@/X.tsx"; import "@/Unavailable.tsx"; import "./Missing.tsx";',
      "app/alias/page.tsx",
      "/app",
      adapter,
    );
    assertEquals(missing.map((entry) => entry.specifier), [
      "@/X.tsx",
      "@/Unavailable.tsx",
      "./Missing.tsx",
    ]);
    assertEquals(missing.map(isProjectSourceDiagnostic), [true, false, true]);
  });

  it("selects TSX beside plain Markdown for an extensionless hosted import", async () => {
    const { adapter } = hostedIndex("/app", ["pages/X.md", "pages/X.tsx", "pages/Only.md"]);
    const result = await parseLocalImports(
      'import "./X"; import "@/pages/X"; import "./X.md"; import "./Only";',
      "/app/pages/index.tsx",
      "/app",
      adapter,
    );
    assertEquals(result.missing, []);
    assertEquals(result.imports.map((entry) => entry.resolvedPath), [
      "/app/pages/X.tsx",
      "/app/pages/X.tsx",
      "/app/pages/X.md",
      "/app/pages/Only.md",
    ]);
  });

  it("finds a qualified hosted alias under src after a root miss", async () => {
    const { adapter } = hostedIndex("/app", ["src/X.tsx", "Y.tsx", "src/Y.tsx"]);
    const result = await parseLocalImports(
      'import "@/X.tsx"; import "@/Y.tsx";',
      "/app/pages/index.tsx",
      "/app",
      adapter,
    );
    assertEquals(result.missing, []);
    assertEquals(result.imports.map((entry) => entry.absolutePath), ["src/X.tsx", "Y.tsx"]);
    assertEquals(result.imports[0]?.requestedPath, "/app/src/X.tsx");
  });

  for (const root of ["/app", "/srv/project", "/"]) {
    it(`resolves relative imports from the hosted file index under ${root}`, async () => {
      const { adapter, searches } = hostedIndex(root, [
        "app/a.tsx",
        "app/dir/index.ts",
        "app/helper.ts",
        "app/helper.mdx",
        "app/globals.css",
      ]);
      const app = root === "/" ? "/app" : `${root}/app`;
      const result = await parseLocalImports(
        'import "./a.tsx"; import "./a"; import "./dir"; import "./helper.js"; import "./globals.css";',
        `${app}/page.tsx`,
        root,
        adapter,
      );
      assertEquals(result.missing, []);
      assertEquals(searches, []);
      const entries = [...result.imports, ...result.cssImports];
      assertEquals(entries.map((entry) => entry.projectContained), [true, true, true, true, true]);
      assertEquals(entries.map((entry) => entry.resolvedPath), [
        `${app}/a.tsx`,
        `${app}/a.tsx`,
        `${app}/dir/index.ts`,
        `${app}/helper.ts`,
        `${app}/globals.css`,
      ]);
      const nested = await parseLocalImports(
        'import "../a";',
        result.imports[2]!.absolutePath,
        root,
        adapter,
      );
      assertEquals(nested.imports[0]?.resolvedPath, `${app}/a.tsx`);
      assertEquals(searches, []);
    });
  }

  it("resolves explicit .mts and .cts imports", async () => {
    await withProject(
      {
        "app/page.ts": [
          'import { esmValue } from "./helper.mts";',
          'import { cjsValue } from "./helper.cts";',
          "export default esmValue + cjsValue;",
        ].join("\n"),
        "app/helper.mts": "export const esmValue = 1;",
        "app/helper.cts": "export const cjsValue = 2;",
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.ts");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.missing, []);
        assertEquals(
          result.imports.map((entry) => entry.specifier),
          ["./helper.mts", "./helper.cts"],
        );
      },
    );
  });

  it("resolves explicit Markdown imports", async () => {
    await withProject(
      {
        "app/page.ts": 'import content from "./content.md"; export default content;',
        "app/content.md": "# Content",
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.ts");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.missing, []);
        assertEquals(
          result.imports.map(({ absolutePath }) => relative(projectDir, absolutePath)),
          ["app/content.md"],
        );
      },
    );
  });

  it("accepts legacy static and dynamic JSON assertions", async () => {
    await withProject(
      {
        "app/page.ts": [
          'import staticData from "./static.json" assert { type: "json" };',
          'const dynamicData = import("./dynamic.json", { assert: { type: "json" } });',
          "export default [staticData, dynamicData];",
        ].join("\n"),
        "app/static.json": '{"kind":"static"}',
        "app/dynamic.json": '{"kind":"dynamic"}',
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.ts");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.missing, []);
        assertEquals(
          result.imports.map((entry) => entry.specifier),
          ["./static.json", "./dynamic.json"],
        );
      },
    );
  });

  it("surfaces specifiers outside its resolution shapes as unresolved", async () => {
    await withProject(
      {
        "app/page.tsx": [
          `import A from "app/client-a.tsx";`,
          `import B from "/app/client-b.tsx";`,
          `import C from "/_vf_modules/app/client-c.tsx";`,
          `import { useState } from "react";`,
          `import type { Model } from "app/models.ts";`,
          `export default () => [A, B, C, useState, null as unknown as Model];`,
        ].join("\n"),
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.tsx");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        // Project-root forms and bare packages are surfaced for callers with
        // their own resolution semantics; the type-only edge is erased by the
        // TypeScript pass and must not appear at all.
        assertEquals(result.imports.length, 0);
        assertEquals(result.missing.length, 0);
        assertEquals(
          [...result.unresolvedSpecifiers].sort(),
          [
            "/_vf_modules/app/client-c.tsx",
            "/app/client-b.tsx",
            "app/client-a.tsx",
            "react",
          ],
        );
      },
    );
  });

  it("defers JSON classification for unresolved import-map alias keys", async () => {
    await withProject(
      {
        "app/page.ts": 'import config from "config.json"; export default config;',
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.ts");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.missing, []);
        assertEquals(result.unresolvedImports, [{
          specifier: "config.json",
          hasJsonTypeAttribute: false,
        }]);
      },
    );
  });

  it("resolves relative and @/ imports carrying query or fragment suffixes", async () => {
    await withProject(
      {
        "app/page.tsx": [
          `import Raw from "./client.tsx?raw";`,
          `import Variant from "@/components/card.tsx#variant";`,
          `export default () => [Raw, Variant];`,
        ].join("\n"),
        "app/client.tsx": `export default () => null;`,
        "components/card.tsx": `export default () => null;`,
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.tsx");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        // The suffix is not part of the file path (the canonical resolvers
        // split it before touching the filesystem), so both files resolve;
        // the authored specifier keeps its suffix in the record.
        assertEquals(result.missing.length, 0);
        assertEquals(
          result.imports.map(({ specifier }) => specifier).sort(),
          ["./client.tsx?raw", "@/components/card.tsx#variant"],
        );
        assertEquals(
          result.imports.some((imp) => imp.absolutePath.endsWith("app/client.tsx")),
          true,
          "the query-suffixed relative import must resolve to the file",
        );
        assertEquals(
          result.imports.some((imp) => imp.absolutePath.endsWith("components/card.tsx")),
          true,
          "the fragment-suffixed alias import must resolve to the file",
        );
      },
    );
  });

  it("reports non-literal dynamic imports", async () => {
    await withProject(
      {
        "app/page.tsx": 'const target = "./client.tsx"; export const load = () => import(target);',
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.tsx");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.nonLiteralDynamicImports, 1);
      },
    );
  });

  it("parses imports out of an .mdx file instead of failing to lex it", async () => {
    const stub = withStubContentProcessor();
    try {
      // MDX is not JSX. Handing the raw source to esbuild under the `jsx` loader
      // failed with "<stdin>:1:1: ERROR: Syntax error", which reached users as
      // "Component has missing dependencies" naming a file that exists.
      await withProject(
        {
          "components/snippet.mdx": [
            `import { Badge } from "@/components/Badge";`,
            ``,
            `## Snippet`,
            ``,
            "This is a piece of MDX with `code` in it.",
            ``,
            `- point one`,
            `- point two`,
            ``,
            `<Badge />`,
          ].join("\n"),
          "components/Badge.tsx": `export const Badge = () => null;`,
        },
        async (projectDir) => {
          const adapter = await getLocalAdapter();
          const filePath = join(projectDir, "components/snippet.mdx");
          const result = await parseLocalImports(
            await Deno.readTextFile(filePath),
            filePath,
            projectDir,
            adapter,
          );

          assertEquals(result.missing.length, 0);
          assertEquals(
            result.imports.some((imp) => imp.absolutePath.endsWith("components/Badge.tsx")),
            true,
          );
          // The MDX went through the content compiler rather than straight to esbuild.
          assertEquals(stub.calls.length, 1);
        },
      );
    } finally {
      stub.restore();
    }
  });

  // Regression: the content compile runs with the "server" target, which
  // rewrites `./Child.tsx` to an absolute file:// URL before the lexer sees it.
  // Only `./`, `../` and `@/` were recognised, so the sibling was dropped
  // without even being reported as missing, and never recursively transformed.
  it("tracks a sibling component an .mdx file imports relatively", async () => {
    const stub = withStubContentProcessor();
    try {
      await withProject(
        {
          "components/snippet.mdx": [
            `import Child from "./Child.tsx";`,
            `import Parent from "../layout/Parent.tsx";`,
            ``,
            `<Child />`,
          ].join("\n"),
          "components/Child.tsx": `export default () => null;`,
          "layout/Parent.tsx": `export default () => null;`,
        },
        async (projectDir) => {
          const adapter = await getLocalAdapter();
          const filePath = join(projectDir, "components/snippet.mdx");
          const result = await parseLocalImports(
            await Deno.readTextFile(filePath),
            filePath,
            projectDir,
            adapter,
          );

          assertEquals(result.missing.length, 0);
          assertEquals(
            result.imports.some((imp) => imp.absolutePath.endsWith("components/Child.tsx")),
            true,
            "the sibling component must be tracked",
          );
          assertEquals(
            result.imports.some((imp) => imp.absolutePath.endsWith("layout/Parent.tsx")),
            true,
            "a parent-directory import must be tracked",
          );
        },
      );
    } finally {
      stub.restore();
    }
  });

  it("rejects an .mdx import that escapes the project directory", async () => {
    const stub = withStubContentProcessor();
    const rootDir = await makeTempDir({ prefix: "vf-import-parser-boundary-" });
    try {
      const projectDir = join(rootDir, "project");
      const filePath = join(projectDir, "components/snippet.mdx");
      await Deno.mkdir(dirname(filePath), { recursive: true });
      await Deno.writeTextFile(join(rootDir, "secret.tsx"), `export default "private";`);
      const code = `import Secret from "../../secret.tsx";\n\n<Secret />\n`;
      await Deno.writeTextFile(filePath, code);

      const result = await parseLocalImports(
        code,
        filePath,
        projectDir,
        await getLocalAdapter(),
      );

      assertEquals(result.imports.length, 0, "an out-of-project file must not be imported");
      assertEquals(result.missing.length, 1, "an out-of-project import must be rejected");
    } finally {
      stub.restore();
      await Deno.remove(rootDir, { recursive: true }).catch(() => undefined);
    }
  });

  it("rejects an .mdx import through a symlink outside the project directory", async () => {
    const stub = withStubContentProcessor();
    const rootDir = await makeTempDir({ prefix: "vf-import-parser-symlink-" });
    try {
      const projectDir = join(rootDir, "project");
      const filePath = join(projectDir, "pages/index.mdx");
      const externalDir = join(rootDir, "external");
      await Deno.mkdir(dirname(filePath), { recursive: true });
      await Deno.mkdir(externalDir, { recursive: true });
      await Deno.writeTextFile(join(externalDir, "secret.tsx"), `export default "private";`);
      await Deno.symlink(externalDir, join(projectDir, "linked"));
      const code = `import Secret from "../linked/secret.tsx";\n\n<Secret />\n`;
      await Deno.writeTextFile(filePath, code);

      const result = await parseLocalImports(
        code,
        filePath,
        projectDir,
        await getLocalAdapter(),
      );

      assertEquals(result.imports.length, 0, "a symlink escape must not be imported");
      assertEquals(result.missing.length, 1, "a symlink escape must be rejected");
    } finally {
      stub.restore();
      await Deno.remove(rootDir, { recursive: true }).catch(() => undefined);
    }
  });

  it("rejects compiled MDX aliases that escape the project directory", async () => {
    const stub = withStubContentProcessor();
    const rootDir = await makeTempDir({ prefix: "vf-import-parser-alias-boundary-" });
    try {
      const projectDir = join(rootDir, "project");
      const filePath = join(projectDir, "pages/index.mdx");
      await Deno.mkdir(dirname(filePath), { recursive: true });
      await Deno.writeTextFile(join(rootDir, "secret.tsx"), `export default "private";`);
      const code = `import Secret from "@/../secret.tsx";\n\n<Secret />\n`;

      const result = await parseLocalImports(code, filePath, projectDir, await getLocalAdapter());

      assertEquals(result.imports.length, 0, "an alias traversal must not be imported");
      assertEquals(result.missing.length, 1, "an alias traversal must be rejected");
    } finally {
      stub.restore();
      await Deno.remove(rootDir, { recursive: true }).catch(() => undefined);
    }
  });

  it("rejects compiled MDX aliases through symlinks outside the project directory", async () => {
    const stub = withStubContentProcessor();
    const rootDir = await makeTempDir({ prefix: "vf-import-parser-alias-symlink-" });
    try {
      const projectDir = join(rootDir, "project");
      const filePath = join(projectDir, "pages/index.mdx");
      const externalDir = join(rootDir, "external");
      await Deno.mkdir(dirname(filePath), { recursive: true });
      await Deno.mkdir(externalDir, { recursive: true });
      await Deno.writeTextFile(join(externalDir, "secret.tsx"), `export default "private";`);
      await Deno.symlink(externalDir, join(projectDir, "linked"));
      const code = `import Secret from "@/linked/secret.tsx";\n\n<Secret />\n`;

      const result = await parseLocalImports(code, filePath, projectDir, await getLocalAdapter());

      assertEquals(result.imports.length, 0, "an alias symlink escape must not be imported");
      assertEquals(result.missing.length, 1, "an alias symlink escape must be rejected");
    } finally {
      stub.restore();
      await Deno.remove(rootDir, { recursive: true }).catch(() => undefined);
    }
  });

  // Regression: containment validated the symlink's realPath target but then
  // returned the lexical path, so a link retargeted between the check and the
  // eventual readFile escaped the project (TOCTOU). The approved canonical path
  // is what must be recorded and read.
  it("returns the canonical path for an in-project symlinked import", async () => {
    const stub = withStubContentProcessor();
    const rootDir = await makeTempDir({ prefix: "vf-import-parser-canonical-" });
    try {
      const projectDir = join(rootDir, "project");
      const filePath = join(projectDir, "index.mdx");
      await Deno.mkdir(join(projectDir, "real"), { recursive: true });
      await Deno.writeTextFile(join(projectDir, "real/Child.tsx"), `export default () => null;`);
      await Deno.symlink(join(projectDir, "real"), join(projectDir, "linked"));
      const code = [
        `import Child from "./linked/Child.tsx";`,
        `import AliasChild from "@/linked/Child.tsx";`,
        ``,
        `<Child />`,
      ].join("\n");
      await Deno.writeTextFile(filePath, code);

      const result = await parseLocalImports(code, filePath, projectDir, await getLocalAdapter());

      const canonicalChild = await Deno.realPath(join(projectDir, "real/Child.tsx"));
      assertEquals(result.missing.length, 0, "an in-project symlink must resolve");
      assertEquals(result.imports.length, 2);
      for (const imp of result.imports) {
        assertEquals(
          imp.absolutePath,
          canonicalChild,
          "the recorded path must be the approved canonical path, not the symlinked one",
        );
        assertEquals(
          imp.requestedPath,
          join(projectDir, "linked/Child.tsx"),
          "the authored path must remain available for metadata",
        );
        assertEquals(imp.projectContained, true);
      }
      assertEquals(
        result.imports.some((imp) => imp.rewriteSpecifier?.startsWith("file://")),
        true,
        "the compiled file URL must remain available for the final import rewrite",
      );
    } finally {
      stub.restore();
      await Deno.remove(rootDir, { recursive: true }).catch(() => undefined);
    }
  });

  it("returns the canonical path for an in-project symlinked JSON alias", async () => {
    const rootDir = await makeTempDir({ prefix: "vf-import-parser-json-canonical-" });
    try {
      const projectDir = join(rootDir, "project");
      const filePath = join(projectDir, "pages/index.tsx");
      await Deno.mkdir(join(projectDir, "real"), { recursive: true });
      await Deno.writeTextFile(join(projectDir, "real/data.json"), `{ "safe": true }`);
      await Deno.symlink(join(projectDir, "real/data.json"), join(projectDir, "linked.json"));
      const code = [
        `import data from "@/linked.json" with { type: "json" };`,
        `export default data;`,
      ].join("\n");

      const result = await parseLocalImports(code, filePath, projectDir, await getLocalAdapter());

      assertEquals(result.missing.length, 0);
      assertEquals(result.imports.length, 1);
      assertEquals(
        result.imports[0]?.absolutePath,
        await Deno.realPath(join(projectDir, "real/data.json")),
      );
      assertEquals(result.imports[0]?.requestedPath, join(projectDir, "linked.json"));
      assertEquals(result.imports[0]?.projectContained, true);
    } finally {
      await Deno.remove(rootDir, { recursive: true }).catch(() => undefined);
    }
  });

  it("rejects a canonical target on another Windows drive", async () => {
    assertEquals(
      importParserInternals.isPathWithinProject("D:/external/secret.tsx", "C:/project"),
      false,
    );
  });

  it("treats POSIX backslashes as filename characters during containment", () => {
    if (Deno.build.os === "windows") return;
    assertEquals(
      importParserInternals.isPathWithinProject("/project/..\\secret.tsx", "/project"),
      true,
    );
  });

  it("allows drive-shaped directory names on POSIX during containment", () => {
    if (Deno.build.os === "windows") return;
    assertEquals(
      importParserInternals.isPathWithinProject("/project/C:/Child.tsx", "/project"),
      true,
    );
  });

  it("preserves POSIX backslashes while normalizing the project root", async () => {
    if (Deno.build.os === "windows") return;
    const rootDir = await makeTempDir({ prefix: "vf-import-parser-backslash-root-" });
    const projectDir = `${rootDir}/proj\\name`;
    try {
      await Deno.mkdir(projectDir, { recursive: true });
      await Deno.writeTextFile(
        `${projectDir}/Child.tsx`,
        "export default function Child() { return null; }",
      );

      const result = await parseLocalImports(
        'import Child from "@/Child.tsx"; export default Child;',
        `${projectDir}/page.tsx`,
        projectDir,
      );

      assertEquals(result.missing, []);
      assertEquals(result.imports[0]?.absolutePath, await Deno.realPath(`${projectDir}/Child.tsx`));
    } finally {
      await Deno.remove(rootDir, { recursive: true }).catch(() => undefined);
    }
  });

  it("rejects encoded separators in compiled file URLs", () => {
    assertEquals(importParserInternals.fileUrlToPath("file:///project/a%2Fb.tsx"), null);
  });

  it("dispatches file URLs through the captured string intrinsic", () => {
    const shadowed = new String("file:///project/Child.tsx") as unknown as string;
    Object.defineProperty(shadowed, "startsWith", {
      value: () => false,
    });

    assertEquals(importParserInternals.isFileUrlSpecifier(shadowed), true);
    assertEquals(importParserInternals.isFileUrlSpecifier("FILE:///project/Child.tsx"), true);
  });

  it("preserves backslashes in POSIX file URL paths", () => {
    if (Deno.build.os === "windows") return;
    assertEquals(
      importParserInternals.fileUrlToPath("file:///project/a%5Cb.tsx"),
      "/project/a\\b.tsx",
    );
  });

  it("preserves a Windows drive root for recursive relative imports", () => {
    assertEquals(
      importParserInternals.resolveRelative(
        "C:/project/components",
        "./Grandchild.tsx",
      ),
      "C:/project/components/Grandchild.tsx",
    );
    assertEquals(
      importParserInternals.resolveRelative(
        "C:/project/components",
        "../Grandchild.tsx",
      ),
      "C:/project/Grandchild.tsx",
    );
  });

  it("preserves POSIX backslashes when resolving recursive relative imports", async () => {
    if (Deno.build.os === "windows") return;
    const projectDir = await makeTempDir({ prefix: "vf-import-parser-relative-backslash-" });
    try {
      await Deno.writeTextFile(
        `${projectDir}/a\\b.tsx`,
        "export default function Child() { return null; }",
      );

      const result = await parseLocalImports(
        'import Child from "./a\\\\b.tsx"; export default Child;',
        `${projectDir}/page.tsx`,
        projectDir,
      );

      assertEquals(result.missing, []);
      assertEquals(result.imports[0]?.absolutePath, `${projectDir}/a\\b.tsx`);
    } finally {
      await Deno.remove(projectDir, { recursive: true }).catch(() => undefined);
    }
  });

  // Regression: symlinkSemantics was read as an inherited property, so a
  // marker inherited through the prototype chain (for example Object.prototype
  // pollution with "none") switched realPath() off and an in-project symlink
  // targeting a file outside the project was accepted. Only an own data
  // property is authority, as FSAdapterWrapper captures it.
  it("ignores an inherited symlink-free claim when validating containment", async () => {
    const stub = withStubContentProcessor();
    const rootDir = await makeTempDir({ prefix: "vf-import-parser-inherited-" });
    try {
      const projectDir = join(rootDir, "project");
      const filePath = join(projectDir, "pages/index.mdx");
      const externalDir = join(rootDir, "external");
      await Deno.mkdir(dirname(filePath), { recursive: true });
      await Deno.mkdir(externalDir, { recursive: true });
      await Deno.writeTextFile(join(externalDir, "secret.tsx"), `export default "private";`);
      await Deno.symlink(externalDir, join(projectDir, "linked"));
      const code = `import Secret from "@/linked/secret.tsx";\n\n<Secret />\n`;

      const localFs = (await getLocalAdapter()).fs;
      const pollutedFs = Object.create(
        { symlinkSemantics: "none" },
      ) as RuntimeAdapter["fs"];
      pollutedFs.stat = (path: string) => localFs.stat(path);
      pollutedFs.realPath = (path: string) => localFs.realPath!(path);
      const adapter = { fs: pollutedFs } as RuntimeAdapter;

      const result = await parseLocalImports(code, filePath, projectDir, adapter);

      assertEquals(result.imports.length, 0, "an inherited marker must not skip realPath");
      assertEquals(result.missing.length, 1, "the symlink escape must still be rejected");
    } finally {
      stub.restore();
      await Deno.remove(rootDir, { recursive: true }).catch(() => undefined);
    }
  });

  // Regression: an accepted import was classified from its canonical path, so
  // a stylesheet reached through an in-project symlink whose target carries no
  // .css suffix was processed as JavaScript instead of being registered for
  // HTML inclusion. The requested path names the type; the canonical path is
  // only what gets read.
  it("classifies a symlinked stylesheet from the requested path", async () => {
    const rootDir = await makeTempDir({ prefix: "vf-import-parser-css-classify-" });
    try {
      const projectDir = join(rootDir, "project");
      await Deno.mkdir(projectDir, { recursive: true });
      await Deno.writeTextFile(join(projectDir, "theme-generated"), `.theme { color: red; }`);
      await Deno.symlink(
        join(projectDir, "theme-generated"),
        join(projectDir, "theme.module.css"),
      );
      const filePath = join(projectDir, "pages/index.tsx");
      const code = `import "@/theme.module.css";\nexport default () => null;`;

      const result = await parseLocalImports(code, filePath, projectDir, await getLocalAdapter());

      assertEquals(result.missing.length, 0);
      assertEquals(result.imports.length, 0, "a stylesheet must not be treated as JavaScript");
      assertEquals(result.cssImports.length, 1, "the symlinked stylesheet must stay CSS");
      assertEquals(
        result.cssImports[0]?.absolutePath,
        await Deno.realPath(join(projectDir, "theme.module.css")),
        "the recorded path must still be the approved canonical target",
      );
      assertEquals(result.cssImports[0]?.requestedPath, join(projectDir, "theme.module.css"));
    } finally {
      await Deno.remove(rootDir, { recursive: true }).catch(() => undefined);
    }
  });

  // Regression: stripping trailing separators must preserve a portable Windows
  // drive root too: "C:/" must not become the drive-relative "C:", which
  // resolves against the current directory and breaks every @/ import of a
  // project mounted at a drive root.
  it("resolves compiled aliases when the project directory is a drive root", async () => {
    const adapter = {
      fs: {
        symlinkSemantics: "none" as const,
        resolveFile: (path: string) =>
          Promise.resolve(
            path === "components/Button.tsx" ? "C:/components/Button.tsx" : null,
          ),
      },
    } as unknown as RuntimeAdapter;
    const code = `import { Button } from "@/components/Button.tsx";\nexport default () => Button;`;

    const result = await parseLocalImports(code, "C:/pages/index.tsx", "C:/", adapter);

    assertEquals(result.missing.length, 0, "a drive-root @/ import must resolve");
    assertEquals(result.imports.length, 1);
    assertEquals(result.imports[0]?.absolutePath, "C:/components/Button.tsx");
  });

  it("preserves project-relative paths returned by symlink-free hosted adapters", async () => {
    const adapter = {
      fs: {
        symlinkSemantics: "none" as const,
        resolveFile: (path: string) =>
          Promise.resolve(path.endsWith("components/Button.tsx") ? "components/Button.tsx" : null),
      },
    } as unknown as RuntimeAdapter;
    const code = `import { Button } from "@/components/Button.tsx";\nexport default Button;`;

    const result = await parseLocalImports(
      code,
      "/workspace/project/app/page.tsx",
      "/workspace/project",
      adapter,
    );

    assertEquals(result.missing.length, 0);
    assertEquals(result.imports[0]?.absolutePath, "components/Button.tsx");
    assertEquals(result.imports[0]?.projectContained, true);
  });

  it("preserves hosted CSS module identity separately from its adapter read path", async () => {
    const adapter = {
      fs: {
        symlinkSemantics: "none" as const,
        resolveFile: (path: string) =>
          Promise.resolve(path === "theme.module.css" ? "theme.module.css" : null),
      },
    } as unknown as RuntimeAdapter;
    const code = `import styles from "@/theme.module.css";\nexport default styles.root;`;

    const result = await parseLocalImports(
      code,
      "/workspace/project/app/page.tsx",
      "/workspace/project",
      adapter,
    );

    assertEquals(result.missing.length, 0);
    assertEquals(result.cssImports[0]?.absolutePath, "theme.module.css");
    assertEquals(result.cssImports[0]?.requestedPath, "/workspace/project/theme.module.css");
    assertEquals(result.cssImports[0]?.projectContained, true);
  });

  it("preserves the lexical identity of hosted relative CSS imported from MDX", async () => {
    const stub = withStubContentProcessor();
    try {
      const adapter = {
        fs: {
          symlinkSemantics: "none" as const,
          resolveFile: (path: string) =>
            Promise.resolve(
              path.endsWith("components/theme.module.css") ? "components/theme.module.css" : null,
            ),
        },
      } as unknown as RuntimeAdapter;

      const result = await parseLocalImports(
        `import styles from "./theme.module.css";\n\n<div className={styles.root} />`,
        "/workspace/project/components/Post.mdx",
        "/workspace/project",
        adapter,
      );

      assertEquals(result.missing.length, 0);
      assertEquals(result.cssImports[0]?.absolutePath, "components/theme.module.css");
      assertEquals(
        result.cssImports[0]?.requestedPath,
        "/workspace/project/components/theme.module.css",
      );
    } finally {
      stub.restore();
    }
  });

  it("retains resolved filenames for compiled extensionless MDX imports", async () => {
    const stub = withStubContentProcessor();
    try {
      const adapter = {
        fs: {
          symlinkSemantics: "none" as const,
          resolveFile: (path: string) =>
            Promise.resolve(
              path.endsWith("components/Post")
                ? "components/Post.mdx"
                : path.endsWith("components/Card")
                ? "components/Card/index.tsx"
                : null,
            ),
        },
      } as unknown as RuntimeAdapter;

      const result = await parseLocalImports(
        [
          `import Post from "./Post";`,
          `import Card from "./Card";`,
          `export default [Post, Card];`,
        ].join("\n"),
        "/workspace/project/components/Page.mdx",
        "/workspace/project",
        adapter,
      );

      assertEquals(result.missing, []);
      assertEquals(
        result.imports.map(({ absolutePath, requestedPath, resolvedPath }) => ({
          absolutePath,
          requestedPath,
          resolvedPath,
        })),
        [
          {
            absolutePath: "components/Post.mdx",
            requestedPath: "/workspace/project/components/Post",
            resolvedPath: "/workspace/project/components/Post.mdx",
          },
          {
            absolutePath: "components/Card/index.tsx",
            requestedPath: "/workspace/project/components/Card",
            resolvedPath: "/workspace/project/components/Card/index.tsx",
          },
        ],
      );
    } finally {
      stub.restore();
    }
  });

  it("uses hosted alias resolution to retain extension and directory-index identity", async () => {
    const adapter = {
      fs: {
        symlinkSemantics: "none" as const,
        resolveFile: (path: string) =>
          Promise.resolve(
            path === "content/Post"
              ? "content/Post.mdx"
              : path === "content/Card"
              ? "content/Card/index.mdx"
              : null,
          ),
      },
    } as unknown as RuntimeAdapter;
    const code = [
      `import Post from "@/content/Post";`,
      `import Card from "@/content/Card";`,
      `export default [Post, Card];`,
    ].join("\n");

    const result = await parseLocalImports(
      code,
      "/workspace/project/app/page.tsx",
      "/workspace/project",
      adapter,
    );

    assertEquals(result.missing.length, 0);
    assertEquals(
      result.imports.map(({ absolutePath, requestedPath }) => ({ absolutePath, requestedPath })),
      [
        {
          absolutePath: "content/Post.mdx",
          requestedPath: "/workspace/project/content/Post.mdx",
        },
        {
          absolutePath: "content/Card/index.mdx",
          requestedPath: "/workspace/project/content/Card/index.mdx",
        },
      ],
    );
  });

  it("reports a canonicalization race as a missing import", async () => {
    const projectDir = "/workspace/project";
    const missing = Object.assign(new Error("removed during canonicalization"), { code: "ENOENT" });
    const adapter = {
      fs: {
        symlinkSemantics: "native" as const,
        resolveFile: () => Promise.resolve(`${projectDir}/components/Button.tsx`),
        realPath: (path: string) =>
          path === projectDir ? Promise.resolve(projectDir) : Promise.reject(missing),
      },
    } as unknown as RuntimeAdapter;
    const code = `import { Button } from "@/components/Button.tsx";\nexport default Button;`;

    const result = await parseLocalImports(code, `${projectDir}/app/page.tsx`, projectDir, adapter);

    assertEquals(result.imports.length, 0);
    assertEquals(result.missing.length, 1);
  });

  // Regression: stripping trailing separators turned a projectDir of "/" into
  // "", so the canonical check called realPath("") and every @/ import of a
  // root-mounted project failed, including files that exist inside it.
  it("resolves compiled MDX aliases when the project directory is the filesystem root", async () => {
    const stub = withStubContentProcessor();
    const rootDir = await makeTempDir({ prefix: "vf-import-parser-root-alias-" });
    try {
      const filePath = join(rootDir, "pages/index.mdx");
      await Deno.mkdir(dirname(filePath), { recursive: true });
      await Deno.writeTextFile(join(rootDir, "Badge.tsx"), `export const Badge = () => null;`);
      const aliasPath = join(rootDir, "Badge.tsx").replace(/^\/+/, "");
      const code = `import { Badge } from "@/${aliasPath}";\n\n<Badge />\n`;

      const result = await parseLocalImports(code, filePath, "/", await getLocalAdapter());

      assertEquals(result.missing.length, 0, "a root-mounted @/ import must resolve");
      assertEquals(result.imports.length, 1);
      assertEquals(
        result.imports[0]?.absolutePath,
        await Deno.realPath(join(rootDir, "Badge.tsx")),
      );
    } finally {
      stub.restore();
      await Deno.remove(rootDir, { recursive: true }).catch(() => undefined);
    }
  });

  // Regression: an extensionless specifier is the common shape in real MDX, and
  // the rewritten absolute URL carries no extension either. Resolving it with a
  // bare existence check reported a file that exists as a missing dependency.
  it("resolves an extensionless sibling an .mdx file imports", async () => {
    const stub = withStubContentProcessor();
    try {
      await withProject(
        {
          "components/snippet.mdx": `import Card from "./Card";\n\n<Card />\n`,
          "components/Card.tsx": `export default () => null;`,
        },
        async (projectDir) => {
          const adapter = await getLocalAdapter();
          const filePath = join(projectDir, "components/snippet.mdx");
          const result = await parseLocalImports(
            await Deno.readTextFile(filePath),
            filePath,
            projectDir,
            adapter,
          );

          assertEquals(result.missing.length, 0, "an existing file must not be reported missing");
          assertEquals(
            result.imports.some((imp) => imp.absolutePath.endsWith("components/Card.tsx")),
            true,
            "the extension ladder must find the sibling",
          );
        },
      );
    } finally {
      stub.restore();
    }
  });

  it("resolves a directory-index sibling an .mdx file imports", async () => {
    const stub = withStubContentProcessor();
    try {
      await withProject(
        {
          "components/snippet.mdx": `import { Ui } from "./ui";\n\n<Ui />\n`,
          "components/ui/index.tsx": `export const Ui = () => null;`,
        },
        async (projectDir) => {
          const adapter = await getLocalAdapter();
          const filePath = join(projectDir, "components/snippet.mdx");
          const result = await parseLocalImports(
            await Deno.readTextFile(filePath),
            filePath,
            projectDir,
            adapter,
          );

          assertEquals(result.missing.length, 0, "an existing file must not be reported missing");
          assertEquals(
            result.imports.some((imp) => imp.absolutePath.endsWith("components/ui/index.tsx")),
            true,
            "the index ladder must find the directory entry point",
          );
        },
      );
    } finally {
      stub.restore();
    }
  });

  it("resolves extensionless ESM and CommonJS server scripts", async () => {
    await withProject(
      {
        "app/page.ts": [
          `import "./helper";`,
          `import "./legacy";`,
          `import "./feature";`,
        ].join("\n"),
        "app/helper.mjs": `export const helper = true;`,
        "app/legacy.cjs": `exports.legacy = true;`,
        "app/feature/index.mjs": `export const feature = true;`,
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.ts");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.missing, []);
        assertEquals(
          result.imports.map(({ absolutePath }) => relative(projectDir, absolutePath)),
          ["app/helper.mjs", "app/legacy.cjs", "app/feature/index.mjs"],
        );
      },
    );
  });

  it("uses runtime extension precedence for extensionless project imports", async () => {
    await withProject(
      {
        "app/page.ts": `import "./helper";\nimport "@/lib/helper";`,
        "app/helper.json": `{}`,
        "app/helper.tsx": `export const helper = true;`,
        "lib/helper.json": `{}`,
        "lib/helper.tsx": `export const helper = true;`,
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.ts");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.missing, []);
        assertEquals(
          result.imports.map(({ absolutePath, resolvedPath }) =>
            relative(projectDir, resolvedPath ?? absolutePath)
          ),
          ["app/helper.tsx", "lib/helper.tsx"],
        );
      },
    );
  });

  it("resolves JavaScript specifiers to TypeScript source files", async () => {
    await withProject(
      {
        "app/page.ts": `import "./helper.js";\nimport "./view.js";`,
        "app/helper.ts": `export const helper = true;`,
        "app/view.tsx": `export const View = () => null;`,
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.ts");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.missing, []);
        assertEquals(
          result.imports.map(({ absolutePath }) => relative(projectDir, absolutePath)),
          ["app/helper.ts", "app/view.tsx"],
        );
      },
    );
  });

  it("does not apply source fallback to an absent CommonJS specifier", async () => {
    await withProject(
      {
        "app/page.ts": 'import "./helper.cjs";',
        "app/helper.tsx": "export const helper = true;",
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.ts");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.imports, []);
        assertEquals(result.missing.map(({ specifier }) => specifier), ["./helper.cjs"]);
      },
    );
  });

  it("falls back across supported source suffixes", async () => {
    await withProject(
      {
        "app/page.ts": 'import "./helper.jsx";',
        "app/helper.tsx": "export const helper = true;",
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.ts");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.missing, []);
        assertEquals(result.imports.map(({ absolutePath }) => relative(projectDir, absolutePath)), [
          "app/helper.tsx",
        ]);
      },
    );
  });

  it("does not resolve JavaScript specifiers to JSON or MDX assets", async () => {
    await withProject(
      {
        "app/page.ts": `import "./config.js";\nimport "@/content.js";`,
        "app/config.json": `{ "enabled": true }`,
        "content.mdx": `# Content`,
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "app/page.ts");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.imports, []);
        assertEquals(
          result.missing.map(({ specifier }) => specifier),
          ["./config.js", "@/content.js"],
        );
      },
    );
  });

  it("does not resolve compiled MDX JavaScript specifiers to JSON assets", async () => {
    const stub = withStubContentProcessor();
    try {
      await withProject(
        {
          "components/snippet.mdx": `import config from "./config.js";\n\n{config.enabled}`,
          "components/config.json": `{ "enabled": true }`,
        },
        async (projectDir) => {
          const adapter = await getLocalAdapter();
          const filePath = join(projectDir, "components/snippet.mdx");
          const result = await parseLocalImports(
            await Deno.readTextFile(filePath),
            filePath,
            projectDir,
            adapter,
          );

          assertEquals(result.imports, []);
          assertEquals(result.missing.map(({ specifier }) => specifier), ["./config.js"]);
        },
      );
    } finally {
      stub.restore();
    }
  });

  it("tracks a stylesheet an .mdx file imports relatively", async () => {
    const stub = withStubContentProcessor();
    try {
      await withProject(
        {
          "components/snippet.mdx": `import "./snippet.css";\n\n# Heading\n`,
          "components/snippet.css": `.snippet { color: red; }`,
        },
        async (projectDir) => {
          const adapter = await getLocalAdapter();
          const filePath = join(projectDir, "components/snippet.mdx");
          const result = await parseLocalImports(
            await Deno.readTextFile(filePath),
            filePath,
            projectDir,
            adapter,
          );

          assertEquals(result.missing.length, 0);
          assertEquals(result.imports.length, 0);
          assertEquals(
            result.cssImports.some((imp) => imp.absolutePath.endsWith("components/snippet.css")),
            true,
            "a relative stylesheet must be registered as a CSS import",
          );
        },
      );
    } finally {
      stub.restore();
    }
  });

  it("reports an .mdx sibling that does not exist as missing", async () => {
    const stub = withStubContentProcessor();
    try {
      await withProject(
        { "components/snippet.mdx": `import Child from "./Missing.tsx";\n\n<Child />\n` },
        async (projectDir) => {
          const adapter = await getLocalAdapter();
          const filePath = join(projectDir, "components/snippet.mdx");
          const result = await parseLocalImports(
            await Deno.readTextFile(filePath),
            filePath,
            projectDir,
            adapter,
          );

          assertEquals(result.imports.length, 0);
          assertEquals(result.missing.length, 1, "a dropped import must be reported, not silent");

          // The report reaches users verbatim in the "Component has missing
          // dependencies" build error, so it names what the author wrote, not
          // where the server happened to put the project.
          const missing = result.missing[0];
          assertEquals(missing?.specifier, "./Missing.tsx");
          assertEquals(
            `${missing?.specifier} ${missing?.reason}`.includes(projectDir),
            false,
            "a server path must not reach the user-facing report",
          );
          assertEquals(
            `${missing?.specifier} ${missing?.reason}`.includes("file://"),
            false,
            "an internal file URL must not reach the user-facing report",
          );
        },
      );
    } finally {
      stub.restore();
    }
  });

  it("handles an .mdx file with no imports", async () => {
    const stub = withStubContentProcessor();
    try {
      await withProject(
        { "components/plain.mdx": `# Heading\n\nJust prose, no imports.\n` },
        async (projectDir) => {
          const adapter = await getLocalAdapter();
          const filePath = join(projectDir, "components/plain.mdx");
          const result = await parseLocalImports(
            await Deno.readTextFile(filePath),
            filePath,
            projectDir,
            adapter,
          );

          assertEquals(result.missing.length, 0);
          assertEquals(result.imports.length, 0);
        },
      );
    } finally {
      stub.restore();
    }
  });

  // Dependency parsing runs on every render, including cache hits. Markdown
  // compiles to a fixed template whose only import is the bare JSX runtime, so
  // the answer is always "no dependencies" and the compile is pure cost.
  it("answers for a .md file without invoking the compiler", async () => {
    const stub = withStubContentProcessor();
    try {
      await withProject(
        { "content/post.md": `# Heading\n\nProse with a [link](https://example.com).\n` },
        async (projectDir) => {
          const adapter = await getLocalAdapter();
          const filePath = join(projectDir, "content/post.md");
          const result = await parseLocalImports(
            await Deno.readTextFile(filePath),
            filePath,
            projectDir,
            adapter,
          );

          assertEquals(result.imports.length, 0);
          assertEquals(result.cssImports.length, 0);
          assertEquals(result.missing.length, 0);
          assertEquals(stub.calls.length, 0, "Markdown must not be compiled to parse its imports");
        },
      );
    } finally {
      stub.restore();
    }
  });

  // Dependency parsing runs on every render, so an uncached compile per render
  // per MDX file is paid on every cache hit, recursively.
  it("compiles unchanged .mdx content once across repeated parses", async () => {
    const stub = withStubContentProcessor();
    try {
      await withProject(
        {
          "components/snippet.mdx": `import Card from "./Card.tsx";\n\n<Card />\n`,
          "components/Card.tsx": `export default () => null;`,
        },
        async (projectDir) => {
          const adapter = await getLocalAdapter();
          const filePath = join(projectDir, "components/snippet.mdx");
          const code = await Deno.readTextFile(filePath);

          const first = await parseLocalImports(code, filePath, projectDir, adapter);
          const second = await parseLocalImports(code, filePath, projectDir, adapter);

          assertEquals(stub.calls.length, 1, "a repeat parse must reuse the compiled output");
          assertEquals(first.imports.length, 1);
          assertEquals(second.imports.length, 1);
          assertEquals(second.imports[0]?.absolutePath, first.imports[0]?.absolutePath);

          // Edited content must never be answered from the previous compile.
          const edited = `import Other from "./Other.tsx";\n\n<Other />\n`;
          await Deno.writeTextFile(join(projectDir, "components/Other.tsx"), `export default 1;`);
          const third = await parseLocalImports(edited, filePath, projectDir, adapter);

          assertEquals(stub.calls.length, 2, "changed content must be compiled again");
          assertEquals(
            third.imports.some((imp) => imp.absolutePath.endsWith("components/Other.tsx")),
            true,
          );
        },
      );
    } finally {
      stub.restore();
    }
  });

  it("reports a cross-project import as missing with one clear reason", async () => {
    await withProject(
      {
        "pages/index.tsx":
          `import { Button } from "demo@1.0/@/components/Button";\nexport default () => Button;`,
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "pages/index.tsx");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.missing, [{
          specifier: "demo@1.0/@/components/Button",
          fromFile: filePath,
          reason: 'Cross-project import "demo@1.0/@/components/Button" is not supported. ' +
            "Copy the module into this project or install it as a package.",
        }]);
        assertEquals(result.unresolvedSpecifiers, []);
      },
    );
  });

  it("short-circuits .css and .json without invoking the compiler", async () => {
    await withProject({}, async (projectDir) => {
      const adapter = await getLocalAdapter();
      // Each source is invalid under the esbuild loader its extension selects,
      // so a file that lost its short circuit would reject instead of parsing.
      const sources: Record<string, string> = {
        "styles/globals.css": `.a { content: "unterminated`,
        "data/config.json": `{ "a": , }`,
      };

      for (const [file, source] of Object.entries(sources)) {
        const result = await parseLocalImports(source, join(projectDir, file), projectDir, adapter);
        assertEquals(result.imports.length, 0, "short-circuited files must never be compiled");
        assertEquals(result.missing.length, 0, "short-circuited files report no missing deps");
      }
    });
  });

  it("returns relative and alias JSON imports for cache materialization", async () => {
    await withProject(
      {
        "pages/index.tsx": [
          'import relativeData from "../data/relative.json" with { type: "json" };',
          'import aliasData from "@/data/alias.json" with { type: "json" };',
          "export default [relativeData, aliasData];",
        ].join("\n"),
        "data/relative.json": JSON.stringify({ source: "relative" }),
        "data/alias.json": JSON.stringify({ source: "alias" }),
      },
      async (projectDir) => {
        const adapter = await getLocalAdapter();
        const filePath = join(projectDir, "pages/index.tsx");
        const result = await parseLocalImports(
          await Deno.readTextFile(filePath),
          filePath,
          projectDir,
          adapter,
        );

        assertEquals(result.imports, [
          {
            specifier: "../data/relative.json",
            absolutePath: join(projectDir, "data/relative.json"),
          },
          {
            specifier: "@/data/alias.json",
            absolutePath: await Deno.realPath(join(projectDir, "data/alias.json")),
            requestedPath: join(projectDir, "data/alias.json"),
            resolvedPath: join(projectDir, "data/alias.json"),
            projectContained: true,
          },
        ]);
        assertEquals(result.missing, []);
      },
    );
  });
});
