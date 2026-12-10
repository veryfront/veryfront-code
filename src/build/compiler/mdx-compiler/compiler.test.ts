import "#veryfront/schemas/_test-setup.ts";
import "../../../transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import * as esbuild from "veryfront/extensions/bundler";
import { compileMDXFile } from "./compiler.ts";

describe(
  "build/compiler/mdx-compiler/compiler",
  { sanitizeOps: false, sanitizeResources: false },
  () => {
    afterAll(async () => {
      await esbuild.stop();
    });

    describe("compileMDXFile", () => {
      it("should compile a simple MDX file with frontmatter", async () => {
        const tmpDir = await Deno.makeTempDir();
        const outDir = `${tmpDir}/out`;
        await Deno.mkdir(outDir, { recursive: true });

        const filePath = `${tmpDir}/test.mdx`;
        const content = `---
title: Test Page
description: A test
---

# Hello World

This is content.`;
        await Deno.writeTextFile(filePath, content);

        try {
          const result = await compileMDXFile(filePath, content, {
            projectDir: tmpDir,
            outputDir: outDir,
            mode: "production",
          });
          assertExists(result.outputPath);
          assertEquals(result.frontmatter.title, "Test Page");
          assertEquals(result.frontmatter.description, "A test");
          assertEquals(
            result.imports,
            ["react/jsx-runtime"],
            "imports must list the compiled module's real specifiers",
          );
          // The emitted module's text is asserted in
          // tests/integration/build/compiler/mdx-compiler/compiler.test.ts —
          // reading it back requires a filesystem read that writeCompiledFile
          // offers no seam for (file-writer.ts holds a module-level
          // createFileSystem()).
        } finally {
          await Deno.remove(tmpDir, { recursive: true });
        }
      });

      it("should reject empty filePath", async () => {
        await assertRejects(
          () =>
            compileMDXFile("", "# content", {
              projectDir: "/tmp",
              outputDir: "/tmp/out",
              mode: "production",
            }),
          TypeError,
          "filePath must be a non-empty string",
        );
      });

      it("should reject invalid options", async () => {
        await assertRejects(
          () => compileMDXFile("/tmp/test.mdx", "# content", null as never),
          TypeError,
          "options must be an object",
        );
      });

      it("should reject invalid mode", async () => {
        await assertRejects(
          () =>
            compileMDXFile("/tmp/test.mdx", "# content", {
              projectDir: "/tmp",
              outputDir: "/tmp/out",
              mode: "invalid" as never,
            }),
          TypeError,
          'options.mode must be either "development" or "production"',
        );
      });

      it("should handle MDX without frontmatter", async () => {
        const tmpDir = await Deno.makeTempDir();
        const outDir = `${tmpDir}/out`;
        await Deno.mkdir(outDir, { recursive: true });

        const filePath = `${tmpDir}/no-fm.mdx`;
        const content = "# Just a heading\n\nSome text.";
        await Deno.writeTextFile(filePath, content);

        try {
          const result = await compileMDXFile(filePath, content, {
            projectDir: tmpDir,
            outputDir: outDir,
            mode: "production",
          });
          assertExists(result.outputPath);
          assertExists(result.frontmatter);
        } finally {
          await Deno.remove(tmpDir, { recursive: true });
        }
      });

      it("should handle MDX with export const variables", async () => {
        const tmpDir = await Deno.makeTempDir();
        const outDir = `${tmpDir}/out`;
        await Deno.mkdir(outDir, { recursive: true });

        const filePath = `${tmpDir}/exports.mdx`;
        const content = `export const title = "My Title"
export const layout = false

# Content here`;
        await Deno.writeTextFile(filePath, content);

        try {
          const result = await compileMDXFile(filePath, content, {
            projectDir: tmpDir,
            outputDir: outDir,
            mode: "production",
          });
          assertExists(result.frontmatter);
          assertEquals(result.frontmatter.title, "My Title");
          assertEquals(result.frontmatter.layout, false);
        } finally {
          await Deno.remove(tmpDir, { recursive: true });
        }
      });

      it("should compile a body that reads frontmatter", async () => {
        const tmpDir = await Deno.makeTempDir();
        const outDir = `${tmpDir}/out`;
        await Deno.mkdir(outDir, { recursive: true });

        const filePath = `${tmpDir}/faq.mdx`;
        const content = `---
title: Questions
---
export const badge = "new"

# {frontmatter.title} ({frontmatter.badge})`;
        await Deno.writeTextFile(filePath, content);

        try {
          const result = await compileMDXFile(filePath, content, {
            projectDir: tmpDir,
            outputDir: outDir,
            mode: "production",
          });
          assertExists(result.outputPath);
          assertEquals(result.frontmatter.title, "Questions");
          assertEquals(result.frontmatter.badge, "new");
        } finally {
          await Deno.remove(tmpDir, { recursive: true });
        }
      });
    });
  },
);
