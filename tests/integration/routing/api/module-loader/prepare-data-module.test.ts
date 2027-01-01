import "#veryfront/schemas/_test-setup.ts";
/**
 * The data module a hosted page is built into for its project worker.
 *
 * These cases resolve module paths against the working directory, as the
 * hosted server does, so they live with the integration tests.
 *
 * @module tests/integration/routing/api/module-loader/prepare-data-module
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "#veryfront/compat/path";
import { cwd } from "#veryfront/compat/process.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { prepareDataModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  __setDependencyStoreForTests,
  createDependencyStore,
} from "#veryfront/transforms/dependency-store/index.ts";

describe("prepareDataModule", () => {
  afterAll(async () => {
    const { stop } = await import("veryfront/extensions/bundler");
    await stop();
  });

  // A hosted project has no host files: the server runs with the project
  // directory at its working directory and the API adapter serves the source,
  // so the router hands over a page as "app/page.tsx", relative to it.
  it("resolves a project-relative page's imports from the page's own directory", async () => {
    const projectDir = cwd();
    const hosted = createMockAdapter();
    hosted.fs.files.set(
      join(projectDir, "app", "page.tsx"),
      `import { marker } from "./helper.ts";
export function getServerData() {
  return { props: { marker } };
}
export default function Page() {
  return null;
}
`,
    );
    hosted.fs.files.set(
      join(projectDir, "app", "helper.ts"),
      `export const marker = "hosted-relative-import";\n`,
    );

    const prepared = await prepareDataModule({
      projectDir,
      modulePath: "app/page.tsx",
      adapter: hosted,
    });

    assert(
      prepared.source.includes("hosted-relative-import"),
      "the page's ./helper.ts import must resolve beside app/page.tsx",
    );
  });

  // A module path is relative to the working directory, as validateModulePath()
  // reads it, even when the project is a folder below it.
  it("resolves a module path relative to the working directory, not the project", async () => {
    const projectDir = join(cwd(), "site");
    const adapter = createMockAdapter();
    adapter.fs.files.set(
      join(projectDir, "app", "page.tsx"),
      `export function getServerData() {
  return { props: { marker: "cwd-relative-module-path" } };
}
`,
    );

    const prepared = await prepareDataModule({
      projectDir,
      modulePath: join("site", "app", "page.tsx"),
      adapter,
    });

    assertStringIncludes(prepared.source, "cwd-relative-module-path");
  });

  /** A hosted project: its adapter serves these files under the working directory. */
  function hostedProject(files: Record<string, string>) {
    const projectDir = cwd();
    const adapter = createMockAdapter();
    for (const [path, source] of Object.entries(files)) {
      adapter.fs.files.set(join(projectDir, path), source);
    }
    return { projectDir, adapter };
  }

  // The AI template's chat page (veryfront-issue-inbox#5346): its UI imports
  // a framework chat module and, through its Markdown renderer, a versioned
  // package the worker build cannot resolve. The worker never renders.
  const CHAT_PAGE = `"use client";
import { Chat } from "veryfront/chat";
import { MarkdownRenderer } from "./markdown-renderer.tsx";
export default function Page() {
  return <Chat agentId="assistant" renderer={MarkdownRenderer} />;
}
`;
  const MARKDOWN_RENDERER = `import ReactMarkdown from "react-markdown@9.0.3";
export function MarkdownRenderer({ source }: { source: string }) {
  return <ReactMarkdown>{source}</ReactMarkdown>;
}
`;

  it("leaves out a component's computed import next to destructured values", async () => {
    const projectDir = cwd();
    const hosted = createMockAdapter();
    hosted.fs.files.set(
      join(projectDir, "app", "page.tsx"),
      `const { labels: { title = "plans" } = {} } = { labels: {} };
export function getServerData() {
  return { props: { title } };
}
export default function Page({ path }) {
  return <button onClick={() => import(path)}>{title}</button>;
}
`,
    );

    const prepared = await prepareDataModule({
      projectDir,
      modulePath: "app/page.tsx",
      adapter: hosted,
    });

    assert(prepared.source.includes("plans"));
  });

  it("leaves out the imports only a page's components use", async () => {
    const prepared = await prepareDataModule({
      ...hostedProject({
        "app/page.tsx": `${CHAT_PAGE}
export function getServerData() {
  return { props: { marker: "chat-page-data" } };
}
`,
        "app/markdown-renderer.tsx": MARKDOWN_RENDERER,
      }),
      modulePath: "app/page.tsx",
    });

    assertStringIncludes(prepared.source, "chat-page-data");
    assertEquals(prepared.source.includes("react-markdown"), false);
    assertEquals(prepared.source.includes("veryfront/chat"), false);
  });

  it("keeps a JSON import its data function uses through a project alias", async () => {
    const prepared = await prepareDataModule({
      ...hostedProject({
        "app/page.tsx": `${CHAT_PAGE}
import labels from "@/labels.json" with { type: "json" };
export function getServerData() {
  return { props: { title: labels.title } };
}
`,
        "app/markdown-renderer.tsx": MARKDOWN_RENDERER,
        "labels.json": `{ "title": "json-alias-import" }\n`,
      }),
      modulePath: "app/page.tsx",
    });

    assertStringIncludes(prepared.source, "json-alias-import");
    assertEquals(prepared.source.includes("react-markdown"), false);
  });

  it("keeps a JSON import its data function uses through an import-map key", async () => {
    const prepared = await prepareDataModule({
      ...hostedProject({
        "deno.json": `{ "imports": { "@data/": "./data/" } }\n`,
        "app/page.tsx": `${CHAT_PAGE}
import labels from "@data/labels.json" with { type: "json" };
export function getServerData() {
  return { props: { title: labels.title } };
}
`,
        "app/markdown-renderer.tsx": MARKDOWN_RENDERER,
        "data/labels.json": `{ "title": "json-import-map-import" }\n`,
      }),
      modulePath: "app/page.tsx",
    });

    assertStringIncludes(prepared.source, "json-import-map-import");
    assertEquals(prepared.source.includes("react-markdown"), false);
  });

  it("keeps a JSON import its data function uses through an import-map key with no extension", async () => {
    const prepared = await prepareDataModule({
      ...hostedProject({
        "deno.json": `{ "imports": { "labels": "./data/labels.json" } }\n`,
        "app/page.tsx": `${CHAT_PAGE}
import labels from "labels" with { type: "json" };
export function getServerData() {
  return { props: { title: labels.title } };
}
`,
        "app/markdown-renderer.tsx": MARKDOWN_RENDERER,
        "data/labels.json": `{ "title": "json-bare-key-import" }\n`,
      }),
      modulePath: "app/page.tsx",
    });

    assertStringIncludes(prepared.source, "json-bare-key-import");
    assertEquals(prepared.source.includes("react-markdown"), false);
  });

  it("leaves out a component's imports when the page imports it with no extension", async () => {
    const prepared = await prepareDataModule({
      ...hostedProject({
        "app/page.tsx": `${CHAT_PAGE.replace("./markdown-renderer.tsx", "./markdown-renderer")}
export function getServerData() {
  return { props: { marker: "extensionless-component" } };
}
`,
        "app/markdown-renderer.tsx": MARKDOWN_RENDERER,
      }),
      modulePath: "app/page.tsx",
    });

    assertStringIncludes(prepared.source, "extensionless-component");
    assertEquals(prepared.source.includes("react-markdown"), false);
  });

  it("does not take import text in a comment or a string for an import", async () => {
    const prepared = await prepareDataModule({
      ...hostedProject({
        "app/page.tsx": `${CHAT_PAGE}
/*
import "react-markdown@9.0.3";
*/
const usage = \`
import "react-markdown@9.0.3";
\`;
export function getServerData() {
  return { props: { marker: "commented-import", usage } };
}
`,
        "app/markdown-renderer.tsx": `/*
import "react-markdown@9.0.3";
*/
${MARKDOWN_RENDERER}`,
      }),
      modulePath: "app/page.tsx",
    });

    assertStringIncludes(prepared.source, "commented-import");
  });

  it("does not read the component tree for a page or layout without data exports", async () => {
    const project = hostedProject({
      "app/page.tsx": CHAT_PAGE,
      "app/layout.tsx": CHAT_PAGE,
      "app/markdown-renderer.tsx": MARKDOWN_RENDERER,
    });
    const fs = project.adapter.fs;
    const readFile = fs.readFile.bind(fs);
    const reads: string[] = [];
    fs.readFile = (path, ...args) => {
      if (path.endsWith("markdown-renderer.tsx")) reads.push(path);
      return readFile(path, ...args);
    };
    for (const modulePath of ["app/page.tsx", "app/layout.tsx"]) {
      const { noDataFunction } = await prepareDataModule({ ...project, modulePath });
      assertEquals(noDataFunction, true);
    }
    assertEquals(reads, []);
  });

  for (
    const declaration of [
      'export * from "./hooks.ts";',
      'export /* hooks */ * from "./hooks.ts";',
      'export { load as get\\u0053erverData } from "./hooks.ts";',
      'export { load as getServerData } from "./hooks.ts";',
      'export { load as "getStaticData" } from "./hooks.ts";',
    ]
  ) {
    it(`keeps data re-exports through ${declaration}`, async () => {
      const prepared = await prepareDataModule({
        ...hostedProject({
          "app/page.tsx": CHAT_PAGE + declaration,
          "app/hooks.ts":
            'export const load = () => "worker-data"; export const getStaticData = load;',
          "app/markdown-renderer.tsx": MARKDOWN_RENDERER,
        }),
        modulePath: "app/page.tsx",
      });
      assertStringIncludes(prepared.source, "worker-data");
      assertEquals(prepared.noDataFunction, undefined);
    });
  }

  it("still says that there is no data function when it reuses a build", async () => {
    const project = hostedProject({ "app/page.tsx": "export default () => null;" });
    let reads = 0;
    const readFile = project.adapter.fs.readFile.bind(project.adapter.fs);
    project.adapter.fs.readFile = (...args) => {
      reads++;
      return readFile(...args);
    };
    Object.assign(project.adapter.fs, {
      getSourceSnapshotIdentity: () => "no-data-function",
      getSourceSnapshotFingerprint: () => "1",
    });
    const first = await prepareDataModule({ ...project, modulePath: "app/page.tsx" });
    const readsOfBuild = reads;
    const reused = await prepareDataModule({ ...project, modulePath: "app/page.tsx" });
    assertEquals([first.noDataFunction, reused.noDataFunction], [true, true]);
    assertEquals(reads, readsOfBuild);
  });

  it("builds a page that exports no data function", async () => {
    const prepared = await prepareDataModule({
      ...hostedProject({
        "app/page.tsx": CHAT_PAGE,
        "app/markdown-renderer.tsx": MARKDOWN_RENDERER,
      }),
      modulePath: "app/page.tsx",
    });

    assertEquals(prepared.source.includes("react-markdown"), false);
    assertEquals(prepared.source.includes("veryfront/chat"), false);
  });

  it("resolves the non-relative imports a data function uses, through every hop", async () => {
    const prepared = await prepareDataModule({
      ...hostedProject({
        "app/page.tsx": `${CHAT_PAGE}
import { load } from "@/lib/load.ts";
export async function getServerData() {
  return { props: await load() };
}
`,
        "app/markdown-renderer.tsx": MARKDOWN_RENDERER,
        "lib/load.ts": `import { label } from "@/lib/label.ts";
export function load() {
  return { label };
}
`,
        "lib/label.ts": `export const label = "aliased-data-import";
`,
      }),
      modulePath: "app/page.tsx",
    });

    assertStringIncludes(prepared.source, "aliased-data-import");
    assertEquals(prepared.source.includes("Unresolved data module import"), false);
  });

  // An npm import no project file satisfies links from the dependency store,
  // so "cannot resolve" means the registry does not have the package.
  function withoutThePackage<T>(fn: () => Promise<T>): Promise<T> {
    const registry =
      (() => Promise.resolve(new Response("not found", { status: 404 }))) as typeof fetch;
    return withMockFetch(registry, async () => {
      __setDependencyStoreForTests(
        createDependencyStore({ directory: await makeTempDir({ prefix: "dependency-store-" }) }),
      );
      try {
        return await fn();
      } finally {
        __setDependencyStoreForTests();
      }
    });
  }

  it("still fails a data function whose own import cannot resolve", async () => {
    const error = await assertRejects(() =>
      withoutThePackage(() =>
        prepareDataModule({
          ...hostedProject({
            "app/page.tsx": `import ReactMarkdown from "react-markdown@9.0.3";
export function getServerData() {
  return { props: { renderer: typeof ReactMarkdown } };
}
export default function Page() {
  return null;
}
`,
          }),
          modulePath: "app/page.tsx",
        })
      )
    );
    assertStringIncludes(
      (error as Error).message,
      "Dependency react-markdown@9.0.3 was not found (404)",
    );
  });

  it("still fails a module whose scope runs an import it cannot resolve", async () => {
    const error = await assertRejects(() =>
      withoutThePackage(() =>
        prepareDataModule({
          ...hostedProject({
            "app/page.tsx": `import { register } from "widgets@1.0.0";
register("page");
export function getServerData() {
  return { props: {} };
}
export default function Page() {
  return null;
}
`,
          }),
          modulePath: "app/page.tsx",
        })
      )
    );
    assertStringIncludes((error as Error).message, "Dependency widgets@1.0.0 was not found (404)");
  });

  // A side-effect import a data function depends on: the registered module
  // sets a global the data function reads.
  const REGISTER = `globalThis.__dataRegistry = "side-effect-import-ran";\n`;
  const registeredPage = (specifier: string) =>
    `import ${JSON.stringify(specifier)};
export function getServerData() {
  return { props: { registry: (globalThis as { __dataRegistry?: string }).__dataRegistry } };
}
export default function Page() {
  return null;
}
`;

  it("keeps a relative side-effect import of a data module", async () => {
    const prepared = await prepareDataModule({
      ...hostedProject({
        "app/page.tsx": registeredPage("../lib/register.ts"),
        "lib/register.ts": REGISTER,
      }),
      modulePath: "app/page.tsx",
    });

    assertStringIncludes(prepared.source, "side-effect-import-ran");
  });

  it("keeps a side-effect import of a data module through a project alias", async () => {
    const prepared = await prepareDataModule({
      ...hostedProject({
        "app/page.tsx": registeredPage("@/lib/register.ts"),
        "lib/register.ts": REGISTER,
      }),
      modulePath: "app/page.tsx",
    });

    assertStringIncludes(prepared.source, "side-effect-import-ran");
  });

  it("keeps a side-effect import of a data module through an import-map key", async () => {
    const prepared = await prepareDataModule({
      ...hostedProject({
        "deno.json": `{ "imports": { "some-alias/": "./lib/" } }\n`,
        "app/page.tsx": registeredPage("some-alias/register.ts"),
        "lib/register.ts": REGISTER,
      }),
      modulePath: "app/page.tsx",
    });

    assertStringIncludes(prepared.source, "side-effect-import-ran");
  });
});
