import type { VeryfrontConfig } from "#veryfront/config";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { register as registerContract } from "#veryfront/extensions/contracts.ts";
import type { ExtensionFactory } from "#veryfront/extensions/types.ts";
import {
  type ReleaseAssetBuildClient,
  runReleaseAssetBuild,
} from "#veryfront/release-assets/build-executor.ts";
import { createCompileProjectCss } from "#veryfront/release-assets/css-compile.ts";
import {
  parseReleaseAssetManifest,
  type ReleaseAssetManifest,
} from "#veryfront/release-assets/manifest-schema.ts";
import { registerManifestFetcherForRelease } from "#veryfront/release-assets/manifest-cache.ts";
import { transformToESM } from "#veryfront/transforms/pipeline/index.ts";
import extTailwindFactory from "../../../extensions/ext-css-tailwind/src/index.ts";
import extContentMdxFactory from "../../../extensions/ext-content-mdx/src/index.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";

export interface TestProject {
  config: VeryfrontConfig;
  files: Record<string, string>;
}

export interface BuiltRelease {
  dir: string;
  releaseId: string;
  projectId: string;
  project: TestProject;
  manifest: ReleaseAssetManifest;
  uploads: string[];
  dispose(): Promise<void>;
}

const noopLogger = { debug() {}, info() {}, warn() {}, error() {} };

export async function registerBuildExtensions(): Promise<void> {
  for (const factory of [extTailwindFactory, extContentMdxFactory] as ExtensionFactory[]) {
    await factory().setup?.(
      {
        config: {},
        logger: noopLogger,
        provide: (name: string, impl: unknown) => registerContract(name, impl),
        get: () => undefined,
        resolve: () => {
          throw new Error("resolve not used in setup");
        },
      } as never,
    );
  }
}

export const PAGES_PROJECT: TestProject = {
  config: { layout: "MainLayout" } as VeryfrontConfig,
  files: {
    "pages/index.tsx": [
      `import { query } from "../lib/db";`,
      `import Button from "../components/Button";`,
      `const TABLE = "MARK_PAGE_CONSTANT";`,
      `export async function getServerData() { return { props: { rows: await query(TABLE + "MARK_PAGE_LOADER") } }; }`,
      `export default function Page() { return <Button label="MARK_PAGE_VIEW" />; }`,
    ].join("\n"),
    "pages/notes.mdx": [
      `import { query } from "../lib/db";`,
      `import Badge from "@/components/Badge";`,
      ``,
      `export const TOPIC = "MARK_MDX_CONSTANT";`,
      ``,
      `export async function getServerData() { return { props: { rows: await query(TOPIC + "MARK_MDX_LOADER") } }; }`,
      ``,
      `# MARK_MDX_VIEW`,
      ``,
      `<Badge />`,
    ].join("\n"),
    "layouts/MainLayout.tsx": [
      `import { Header } from "@/components/Header";`,
      `export default function MainLayout({ children }) { return <main title="MARK_LAYOUT"><Header />{children}</main>; }`,
    ].join("\n"),
    "components/app.tsx":
      `import "./app.css"; import { theme } from "../lib/theme"; export default function App({ children }) { return <div title={"MARK_APP" + theme}>{children}</div>; }`,
    "components/app.css": `.app { color: red; }`,
    "components/Header.tsx": `export function Header() { return <b>MARK_HEADER</b>; }`,
    "components/Badge.tsx": `export default function Badge() { return <i>MARK_BADGE</i>; }`,
    "components/Button.tsx": [
      `import { format } from "../lib/format";`,
      `import { Row } from "../lib/row-types";`,
      `const later = () => import("./Lazy");`,
      `export default function Button({ label }: { label: string; row?: Row }) { return <button onClick={later}>{format(label)}MARK_BUTTON</button>; }`,
    ].join("\n"),
    "components/Lazy.tsx": `export default function Lazy() { return <i>MARK_LAZY</i>; }`,
    "components/AdminReport.tsx":
      `export default function AdminReport() { return <i>MARK_UNUSED_COMPONENT</i>; }`,
    "pages/labels.tsx": [
      `import labels from "../lib/labels.json" with { type: "json" };`,
      `const widget = (name: string) => import(\`../widgets/\${name}.js\`);`,
      `export default function Labels() { return <i onClick={() => widget("chart")}>{labels.ok}</i>; }`,
    ].join("\n"),
    "widgets/chart.tsx": `export default function Chart() { return <i>MARK_CHART</i>; }`,
    "lib/labels.json": `{"ok":"MARK_LABELS"}`,
    "lib/theme.ts": `export const theme = "MARK_THEME";`,
    "lib/format.ts": `export const format = (value: string) => value + "MARK_FORMAT";`,
    "lib/row-types.ts":
      `export interface Row { id: string }\nexport const source = "MARK_TYPES_ONLY";`,
    "lib/db.ts":
      `import { dsn } from "../server/dsn"; export async function query(sql: string) { return [dsn, sql, "MARK_DB"]; }`,
    "lib/secrets.json": `{"value":"MARK_JSON_UNUSED"}`,
    "server/dsn.ts": `export const dsn = "MARK_DSN";`,
    "src/lib/report.ts": `export const report = "MARK_REPORT";`,
    "AGENTS.md": `# MARK_AGENTS`,
    "knowledge/faq.md": `# MARK_KNOWLEDGE`,
    "agents/helper.md": `# MARK_AGENT`,
    "skills/plan/SKILL.md": `---\nname: plan\ndescription: Plan\n---\n\n# MARK_SKILL`,
  },
};

