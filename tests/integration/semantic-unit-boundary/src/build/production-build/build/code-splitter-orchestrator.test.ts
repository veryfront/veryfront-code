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
import { walk } from "#std/fs";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "#veryfront/compat/path/index.ts";
import {
  makeTempDir,
  mkdir,
  readTextFile,
  remove,
  stat,
  writeTextFile,
} from "#veryfront/testing/deno-compat.ts";
import { stop } from "veryfront/extensions/bundler";
import { runtime } from "#veryfront/platform/adapters/registry.ts";
import { generatePreloadLinks } from "#veryfront/build/bundler/code-splitter/index.ts";
import { runCodeSplitting } from "#veryfront/build/production-build/build/code-splitter-orchestrator.ts";
import { generateManifest } from "#veryfront/build/production-build/manifest.ts";
import { generateServiceWorker } from "#veryfront/server/build-service-worker.ts";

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
        const chunks = join(outputDir, "_veryfront/chunks");
        for await (const entry of walk(chunks, { includeDirs: false })) {
          const content = await readTextFile(entry.path);
          for (let i = 1; i < files.length; i++) {
            assertEquals(content.includes(`PAGE_OUTPUT_${i}`), false, entry.path);
          }
        }
        for (const route of routes.slice(1)) {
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

    it("lists only chunk addresses that exist in the build output in the service worker", async () => {
      const projectDir = await makeTempDir({ prefix: "vf-split-sw-project-" });
      const outputDir = await makeTempDir({ prefix: "vf-split-sw-out-" });

      try {
        await writeTextFile(
          join(projectDir, "shared.ts"),
          "export const shared = 'shared module payload';\n",
        );
        await mkdir(join(projectDir, "pages"));
        const routes = ["index", "mail"].map((slug) => ({
          path: slug === "index" ? "/" : `/${slug}`,
          file: join(projectDir, "pages", `${slug}.tsx`),
          slug,
        }));
        for (const route of routes) {
          await writeTextFile(
            route.file,
            [
              `import { useState } from "react";`,
              `import { shared } from "../shared.ts";`,
              `export const hook = useState;`,
              `export default function Page() { return shared + " ${route.slug}"; }`,
            ].join("\n"),
          );
        }

        const { manifest: chunkManifest } = await runCodeSplitting(
          projectDir,
          outputDir,
          routes,
          true,
          false,
        );
        const serviceWorker = generateServiceWorker(generateManifest({
          routes,
          appRoutes: [],
          stats: { pages: 2, components: 0, chunks: 3, assets: 0, totalSize: 0, duration: 0 },
          enableSplitting: true,
          enablePrefetch: true,
          enableCompression: false,
          chunkManifest,
        }));

        const match = /STATIC_CACHE_URLS = (\[[\s\S]*?\]);/.exec(serviceWorker);
        const fixedUrls = [
          "/",
          "/sw.js",
          "/_veryfront/manifest.json",
          "/_veryfront/router.js",
          "/_veryfront/prefetch.js",
        ];
        const chunkUrls = (JSON.parse(match?.[1] ?? "[]") as string[])
          .filter((url) => !fixedUrls.includes(url));
        assertEquals(chunkUrls.length, 3, "both entries and the shared chunk are precached");

        const missing: string[] = [];
        for (const url of chunkUrls) {
          const exists = await stat(join(outputDir, url.slice(1))).then(
            (info) => info.isFile,
            () => false,
          );
          if (!exists) missing.push(url);
        }
        assertEquals(
          missing,
          [],
          "cache.addAll rejects the whole install when one address is missing",
        );
      } finally {
        await stop();
        await remove(projectDir, { recursive: true });
        await remove(outputDir, { recursive: true });
      }
    });
  });
});
