import "#veryfront/schemas/_test-setup.ts";
/**
 * Tests for SSR VF Modules plugin.
 *
 * This plugin resolves /_vf_modules/ paths to framework source files,
 * transforms them, and rewrites imports to ensure consistent React instances.
 *
 * @see ssr-vf-modules.ts
 */

import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { join } from "#veryfront/compat/path/index.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { buildReactUrl, getReactImportMap } from "../../import-rewriter/url-builder.ts";
import {
  resolveInternalModuleTarget,
  resolveInternalModuleUrl,
  resolveVeryfrontModuleUrl,
} from "../../veryfront-module-urls.ts";
import { ssrVfModulesPlugin } from "./ssr-vf-modules.ts";
import {
  _testExports,
  cacheTransformedCode,
  frameworkFileCache,
  frameworkFileTransformFlight,
  frameworkTransformFlight,
  transformFrameworkSource,
  transformingFiles,
  veryfrontTransformCache,
} from "./ssr-vf-modules/index.ts";
import type { TransformContext } from "../types.ts";

const { findVfModuleImports, findRelativeImports, FRAMEWORK_ROOT, EMBEDDED_SRC_DIR, EXTENSIONS } =
  _testExports;

// esbuild starts a child process that lives across tests, so we disable sanitizers here;
// see src/transforms/pipeline/stages/ssr-vf-modules/transform.test.ts.
describe("ssr-vf-modules", { sanitizeOps: false, sanitizeResources: false }, () => {
  describe("findVfModuleImports", () => {
    it("finds single /_vf_modules/ import", async () => {
      const code =
        `import { Head } from "/_vf_modules/_veryfront/react/components/Head.js?ssr=true";`;
      const imports = await findVfModuleImports(code);
      assertEquals(imports, ["/_vf_modules/_veryfront/react/components/Head.js?ssr=true"]);
    });

    it("finds multiple /_vf_modules/ imports", async () => {
      const code = `
        import { Head } from "/_vf_modules/_veryfront/react/components/Head.js?ssr=true";
        import { Router } from "/_vf_modules/_veryfront/react/router/index.js?ssr=true";
        import { something } from "other-package";
      `;
      const imports = await findVfModuleImports(code);
      assertEquals(imports.length, 2);
      assertEquals(
        imports.includes("/_vf_modules/_veryfront/react/components/Head.js?ssr=true"),
        true,
      );
      assertEquals(
        imports.includes("/_vf_modules/_veryfront/react/router/index.js?ssr=true"),
        true,
      );
    });

    it("deduplicates repeated imports", async () => {
      const code = `
        import { Head } from "/_vf_modules/_veryfront/react/components/Head.js";
        import { Head as H2 } from "/_vf_modules/_veryfront/react/components/Head.js";
      `;
      const imports = await findVfModuleImports(code);
      assertEquals(imports.length, 1);
    });

    it("returns empty array for code without /_vf_modules/ imports", async () => {
      const code = `
        import React from "react";
        import { something } from "./local";
      `;
      const imports = await findVfModuleImports(code);
      assertEquals(imports, []);
    });

    it("handles single quotes", async () => {
      const code = `import { Head } from '/_vf_modules/_veryfront/react/components/Head.js';`;
      const imports = await findVfModuleImports(code);
      assertEquals(imports.length, 1);
    });

    it("finds file:///_vf_modules imports", async () => {
      const code =
        `import { usePageContext } from "file:///_vf_modules/_veryfront/react/runtime/core.js?ssr=true";`;
      const imports = await findVfModuleImports(code);
      assertEquals(imports, ["file:///_vf_modules/_veryfront/react/runtime/core.js?ssr=true"]);
    });

    it("ignores string literals without from keyword", async () => {
      // The literal carries the framework prefix, so only the import-vs-string
      // distinction can reject it - not the prefix filter.
      const code = `const path = "/_vf_modules/_veryfront/react/components/Head.js";`;
      const imports = await findVfModuleImports(code);
      assertEquals(imports, [], "a plain string constant is not an import");
    });
  });

  describe("findRelativeImports", () => {
    it("finds from-style relative imports", async () => {
      const code = `
        import { foo } from "./foo.js";
        import { bar } from "../bar.js";
      `;
      const imports = await findRelativeImports(code);
      assertEquals(imports.length, 2);
      assertEquals(imports.includes("./foo.js"), true);
      assertEquals(imports.includes("../bar.js"), true);
    });

    it("finds side-effect relative imports (no from keyword)", async () => {
      const code = `import "./polyfills.js";`;
      const imports = await findRelativeImports(code);
      assertEquals(imports, ["./polyfills.js"]);
    });

    it("finds deeply nested side-effect imports like dnt polyfills", async () => {
      const code = `import "../../../_dnt.polyfills.js";`;
      const imports = await findRelativeImports(code);
      assertEquals(imports, ["../../../_dnt.polyfills.js"]);
    });

    it("finds both from and side-effect imports in the same code", async () => {
      const code = `
        import "../../../_dnt.polyfills.js";
        import { shims } from "./_dnt.shims.js";
        import "./setup.js";
      `;
      const imports = await findRelativeImports(code);
      assertEquals(imports.length, 3);
      assertEquals(imports.includes("../../../_dnt.polyfills.js"), true);
      assertEquals(imports.includes("./_dnt.shims.js"), true);
      assertEquals(imports.includes("./setup.js"), true);
    });

    it("deduplicates across from and side-effect patterns", async () => {
      const code = `
        import "./shared.js";
        import { x } from "./shared.js";
      `;
      const imports = await findRelativeImports(code);
      assertEquals(imports.length, 1);
      assertEquals(imports[0], "./shared.js");
    });

    it("ignores non-relative side-effect imports", async () => {
      const code = `
        import "some-bare-module";
        import "@scope/package";
      `;
      const imports = await findRelativeImports(code);
      assertEquals(imports, []);
    });

    it("handles single quotes in side-effect imports", async () => {
      const code = `import '../polyfills.js';`;
      const imports = await findRelativeImports(code);
      assertEquals(imports, ["../polyfills.js"]);
    });
  });

  describe("plugin condition", () => {
    it("only runs for SSR target", () => {
      const ssrCtx = { target: "ssr" } as TransformContext;
      const browserCtx = { target: "browser" } as TransformContext;

      assertEquals(ssrVfModulesPlugin.condition?.(ssrCtx), true);
      assertEquals(ssrVfModulesPlugin.condition?.(browserCtx), false);
    });
  });

  describe("plugin transform", () => {
    it("returns unchanged code when no /_vf_modules/ imports", async () => {
      const code = `import React from "react"; export default function App() { return null; }`;
      const ctx = {
        code,
        target: "ssr",
        projectDir: "/tmp/test-project",
        reactVersion: REACT_DEFAULT_VERSION,
      } as TransformContext;

      const result = await ssrVfModulesPlugin.transform(ctx);
      assertEquals(result, code);
    });

    it("keeps unrelated UI and schema modules out of a cold chat render", async () => {
      const modules = new Set<string>();
      const result = await ssrVfModulesPlugin.transform({
        code: 'import { Chat, useAppAgent } from "/_vf_modules/_veryfront/chat/index.js?ssr=true";',
        target: "ssr",
        projectDir: join(FRAMEWORK_ROOT, `cold-chat-${crypto.randomUUID()}`),
        reactVersion: REACT_DEFAULT_VERSION,
        onProgress({ phase, filePath }) {
          if (phase === "framework:module-transformed" && filePath) {
            modules.add(filePath.replaceAll("\\", "/"));
          }
        },
      } as TransformContext);

      assertStringIncludes(result, "file://");
      const includes = (path: string) => [...modules].some((file) => file.endsWith(path));
      // The SSR transform follows every re-export, even for named imports.
      assertEquals(includes("/react/components/ui/avatar.tsx"), true);
      assertEquals(includes("/react/components/ui/button.tsx"), true);
      assertEquals(includes("/schemas/define.ts"), true);
      assertEquals(includes("/react/components/ui/index.ts"), false);
      assertEquals(includes("/schemas/index.ts"), false);
    });

    it("rewrites shared framework imports correctly under concurrent SSR transforms", async () => {
      frameworkFileCache.clear();
      veryfrontTransformCache.clear();
      transformingFiles.clear();

      const code =
        `import { usePageContext } from "file:///_vf_modules/_veryfront/react/runtime/core.js?ssr=true";`;

      const createCtx = () =>
        ({
          code,
          target: "ssr",
          projectDir: "/tmp/test-project",
          reactVersion: REACT_DEFAULT_VERSION,
        }) as TransformContext;

      const [left, right] = await Promise.all([
        ssrVfModulesPlugin.transform(createCtx()),
        ssrVfModulesPlugin.transform(createCtx()),
      ]);

      assertStringIncludes(left, "file://");
      assertStringIncludes(right, "file://");
      assertEquals(
        left.includes("file:///_vf_modules/_veryfront/react/runtime/core.js?ssr=true"),
        false,
      );
      assertEquals(
        right.includes("file:///_vf_modules/_veryfront/react/runtime/core.js?ssr=true"),
        false,
      );
      assertEquals(frameworkTransformFlight.size, 0);
    });

    it("keeps shared framework work alive for an active render", async () => {
      const firstController = new AbortController();
      const secondController = new AbortController();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const firstProgress: string[] = [];
      const secondProgress: string[] = [];
      let executions = 0;
      let sharedSignalAborted = false;
      let reportProgress!: (event: { phase: string }) => void;
      const key = `framework-cancellation-${crypto.randomUUID()}`;

      const first = _testExports.runFrameworkTransformFlight(
        key,
        async (abortSignal, publishProgress) => {
          executions++;
          reportProgress = publishProgress;
          abortSignal.addEventListener("abort", () => sharedSignalAborted = true, {
            once: true,
          });
          started.resolve();
          await release.promise;
          abortSignal.throwIfAborted();
          return "transformed";
        },
        {
          abortSignal: firstController.signal,
          onProgress: (event) => firstProgress.push(event.phase),
        },
      );
      await started.promise;

      const second = _testExports.runFrameworkTransformFlight(
        key,
        () => {
          executions++;
          return Promise.resolve("unexpected second execution");
        },
        {
          abortSignal: secondController.signal,
          onProgress: (event) => secondProgress.push(event.phase),
        },
      );
      reportProgress({ phase: "framework:test-shared" });

      firstController.abort(new DOMException("first render canceled", "AbortError"));
      await assertRejects(() => first, DOMException, "first render canceled");
      assertEquals(sharedSignalAborted, false);

      reportProgress({ phase: "framework:test-follower" });
      release.resolve();
      assertEquals(await second, "transformed");
      assertEquals(executions, 1);
      assertEquals(firstProgress, ["framework:test-shared"]);
      assertEquals(secondProgress, ["framework:test-shared", "framework:test-follower"]);
      assertEquals(frameworkTransformFlight.size, 0);
    });

    it("cancels orphaned framework work after its last render detaches", async () => {
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const sharedAborted = Promise.withResolvers<unknown>();
      const abortReason = new DOMException("last render canceled", "AbortError");

      const pending = _testExports.runFrameworkTransformFlight(
        `framework-orphan-${crypto.randomUUID()}`,
        (abortSignal) => {
          started.resolve();
          return new Promise<string>((_resolve, reject) => {
            abortSignal.addEventListener("abort", () => {
              sharedAborted.resolve(abortSignal.reason);
              reject(abortSignal.reason);
            }, { once: true });
          });
        },
        { abortSignal: controller.signal },
      );
      await started.promise;

      controller.abort(abortReason);
      const error = await assertRejects(() => pending);
      assertEquals(error, abortReason);
      assertEquals(await sharedAborted.promise, abortReason);
    });

    it("does not attach a new render to an aborted framework flight", async () => {
      const key = `framework-aborted-flight-${crypto.randomUUID()}`;
      const firstController = new AbortController();
      const firstStarted = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<string>();
      const abortReason = new DOMException("first render canceled", "AbortError");
      let replacementExecutions = 0;
      let replacement: Promise<string> | undefined;

      const first = _testExports.runFrameworkTransformFlight(
        key,
        (abortSignal) =>
          frameworkFileTransformFlight.do(key, () => {
            firstStarted.resolve();
            abortSignal.addEventListener("abort", () => {
              replacement = _testExports.runFrameworkTransformFlight(
                key,
                () =>
                  frameworkFileTransformFlight.do(key, () => {
                    replacementExecutions++;
                    return Promise.resolve("fresh transform");
                  }),
                {},
              );
            }, { once: true });
            return releaseFirst.promise;
          }),
        { abortSignal: firstController.signal },
      );
      await firstStarted.promise;
      firstController.abort(abortReason);
      assertEquals(await assertRejects(() => first), abortReason);

      try {
        assertEquals(replacementExecutions, 1);
        assertEquals(await replacement!, "fresh transform");
      } finally {
        releaseFirst.resolve("stale transform");
        await replacement?.catch(() => {});
      }
    });
  });

  describe("React URL consistency", () => {
    it("uses canonical React URLs with deps=csstype", () => {
      const reactUrls = getReactImportMap(REACT_DEFAULT_VERSION);

      // Verify URLs include deps=csstype for type consistency
      const reactUrl = reactUrls["react"];
      const reactDomUrl = reactUrls["react-dom"];
      assertEquals(typeof reactUrl, "string", "react URL should be defined");
      assertEquals(typeof reactDomUrl, "string", "react-dom URL should be defined");
      assertStringIncludes(reactUrl!, "deps=csstype");
      assertStringIncludes(reactDomUrl!, "deps=csstype");
      assertStringIncludes(reactDomUrl!, "external=react");
    });

    it("buildReactUrl generates consistent URLs", () => {
      const url1 = buildReactUrl("react", "19.1.1");
      const url2 = buildReactUrl("react", "19.1.1");

      assertEquals(url1, url2);
      assertStringIncludes(url1, "deps=csstype");
    });

    it("React subpaths include external=react", () => {
      const jsxRuntime = buildReactUrl("react", "19.1.1", "/jsx-runtime", true);
      assertStringIncludes(jsxRuntime, "external=react");
      assertStringIncludes(jsxRuntime, "/jsx-runtime");
    });
  });

  describe("FRAMEWORK_ROOT", () => {
    it("points to valid directory", async () => {
      const fs = createFileSystem();
      const srcExists = await fs.exists(`${FRAMEWORK_ROOT}/src`);
      assertEquals(srcExists, true, `FRAMEWORK_ROOT/src should exist at ${FRAMEWORK_ROOT}/src`);
    });

    it("contains expected framework files", async () => {
      const fs = createFileSystem();

      const headExists = await fs.exists(`${FRAMEWORK_ROOT}/src/react/components/Head.tsx`);
      assertEquals(headExists, true, "Head.tsx should exist");

      const routerExists = await fs.exists(`${FRAMEWORK_ROOT}/src/react/router/index.tsx`);
      assertEquals(routerExists, true, "router/index.tsx should exist");
    });
  });

  describe("EXTENSIONS", () => {
    it("includes all TypeScript and JavaScript extensions", () => {
      assertEquals(EXTENSIONS.includes(".tsx"), true);
      assertEquals(EXTENSIONS.includes(".ts"), true);
      assertEquals(EXTENSIONS.includes(".jsx"), true);
      assertEquals(EXTENSIONS.includes(".js"), true);
    });

    it("prefers TypeScript over JavaScript", () => {
      const tsxIndex = EXTENSIONS.indexOf(".tsx");
      const jsIndex = EXTENSIONS.indexOf(".js");
      assertEquals(tsxIndex < jsIndex, true, ".tsx should be tried before .js");
    });
  });

  describe("REACT_DEFAULT_VERSION", () => {
    it("is a valid semver version", () => {
      const semverPattern = /^\d+\.\d+\.\d+$/;
      assertEquals(semverPattern.test(REACT_DEFAULT_VERSION), true);
    });

    it("is React 19.x", () => {
      assertEquals(REACT_DEFAULT_VERSION.startsWith("19."), true);
    });
  });
});

