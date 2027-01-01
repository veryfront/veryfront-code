import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { PageRenderer } from "./page-renderer.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import type { EntityInfo } from "#veryfront/types";
import { DEFAULT_REACT_VERSION } from "#veryfront/transforms/import-rewriter/url-builder.ts";
import {
  captureApplicationError,
  setApplicationErrorReporter,
} from "#veryfront/observability/application-errors.ts";
import { isProjectComponentDiagnostic } from "#veryfront/errors/tenant-classification.ts";
import { bundleComponentForClient, handleComponentPage } from "./component-handling.ts";

const PIN_KEY_A = "on:z7bg3qnfgtcb";
const PIN_KEY_B = "on:3w5e11264sgsf";

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("rendering/component-handling", () => {
  it("invalidates hydration for undecorated importers when decorator settings change", async () => {
    const adapter = createMockAdapter();
    let computes = 0;
    const deps = { transformToESM: () => Promise.resolve(`generation-${++computes}`) };
    const bundle = () =>
      bundleComponentForClient(
        'export { default } from "./decorated.tsx";',
        "/hydration-decor/app/page.tsx",
        "/hydration-decor",
        adapter,
        undefined,
        "hydration-decor",
        undefined,
        deps,
      );
    await adapter.fs.writeFile(
      "/hydration-decor/tsconfig.json",
      JSON.stringify({ compilerOptions: { experimentalDecorators: false } }),
    );
    const disabled = await bundle();
    assertEquals(await bundle(), disabled);
    await adapter.fs.writeFile(
      "/hydration-decor/tsconfig.json",
      JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
    );
    const enabled = await bundle();
    assertEquals(enabled === disabled, false);
    assertEquals(computes, 2);
  });

  it("shares one client bundle transform for concurrent cold misses", async () => {
    let transformCalls = 0;
    const transform = Promise.withResolvers<string>();

    const first = bundleComponentForClient(
      "export default function Page() { return null; }",
      "/project/app/page.tsx",
      "/project",
      {} as RuntimeAdapter,
      undefined,
      "project-1",
      "19.1.0",
      {
        transformToESM: () => {
          transformCalls++;
          return transform.promise;
        },
      },
    );
    const second = bundleComponentForClient(
      "export default function Page() { return null; }",
      "/project/app/page.tsx",
      "/project",
      {} as RuntimeAdapter,
      undefined,
      "project-1",
      "19.1.0",
      {
        transformToESM: () => {
          transformCalls++;
          return transform.promise;
        },
      },
    );

    await waitFor(() => transformCalls > 0);
    assertEquals(transformCalls, 1);

    transform.resolve("export default function Page() { return null; }");

    assertEquals(await Promise.all([first, second]), [
      "export default function Page() { return null; }",
      "export default function Page() { return null; }",
    ]);
    assertEquals(transformCalls, 1);
  });

  it("retries after a failed client bundle transform", async () => {
    let transformCalls = 0;
    const failedTransform = Promise.withResolvers<string>();
    const deps = {
      transformToESM: () => {
        transformCalls++;
        return transformCalls === 1
          ? failedTransform.promise
          : Promise.resolve("export default function Page() { return null; }");
      },
    };

    const first = bundleComponentForClient(
      "export default function Page() { return null; }",
      "/project/app/retry.tsx",
      "/project",
      {} as RuntimeAdapter,
      undefined,
      "project-1",
      "19.1.0",
      deps,
    );
    await waitFor(() => transformCalls > 0);
    const rejected = assertRejects(
      () => first,
      Error,
      "Component transformation failed",
    );
    failedTransform.reject(new Error("boom"));
    await rejected;

    assertEquals(
      await bundleComponentForClient(
        "export default function Page() { return null; }",
        "/project/app/retry.tsx",
        "/project",
        {} as RuntimeAdapter,
        undefined,
        "project-1",
        "19.1.0",
        deps,
      ),
      "export default function Page() { return null; }",
    );
    assertEquals(transformCalls, 2);
  });

  it("caches client bundle transforms separately by module server URL and React version", async () => {
    const source = "export default function Page() { return null; }";
    const filePath = "/project/app/transform-identity.tsx";
    const projectDir = "/project";
    const projectId = "project-transform-identity";
    const transformed: string[] = [];

    const deps = {
      transformToESM: (
        _source: string,
        _filePath: string,
        _projectDir: string,
        _adapter: RuntimeAdapter,
        options: { moduleServerUrl?: string; reactVersion?: string },
      ) => {
        const result = `${options.moduleServerUrl}:${options.reactVersion}`;
        transformed.push(result);
        return Promise.resolve(result);
      },
    };

    const bundle = (moduleServerUrl: string, reactVersion: string) =>
      bundleComponentForClient(
        source,
        filePath,
        projectDir,
        {} as RuntimeAdapter,
        moduleServerUrl,
        projectId,
        reactVersion,
        deps,
      );

    assertEquals(
      await bundle("https://modules-a.example.test", "19.1.0"),
      "https://modules-a.example.test:19.1.0",
    );
    assertEquals(
      await bundle("https://modules-b.example.test", "19.1.0"),
      "https://modules-b.example.test:19.1.0",
    );
    assertEquals(
      await bundle("https://modules-a.example.test", "19.2.0"),
      "https://modules-a.example.test:19.2.0",
    );
    assertEquals(transformed, [
      "https://modules-a.example.test:19.1.0",
      "https://modules-b.example.test:19.1.0",
      "https://modules-a.example.test:19.2.0",
    ]);
  });

  it("caches client bundle transforms by the configured server external package set", async () => {
    let transformCalls = 0;
    const deps = {
      transformToESM: (
        _source: string,
        _filePath: string,
        _projectDir: string,
        _adapter: RuntimeAdapter,
        options: { serverExternalPackages?: readonly string[] },
      ) => {
        transformCalls++;
        return Promise.resolve(options.serverExternalPackages?.join(",") ?? "baseline");
      },
    };
    const bundle = (serverExternalPackages?: readonly string[]) =>
      bundleComponentForClient(
        "export default function Page() { return null; }",
        "/project/app/server-external-identity.tsx",
        "/project",
        {} as RuntimeAdapter,
        "https://modules.example.test",
        "project-server-external-identity",
        "19.1.0",
        deps,
        undefined,
        "off",
        undefined,
        undefined,
        serverExternalPackages,
      );

    assertEquals(await bundle(), "baseline");
    assertEquals(await bundle(["knex"]), "knex");
    assertEquals(await bundle(["knex", "@prisma/client"]), "knex,@prisma/client");
    assertEquals(await bundle(["@prisma/client", "knex"]), "knex,@prisma/client");
    assertEquals(transformCalls, 3);
  });

  it("keeps mainline off identity and isolates enabled snapshots and origins", async () => {
    const transformed: string[] = [];
    const deps = {
      transformToESM: (
        _source: string,
        _filePath: string,
        _projectDir: string,
        _adapter: RuntimeAdapter,
        options: {
          moduleServerOrigin?: string;
          dependencyPinningCacheKey?: string;
        },
      ) => {
        const result = `${options.dependencyPinningCacheKey}:${options.moduleServerOrigin}`;
        transformed.push(result);
        return Promise.resolve(result);
      },
    };
    const bundle = (dependencyPinningCacheKey: string, moduleServerOrigin: string) =>
      bundleComponentForClient(
        "export default function Page() { return null; }",
        "/project/app/pin-identity.tsx",
        "/project",
        {} as RuntimeAdapter,
        "https://modules.example.test",
        "project-pin-identity",
        "19.1.0",
        deps,
        moduleServerOrigin,
        dependencyPinningCacheKey,
      );

    const flagOffA = await bundle("off", "https://app-a.example");
    const flagOffB = await bundle("off", "https://app-b.example");
    const snapshotA = await bundle(PIN_KEY_A, "https://app-a.example");
    const snapshotAOtherOrigin = await bundle(
      PIN_KEY_A,
      "https://app-b.example",
    );
    const snapshotB = await bundle(PIN_KEY_B, "https://app-a.example");

    assertEquals(flagOffB, flagOffA);
    assertEquals(snapshotA, `${PIN_KEY_A}:https://app-a.example`);
    assertEquals(
      snapshotAOtherOrigin,
      `${PIN_KEY_A}:https://app-b.example`,
    );
    assertEquals(snapshotB, `${PIN_KEY_B}:https://app-a.example`);
    assertEquals(transformed, [
      "off:https://app-a.example",
      `${PIN_KEY_A}:https://app-a.example`,
      `${PIN_KEY_A}:https://app-b.example`,
      `${PIN_KEY_B}:https://app-a.example`,
    ]);
  });

  it("uses the default React version for missing completed-cache identity", async () => {
    const source = "export default function Page() { return null; }";
    const filePath = "/project/app/default-react-identity.tsx";
    const projectDir = "/project";
    const projectId = "project-default-react-identity";
    let transformCalls = 0;

    const deps = {
      transformToESM: () => {
        transformCalls++;
        return Promise.resolve("default-react-bundle");
      },
    };

    const bundle = (reactVersion?: string) =>
      bundleComponentForClient(
        source,
        filePath,
        projectDir,
        {} as RuntimeAdapter,
        "https://modules-a.example.test",
        projectId,
        reactVersion,
        deps,
      );

    assertEquals(await bundle(undefined), "default-react-bundle");
    assertEquals(await bundle(DEFAULT_REACT_VERSION), "default-react-bundle");
    assertEquals(transformCalls, 1);
  });

  it("does not share in-flight client bundle transforms across module server URL and React version", async () => {
    const source = "export default function Page() { return null; }";
    const filePath = "/project/app/transform-flight-identity.tsx";
    const projectDir = "/project";
    const projectId = "project-transform-flight-identity";
    const transforms = new Map<
      string,
      ReturnType<typeof Promise.withResolvers<string>>
    >();

    const deps = {
      transformToESM: (
        _source: string,
        _filePath: string,
        _projectDir: string,
        _adapter: RuntimeAdapter,
        options: { moduleServerUrl?: string; reactVersion?: string },
      ) => {
        const key = `${options.moduleServerUrl}:${options.reactVersion}`;
        const transform = Promise.withResolvers<string>();
        transforms.set(key, transform);
        return transform.promise;
      },
    };

    const bundle = (moduleServerUrl: string, reactVersion: string) =>
      bundleComponentForClient(
        source,
        filePath,
        projectDir,
        {} as RuntimeAdapter,
        moduleServerUrl,
        projectId,
        reactVersion,
        deps,
      );

    const baseline = bundle("https://modules-a.example.test", "19.1.0");
    const moduleServerChanged = bundle("https://modules-b.example.test", "19.1.0");
    const reactChanged = bundle("https://modules-a.example.test", "19.2.0");

    await waitFor(() => transforms.size === 3);
    transforms.get("https://modules-a.example.test:19.1.0")?.resolve("bundle-a");
    transforms.get("https://modules-b.example.test:19.1.0")?.resolve("bundle-b");
    transforms.get("https://modules-a.example.test:19.2.0")?.resolve("bundle-c");

    assertEquals(await Promise.all([baseline, moduleServerChanged, reactChanged]), [
      "bundle-a",
      "bundle-b",
      "bundle-c",
    ]);
  });

  it("does not let a stale transform overwrite its replacement cache entry", async () => {
    using time = new FakeTime();
    const staleTransform = Promise.withResolvers<string>();
    const transformStarted = Promise.withResolvers<void>();
    let transformCalls = 0;
    const source = "export default function Page() { return null; }";
    const args = [
      source,
      "/project/app/stale.tsx",
      "/project",
      {} as RuntimeAdapter,
      undefined,
      "project-1",
      "19.1.0",
    ] as const;

    const stale = bundleComponentForClient(...args, {
      transformToESM: () => {
        transformCalls++;
        transformStarted.resolve(undefined);
        return staleTransform.promise;
      },
    });
    await transformStarted.promise;

    await time.tickAsync(5 * 60_000);
    const replacement = await bundleComponentForClient(...args, {
      transformToESM: () => {
        transformCalls++;
        return Promise.resolve("replacement-code");
      },
    });
    assertEquals(replacement, "replacement-code");

    staleTransform.resolve("stale-code");
    assertEquals(await stale, "stale-code");
    assertEquals(
      await bundleComponentForClient(...args, {
        transformToESM: () => {
          transformCalls++;
          return Promise.resolve("unexpected-code");
        },
      }),
      "replacement-code",
    );
    assertEquals(transformCalls, 2);
  });
});

