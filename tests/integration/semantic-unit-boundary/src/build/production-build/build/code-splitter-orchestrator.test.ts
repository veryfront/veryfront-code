// Relocated from src/build/production-build/build/code-splitter-orchestrator.test.ts.
//
// This case cannot be a colocated unit test: runCodeSplitting imports
// createCodeSplitter directly from #veryfront/build/bundler/index.ts, takes no
// splitter or factory parameter, and is not resolved through the contracts
// registry. There is no injectable seam, and splitter.split() drives real
// esbuild over on-disk entrypoints, so the temp project tree and the chunk
// output tree are unavoidable host effects. Every hermetic assertion (the
// disabled/dryRun/empty-routes early returns) stays in the unit file.
import "#veryfront/schemas/_test-setup.ts";
import { walk } from "#std/fs/walk";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "#veryfront/compat/path/index.ts";
import { makeTempDir, mkdir, remove, stat, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { stop } from "veryfront/extensions/bundler";
import { buildProduction } from "#veryfront/build/production-build/index.ts";
import { runtime } from "#veryfront/platform/adapters/registry.ts";
import { generatePreloadLinks } from "#veryfront/build/bundler/code-splitter/index.ts";
import { runCodeSplitting } from "#veryfront/build/production-build/build/code-splitter-orchestrator.ts";

describe("build/production-build/build/code-splitter-orchestrator", () => {
  describe("runCodeSplitting", () => {
    it("writes chunks only for browser pages", async () => {
      const projectDir = await makeTempDir({ prefix: "vf-page-output-" });
      const outputDir = join(projectDir, "dist");
      try {
        const files = [
          "index.tsx",
          "sample.test.tsx",
          "sample.spec.tsx",
          "_app.tsx",
          "_parts/note.tsx",
        ];
        await mkdir(join(projectDir, "pages/_parts"), { recursive: true });
        for (const [i, file] of files.entries()) {
          await writeTextFile(
            join(projectDir, "pages", file),
            `export default function Page() { return "PAGE_OUTPUT_${i}"; }`,
          );
        }
        const routes = files.map((file) => ({
          path: "/" + file.replace(/\.tsx$/, ""),
          slug: file.replace(/\.tsx$/, ""),
          file: join(projectDir, "pages", file),
        }));
        const result = await runCodeSplitting(projectDir, outputDir, routes, true, false);
        assertEquals(Object.keys(result.manifest!.routes), ["/index"]);
        for await (const entry of Deno.readDir(join(outputDir, "_veryfront/chunks"))) {
          if (!entry.isFile) continue;
          const code = await Deno.readTextFile(join(outputDir, "_veryfront/chunks", entry.name));
          for (let i = 1; i < files.length; i++) {
            assertEquals(code.includes(`PAGE_OUTPUT_${i}`), false);
          }
        }
        const dist = join(projectDir, "site");
        const stats = await buildProduction({
          projectDir,
          outputDir: dist,
          enableCompression: false,
        });
        assertEquals(stats.ssgPaths, ["/"]);
        for await (const entry of walk(dist, { includeDirs: false })) {
          const content = await Deno.readTextFile(entry.path);
          for (let i = 1; i < files.length; i++) {
            assertEquals(content.includes(`PAGE_OUTPUT_${i}`), false, entry.name);
          }
        }
        const published = await Deno.readTextFile(join(dist, "_veryfront/manifest.json")) +
          await Deno.readTextFile(join(dist, "sw.js"));
        const html = await Deno.readTextFile(join(dist, "index.html"));
        assertEquals(html.includes('rel="modulepreload" href="/_veryfront/chunks/index.js"'), true);
        for (const route of routes.slice(1)) {
          assertEquals(published.includes(route.slug), false);
          assertEquals(html.includes(route.slug), false);
          assertEquals(generatePreloadLinks(result.manifest!, route.path), "");
        }
      } finally {
        await stop();
        await remove(projectDir, { recursive: true });
      }
    });

    it("only splits the source selected for a route", async () => {
      const projectDir = await makeTempDir({ prefix: "vf-router-output-" });
      try {
        await mkdir(join(projectDir, "app/about"), { recursive: true });
        await mkdir(join(projectDir, "pages"));
        for (
          const file of ["app/layout.tsx", "app/page.tsx", "app/about/page.tsx", "pages/about.tsx"]
        ) {
          await writeTextFile(
            join(projectDir, file),
            '"use client"; export default function Page() { return "About"; }',
          );
        }
        const adapter = await runtime.get();
        for (const router of ["app", undefined] as const) {
          const result = await runCodeSplitting(
            projectDir,
            join(projectDir, "dist"),
            [{ path: "/about", slug: "about", file: join(projectDir, "pages/about.tsx") }],
            true,
            false,
            { adapter, config: { router } },
          );
          assertEquals(result, { manifest: null, chunks: 0 });
        }
      } finally {
        await stop();
        await remove(projectDir, { recursive: true });
      }
    });

    it("omits server components when pages use the app directory", async () => {
      const projectDir = await makeTempDir({ prefix: "vf-app-output-" });
      try {
        await mkdir(join(projectDir, "app"), { recursive: true });
        await writeTextFile(
          join(projectDir, "app/mail.tsx"),
          'export default function Mail() { return "APP_SERVER_OUTPUT"; }',
        );
        const result = await runCodeSplitting(
          projectDir,
          join(projectDir, "dist"),
          [{
            path: "/mail",
            slug: "mail",
            file: join(projectDir, "app/mail.tsx"),
          }],
          true,
          false,
          { adapter: await runtime.get(), config: { directories: { pages: "app" } } },
        );
        assertEquals(result, { manifest: null, chunks: 0 });
      } finally {
        await stop();
        await remove(projectDir, { recursive: true });
      }
    });

    it("leaves missing pages for the rendering stage", async () => {
      const projectDir = await makeTempDir({ prefix: "vf-missing-page-" });
      try {
        const result = await runCodeSplitting(
          projectDir,
          join(projectDir, "dist"),
          [{
            path: "/missing",
            slug: "missing",
            file: join(projectDir, "pages/missing.tsx"),
          }],
          true,
          false,
        );
        assertEquals(result, { manifest: null, chunks: 0 });
      } finally {
        await stop();
        await remove(projectDir, { recursive: true });
      }
    });

    it("splits routes into the chunk output tree", async () => {
      const projectDir = await makeTempDir({ prefix: "vf-split-orchestrator-project-" });
      const outputDir = await makeTempDir({ prefix: "vf-split-orchestrator-out-" });

      try {
        await mkdir(join(projectDir, "app/blog"), { recursive: true });
        await writeTextFile(
          join(projectDir, "app/shared.ts"),
          "export const shared = 'shared module payload';\n",
        );
        const postFile = join(projectDir, "app/blog/post.tsx");
        await writeTextFile(
          postFile,
          [
            `"use client";`,
            `import { shared } from "../shared.ts";`,
            `export default function Post() { return shared + " post"; }`,
          ].join("\n"),
        );
        const aboutFile = join(projectDir, "app/about.tsx");
        await writeTextFile(
          aboutFile,
          [
            `"use client";`,
            `import { shared } from "./shared.ts";`,
            `export default function About() { return shared + " about"; }`,
          ].join("\n"),
        );

        const result = await runCodeSplitting(
          projectDir,
          outputDir,
          [
            { path: "/blog/post", file: postFile, slug: "blog/post" },
            { path: "/about", file: aboutFile, slug: "about" },
          ],
          true,
          false,
        );

        assertEquals(result.manifest !== null, true, "the splitter manifest is returned");
        const entryStat = await stat(join(outputDir, "_veryfront/chunks/blog-post.js"));
        assertEquals(
          entryStat.isFile,
          true,
          "nested slugs are flattened with dashes under _veryfront/chunks",
        );
        const siblingStat = await stat(join(outputDir, "_veryfront/chunks/about.js"));
        assertEquals(
          siblingStat.isFile,
          true,
          "every requested route is compiled under the chunk output tree",
        );
        assertEquals(result.chunks, 3, "chunk count is entries plus shared chunks");
      } finally {
        await stop();
        await remove(projectDir, { recursive: true });
        await remove(outputDir, { recursive: true });
      }
    });
  });
});
