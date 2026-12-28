// @veryfront-test runtime-guarded-deno
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { dirname, join } from "#veryfront/compat/path";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createProjectSourceSnapshot } from "./project-source-snapshot.ts";
import { loadHandlerModule, prepareHandlerModule } from "./loader.ts";

type Files = Record<string, string>;

const fs = createFileSystem();
const READ_ORDER = [".tsx", ".ts", ".jsx", ".js", ".mdx", ".md"];
const RESOLVE_ORDER = [".mdx", ".md", ".tsx", ".jsx", ".ts", ".js"];

function notFound(path: string): Error {
  return Object.assign(new Error(`File not found: ${path}`), { name: "NotFound", code: "ENOENT" });
}

/** A project whose files exist only in the adapter, which finds file endings by itself. */
async function hostedProject(files: Files) {
  const projectDir = join(await makeTempDir(), "hosted");
  const relative = (path: string) =>
    path.startsWith(projectDir) ? path.slice(projectDir.length + 1) : path;
  const pick = (stem: string, order: string[]) =>
    order.map((ext) => stem + ext).find((candidate) => candidate in files);
  const withoutEnding = (path: string) => path.replace(/\.(mdx|md|tsx|jsx|ts|js)$/, "");
  const asked: string[] = [];
  const adapter = {
    ...denoAdapter,
    fs: {
      ...denoAdapter.fs,
      readFile(path: string) {
        const name = relative(path);
        const found = name in files ? name : pick(withoutEnding(name), READ_ORDER);
        return found === undefined
          ? Promise.reject(notFound(path))
          : Promise.resolve(files[found]!);
      },
      stat: (path: string) => Promise.reject(notFound(path)),
      exists: (path: string) => Promise.resolve(relative(path) in files),
      resolveFile(path: string, options?: { allowPagesPrefix?: boolean }) {
        const name = relative(path);
        asked.push(name);
        const stem = withoutEnding(name);
        const found = name in files ? name : pick(stem, RESOLVE_ORDER) ??
          (options?.allowPagesPrefix === false
            ? undefined
            : pick(`pages/${stem}`, RESOLVE_ORDER)) ??
          pick(`${stem}/index`, RESOLVE_ORDER);
        return Promise.resolve(found ?? null);
      },
    },
  } as unknown as RuntimeAdapter;
  return { projectDir, adapter, asked };
}

async function localProject(files: Files) {
  const projectDir = await makeTempDir();
  for (const [path, contents] of Object.entries(files)) {
    await fs.mkdir(dirname(join(projectDir, path)), { recursive: true });
    await fs.writeTextFile(join(projectDir, path), contents);
  }
  return { projectDir, adapter: denoAdapter };
}

const ROUTE = "app/api/value/route.ts";

async function answer(
  project: { projectDir: string; adapter: RuntimeAdapter },
  route = ROUTE,
): Promise<string> {
  const loaded = await loadHandlerModule({
    projectDir: project.projectDir,
    modulePath: join(project.projectDir, route),
    adapter: project.adapter,
    config: undefined,
    allowHostProjectCodeExecution: true,
  });
  const response = await (loaded as { GET: () => Response | Promise<Response> }).GET();
  return await response.text();
}

function routeFor(specifier: string): string {
  return `import { value } from "${specifier}";
export function GET() { return new Response(value); }`;
}

const TYPED = (value: string) =>
  `interface Shape { text: string }
const shape: Shape = { text: "${value}" };
export const value: string = shape.text;`;
const PLAIN = (value: string) => `export const value = "${value}";`;

const projects = [["hosted", hostedProject], ["local", localProject]] as const;

