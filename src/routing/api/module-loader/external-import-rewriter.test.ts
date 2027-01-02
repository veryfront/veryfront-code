import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import type { FileInfo } from "#veryfront/platform/adapters/base.ts";
import type { FileSystem } from "#veryfront/platform/compat/fs.ts";
import {
  generateCompiledBinaryRequireShim,
  getNodeExternalPackagesToResolve,
  linkCompiledWorkerVeryfrontImports,
  resolveEsmUserDependencies,
  resolveVeryfrontPackageExport,
  rewriteCompiledBinaryUserDependencyImports,
  rewriteCompiledBinaryVeryfrontImports,
  rewriteDenoNodeBuiltinImports,
  rewriteDenoNpmDependencyImports,
  rewriteDenoVeryfrontImports,
  rewriteExternalImports,
  rewriteNodeExternalImports,
} from "./external-import-rewriter.ts";
import { ProjectBoundaryViolationError } from "./project-source-snapshot.ts";

const reducedPackage = {
  packageUrl: new URL("file:///opt/host/node_modules/veryfront/package.json"),
  exports: {
    "./agent": { import: "./esm/src/agent/public.js" },
    "./tool": { import: "./esm/src/tool/index.js" },
  },
};

const rewriteNodeImports: typeof rewriteDenoVeryfrontImports = (code, projectDir, fs, options) =>
  rewriteNodeExternalImports(code, projectDir, fs, new Map(), options);

function createFakeFileSystem(files: Record<string, string>): FileSystem {
  return {
    readTextFile(path: string): Promise<string> {
      const content = files[path];
      if (content === undefined) throw new Error(`missing test file: ${path}`);
      return Promise.resolve(content);
    },
    readFile(): Promise<Uint8Array> {
      throw new Error("readFile not implemented in fake fs");
    },
    writeTextFile(): Promise<void> {
      throw new Error("writeTextFile not implemented in fake fs");
    },
    writeFile(): Promise<void> {
      throw new Error("writeFile not implemented in fake fs");
    },
    exists(path: string): Promise<boolean> {
      return Promise.resolve(path in files);
    },
    stat(): Promise<FileInfo> {
      throw new Error("stat not implemented in fake fs");
    },
    mkdir(): Promise<void> {
      throw new Error("mkdir not implemented in fake fs");
    },
    readDir(): AsyncIterable<{ name: string; isFile: boolean; isDirectory: boolean }> {
      throw new Error("readDir not implemented in fake fs");
    },
    remove(): Promise<void> {
      throw new Error("remove not implemented in fake fs");
    },
    makeTempDir(): Promise<string> {
      throw new Error("makeTempDir not implemented in fake fs");
    },
    chmod(): Promise<void> {
      throw new Error("chmod not implemented in fake fs");
    },
  };
}