/** An App Router project, with or without React Server Components. */
export function appProject(rsc: boolean): TestProject {
  return {
    config: { experimental: { rsc } } as VeryfrontConfig,
    files: {
      "app/layout.tsx":
        `export default function Layout({ children }) { return <html><body title="MARK_LAYOUT">{children}</body></html>; }`,
      "app/page.tsx": [
        `import { query } from "../lib/db";`,
        `import Counter from "../components/Counter";`,
        `export default async function Page() { return <Counter rows={await query("MARK_PAGE")} />; }`,
      ].join("\n"),
      "components/Counter.tsx": [
        `"use client";`,
        `import { step } from "../lib/step";`,
        `export default function Counter({ rows }) { return <button>{rows.length + step}MARK_COUNTER</button>; }`,
      ].join("\n"),
      "lib/step.ts": `export const step = "MARK_STEP";`,
      "lib/db.ts": `export async function query(sql: string) { return [sql, "MARK_DB"]; }`,
      "lib/unused.ts": `export const unused = "MARK_UNUSED";`,
    },
  };
}

export async function buildRelease(project: TestProject): Promise<BuiltRelease> {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "vf-page-imports-" }));
  const buildDir = await Deno.makeTempDir({ prefix: "vf-page-imports-build-" });
  for (const [path, content] of Object.entries(project.files)) {
    await Deno.mkdir(`${dir}/${path}`.replace(/\/[^/]+$/, ""), { recursive: true });
    await Deno.writeTextFile(`${dir}/${path}`, content);
  }

  const releaseId = `rel-page-imports-${crypto.randomUUID()}`;
  const projectId = `project-${releaseId}`;
  const uploads: string[] = [];
  let body: unknown;
  const client: ReleaseAssetBuildClient = {
    startReleaseAssetManifestBuild: () =>
      Promise.resolve({ id: "build", manifest_version: 1, state: "building" }),
    listAllReleaseFiles: () =>
      Promise.resolve(
        Object.entries(project.files).map(([path, content]) => ({ path, content })),
      ),
    writeReleaseAsset: (_version, _hash, _type, bytes) => {
      uploads.push(new TextDecoder().decode(bytes));
      return Promise.resolve({ stored: true, existed: false });
    },
    writeReleaseAssetManifest: (_version, manifest) => {
      body = manifest;
      return Promise.resolve({ state: "ready", manifest_version: 1 });
    },
    updateReleaseAssetManifestState: () => Promise.resolve(undefined),
    compileProjectCss: createCompileProjectCss({ projectScope: releaseId }),
  };
  const result = await runReleaseAssetBuild({
    projectReference: "page-imports",
    projectId,
    releaseId,
    releaseVersion: 1,
    releaseVersionRef: releaseId,
    adapter: {
      fs: { readFile: (path: string) => Deno.readTextFile(path) },
    } as unknown as RuntimeAdapter,
    dependencyMode: "source",
    loadConfig: () => Promise.resolve(project.config),
    client,
    transform: (source, file, projectDir, adapter, options) =>
      transformToESM(source, file, projectDir, adapter, options),
  }, buildDir);
  const manifest = parseReleaseAssetManifest(body);
  if (!manifest) throw new Error(`Release build failed: ${result.error}`);
  registerManifestFetcherForRelease(
    releaseId,
    () => Promise.resolve({ state: "ready", manifest_version: 1, manifest }),
  );

  return {
    dir,
    releaseId,
    projectId,
    project,
    manifest,
    uploads,
    dispose: async () => {
      await Deno.remove(dir, { recursive: true });
      await Deno.remove(buildDir, { recursive: true }).catch(() => undefined);
    },
  };
}

export async function requestModule(
  release: Pick<BuiltRelease, "dir" | "releaseId" | "projectId" | "project">,
  sourcePath: string,
  mode: "production" | "preview",
): Promise<{ status: number; body: string }> {
  const response = await serveModule(
    new Request(
      `http://localhost/_vf_modules/${sourcePath.replace(/\.(?:tsx?|jsx|mdx)$/, ".js")}`,
    ),
    {
      projectId: release.projectId,
      projectDir: release.dir,
      adapter: denoAdapter,
      dev: false,
      mode,
      releaseId: mode === "production" ? release.releaseId : null,
      branch: mode === "preview" ? "main" : null,
      isLocalProject: false,
      isProxyMode: true,
      config: release.project.config,
    },
  );
  return { status: response.status, body: await response.text() };
}