describe("routing/api/module-loader import resolution", () => {
  for (const [kind, project] of projects) {
    describe(`${kind} project`, () => {
      for (const specifier of ["@/lib/typed", "../../../lib/typed"]) {
        it(`loads a TypeScript file imported as ${specifier}`, async () => {
          const files = { [ROUTE]: routeFor(specifier), "lib/typed.ts": TYPED("typed") };
          assertEquals(await answer(await project(files)), "typed");
        });

        it(`loads a TSX file imported as ${specifier}`, async () => {
          const tsx = `/** @jsxRuntime classic @jsx tag */
const tag = (name: string) => name;
export const value: string = <tsx-file />;`;
          const files = { [ROUTE]: routeFor(specifier), "lib/typed.tsx": tsx };
          assertEquals(await answer(await project(files)), "tsx-file");
        });

        it(`loads a folder's index file imported as ${specifier}`, async () => {
          const files = {
            [ROUTE]: routeFor(specifier),
            "lib/typed/index.ts": `export { value } from "./part";`,
            "lib/typed/part.ts": TYPED("from the folder"),
            "lib/part.ts": TYPED("from beside the folder"),
          };
          assertEquals(await answer(await project(files)), "from the folder");
        });
      }

      it("prefers a file to a folder of the same name", async () => {
        const files = {
          [ROUTE]: routeFor("@/lib/x"),
          "lib/x.js": PLAIN("file"),
          "lib/x/index.ts": PLAIN("folder"),
        };
        assertEquals(await answer(await project(files)), "file");
      });

      it("evaluates a module once when it is imported with and without its ending", async () => {
        const files = {
          [ROUTE]: `import { count } from "@/lib/count";
import { count as same } from "@/lib/count.ts";
count.n++;
export function GET() { return new Response(String(same.n)); }`,
          "lib/count.ts": "export const count: { n: number } = { n: 0 };",
        };
        assertEquals(await answer(await project(files)), "1");
      });

      it("names the import when no file matches", async () => {
        const files = { [ROUTE]: routeFor("@/lib/missing") };
        await assertRejects(async () => answer(await project(files)), Error, "lib/missing");
      });

      for (const specifier of ["../../../../outside", "@/../outside"]) {
        it(`refuses ${specifier}, which leaves the project`, async () => {
          const files = { [ROUTE]: routeFor(specifier) };
          const created = await project(files);
          await fs.writeTextFile(join(dirname(created.projectDir), "outside.ts"), PLAIN("outside"))
            .catch(() => {});
          await assertRejects(() => answer(created), Error, "escapes project");
        });
      }
    });
  }

  it("keeps the order in which a hosted project's files are read", async () => {
    // Every pair of plain JavaScript files loads today, so the choice must not change.
    const endings = [".tsx", ".ts", ".jsx", ".js"];
    for (const first of endings) {
      for (const second of endings.slice(endings.indexOf(first) + 1)) {
        const files = {
          [ROUTE]: routeFor("@/lib/x"),
          [`lib/x${second}`]: PLAIN(second),
          [`lib/x${first}`]: PLAIN(first),
          "lib/x/index.ts": PLAIN("folder"),
          "lib/x.mdx": "# Content",
        };
        assertEquals(await answer(await hostedProject(files)), first);
      }
    }
  });

  it("keeps the order in which a local project's files are read", async () => {
    const endings = [".ts", ".tsx", ".js", ".jsx", ".mjs"];
    for (const [index, first] of endings.entries()) {
      const files: Files = { [ROUTE]: routeFor("@/lib/x"), "lib/x/index.ts": PLAIN("folder") };
      for (const ending of endings.slice(index)) files[`lib/x${ending}`] = PLAIN(ending);
      assertEquals(await answer(await localProject(files)), first);
    }
  });

  it("never takes a file from the pages folder for an import that does not name it", async () => {
    const files = { [ROUTE]: routeFor("@/lib/x"), "pages/lib/x.ts": PLAIN("pages") };
    await assertRejects(async () => answer(await hostedProject(files)), Error, "lib/x");
  });

  it("still loads a file without an ending", async () => {
    const files = { [ROUTE]: routeFor("@/lib/plain"), "lib/plain": PLAIN("no ending") };
    assertEquals(await answer(await hostedProject(files)), "no ending");
  });

  it("loads the TypeScript source for a .js import of a hosted project", async () => {
    const files = { [ROUTE]: routeFor("@/lib/typed.js"), "lib/typed.ts": TYPED("typed") };
    assertEquals(await answer(await hostedProject(files)), "typed");
  });

  it("prepares the same imports for the project's worker", async () => {
    const files = { [ROUTE]: routeFor("@/lib/typed"), "lib/typed.ts": TYPED("prepared") };
    const { projectDir, adapter } = await hostedProject(files);
    const { source } = await prepareHandlerModule({
      projectDir,
      modulePath: join(projectDir, ROUTE),
      adapter,
      config: undefined,
    });
    assertStringIncludes(source, "prepared");
  });

  it("counts a failed lookup as a failed read, so the build may be tried again", async () => {
    const { projectDir, adapter } = await hostedProject({});
    adapter.fs.resolveFile = () => Promise.reject(new Error("connection lost"));
    const snapshot = await createProjectSourceSnapshot(projectDir, adapter);
    await assertRejects(() => snapshot.locate(join(projectDir, "lib/x")), Error, "connection lost");
    assertEquals(snapshot.hasFailedRead(), true);
  });

  it("asks nothing about a path outside the project", async () => {
    const { projectDir, adapter, asked } = await hostedProject({});
    const snapshot = await createProjectSourceSnapshot(projectDir, adapter);
    await assertRejects(() => snapshot.locate(join(projectDir, "..", "outside")));
    assertEquals(asked, []);
  });
});