describe("external-import-rewriter", () => {
  describe("getNodeExternalPackagesToResolve", () => {
    it("always includes zod even with no user deps", () => {
      assertEquals(getNodeExternalPackagesToResolve(new Map()), ["zod"]);
    });

    it("appends user dependency names after zod", () => {
      const deps = new Map([["lodash", "^4"], ["dayjs", "^1"]]);
      assertEquals(getNodeExternalPackagesToResolve(deps), ["zod", "lodash", "dayjs"]);
    });

    it("does not duplicate zod when it is also a user dependency", () => {
      const deps = new Map([["zod", "^3"], ["lodash", "^4"]]);
      assertEquals(getNodeExternalPackagesToResolve(deps), ["zod", "lodash"]);
    });
  });

  describe("rewriteCompiledBinaryVeryfrontImports", () => {
    it("retains exact specifiers for distinct host shims, including repeated imports", async () => {
      const shims = new Map<string, string>();
      const out = await rewriteCompiledBinaryVeryfrontImports(
        [
          'import * as events from "veryfront/run-events";',
          'import "veryfront/index.client";',
          'import "veryfront/a_b";',
          'import "veryfront/a/b";',
          'import * as again from "veryfront/run-events";',
          '// import "veryfront/example";',
        ].join("\n"),
        shims,
      );
      assertEquals([...shims.keys()].sort(), [
        "veryfront/a/b",
        "veryfront/a_b",
        "veryfront/index.client",
        "veryfront/run-events",
      ]);
      assertEquals(new Set(shims.values()).size, 4);
      for (const file of shims.values()) assertStringIncludes(out, `"./${file}"`);
      assertStringIncludes(out, `import * as again from "./${shims.get("veryfront/run-events")}"`);
      assertStringIncludes(out, '// import "veryfront/example";');
    });

    it("rewrites bare veryfront static imports to the runtime mjs", async () => {
      const out = await rewriteCompiledBinaryVeryfrontImports(`import { x } from "veryfront";`);
      assertStringIncludes(out, `from "./_vf_runtime.mjs"`);
    });

    it("rewrites bare veryfront dynamic imports", async () => {
      const out = await rewriteCompiledBinaryVeryfrontImports(`const m = import("veryfront");`);
      assertStringIncludes(out, `import("${import.meta.resolve("veryfront")}")`);
    });

    it("rewrites veryfront subpath imports flattening slashes to underscores", async () => {
      const out = await rewriteCompiledBinaryVeryfrontImports(
        `import { Head } from "veryfront/react/head";`,
      );
      assertStringIncludes(out, `from "./_vf_react_head.mjs"`);
    });

    it("rewrites veryfront subpath dynamic imports", async () => {
      const out = await rewriteCompiledBinaryVeryfrontImports(`import("veryfront/agent");`);
      assertStringIncludes(out, `import("${import.meta.resolve("veryfront/agent")}")`);
    });

    it("leaves unknown dynamic imports for the handler to catch", async () => {
      const code = `export const GET = () => import("veryfront/nope").catch(() => null);`;
      assertEquals(await rewriteCompiledBinaryVeryfrontImports(code), code);
    });

    it("leaves non-veryfront imports untouched", async () => {
      const code = `import React from "react";\nimport x from "./local.ts";`;
      assertEquals(await rewriteCompiledBinaryVeryfrontImports(code), code);
    });

    it("does not rewrite package names that merely start with 'veryfront'", async () => {
      const code = `import x from "veryfront-plugin";`;
      assertEquals(await rewriteCompiledBinaryVeryfrontImports(code), code);
    });
  });

  // `deno compile` binaries only: other runtimes never take the compiled branch.
  (isDeno ? describe : describe.skip)("compiled-binary framework linkage", () => {
    const routeSource = [
      `import { agent } from "veryfront/agent";`,
      `import * as root from "veryfront";`,
      `const tool = import("veryfront/tool");`,
      `export { agent, root, tool };`,
    ].join("\n");
    const noFiles = createFakeFileSystem({});

    it("links host-realm source to the sidecars written beside its temp file", async () => {
      const out = await rewriteExternalImports(routeSource, "/project", noFiles, new Map(), {
        compiled: true,
      });

      assertStringIncludes(out, `from "./_vf_agent.mjs"`);
      assertStringIncludes(out, `from "./_vf_runtime.mjs"`);
      assertStringIncludes(out, `import("${import.meta.resolve("veryfront/tool")}")`);
    });

    it("links worker source to embedded framework modules, never to sidecars", async () => {
      const out = await rewriteExternalImports(routeSource, "/project", noFiles, new Map(), {
        compiled: true,
        frameworkLinkage: "worker",
      });

      assert(!out.includes("_vf_"), out);
      assertStringIncludes(out, `from "${import.meta.resolve("veryfront/agent")}"`);
      assertStringIncludes(out, `from "${import.meta.resolve("veryfront")}"`);
      assertStringIncludes(out, `import("${import.meta.resolve("veryfront/tool")}")`);
    });

    it("fails worker linkage when a framework import leaves the worker read scope", async () => {
      await assertRejects(
        () =>
          rewriteExternalImports(routeSource, "/project", noFiles, new Map(), {
            compiled: true,
            frameworkLinkage: "worker",
            workerFrameworkLinkage: {
              resolve: () => "file:///elsewhere/index.ts",
              readRoots: ["/framework/src"],
            },
          }),
        TypeError,
        "outside the project worker's framework read scope",
      );
    });

    it("fails worker linkage for a framework export that does not exist", async () => {
      await assertRejects(
        () => linkCompiledWorkerVeryfrontImports(`import { x } from "veryfront/nope";`),
        TypeError,
      );
    });

    it("leaves source without framework imports unchanged", async () => {
      const source = `import { z } from "zod";\nexport const s = z;`;
      assertEquals(await linkCompiledWorkerVeryfrontImports(source), source);
    });
  });

  describe("rewriteCompiledBinaryUserDependencyImports", () => {
    const deps = new Map([["lodash", "^4"]]);

    it("leaves a CommonJS dependency's imports to the bundler's native-require module", () => {
      // createNativeCommonJSPlugin bundles them before this rewrite runs; the
      // rewrite never turns them into require() calls of its own.
      const code = [
        `import _ from "lodash";`,
        `import * as ns from "lodash";`,
        `import { merge } from "lodash";`,
        `import sub from "lodash/merge";`,
        `const m = import("lodash");`,
      ].join("\n");
      assertEquals(rewriteCompiledBinaryUserDependencyImports(code, deps), code);
    });

    it("leaves imports for packages not in userDeps untouched", () => {
      const code = `import x from "react";`;
      assertEquals(rewriteCompiledBinaryUserDependencyImports(code, deps), code);
    });

    it("rewrites ESM-only dependency imports to resolved file URLs", () => {
      const esmDeps = new Map([
        ["esm-only", {
          entryUrl: "file:///srv/app/node_modules/esm-only/dist/index.mjs",
          packageDir: "/srv/app/node_modules/esm-only",
        }],
      ]);

      const out = rewriteCompiledBinaryUserDependencyImports(
        [
          `import mod from "esm-only";`,
          `import util from "esm-only/utils.js";`,
          `const lazy = import("esm-only/lazy.js");`,
        ].join("\n"),
        new Map([["esm-only", "^1"]]),
        esmDeps,
      );

      assertStringIncludes(out, `from "file:///srv/app/node_modules/esm-only/dist/index.mjs"`);
      assertStringIncludes(out, `from "file:///srv/app/node_modules/esm-only/utils.js"`);
      assertStringIncludes(out, `import("file:///srv/app/node_modules/esm-only/lazy.js")`);
    });

    it("leaves ESM subpath imports untouched when they escape the package directory", () => {
      const esmDeps = new Map([
        ["esm-only", {
          entryUrl: "file:///srv/app/node_modules/esm-only/dist/index.mjs",
          packageDir: "/srv/app/node_modules/esm-only",
        }],
      ]);
      const code = `import secret from "esm-only/../../secret.js";`;

      assertEquals(
        rewriteCompiledBinaryUserDependencyImports(
          code,
          new Map([["esm-only", "^1"]]),
          esmDeps,
        ),
        code,
      );
    });
  });

  describe("installed package entry points", () => {
    for (
      const [shape, exports, entry] of [
        ["explicit root", { ".": { node: "./node.mjs", import: "./esm.mjs" } }, "node.mjs"],
        ["root conditions", { node: "./node.mjs", import: "./esm.mjs" }, "node.mjs"],
        ["blocked root", { ".": { node: { import: null }, import: "./esm.mjs" } }, null],
      ] as const
    ) {
      const fs = createFakeFileSystem({
        "/srv/app/node_modules/pkg/package.json": JSON.stringify({
          type: "module",
          exports,
          module: "./legacy.mjs",
          main: "./main.js",
        }),
        "/srv/app/node_modules/pkg/node.mjs": "",
      });
      const deps = new Map([["pkg", "1.0.0"]]);
      const url = entry && `file:///srv/app/node_modules/pkg/${entry}`;
      const code = 'import value from "pkg";';
      for (const dependencyRoot of [undefined, "/srv/app"]) {
        it(`resolves ${shape} on Node with dependencyRoot=${dependencyRoot}`, async () => {
          const out = await rewriteNodeExternalImports(code, "/srv/app", fs, deps, {
            dependencyRoot,
          });
          assertEquals(out, url ? `import value from "${url}";` : code);
        });
      }
      it(`resolves ${shape} for compiled ESM`, async () => {
        const esm = await resolveEsmUserDependencies("/srv/app", fs, deps);
        assertEquals(esm.get("pkg")?.entryUrl ?? null, url);
      });
    }
  });

  describe("resolveEsmUserDependencies", () => {
    it("resolves type=module dependencies to contained file URLs", async () => {
      const fs = createFakeFileSystem({
        "/srv/app/node_modules/esm-only/package.json": JSON.stringify({
          type: "module",
          exports: { ".": { import: "./dist/index.mjs" } },
        }),
      });

      const deps = await resolveEsmUserDependencies(
        "/srv/app",
        fs,
        new Map([["esm-only", "^1"]]),
      );

      assertEquals(deps.get("esm-only"), {
        entryUrl: "file:///srv/app/node_modules/esm-only/dist/index.mjs",
        packageDir: "/srv/app/node_modules/esm-only",
      });
    });

    it("rejects ESM package entries that resolve outside the package directory", async () => {
      const fs = createFakeFileSystem({
        "/srv/app/node_modules/evil/package.json": JSON.stringify({
          type: "module",
          main: "../../secret.mjs",
        }),
      });

      const deps = await resolveEsmUserDependencies(
        "/srv/app",
        fs,
        new Map([["evil", "^1"]]),
      );

      assertEquals(deps.size, 0);
    });

    for (
      const [name, packageJson, entryUrl] of [
        [
          "leading-slash",
          { type: "module", module: "/index.mjs" },
          "file:///srv/app/node_modules/leading-slash/index.mjs",
        ],
        [
          "leading-backslash",
          { type: "module", module: "\\index.mjs" },
          "file:///srv/app/node_modules/leading-backslash/index.mjs",
        ],
        [
          "windows-drive",
          { type: "module", main: "C:\\evil\\index.mjs" },
          "file:///srv/app/node_modules/windows-drive/C:/evil/index.mjs",
        ],
      ] as const
    ) {
      it(`preserves package-relative ESM entry resolution for ${name} entries`, async () => {
        const fs = createFakeFileSystem({
          [`/srv/app/node_modules/${name}/package.json`]: JSON.stringify(packageJson),
        });

        const deps = await resolveEsmUserDependencies(
          "/srv/app",
          fs,
          new Map([[name, "^1"]]),
        );

        assertEquals(deps.get(name), {
          entryUrl,
          packageDir: `/srv/app/node_modules/${name}`,
        });
      });
    }
  });

  describe("rewriteDenoNpmDependencyImports", () => {
    it("rewrites user dependency imports to npm specifiers using installed package version", async () => {
      const fs = createFakeFileSystem({
        "/srv/app/node_modules/lodash/package.json": JSON.stringify({ version: "4.17.21" }),
      });

      const out = await rewriteDenoNpmDependencyImports(
        [
          `import lodash from "lodash";`,
          `import merge from "lodash/merge";`,
        ].join("\n"),
        "/srv/app",
        fs,
        new Map([["lodash", "^4"]]),
      );

      assertStringIncludes(out, `from "npm:lodash@4.17.21"`);
      assertStringIncludes(out, `from "npm:lodash@4.17.21/merge"`);
    });
  });

  describe("Deno Veryfront package imports", () => {
    it("respects declared order and explicit blocks in both Veryfront copies", async () => {
      const exports = {
        "./entry": { node: "./node.mjs", import: "./esm.mjs" },
        "./blocked": { node: { import: null }, import: "./inactive.mjs" },
      };
      const runningPackage = { ...reducedPackage, exports };
      assertEquals(
        resolveVeryfrontPackageExport("veryfront/entry", runningPackage),
        "file:///opt/host/node_modules/veryfront/node.mjs",
      );
      assertThrows(
        () => resolveVeryfrontPackageExport("veryfront/blocked", runningPackage),
        TypeError,
      );
      const fs = createFakeFileSystem({
        "/srv/app/node_modules/veryfront/package.json": JSON.stringify({ exports }),
      });
      const out = await rewriteNodeImports(
        'import "veryfront/entry"; import "veryfront/blocked";',
        "/srv/app",
        fs,
        { loadRunningPackage: () => Promise.resolve(null) },
      );
      assertEquals(
        out,
        'import "file:///srv/app/node_modules/veryfront/node.mjs"; import "veryfront/blocked";',
      );
    });

    it("does not bypass a blocked running export with the project copy", async () => {
      const fs = createFakeFileSystem({
        "/srv/app/node_modules/veryfront/package.json": JSON.stringify({
          exports: { "./blocked": { import: "./inactive.mjs" } },
        }),
      });
      const runningPackage = { ...reducedPackage, exports: { "./blocked": { node: null } } };
      const code = 'import "veryfront/blocked";';
      assertEquals(
        await rewriteNodeImports(code, "/srv/app", fs, {
          loadRunningPackage: () => Promise.resolve(runningPackage),
        }),
        code,
      );
    });

    it("resolves packaged Veryfront exports inside the running package", () => {
      const runningPackage = {
        packageUrl: new URL("file:///opt/veryfront/package.json"),
        exports: {
          "./embedding": { import: "./esm/src/embedding/index.js" },
          "./escape": { import: "../escape.js" },
        },
      };

      assertEquals(
        resolveVeryfrontPackageExport("veryfront/embedding", runningPackage),
        "file:///opt/veryfront/esm/src/embedding/index.js",
      );
      assertThrows(
        () => resolveVeryfrontPackageExport("veryfront/escape", runningPackage),
        TypeError,
        "escapes its package root",
      );
    });

    it("resolves Veryfront imports from the running package for Deno temp modules", async () => {
      const source = [
        `import { createUploadHandler } from "veryfront/embedding";`,
        `const agentModule = import("veryfront/agent");`,
      ].join("\n");

      const out = await rewriteDenoVeryfrontImports(source, "/srv/app", createFakeFileSystem({}));

      assertStringIncludes(
        out,
        `from "${import.meta.resolve("veryfront/embedding")}"`,
      );
      assertStringIncludes(
        out,
        `import("${import.meta.resolve("veryfront/agent")}")`,
      );
    });
  });

  describe("rewriteDenoNodeBuiltinImports", () => {
    it("prefixes bare node builtin static imports with node:", () => {
      const out = rewriteDenoNodeBuiltinImports(`import { readFile } from "fs";`);
      assertStringIncludes(out, `from "node:fs"`);
    });

    it("prefixes bare node builtin dynamic imports with node:", () => {
      const out = rewriteDenoNodeBuiltinImports(`const p = import("path");`);
      assertStringIncludes(out, `import("node:path")`);
    });

    it("leaves an already-prefixed node: import untouched", () => {
      const code = `import { readFile } from "node:fs";`;
      assertEquals(rewriteDenoNodeBuiltinImports(code), code);
    });

    it("does not touch non-builtin package imports", () => {
      const code = `import express from "express";`;
      assertEquals(rewriteDenoNodeBuiltinImports(code), code);
    });

    it("leaves Node-only builtin names available to Deno npm dependencies", async () => {
      const code = `import traceEvents from "trace_events";`;
      const afterBuiltins = rewriteDenoNodeBuiltinImports(code);
      const fs = createFakeFileSystem({
        "/srv/app/node_modules/trace_events/package.json": JSON.stringify({
          version: "1.0.0",
        }),
      });
      const out = await rewriteDenoNpmDependencyImports(
        afterBuiltins,
        "/srv/app",
        fs,
        new Map([["trace_events", "^1"]]),
      );

      assertEquals(afterBuiltins, code);
      assertStringIncludes(out, `from "npm:trace_events@1.0.0"`);
    });
  });

  describe("generateCompiledBinaryRequireShim", () => {
    it("binds the runtime's own require to the project", () => {
      const shim = generateCompiledBinaryRequireShim("/srv/app");
      assertStringIncludes(
        shim,
        'import { createRequire as __vf_createRequire } from "node:module";',
      );
      assertStringIncludes(shim, '__vf_createRequire("/srv/app/package.json")');
      assertStringIncludes(shim, "function __vf_native_require(id)");
      assertStringIncludes(shim, "var require = function (id)");
    });
  });

  describe("Node Veryfront package imports", () => {
    // An API route that imports `veryfront/tool` must reach the SAME module
    // instance the running server uses, or `toolRegistry.get()` looks into a
    // second, empty registry and every tool reads as "not found" (the Tools
    // guide's own verify route). That happens whenever the CLI runs from a
    // different veryfront copy than the project's node_modules — a global
    // `npm install -g veryfront`, an `npx` cache, or a hoisted monorepo store.
    it("resolves veryfront route imports against the running package, not the project copy", async () => {
      const runningPackage = {
        packageUrl: new URL("file:///opt/cli/node_modules/veryfront/package.json"),
        exports: {
          "./tool": { import: "./esm/src/tool/index.js" },
        },
      };
      const fs = createFakeFileSystem({
        "/srv/app/node_modules/veryfront/package.json": JSON.stringify({
          exports: { "./tool": { import: "./esm/src/tool/index.js" } },
        }),
      });

      const out = await rewriteNodeExternalImports(
        `import { getTool } from "veryfront/tool";`,
        "/srv/app",
        fs,
        new Map(),
        { loadRunningPackage: () => Promise.resolve(runningPackage) },
      );

      assertStringIncludes(out, "file:///opt/cli/node_modules/veryfront/esm/src/tool/index.js");
      assertEquals(out.includes("/srv/app/node_modules/veryfront"), false);
    });

    it("falls back to the project copy for a subpath the running package lacks", async () => {
      // An older global CLI against a newer project dependency: the running copy
      // cannot serve `veryfront/knowledge`, and leaving the bare specifier in the
      // temp handler module would break a route that used to work.
      const runningPackage = {
        packageUrl: new URL("file:///opt/cli/node_modules/veryfront/package.json"),
        exports: {
          "./tool": { import: "./esm/src/tool/index.js" },
        },
      };
      const fs = createFakeFileSystem({
        "/srv/app/node_modules/veryfront/package.json": JSON.stringify({
          exports: {
            "./tool": { import: "./esm/src/tool/index.js" },
            "./knowledge": { import: "./esm/src/knowledge/index.js" },
          },
        }),
      });

      const out = await rewriteNodeExternalImports(
        [
          `import { getTool } from "veryfront/tool";`,
          `import { ingest } from "veryfront/knowledge";`,
        ].join("\n"),
        "/srv/app",
        fs,
        new Map(),
        { loadRunningPackage: () => Promise.resolve(runningPackage) },
      );

      assertStringIncludes(out, "file:///opt/cli/node_modules/veryfront/esm/src/tool/index.js");
      assertStringIncludes(out, "/srv/app/node_modules/veryfront/esm/src/knowledge/index.js");
      assertEquals(out.includes(`"veryfront/knowledge"`), false);
    });

    for (
      const [host, rewriteImports] of [
        ["Node", rewriteNodeImports],
        ["Deno", rewriteDenoVeryfrontImports],
      ] as const
    ) {
      it(`keeps earlier framework imports of a hosted project on ${host}`, async () => {
        const out = await rewriteImports(
          [
            `import { bootstrapConversationAgentRun } from "veryfront/agent";`,
            `import { NOT_FOUND } from "veryfront/errors/general";`,
          ].join("\n"),
          "/srv/app",
          createFakeFileSystem({}),
          { loadRunningPackage: () => Promise.resolve(reducedPackage) },
        );
        assertStringIncludes(out, "/opt/host/node_modules/veryfront/esm/src/agent/index.js");
        assertStringIncludes(out, "veryfront/esm/src/errors/error-registry/general.js");
      });

      it(`gives a project with its own package the reduced exports on ${host}`, async () => {
        const out = await rewriteImports(
          `import { agent } from "veryfront/agent";`,
          "/srv/app",
          createFakeFileSystem({
            "/srv/app/node_modules/veryfront/package.json": JSON.stringify({
              exports: { "./agent": { import: "./esm/src/agent/public.js" } },
            }),
          }),
          { loadRunningPackage: () => Promise.resolve(reducedPackage) },
        );
        assertStringIncludes(out, "/opt/host/node_modules/veryfront/esm/src/agent/public.js");
      });

      it(`resolves imports when the project links its package from outside on ${host}`, async () => {
        const fs = createFakeFileSystem({});
        fs.readTextFile = () => Promise.reject(new ProjectBoundaryViolationError("outside"));
        const out = await rewriteImports(
          [
            `import { agent } from "veryfront/agent";`,
            `import { tool } from "veryfront/tool";`,
          ].join("\n"),
          "/srv/app",
          fs,
          { loadRunningPackage: () => Promise.resolve(reducedPackage) },
        );
        assertStringIncludes(out, "/opt/host/node_modules/veryfront/esm/src/agent/public.js");
        assertStringIncludes(out, "/opt/host/node_modules/veryfront/esm/src/tool/index.js");
      });
    }

    it("still falls back when the running package throws an unprintable value", async () => {
      // The warning converts what was thrown to text; a value that cannot be
      // converted must not abort the fallback.
      const runningPackage = {
        packageUrl: new URL("file:///opt/cli/node_modules/veryfront/package.json"),
        get exports(): Record<string, unknown> {
          throw {
            toString() {
              throw new Error("unprintable");
            },
          };
        },
      };
      const fs = createFakeFileSystem({
        "/srv/app/node_modules/veryfront/package.json": JSON.stringify({
          exports: { "./tool": { import: "./esm/src/tool/index.js" } },
        }),
      });

      const out = await rewriteNodeExternalImports(
        `import { getTool } from "veryfront/tool";`,
        "/srv/app",
        fs,
        new Map(),
        { loadRunningPackage: () => Promise.resolve(runningPackage) },
      );

      assertStringIncludes(out, "/srv/app/node_modules/veryfront/esm/src/tool/index.js");
    });

    it("falls back to the project copy when no running package is discoverable", async () => {
      const fs = createFakeFileSystem({
        "/srv/app/node_modules/veryfront/package.json": JSON.stringify({
          exports: { "./tool": { import: "./esm/src/tool/index.js" } },
        }),
      });

      const out = await rewriteNodeExternalImports(
        `import { getTool } from "veryfront/tool";`,
        "/srv/app",
        fs,
        new Map(),
        { loadRunningPackage: () => Promise.resolve(null) },
      );

      assertStringIncludes(out, "/srv/app/node_modules/veryfront/esm/src/tool/index.js");
    });
  });

  describe("Node user dependency subpath imports", () => {
    it("resolves a Node subpath import inside the package directory", async () => {
      const fs = createFakeFileSystem({});

      const out = await rewriteNodeExternalImports(
        `import util from "my-lib/utils.js";`,
        "/srv/app",
        fs,
        new Map([["my-lib", "^1"]]),
        { loadRunningPackage: () => Promise.resolve(null) },
      );

      assertStringIncludes(out, `from "file:///srv/app/node_modules/my-lib/utils.js"`);
    });

    it("resolves subpath containment against an absolute package directory", async () => {
      const fs = createFakeFileSystem({});

      const out = await rewriteNodeExternalImports(
        `import util from "my-lib/utils.js";`,
        "relative-app",
        fs,
        new Map([["my-lib", "^1"]]),
        { loadRunningPackage: () => Promise.resolve(null) },
      );

      assertEquals(out.includes(`from "my-lib/utils.js"`), false);
      assertStringIncludes(out, `/relative-app/node_modules/my-lib/utils.js`);
    });

    it("preserves query and hash suffixes outside the resolved file path", async () => {
      const fs = createFakeFileSystem({});

      const out = await rewriteNodeExternalImports(
        `import worker from "my-lib/worker.js?raw#entry";`,
        "/srv/app",
        fs,
        new Map([["my-lib", "^1"]]),
        { loadRunningPackage: () => Promise.resolve(null) },
      );

      assertStringIncludes(out, `file:///srv/app/node_modules/my-lib/worker.js?raw#entry`);
      assertEquals(out.includes("worker.js%3Fraw%23entry"), false);
    });

    it("leaves a Node subpath import untouched when it escapes the package directory", async () => {
      const fs = createFakeFileSystem({});
      const code = `import secret from "my-lib/../../../../etc/passwd";`;

      assertEquals(
        await rewriteNodeExternalImports(
          code,
          "/srv/app",
          fs,
          new Map([["my-lib", "^1"]]),
          { loadRunningPackage: () => Promise.resolve(null) },
        ),
        code,
        "an escaping subpath must not be rewritten to a file:// URL outside node_modules",
      );
    });
  });
});
