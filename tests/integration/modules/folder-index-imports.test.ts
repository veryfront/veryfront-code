import "#veryfront/schemas/_test-setup.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { handleModuleBatch } from "#veryfront/modules/server/module-batch-handler.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";
import { parseLocalImports } from "#veryfront/transforms/esm/import-parser.ts";
import { resolveModuleFile } from "#veryfront/transforms/mdx/esm-module-loader/resolution/file-finder.ts";
import {
  RELEASE_MODULE_RUNTIME_VERSION_PARAM,
  RELEASE_MODULE_VERSION_PARAM,
} from "#veryfront/release-assets/constants.ts";
import { VERSION } from "#veryfront/utils";
import { registerManifestFetcherForRelease } from "#veryfront/release-assets/manifest-cache.ts";
import {
  buildRelease,
  registerBuildExtensions,
  requestModule,
} from "./page-module-imports.test-helpers.ts";

const component = (mark: string) => `export default function X() { return "MARK(${mark})"; }`;
const SPECIFIERS = ["../components/X", "@/components/X"];

/** Which file the import names, next to another file with the same name. */
const CASES = [
  { chosen: "components/X/index.tsx", other: "X.tsx" },
  { chosen: "components/X.tsx", other: "components/X/index.tsx" },
  { chosen: "components/X/index.tsx", other: "src/components/X.tsx" },
];

/** Extensionless imports that browser modules and MDX look up under `src/`. */
const SOURCE_FOLDER_CASES = [
  { chosen: "src/components/X.tsx", other: "X.tsx" },
  { chosen: "src/components/X/index.tsx", other: "X.tsx" },
  { chosen: "src/components/X.tsx", other: "src/components/X/index.tsx" },
];

const RUNTIMES = [
  { name: "local", isLocalProject: true, isProxyMode: false, dev: true },
  { name: "preview", isLocalProject: false, isProxyMode: true, mode: "preview" },
  {
    name: "standalone",
    isLocalProject: true,
    isProxyMode: false,
    releaseId: "rel-folder-index",
    mode: "production",
  },
] as const;

const ORIGIN = "http://localhost/_vf_modules";

function projectFiles(specifier: string, files: string[]): Record<string, string> {
  return {
    "pages/index.tsx":
      `import X from "${specifier}"; export default () => <div title={String(X)} />;`,
    ...Object.fromEntries(files.map((path) => [path, component(path)])),
  };
}

async function withProject(
  files: Record<string, string>,
  run: (dir: string) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir: string) => {
    for (const [path, content] of Object.entries(files)) {
      const file = `${dir}/${path}`;
      await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
      await Deno.writeTextFile(file, content);
    }
    await run(dir);
  });
}

/** Read the address of the page's import from its served code. */
function findChild(code: string): string {
  const name = /["']([^"']*components\/X[^"']*)["']/.exec(code)?.[1];
  assertEquals(typeof name, "string", code);
  return new URL(name!, `${ORIGIN}/pages/index.js`).href;
}

