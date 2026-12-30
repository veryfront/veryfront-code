import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { extractParams, resolveComponentPath } from "./component-resolver.ts";
import type { FileSystemAdapter } from "#veryfront/platform/adapters/base.ts";

function createMockFs(existingFiles: Set<string>): FileSystemAdapter {
  return {
    symlinkSemantics: "none",
    stat: async (path: string) => {
      if (existingFiles.has(path)) {
        return { isFile: true, isDirectory: false, size: 100 };
      }
      throw new Error("ENOENT");
    },
    readFile: async () => "",
    exists: async (path: string) => existingFiles.has(path),
  } as unknown as FileSystemAdapter;
}

describe("server/services/rsc/orchestrators/component-resolver", () => {
  describe("resolveComponentPath", () => {
    it("should resolve root page for index pathname", async () => {
      const fs = createMockFs(new Set(["/project/app/page.tsx"]));
      const result = await resolveComponentPath("/", "/project", fs);
      assertEquals(result, "/project/app/page.tsx");
    });

    it("should resolve root page for empty string", async () => {
      const fs = createMockFs(new Set(["/project/app/page.tsx"]));
      const result = await resolveComponentPath("", "/project", fs);
      assertEquals(result, "/project/app/page.tsx");
    });

    it("resolves the app directory's index file as the root page", async () => {
      const fs = createMockFs(new Set(["/project/app/index.tsx"]));
      for (const pathname of ["/", "", "/index"]) {
        assertEquals(
          await resolveComponentPath(pathname, "/project", fs),
          "/project/app/index.tsx",
        );
      }
    });

    it("resolves a page of its own named index", async () => {
      const page = "/project/app/index/page.tsx";
      for (const home of ["/project/app/page.tsx", "/project/app/index.tsx"]) {
        const fs = createMockFs(new Set([page, home]));
        assertEquals(await resolveComponentPath("/index", "/project", fs), page);
        assertEquals(await resolveComponentPath("/", "/project", fs), home);
      }
      const alone = createMockFs(new Set([page]));
      assertEquals(await resolveComponentPath("/index", "/project", alone), page);
      assertEquals(await resolveComponentPath("/", "/project", alone), null);
    });

    it("should resolve page in subdirectory", async () => {
      const fs = createMockFs(new Set(["/project/app/about/page.tsx"]));
      const result = await resolveComponentPath("/about", "/project", fs);
      assertEquals(result, "/project/app/about/page.tsx");
    });

    it("should resolve .mdx files first (higher priority)", async () => {
      const fs = createMockFs(
        new Set([
          "/project/app/docs/page.mdx",
          "/project/app/docs/page.tsx",
        ]),
      );
      const result = await resolveComponentPath("/docs", "/project", fs);
      assertEquals(result, "/project/app/docs/page.mdx");
    });

    it("should resolve .md files", async () => {
      const fs = createMockFs(new Set(["/project/app/readme/page.md"]));
      const result = await resolveComponentPath("/readme", "/project", fs);
      assertEquals(result, "/project/app/readme/page.md");
    });

    it("should resolve flat file pattern (e.g., app/about.tsx)", async () => {
      const fs = createMockFs(new Set(["/project/app/about.tsx"]));
      const result = await resolveComponentPath("/about", "/project", fs);
      assertEquals(result, "/project/app/about.tsx");
    });

    it("should return null when no matching file exists", async () => {
      const fs = createMockFs(new Set([]));
      const result = await resolveComponentPath("/nonexistent", "/project", fs);
      assertEquals(result, null);
    });

    it("should resolve .jsx files", async () => {
      const fs = createMockFs(new Set(["/project/app/legacy/page.jsx"]));
      const result = await resolveComponentPath("/legacy", "/project", fs);
      assertEquals(result, "/project/app/legacy/page.jsx");
    });

    it("should resolve .js files", async () => {
      const fs = createMockFs(new Set(["/project/app/simple/page.js"]));
      const result = await resolveComponentPath("/simple", "/project", fs);
      assertEquals(result, "/project/app/simple/page.js");
    });

    it("should strip leading slash from pathname", async () => {
      const fs = createMockFs(new Set(["/project/app/test/page.tsx"]));
      const result1 = await resolveComponentPath("/test", "/project", fs);
      const result2 = await resolveComponentPath("test", "/project", fs);
      assertEquals(result1, result2);
    });

    it("should strip _veryfront/rsc/render/ prefix", async () => {
      const fs = createMockFs(new Set(["/project/app/hello/page.tsx"]));
      const result = await resolveComponentPath("/_veryfront/rsc/render/hello", "/project", fs);
      assertEquals(result, "/project/app/hello/page.tsx");
    });

    it("should resolve nested paths", async () => {
      const fs = createMockFs(new Set(["/project/app/docs/api/v2/page.tsx"]));
      const result = await resolveComponentPath("/docs/api/v2", "/project", fs);
      assertEquals(result, "/project/app/docs/api/v2/page.tsx");
    });

    it("resolves routes from the configured app directory", async () => {
      const fs = createMockFs(new Set(["/project/frontend/about/page.tsx"]));
      const result = await resolveComponentPath("/about", "/project", fs, "frontend");
      assertEquals(result, "/project/frontend/about/page.tsx");
    });

    it("does not resolve routes from a configured app directory outside the project", async () => {
      const fs = createMockFs(new Set(["/sibling/app/page.tsx"]));
      const result = await resolveComponentPath("/", "/project", fs, "../sibling/app");
      assertEquals(result, null);
    });

    it("does not resolve with an adapter that lacks containment authority", async () => {
      const fs = createMockFs(new Set(["/project/app/page.tsx"]));
      delete (fs as { symlinkSemantics?: "none" }).symlinkSemantics;

      const result = await resolveComponentPath("/", "/project", fs);

      assertEquals(result, null);
    });

    it("keeps relative paths for a symlink-free virtual adapter", async () => {
      const fs = createMockFs(new Set(["app/page.tsx"]));

      const result = await resolveComponentPath("/", ".", fs);

      assertEquals(result, "app/page.tsx");
    });

    it("does not resolve a lexical route whose canonical target escapes the project", async () => {
      const fs = createMockFs(new Set(["/project/app/page.tsx"]));
      delete (fs as { symlinkSemantics?: "none" }).symlinkSemantics;
      fs.realPath = (path) =>
        Promise.resolve(path === "/project" ? "/canonical/project" : "/outside/page.tsx");

      const result = await resolveComponentPath("/", "/project", fs);

      assertEquals(result, null);
    });
  });

  describe("extractParams", () => {
    it("keeps pages as an address segment when the app root is the project", () => {
      const page = "/project/pages/[id]/page.tsx";
      assertEquals(extractParams("/pages/7", page, ".", "/project"), { id: "7" });
    });

    it("extracts empty optional catch-all params at the root and literal index at /index", () => {
      const page = "/project/app/(home)/[[...rest]]/page.tsx";
      assertEquals(extractParams("/", page), { rest: [] });
      assertEquals(extractParams("/index", page), { rest: ["index"] });
    });

    it("should return empty object", () => {
      assertEquals(extractParams("/test"), {});
    });

    it("should return empty object for any pathname", () => {
      assertEquals(extractParams("/foo/bar/baz"), {});
    });

    it("should return empty object for empty string", () => {
      assertEquals(extractParams(""), {});
    });
  });
});
