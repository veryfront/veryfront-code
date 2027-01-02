import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import {
  containingConfigGraphRoot,
  isConfigDependencyPath,
  linkedWorkspaceConfigRoot,
  markCommonJsFallbackConfigModule,
  resolveConfigFileUrl,
} from "./loader-graph-paths.ts";

describe("config graph paths", () => {
  it("classifies dependencies only beneath the config directory", () => {
    for (const path of ["/project/node_modules/pkg/a.ts", "/project/NODE_MODULES/pkg/a.ts"]) {
      assertEquals(isConfigDependencyPath(path, "/project"), true);
    }
    for (
      const path of [
        "/project/a.ts",
        "/project/node_modules.ts",
        "/project-other/node_modules/a.ts",
      ]
    ) {
      assertEquals(isConfigDependencyPath(path, "/project"), false);
    }
    assertEquals(
      isConfigDependencyPath("/node_modules/project/a.ts", "/node_modules/project"),
      false,
    );
  });

  it("selects the first containing graph root without matching siblings", () => {
    const roots = new Map<string, true>([["/project", true], ["/project/nested", true]]);
    assertEquals(containingConfigGraphRoot(roots, "/project/nested/a.ts"), "/project");
    assertEquals(containingConfigGraphRoot(roots, "/project"), "/project");
    assertEquals(containingConfigGraphRoot(roots, "/project-other/a.ts"), null);
    assertEquals(containingConfigGraphRoot(new Map(), "/project/a.ts"), null);
  });

  it("marks only JSX and TypeScript CommonJS fallbacks", () => {
    const modules = new Map<string, true>();
    for (const extension of ["jsx", "ts", "tsx", "js", "cjs", "mts", "cts", "json", "TS"]) {
      markCommonJsFallbackConfigModule(modules, `/project/a.${extension}`);
    }
    assertEquals([...modules], [["/project/a.jsx", true], ["/project/a.ts", true], [
      "/project/a.tsx",
      true,
    ]]);
  });

  it("leaves non-file imports alone and rejects credential-bearing file URLs", async () => {
    assertEquals(await resolveConfigFileUrl("package", "/project", "/project"), {
      kind: "not-file-url",
    });
    await assertRejects(
      () => resolveConfigFileUrl("file://user:pass@localhost/project/a.ts", "/project", "/project"),
      TypeError,
    );
  });

  it("ignores non-source and versioned packages before inspecting links", async () => {
    const fs = {} as ReturnType<typeof createFileSystem>;
    for (
      const [specifier, path] of [["package", "/project/a.json"], ["package@1", "/project/a.ts"], [
        "",
        "/project/a.ts",
      ]]
    ) {
      assertEquals(
        await linkedWorkspaceConfigRoot(fs, specifier, "/project/config.ts", path),
        null,
      );
    }
    await assertRejects(
      () => linkedWorkspaceConfigRoot(fs, "package", "/project/config.ts", "/project/a.ts"),
      TypeError,
      "Config package link inspection is unavailable",
    );
  });
});