describe("imports of a file or a folder with its name", () => {
  for (const { chosen, other } of [...CASES, ...SOURCE_FOLDER_CASES]) {
    const underSource = chosen.startsWith("src/");
    for (const specifier of SPECIFIERS) {
      const name = `${chosen} for ${specifier} beside ${other}`;
      const files = projectFiles(specifier, [chosen, other]);

      for (const { name: runtimeName, ...runtime } of RUNTIMES) {
        it(`serves ${name} in ${runtimeName}`, async () => {
          await withProject(files, async (dir) => {
            const request = (address: string) =>
              serveModule(new Request(address), {
                projectId: dir,
                projectDir: dir,
                adapter: denoAdapter,
                ...runtime,
              });
            const page = await request(`${ORIGIN}/pages/index.js`);
            assertEquals(page.status, 200);
            const child = await request(findChild(await page.text()));
            assertEquals(child.status, 200);
            assertStringIncludes(await child.text(), `MARK(${chosen})`);
          });
        });
      }

      it(`serves ${name} in a batch`, async () => {
        await withProject(files, async (dir) => {
          const batch = async (path: string) => {
            const response = await handleModuleBatch(
              new Request(`${ORIGIN}/_batch?paths=${encodeURIComponent(path)}`),
              { projectDir: dir, projectId: dir, adapter: denoAdapter, dev: true },
            );
            assertEquals(response.status, 200);
            return await response.text();
          };
          const address = findChild(await batch("pages/index.js"));
          assertStringIncludes(
            await batch(address.slice(ORIGIN.length + 1)),
            `MARK(${chosen})`,
          );
        });
      });

      // Server rendering and release builds require a source ending for this fallback.
      if (underSource) continue;

      it(`renders ${name} on the server`, async () => {
        await withProject(files, async (dir) => {
          const { imports } = await parseLocalImports(
            files["pages/index.tsx"]!,
            `${dir}/pages/index.tsx`,
            dir,
            denoAdapter,
          );
          assertEquals(imports.map((found) => found.absolutePath.endsWith(`/${chosen}`)), [true]);
        });
      });

      it(`builds a release with ${name}`, async () => {
        await registerBuildExtensions();
        const release = await buildRelease({ config: {} as VeryfrontConfig, files });
        try {
          const { modules } = release.manifest;
          assertEquals(Object.keys(modules).sort(), [chosen, "pages/index.tsx"].sort());
          const page = release.uploads.find((code) => code.includes("title:"));
          assertStringIncludes(page ?? "", modules[chosen]!.contentHash);
          const response = await serveModule(new Request(`${ORIGIN}/${other}`), {
            projectId: release.projectId,
            projectDir: release.dir,
            adapter: denoAdapter,
            mode: "production",
            releaseId: release.releaseId,
            isLocalProject: false,
            isProxyMode: true,
            config: release.project.config,
          });
          assertEquals(response.status, 404);
          assertEquals((await response.text()).includes("MARK"), false);
        } finally {
          await release.dispose();
        }
      });
    }

    for (const address of ["components/X.js", "components/X.tsx.js", "components/X.jsx.js"]) {
      it(`loads ${chosen} for ${address} beside ${other} in MDX`, async () => {
        await withProject(projectFiles("../components/X", [chosen, other]), async (dir) => {
          const found = await resolveModuleFile(`_vf_modules/${address}`, denoAdapter, dir);
          assertStringIncludes(found?.sourceCode ?? "", `MARK(${chosen})`);
        });
      });
    }
  }

  it("prefers the exact name under src/", async () => {
    const files = ["src/components/X.ts", "src/components/X.tsx", "X.tsx"];
    await withProject(projectFiles("../components/X.ts", files), async (dir) => {
      const found = await resolveModuleFile("_vf_modules/components/X.ts.js", denoAdapter, dir);
      assertStringIncludes(found?.sourceCode ?? "", "MARK(src/components/X.ts)");
      for (const { name: _name, ...runtime } of RUNTIMES) {
        const response = await serveModule(new Request(`${ORIGIN}/components/X.ts.js`), {
          projectId: dir,
          projectDir: dir,
          adapter: denoAdapter,
          ...runtime,
        });
        assertEquals(response.status, 200);
        assertStringIncludes(await response.text(), "MARK(src/components/X.ts)");
      }
    });
  });

  it("builds a release with a qualified alias under src", async () => {
    await registerBuildExtensions();
    const chosen = "src/components/X.tsx";
    const release = await buildRelease({
      config: {} as VeryfrontConfig,
      files: projectFiles("@/components/X.tsx", [chosen]),
    });
    try {
      const { modules } = release.manifest;
      assertEquals(Object.keys(modules).sort(), ["pages/index.tsx", chosen]);
      const page = release.uploads.find((code) => code.includes("title:"));
      assertStringIncludes(page ?? "", modules[chosen]!.contentHash);
    } finally {
      await release.dispose();
    }
  });

  it("keeps the files of a release when only a file under src/ matches", async () => {
    await registerBuildExtensions();
    const release = await buildRelease({
      config: {} as VeryfrontConfig,
      files: {
        ...projectFiles("../components/X", ["src/components/X/index.tsx", "X.tsx"]),
        "pages/other.tsx": component("other"),
      },
    });
    try {
      assertEquals(Object.keys(release.manifest.modules), ["pages/other.tsx"]);
    } finally {
      await release.dispose();
    }
  });

  const SCRIPT_PAGE = "export default () => " +
    '<script type="module" src="/_vf_modules/components/X.js" />;';

  it("serves the file that a release contains for a script address", async () => {
    await registerBuildExtensions();
    const release = await buildRelease({
      config: {} as VeryfrontConfig,
      files: {
        "pages/index.tsx": SCRIPT_PAGE,
        "src/components/X.tsx": component("src/components/X.tsx"),
        "lib/components/X.tsx": component("lib/components/X.tsx"),
      },
    });
    try {
      assertEquals(Object.keys(release.manifest.modules).sort(), [
        "lib/components/X.tsx",
        "pages/index.tsx",
      ]);
      const { status, body } = await requestModule(release, "components/X.tsx", "production");
      assertEquals(status, 200);
      assertStringIncludes(body, "MARK(lib/components/X.tsx)");
    } finally {
      await release.dispose();
    }
  });

  it("keeps the folder order of a release for a script address", async () => {
    await registerBuildExtensions();
    const release = await buildRelease({
      config: {} as VeryfrontConfig,
      files: {
        "pages/index.tsx": SCRIPT_PAGE.replace("components/X.js", "src/components/X.js"),
        "components/X.tsx": component("components/X.tsx"),
        "src/components/X/index.tsx": component("src/components/X/index.tsx"),
      },
    });
    try {
      assertEquals(Object.keys(release.manifest.modules).sort(), [
        "components/X.tsx",
        "pages/index.tsx",
      ]);
      const { status, body } = await requestModule(release, "src/components/X.tsx", "production");
      assertEquals(status, 200);
      assertStringIncludes(body, "MARK(components/X.tsx)");
    } finally {
      await release.dispose();
    }
  });

  // The file lists are the ones that releases got before this lookup order existed.
  // Such a release has to work without a new build.
  for (
    const { address, files, listed, served } of [
      ...["tsx", "ts", "jsx", "js"].map((ext) => ({
        address: "src/components/X.js",
        files: [`components/X.${ext}`, "src/components/X/index.tsx"],
        listed: [`components/X.${ext}`],
        served: `components/X.${ext}`,
      })),
      {
        address: "components/X.js",
        files: ["src/components/X.tsx", "lib/components/X.tsx"],
        listed: ["lib/components/X.tsx"],
        served: "lib/components/X.tsx",
      },
      {
        address: "components/X.js",
        files: ["src/components/X.tsx"],
        listed: ["src/components/X.tsx"],
        served: "src/components/X.tsx",
      },
    ]
  ) {
    it(`serves ${address} from an older release with ${files.join(" and ")}`, async () => {
      await registerBuildExtensions();
      const release = await buildRelease({
        config: {} as VeryfrontConfig,
        files: {
          "pages/index.tsx": SCRIPT_PAGE.replace("components/X.js", address),
          ...Object.fromEntries(files.map((path) => [path, component(path)])),
        },
      });
      try {
        const page = release.manifest.modules["pages/index.tsx"]!;
        const manifest = {
          ...release.manifest,
          modules: Object.fromEntries(["pages/index.tsx", ...listed].map((path) => [path, page])),
        };
        registerManifestFetcherForRelease(
          release.releaseId,
          () => Promise.resolve({ state: "ready", manifest_version: 1, manifest }),
        );
        const { status, body } = await requestModule(
          release,
          address.replace(/\.js$/, ".tsx"),
          "production",
        );
        assertEquals(status, 200);
        assertStringIncludes(body, `MARK(${served})`);
      } finally {
        await release.dispose();
      }
    });
  }

  it("answers only files that pages load when a release lists more", async () => {
    await registerBuildExtensions();
    const extra = "src/components/X/index.tsx";
    const release = await buildRelease({
      config: {} as VeryfrontConfig,
      files: { ...projectFiles("../components/X", [extra]), "pages/other.tsx": component("other") },
    });
    try {
      const { modules } = release.manifest;
      const manifest = {
        ...release.manifest,
        modules: { ...modules, [extra]: modules["pages/other.tsx"]! },
      };
      registerManifestFetcherForRelease(
        release.releaseId,
        () => Promise.resolve({ state: "ready", manifest_version: 1, manifest }),
      );
      assertEquals((await requestModule(release, "pages/other.tsx", "production")).status, 200);
      assertEquals((await requestModule(release, extra, "production")).status, 404);
    } finally {
      await release.dispose();
    }
  });

  it("keeps lookups of hosted releases and other modes apart", async () => {
    await registerBuildExtensions();
    const files = {
      "pages/index.tsx": SCRIPT_PAGE,
      "src/components/X/index.tsx": component("src/components/X/index.tsx"),
      "src/lib/Y.tsx": component("src/lib/Y.tsx"),
      "lib/lib/Y.tsx": component("lib/lib/Y.tsx"),
      "pages/other.tsx": SCRIPT_PAGE.replace("components/X.js", "lib/Y.js"),
    };
    const release = await buildRelease({ config: {} as VeryfrontConfig, files });
    // Addresses with both versions are the ones whose responses are cached.
    const query = new URLSearchParams({
      [RELEASE_MODULE_VERSION_PARAM]: release.releaseId,
      [RELEASE_MODULE_RUNTIME_VERSION_PARAM]: VERSION,
    });
    const request = async (path: string, isLocalProject: boolean) => {
      const response = await serveModule(new Request(`${ORIGIN}/${path}?${query}`), {
        projectId: release.projectId,
        projectDir: release.dir,
        adapter: denoAdapter,
        mode: "production",
        releaseId: release.releaseId,
        isLocalProject,
        isProxyMode: !isLocalProject,
        config: release.project.config,
      });
      return { status: response.status, body: await response.text() };
    };
    try {
      assertEquals((await request("components/X.js", false)).status, 404);
      assertStringIncludes(
        (await request("components/X.js", true)).body,
        "MARK(src/components/X/index.tsx)",
      );
      assertStringIncludes((await request("lib/Y.js", true)).body, "MARK(src/lib/Y.tsx)");
      assertStringIncludes((await request("lib/Y.js", false)).body, "MARK(lib/lib/Y.tsx)");
    } finally {
      await release.dispose();
    }
  });
});