// esbuild starts a child process that lives across tests, so we disable sanitizers here;
// see src/transforms/pipeline/stages/ssr-vf-modules/transform.test.ts.
describe("ssr-vf-modules integration", { sanitizeOps: false, sanitizeResources: false }, () => {
  it("resolves Head.tsx from /_vf_modules/ path", async () => {
    const fs = createFileSystem();
    const { resolveFrameworkFile } = _testExports;

    const result = await resolveFrameworkFile(
      "/_vf_modules/_veryfront/react/components/Head.js?ssr=true",
      fs,
    );

    assertEquals(result !== null, true, "Should resolve Head.tsx");
    assertStringIncludes(result!.sourcePath, "Head.tsx");
    assertStringIncludes(result!.content, "../runtime/core.ts");
  });

  it("resolves router index from /_vf_modules/ path", async () => {
    const fs = createFileSystem();
    const { resolveFrameworkFile } = _testExports;

    const result = await resolveFrameworkFile(
      "/_vf_modules/_veryfront/react/router/index.js?ssr=true",
      fs,
    );

    assertEquals(result !== null, true, "Should resolve router/index.ts");
    assertStringIncludes(result!.sourcePath, "router");
  });

  it("resolves #veryfront/ specifiers to source paths", async () => {
    const { resolveVeryfrontSourcePath } = _testExports;

    const result = await resolveVeryfrontSourcePath("#veryfront/utils");

    assertEquals(result !== null, true, "Should resolve #veryfront/utils");
    assertStringIncludes(result!, "/src/utils");
  });

  it("resolves prefix-mapped #veryfront/ specifiers to source paths", async () => {
    const { resolveVeryfrontSourcePath } = _testExports;

    const result = await resolveVeryfrontSourcePath("#veryfront/compat/path/index.ts");

    assertEquals(result !== null, true, "Should resolve #veryfront/compat/path/index.ts");
    assertStringIncludes(result!, "/src/platform/compat/path/index.ts");
  });

  it("returns null for non-existent #veryfront/ imports", async () => {
    const { resolveVeryfrontSourcePath } = _testExports;

    const result = await resolveVeryfrontSourcePath("#veryfront/does-not-exist-xyz");
    assertEquals(result, null);
  });

  it("returns null for non-#veryfront/ specifiers", async () => {
    const { resolveVeryfrontSourcePath } = _testExports;

    const result = await resolveVeryfrontSourcePath("react");
    assertEquals(result, null);
  });

  it("source paths include FRAMEWORK_ROOT for cache isolation", async () => {
    const { resolveVeryfrontSourcePath, FRAMEWORK_ROOT } = _testExports;

    // This ensures different environments (source vs compiled binary) have different paths
    const result = await resolveVeryfrontSourcePath("#veryfront/utils");

    assertEquals(result !== null, true, "Should resolve #veryfront/utils");
    assertStringIncludes(
      result!,
      FRAMEWORK_ROOT,
      "Path should contain FRAMEWORK_ROOT for cache isolation",
    );
  });
});