describe("rendering/component-handling client hydration compile mode", () => {
  afterAll(async () => {
    await stopEsbuild();
  });

  const HYDRATION_SOURCE = [
    "function unusedHelper() { return 2; }",
    "export default function Page() { return null; }",
  ].join("\n");

  function pageEntity(path: string): EntityInfo {
    return {
      entity: {
        id: path,
        path,
        slug: "compile-mode",
        type: "page",
        content: HYDRATION_SOURCE,
        frontmatter: {},
        kind: "tsx",
      },
    };
  }

  async function renderClientModule(mode: "development" | "production"): Promise<string> {
    const path = `/compile-mode-project/app/${mode}.tsx`;
    const adapter = createMockAdapter();
    adapter.fs.files.set(path, HYDRATION_SOURCE);

    const result = await handleComponentPage(
      pageEntity(path),
      "compile-mode",
      "/compile-mode-project",
      undefined,
      adapter as unknown as RuntimeAdapter,
      {
        projectId: "compile-mode-project",
        contentSourceId: "release-compile-mode",
        mode,
      },
    );

    const clientModuleCode = result.pageBundle.clientModuleCode;
    assert(clientModuleCode !== undefined, "Expected a client hydration bundle");
    return clientModuleCode;
  }

  const invalidComponent = "export default function Live() { return <div>; }";
  const validComponent = "export default function Live() { return null; }";
  const importingPage = 'import Live from "../components/Live.tsx"; export default Live;';
  const missingAlias = 'export { default } from "@/X.tsx";';
  const crossProject = 'export { default } from "sample-ui@1.2.3/@/Widget.tsx";';
  const crossProjectMessage =
    'Cross-project import "sample-ui@1.2.3/@/Widget.tsx" is not supported. ' +
    "Copy the module into this project or install it as a package.";
  const diagnosticCases = [
    {
      kind: "missing-alias",
      pageSource: missingAlias,
      relativePath: true,
      expectedMessage: "@/X.tsx (from app/page.tsx): Alias path not found: @/X.tsx",
      projectDiagnostic: true,
    },
    {
      kind: "missing-relative",
      pageSource: 'export { default } from "./Missing.tsx";',
      expectedMessage: "File not found: tried extensions",
      projectDiagnostic: true,
    },
    {
      kind: "cross-project",
      pageSource: crossProject,
      relativePath: true,
      expectedMessage: `Component transformation failed for app/page.tsx: ${crossProjectMessage}`,
      projectDiagnostic: true,
    },
    {
      kind: "nested-cross-project",
      dependencySource: crossProject,
      expectedMessage: crossProjectMessage,
      projectDiagnostic: true,
    },
    {
      kind: "missing-and-platform",
      pageSource: `import "@/X.tsx"; ${importingPage}`,
      failedRead: "Live.tsx",
      expectedMessage: "Alias path not found: @/X.tsx",
      projectDiagnostic: false,
    },
    {
      kind: "lookup-failure",
      pageSource: missingAlias,
      failedStat: true,
      expectedMessage: "Alias path not found: @/X.tsx",
      projectDiagnostic: false,
    },
    {
      kind: "syntax",
      dependencySource: invalidComponent,
      projectDiagnostic: true,
    },
    {
      kind: "direct",
      pageSource: invalidComponent,
      projectDiagnostic: true,
    },
    {
      kind: "stored-direct",
      pageSource: invalidComponent,
      relativePath: true,
      projectDiagnostic: true,
    },
    {
      kind: "legacy-assertion",
      dependencySource:
        'import data from "./data.json" assert { type: "json" }; export default function Live() { return <div>unterminated; }',
      projectDiagnostic: true,
    },
    {
      kind: "platform",
      failedRead: "Live.tsx",
      projectDiagnostic: false,
    },
    {
      kind: "mixed",
      pageSource:
        'import Live from "../components/Live.tsx"; import "../components/Broken.tsx"; export default Live;',
      dependencySource: invalidComponent,
      failedRead: "Broken.tsx",
      projectDiagnostic: false,
    },
    {
      kind: "decorator",
      dependencySource: "export default class Live { method(@decorate parameter: string) {} }",
      projectDiagnostic: false,
    },
  ];
  for (const testCase of diagnosticCases) {
    it(`classifies ${testCase.kind} failures in project component pages`, async () => {
      const projectDir = `/component-diagnostic-${testCase.kind}`;
      const path = testCase.relativePath ? "app/page.tsx" : `${projectDir}/app/page.tsx`;
      const dependency = `${projectDir}/components/Live.tsx`;
      const source = testCase.pageSource ?? importingPage;
      const adapter = createMockAdapter();
      adapter.fs.files.set(path, source);
      adapter.fs.files.set(dependency, testCase.dependencySource ?? validComponent);
      adapter.fs.files.set(`${projectDir}/components/Broken.tsx`, "export default null;");
      if (testCase.failedStat) {
        const stat = adapter.fs.stat.bind(adapter.fs);
        adapter.fs.stat = (file) =>
          file.endsWith("/X.tsx") ? Promise.reject(new Error("Storage unavailable")) : stat(file);
      }
      if (testCase.failedRead) {
        const failedPath = `${projectDir}/components/${testCase.failedRead}`;
        const readFile = adapter.fs.readFile.bind(adapter.fs);
        adapter.fs.readFile = (file) =>
          file === failedPath
            ? Promise.reject(new Error("Cannot find module 'react-dom'"))
            : readFile(file);
      }
      const captured: unknown[] = [];
      setApplicationErrorReporter({
        capture(error) {
          captured.push(error);
          return "event-id";
        },
        flush: () => Promise.resolve(true),
      });
      try {
        const error = await assertRejects(() =>
          handleComponentPage(
            { entity: { ...pageEntity(path).entity, content: source } },
            "diagnostic",
            projectDir,
            undefined,
            adapter,
            { projectId: projectDir, contentSourceId: "release-diagnostic", mode: "production" },
          )
        );
        assert(error instanceof Error);
        assert(
          error.message.includes(
            testCase.expectedMessage ??
              (testCase.pageSource === invalidComponent ? "page.tsx" : "Live.tsx"),
          ),
          error.message,
        );
        if (testCase.failedRead) assert(error.message.includes(testCase.failedRead));
        captureApplicationError(error, { boundary: "ssr.render" });
        assertEquals(captured.length, testCase.projectDiagnostic ? 0 : 1);
        assertEquals(isProjectComponentDiagnostic(error), testCase.projectDiagnostic);
      } finally {
        setApplicationErrorReporter(undefined);
      }
    });
  }

  it("builds a preloaded page with its props without loading it again", async () => {
    const path = "/compile-mode-project/app/preloaded.tsx";
    const adapter = createMockAdapter();
    adapter.fs.files.set(path, HYDRATION_SOURCE);
    const readFile = adapter.fs.readFile.bind(adapter.fs);
    let reads = 0;
    adapter.fs.readFile = (file: string) => {
      if (file === path) reads += 1;
      return readFile(file);
    };
    const renderer = new PageRenderer({
      projectDir: "/compile-mode-project",
      mode: "production",
      environment: "production",
      config: { react: { version: "19.2.4" } },
      adapter: adapter as unknown as RuntimeAdapter,
      componentRegistry: {} as never,
      compileMDX: () => Promise.resolve({ compiledCode: "", frontmatter: {}, headings: [] }),
    });
    const options = { projectId: "compile-mode-project", contentSourceId: "release-preloaded" };

    const loadedPage = await renderer.preloadComponentPage(pageEntity(path), undefined, options);
    const readsWhilePreloading = reads;
    const result = await renderer.preparePageBundles(
      pageEntity(path),
      "preloaded",
      undefined,
      { ...options, props: { title: "from data" } },
      loadedPage,
    );

    assert(readsWhilePreloading > 0, "Expected the preload to read the page");
    assertEquals(reads, readsWhilePreloading);
    assertEquals(result.pageElement?.type, loadedPage?.PageComponent);
    assertEquals(result.pageElement?.props, { title: "from data" });
    assertEquals(result.clientModuleCode, loadedPage?.clientModuleCode);
  });

  it("emits a production hydration bundle without an inline sourcemap", async () => {
    const code = await renderClientModule("production");

    assertEquals(code.includes("sourceMappingURL=data:"), false);
    assertEquals(code.includes("unusedHelper"), false);
    assertEquals(code.includes("__name"), false);
  });

  it("keeps the development hydration bundle debuggable", async () => {
    const code = await renderClientModule("development");

    assertEquals(code.includes("sourceMappingURL=data:"), true);
    assertEquals(code.includes("unusedHelper"), true);
    assertEquals(code.includes("__name"), true);
  });

  it("keeps the hydration cache entries of the two compile modes apart", async () => {
    const transformed: boolean[] = [];
    const deps = {
      transformToESM: (
        _source: string,
        _filePath: string,
        _projectDir: string,
        _adapter: RuntimeAdapter,
        options: { dev: boolean },
      ) => {
        transformed.push(options.dev);
        return Promise.resolve(options.dev ? "dev-bundle" : "production-bundle");
      },
    };
    const bundle = (dev: boolean) =>
      bundleComponentForClient(
        "export default function Page() { return null; }",
        "/compile-mode-project/app/cache-identity.tsx",
        "/compile-mode-project",
        {} as RuntimeAdapter,
        "https://modules.example.test",
        "project-compile-mode-identity",
        "19.1.0",
        deps,
        undefined,
        "off",
        undefined,
        undefined,
        undefined,
        dev,
      );

    assertEquals(await bundle(false), "production-bundle");
    assertEquals(await bundle(true), "dev-bundle");
    assertEquals(await bundle(false), "production-bundle");
    assertEquals(transformed, [false, true]);
  });

  it("passes the request environment, not the compile mode, to the SSR loader", async () => {
    // A hosted preview render is compile mode "production" with environment
    // "preview": the Studio Navigator node positions must follow `environment`,
    // so they cannot be derived from `mode`.
    // Node-position injection is provided by the first-party parser extension.
    await ensureDefaultParserContracts();

    const source = "export default function Page() { return <div>hi</div>; }";
    const renderPageRoot = async (environment: "preview" | "production") => {
      const path = `/compile-mode-project/app/env-${environment}.tsx`;
      const adapter = createMockAdapter();
      adapter.fs.files.set(path, source);

      const result = await handleComponentPage(
        {
          entity: {
            id: path,
            path,
            slug: "compile-mode",
            type: "page",
            content: source,
            frontmatter: {},
            kind: "tsx",
          },
        } as EntityInfo,
        "compile-mode",
        "/compile-mode-project",
        undefined,
        adapter as unknown as RuntimeAdapter,
        {
          projectId: "compile-mode-project",
          contentSourceId: `release-env-${environment}`,
          mode: "production",
          environment,
        },
      );

      const Page = result.pageElement.type as (
        props: Record<string, unknown>,
      ) => { props: Record<string, unknown> };
      return Page({}).props;
    };

    const preview = await renderPageRoot("preview");
    assertEquals(
      preview["data-node-file"],
      "app/env-preview.tsx",
      "environment 'preview' must reach the SSR loader so Studio Navigator node positions are injected",
    );
    assertEquals(
      preview["data-node-line"],
      "1",
      "the injected node position must name the source line",
    );

    const production = await renderPageRoot("production");
    assertEquals(
      production["data-node-file"],
      undefined,
      "environment 'production' must not inject Studio Navigator node positions",
    );
  });
});
