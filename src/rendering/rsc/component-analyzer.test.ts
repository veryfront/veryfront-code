import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { FileSystemAdapter } from "#veryfront/platform/adapters/base.ts";
import { toBase64Url } from "#veryfront/utils/path-utils.ts";
import { analyzeComponent, buildClientManifest } from "./component-analyzer.ts";

function createMockFs(files: Map<string, string>): FileSystemAdapter {
  const readFile = (path: string): Promise<string> => {
    const content = files.get(path);
    if (content === undefined) {
      return Promise.reject(new Error(`File not found: ${path}`));
    }
    return Promise.resolve(content);
  };

  return {
    symlinkSemantics: "none",
    readFile,
    writeFile: () => Promise.resolve(),
    exists: (path: string) => Promise.resolve(files.has(path)),
    stat: () => Promise.resolve({ isFile: true, isDirectory: false }),
    readDir: () => (async function* (): AsyncGenerator<never> {})(),
    remove: () => Promise.resolve(),
    mkdir: () => Promise.resolve(),
  } as unknown as FileSystemAdapter;
}

describe("rendering/rsc/component-analyzer", () => {
  describe("analyzeComponent", () => {
    it("should detect 'use client' directive with double quotes", async () => {
      const fs = createMockFs(
        new Map([
          [
            "/project/app/Button.tsx",
            `"use client";\nexport default function Button() { return <button/>; }`,
          ],
        ]),
      );

      const result = await analyzeComponent("/project/app/Button.tsx", fs);

      assertEquals(result.type, "client");
      assertEquals(result.hasUseClient, true);
      assertEquals(result.hasUseServer, false);
    });

    it("should detect 'use client' directive with single quotes", async () => {
      const fs = createMockFs(
        new Map([
          ["/project/app/Button.tsx", `'use client';\nexport default function Button() {}`],
        ]),
      );

      const result = await analyzeComponent("/project/app/Button.tsx", fs);

      assertEquals(result.type, "client");
      assertEquals(result.hasUseClient, true);
    });

    it("does not classify a directive after an import as client", async () => {
      const path = "/project/app/LateDirective.tsx";
      const fs = createMockFs(
        new Map([[path, `import \"./setup.ts\";\n'use client';\nexport default null;`]]),
      );

      const result = await analyzeComponent(path, fs);

      assertEquals(result.type, "server");
      assertEquals(result.hasUseClient, false);
    });

    it("does not classify a directive-like comment as client", async () => {
      const path = "/project/app/Comment.tsx";
      const fs = createMockFs(
        new Map([[path, `/*\n'use client';\n*/\nexport default null;`]]),
      );

      const result = await analyzeComponent(path, fs);

      assertEquals(result.type, "server");
      assertEquals(result.hasUseClient, false);
    });

    it("does not classify a directive-like template literal as client", async () => {
      const path = "/project/app/Template.tsx";
      const source = [
        "const marker = `",
        "'use client';",
        "`;",
        "export default null;",
      ].join("\n");
      const fs = createMockFs(
        new Map([[path, source]]),
      );

      const result = await analyzeComponent(path, fs);

      assertEquals(result.type, "server");
      assertEquals(result.hasUseClient, false);
    });

    it("should detect 'use server' directive", async () => {
      const fs = createMockFs(
        new Map([
          ["/project/app/action.ts", `"use server";\nexport async function doStuff() {}`],
        ]),
      );

      const result = await analyzeComponent("/project/app/action.ts", fs);

      assertEquals(result.type, "server");
      assertEquals(result.hasUseServer, true);
      assertEquals(result.hasUseClient, false);
    });

    it("should classify .client. files as client components", async () => {
      const fs = createMockFs(
        new Map([["/project/app/Counter.client.tsx", `export default function Counter() {}`]]),
      );

      const result = await analyzeComponent("/project/app/Counter.client.tsx", fs);

      assertEquals(result.type, "client");
      assertEquals(result.hasUseClient, false);
    });

    it("does not classify files as client from a parent directory name", async () => {
      const path = "/project/app/server.client.assets/Counter.tsx";
      const fs = createMockFs(
        new Map([[path, `export default function Counter() {}`]]),
      );

      const result = await analyzeComponent(path, fs);

      assertEquals(result.type, "server");
      assertEquals(result.hasUseClient, false);
    });

    it("should classify files without directives or .client. as server", async () => {
      const fs = createMockFs(
        new Map([["/project/app/Header.tsx", `export default function Header() {}`]]),
      );

      const result = await analyzeComponent("/project/app/Header.tsx", fs);

      assertEquals(result.type, "server");
      assertEquals(result.hasUseClient, false);
      assertEquals(result.hasUseServer, false);
    });

    it("should generate a PascalCase component ID from file name", async () => {
      const fs = createMockFs(
        new Map([["/project/app/my-component.tsx", `export default function MyComponent() {}`]]),
      );

      const result = await analyzeComponent("/project/app/my-component.tsx", fs);

      assertEquals(result.id, "MyComponent");
    });

    it("should use parent directory name for index files", async () => {
      const fs = createMockFs(
        new Map([["/project/app/sidebar/index.tsx", `export default function Sidebar() {}`]]),
      );

      const result = await analyzeComponent("/project/app/sidebar/index.tsx", fs);

      assertEquals(result.id, "Sidebar");
    });

    it("should extract export names from the file content", async () => {
      const fs = createMockFs(
        new Map([
          ["/project/app/utils.ts", `export function helper() {}\nexport const VALUE = 42;`],
        ]),
      );

      const result = await analyzeComponent("/project/app/utils.ts", fs);

      assertEquals(result.exports.includes("helper"), true);
      assertEquals(result.exports.includes("VALUE"), true);
    });

    it("should set filePath from the provided path", async () => {
      const fs = createMockFs(
        new Map([["/project/app/Widget.tsx", `export default function Widget() {}`]]),
      );

      const result = await analyzeComponent("/project/app/Widget.tsx", fs);

      assertEquals(result.filePath, "/project/app/Widget.tsx");
    });

    it("changes the client module content version when source changes", async () => {
      const path = "/project/app/Widget.tsx";
      const first = await analyzeComponent(
        path,
        createMockFs(new Map([[path, `'use client';\nexport const value = 1;`]])),
      );
      const second = await analyzeComponent(
        path,
        createMockFs(new Map([[path, `'use client';\nexport const value = 2;`]])),
      );

      assertEquals(typeof first.contentHash, "string");
      assertEquals(first.contentHash === second.contentHash, false);
    });

    it("should handle file with both use client and use server directives", async () => {
      const fs = createMockFs(
        new Map([
          [
            "/project/app/Mixed.tsx",
            `"use client";\n"use server";\nexport default function Mixed() {}`,
          ],
        ]),
      );

      const result = await analyzeComponent("/project/app/Mixed.tsx", fs);

      assertEquals(result.type, "client");
      assertEquals(result.hasUseClient, true);
      assertEquals(result.hasUseServer, true);
    });

    it("should strip .client and .server suffixes from component ID", async () => {
      const fs = createMockFs(
        new Map([["/project/app/Button.client.tsx", `export default function Button() {}`]]),
      );

      const result = await analyzeComponent("/project/app/Button.client.tsx", fs);

      assertEquals(result.id, "Button");
    });

    it("should handle underscore-separated file names for PascalCase", async () => {
      const fs = createMockFs(
        new Map([["/project/app/my_widget_component.tsx", `export default function Comp() {}`]]),
      );

      const result = await analyzeComponent("/project/app/my_widget_component.tsx", fs);

      assertEquals(result.id, "MyWidgetComponent");
    });
  });

  describe("buildClientManifest", () => {
    it("does not scan a configured app directory outside the project", async () => {
      let scanned = false;
      const fs = createMockFs(new Map());
      fs.readDir = () => {
        scanned = true;
        return (async function* () {})();
      };

      const manifest = await buildClientManifest("/project", "../sibling/app", fs);

      assertEquals(manifest.size, 0);
      assertEquals(scanned, false);
    });

    it("does not scan an in-project app symlink whose target escapes the project", async () => {
      let scanned = false;
      const fs = createMockFs(new Map());
      delete (fs as { symlinkSemantics?: "none" }).symlinkSemantics;
      fs.realPath = (path) =>
        Promise.resolve(path === "/project" ? "/canonical/project" : "/outside/app");
      fs.readDir = () => {
        scanned = true;
        return (async function* () {})();
      };

      const manifest = await buildClientManifest("/project", "app", fs);

      assertEquals(manifest.size, 0);
      assertEquals(scanned, false);
    });

    it("does not scan with an adapter that lacks containment authority", async () => {
      const filePath = "/project/app/Button.tsx";
      const fs = createMockFs(
        new Map([
          [filePath, `'use client';\nexport default function Button() {}`],
        ]),
      );
      delete (fs as { symlinkSemantics?: "none" }).symlinkSemantics;
      fs.readDir = (path) =>
        (async function* () {
          if (path === "/project/app") {
            yield { name: "Button.tsx", isFile: true, isDirectory: false, isSymlink: false };
          }
        })();

      const manifest = await buildClientManifest("/project", "app", fs);

      assertEquals(manifest.size, 0);
    });

    it("keeps relative paths for a symlink-free virtual adapter", async () => {
      const filePath = "app/Button.tsx";
      const fs = createMockFs(
        new Map([
          [filePath, `'use client';\nexport default function Button() {}`],
        ]),
      );
      const scannedPaths: string[] = [];
      fs.readDir = (path) =>
        (async function* () {
          scannedPaths.push(path);
          if (path === "app") {
            yield { name: "Button.tsx", isFile: true, isDirectory: false, isSymlink: false };
          }
        })();

      const manifest = await buildClientManifest(".", "app", fs);

      assertEquals(scannedPaths, ["app"]);
      assertEquals(manifest.get("app/Button.tsx")?.sourcePath, filePath);
      assertEquals(manifest.get("app/Button.tsx")?.rel, "app/Button.tsx");
    });

    it("keeps lexical manifest paths after canonical containment succeeds", async () => {
      const filePath = "/project/app/Button.tsx";
      const fs = createMockFs(
        new Map([
          [filePath, `'use client';\nexport default function Button() {}`],
        ]),
      );
      delete (fs as { symlinkSemantics?: "none" }).symlinkSemantics;
      fs.realPath = (path) =>
        Promise.resolve(path === "/project" ? "/canonical/project" : "/canonical/project/app");
      fs.readDir = (path) =>
        (async function* () {
          if (path === "/project/app") {
            yield { name: "Button.tsx", isFile: true, isDirectory: false, isSymlink: false };
          }
        })();

      const manifest = await buildClientManifest("/project", "app", fs);

      assertEquals(manifest.get("app/Button.tsx")?.sourcePath, filePath);
      assertEquals(manifest.get("app/Button.tsx")?.rel, "app/Button.tsx");
    });

    it("keeps components with the same filename distinct", async () => {
      const files = new Map([
        [
          "/project/app/admin/Button.tsx",
          `'use client';\nexport default function Button() { return null; }`,
        ],
        [
          "/project/app/shop/Button.tsx",
          `'use client';\nexport default function Button() { return null; }`,
        ],
      ]);
      const fs = createMockFs(files);
      fs.readDir = (path: string) =>
        (async function* () {
          if (path === "/project/app") {
            yield { name: "admin", isFile: false, isDirectory: true, isSymlink: false };
            yield { name: "shop", isFile: false, isDirectory: true, isSymlink: false };
            return;
          }
          if (path === "/project/app/admin" || path === "/project/app/shop") {
            yield { name: "Button.tsx", isFile: true, isDirectory: false, isSymlink: false };
          }
        })();

      const manifest = await buildClientManifest("/project", "app", fs);
      assertEquals([...manifest.keys()], ["app/admin/Button.tsx", "app/shop/Button.tsx"]);
      assertEquals(manifest.get("app/admin/Button.tsx")?.rel, "app/admin/Button.tsx");
      assertEquals(manifest.get("app/shop/Button.tsx")?.rel, "app/shop/Button.tsx");
    });

    it("keeps server components out of the client manifest", async () => {
      const files = new Map([
        [
          "/project/app/Widget.tsx",
          `'use client';\nexport default function Widget() { return null; }`,
        ],
        [
          "/project/app/Header.tsx",
          `export default function Header() { return null; }`,
        ],
      ]);
      const fs = createMockFs(files);
      fs.readDir = (path: string) =>
        (async function* () {
          if (path === "/project/app") {
            yield { name: "Widget.tsx", isFile: true, isDirectory: false, isSymlink: false };
            yield { name: "Header.tsx", isFile: true, isDirectory: false, isSymlink: false };
          }
        })();

      const manifest = await buildClientManifest("/project", "app", fs);

      assertEquals(manifest.size, 1, "only client components enter the client manifest");
      assertEquals(
        manifest.has("Header"),
        false,
        "server components must not be exposed on /_veryfront/fs",
      );

      const entry = manifest.get("app/Widget.tsx");
      assertExists(entry, "the client component is present in the manifest");
      assertEquals(entry.id, "app/Widget.tsx", "the manifest entry keeps the component id");
      assertEquals(entry.rel, "app/Widget.tsx", "the manifest entry records the relative path");
      assertEquals(
        entry.path,
        `/_veryfront/fs/${toBase64Url("/project/app/Widget.tsx")}`,
        "the manifest entry points at the filesystem module endpoint",
      );
      assertEquals(
        typeof entry.contentHash === "string" && entry.contentHash.length > 0,
        true,
        "the manifest entry carries a content version",
      );
      assertEquals(
        entry.exports.includes("default"),
        true,
        "the manifest entry records the component exports",
      );
    });
  });
});