// esbuild starts a child process that lives across tests, so we disable sanitizers here;
// see src/transforms/pipeline/stages/ssr-vf-modules/transform.test.ts.
describe("ssr-vf-modules relative import resolution", {
  sanitizeOps: false,
  sanitizeResources: false,
}, () => {
  it("resolves relative imports when given explicit paths", async () => {
    // Test the resolveRelativeFrameworkImport function directly
    const { resolveRelativeFrameworkImport, FRAMEWORK_ROOT } = _testExports;
    const fs = createFileSystem();

    // Test resolving ./Head.tsx from index.ts
    const indexPath = `${FRAMEWORK_ROOT}/src/react/components/index.ts`;
    const resolved = await resolveRelativeFrameworkImport("./Head.tsx", indexPath, fs);

    assertEquals(resolved !== null, true, "Should resolve ./Head.tsx");
    assertStringIncludes(resolved!, "Head.tsx");
  });

  it("finds relative imports in transformed code", async () => {
    // Test the findRelativeImports function
    const { findRelativeImports } = _testExports;

    const code = `
      import { Head } from "./Head.js";
      import { Link } from "../components/Link.js";
      import React from "react";
    `;

    const imports = await findRelativeImports(code);
    assertEquals(imports.length, 2);
    assertEquals(imports.includes("./Head.js"), true);
    assertEquals(imports.includes("../components/Link.js"), true);
  });

  it("transforms single framework file Head.tsx without relative imports", async () => {
    // Test transforming a single file that doesn't have relative imports
    // Head.tsx imports from #veryfront/ which should work fine
    const code =
      `import { Head } from "/_vf_modules/_veryfront/react/components/Head.js?ssr=true";`;
    const ctx = {
      code,
      target: "ssr",
      projectDir: "/tmp/test-project",
      // components/Head is an internal dependency reached from framework
      // source, not a tenant-selected entry point.
      filePath: join(FRAMEWORK_ROOT, "src", "react", "public.ts"),
      reactVersion: REACT_DEFAULT_VERSION,
    } as TransformContext;

    const result = await ssrVfModulesPlugin.transform(ctx);

    // The transformed code should have the import rewritten to file://
    assertStringIncludes(result, "file://");
  });

  it("transforms index.ts with relative imports to absolute paths", async () => {
    // This test verifies the bug fix for:
    // "Module not found: file:///app/.cache/veryfront-mdx-esm/components/Head.tsx"
    //
    // The bug: When src/react/components/index.ts is transformed, its relative import
    // `export { Head } from "./Head.tsx"` was converted to `./Head.js` by esbuild
    // but NOT rewritten to an absolute file:// path.

    const code =
      `import { Head } from "/_vf_modules/_veryfront/react/components/index.js?ssr=true";`;
    const ctx = {
      code,
      target: "ssr",
      projectDir: "/tmp/test-project",
      // components/index is an internal dependency reached from framework
      // source, not a tenant-selected entry point.
      filePath: join(FRAMEWORK_ROOT, "src", "react", "public.ts"),
      reactVersion: REACT_DEFAULT_VERSION,
    } as TransformContext;

    const result = await ssrVfModulesPlugin.transform(ctx);

    // The transformed code should have the import rewritten to file://
    assertStringIncludes(result, "file://");

    // Extract the file:// path from the result
    const filePathMatch = result.match(/from\s*["'](file:\/\/[^"']+)["']/);
    assertEquals(filePathMatch !== null, true, "Should contain file:// import");

    const fs = createFileSystem();
    const cachedPath = filePathMatch![1]!.replace("file://", "");
    const cachedContent = await fs.readTextFile(cachedPath);

    // The cached content should NOT have relative imports like "./Head.tsx" or "./Head.js"
    // It should have file:// paths for all local dependencies
    const relativeImportMatch = cachedContent.match(/from\s*["'](\.\/[^"']+\.(?:tsx?|jsx?))["']/);
    assertEquals(
      relativeImportMatch,
      null,
      `Cached framework module should not have relative imports, but found: ${
        relativeImportMatch?.[1]
      }. ` +
        `Content snippet: ${cachedContent.slice(0, 800)}...`,
    );

    // Verify the imports are now file:// paths
    const fileImportCount = (cachedContent.match(/from\s*["']file:\/\//g) || []).length;
    assertEquals(
      fileImportCount > 0,
      true,
      "Cached module should have file:// imports for dependencies",
    );
  });

  it("preserves deno.json imports and exports when rewriting #deno-config", async () => {
    const fs = createFileSystem();
    const sourcePath = `${FRAMEWORK_ROOT}/src/transforms/veryfront-module-urls.ts`;
    const content = await fs.readTextFile(sourcePath);

    const transformed = await transformFrameworkSource(
      content,
      sourcePath,
      REACT_DEFAULT_VERSION,
      "/tmp/test-project",
      fs,
    );
    const cachePath = await cacheTransformedCode(transformed, sourcePath, fs);
    const transformedModule = await import(`file://${cachePath}`);

    assertEquals(
      transformedModule.resolveVeryfrontModuleUrl("veryfront/chat"),
      resolveVeryfrontModuleUrl("veryfront/chat"),
      "Transformed module should preserve import/export mappings from deno.json",
    );
    assertEquals(
      transformedModule.resolveInternalModuleUrl("#veryfront/compat/path/index.ts"),
      resolveInternalModuleUrl("#veryfront/compat/path/index.ts"),
      "Transformed module should preserve internal prefix mappings from deno.json",
    );
    assertEquals(
      transformedModule.resolveInternalModuleTarget("#veryfront/compat/path/index.ts"),
      resolveInternalModuleTarget("#veryfront/compat/path/index.ts"),
      "Transformed module should preserve internal target resolution from deno.json",
    );
  });
});

// esbuild starts a child process that lives across tests, so we disable sanitizers here;
// see src/transforms/pipeline/stages/ssr-vf-modules/transform.test.ts.
describe("ssr-vf-modules non-framework source skipping", {
  sanitizeOps: false,
  sanitizeResources: false,
}, () => {
  it("FRAMEWORK_ROOT/src/ is a valid framework source prefix", () => {
    // The transform skips recursive processing for files outside framework source dirs.
    // Verify the prefix paths are correctly formed.
    const frameworkSrcDir = `${FRAMEWORK_ROOT}/src/`;
    assertStringIncludes(frameworkSrcDir, "/src/");
    // A file inside src/ should match the prefix
    const insidePath = `${FRAMEWORK_ROOT}/src/react/components/Head.tsx`;
    assertEquals(insidePath.startsWith(frameworkSrcDir), true);
  });

  it("EMBEDDED_SRC_DIR is a valid framework source prefix", () => {
    const embeddedPrefix = `${EMBEDDED_SRC_DIR}/`;
    assertStringIncludes(embeddedPrefix, "dist/framework-src/");
    // A file inside embedded src should match
    const insidePath = `${EMBEDDED_SRC_DIR}/react/components/Head.src`;
    assertEquals(insidePath.startsWith(embeddedPrefix), true);
  });

  it("files at package root are outside framework source dirs", () => {
    // dnt shim files live at FRAMEWORK_ROOT root, not in src/ or dist/framework-src/
    const frameworkSrcDir = `${FRAMEWORK_ROOT}/src/`;
    const embeddedPrefix = `${EMBEDDED_SRC_DIR}/`;

    const dntShims = `${FRAMEWORK_ROOT}/_dnt.shims.js`;
    const dntPolyfills = `${FRAMEWORK_ROOT}/_dnt.polyfills.js`;

    assertEquals(
      dntShims.startsWith(frameworkSrcDir),
      false,
      "_dnt.shims.js should NOT be inside framework src/",
    );
    assertEquals(
      dntShims.startsWith(embeddedPrefix),
      false,
      "_dnt.shims.js should NOT be inside embedded src/",
    );
    assertEquals(
      dntPolyfills.startsWith(frameworkSrcDir),
      false,
      "_dnt.polyfills.js should NOT be inside framework src/",
    );
    assertEquals(
      dntPolyfills.startsWith(embeddedPrefix),
      false,
      "_dnt.polyfills.js should NOT be inside embedded src/",
    );
  });

  it("resolveRelativeFrameworkImport resolves dnt shim paths at package root", async () => {
    // When a framework source file imports ../../_dnt.shims.js, the path resolves
    // to FRAMEWORK_ROOT/_dnt.shims.js which is outside src/ and should be
    // skipped by the transform (not recursively processed).
    //
    // The shim only ships in npm/dnt builds, so existence is stubbed through the
    // resolver's injectable existsFn rather than gating the assertions on the
    // checkout layout.
    const { resolveRelativeFrameworkImport } = _testExports;
    const fs = createFileSystem();
    const shimPath = `${FRAMEWORK_ROOT}/_dnt.shims.js`;
    const sourcePath = `${FRAMEWORK_ROOT}/src/some/module.ts`;

    const resolved = await resolveRelativeFrameworkImport(
      "../../_dnt.shims.js",
      sourcePath,
      fs,
      (path: string) => Promise.resolve(path === shimPath),
    );

    assertEquals(resolved, shimPath, "Should resolve ../../_dnt.shims.js to the package-root shim");

    // Verify it's outside framework source directories
    const frameworkSrcDir = `${FRAMEWORK_ROOT}/src/`;
    const embeddedPrefix = `${EMBEDDED_SRC_DIR}/`;
    assertEquals(
      resolved!.startsWith(frameworkSrcDir) || resolved!.startsWith(embeddedPrefix),
      false,
      "Resolved dnt shim path should be outside framework source dirs",
    );
  });
});
