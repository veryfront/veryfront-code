// @veryfront-test runtime-guarded-deno
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { realpath, symlink } from "node:fs/promises";
import { dirname, join } from "#veryfront/compat/path";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createProjectSourceSnapshot } from "#veryfront/routing/api/module-loader/project-source-snapshot.ts";
import {
  loadHandlerModule,
  prepareHandlerModule,
} from "#veryfront/routing/api/module-loader/loader.ts";

import {
  getCurrentRequestContext,
  runWithRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";

type Files = Record<string, string>;

const fs = createFileSystem();
const READ_ORDER = [".tsx", ".ts", ".jsx", ".js", ".mdx", ".md"];

function notFound(path: string): Error {
  return Object.assign(new Error(`File not found: ${path}`), { name: "NotFound", code: "ENOENT" });
}

/** A project whose files exist only in the adapter, which finds file endings by itself. */
async function hostedProject(files: Files, { exactReads = false } = {}) {
  const projectDir = join(await realpath(await makeTempDir()), "hosted");
  const relative = (path: string) =>
    path.startsWith(projectDir) ? path.slice(projectDir.length + 1) : path;
  const pick = (stem: string, order: string[]) =>
    order.map((ext) => stem + ext).find((candidate) => candidate in files);
  const withoutEnding = (path: string) => path.replace(/\.(mdx|md|tsx|jsx|ts|js)$/, "");
  const listed: string[] = [];
  const adapter = {
    ...denoAdapter,
    fs: {
      ...denoAdapter.fs,
      readFile(path: string) {
        const name = relative(path);
        const found = name in files || exactReads ? name : pick(withoutEnding(name), READ_ORDER);
        return found === undefined || !(found in files)
          ? Promise.reject(notFound(path))
          : Promise.resolve(files[found]!);
      },
      stat: (path: string) => Promise.reject(notFound(path)),
      exists: (path: string) => Promise.resolve(relative(path) in files),
      async *readDir(path: string) {
        const folder = relative(path);
        listed.push(folder);
        const prefix = folder === "" ? "" : `${folder}/`;
        const names = new Set(
          Object.keys(files).filter((file) => file.startsWith(prefix))
            .map((file) => file.slice(prefix.length)),
        );
        for (const name of names) {
          const [entry, nested] = name.split("/");
          const isDirectory = nested !== undefined;
          yield { name: entry!, isFile: !isDirectory, isDirectory, isSymlink: false };
        }
      },
    },
  } as unknown as RuntimeAdapter;
  return { projectDir, adapter, listed };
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

describe("integration/routing/api import resolution", () => {
  it("keeps local route settings alongside the method exports", async () => {
    const project = await localProject({
      [ROUTE]: "export const maxBodySize = 42; export function POST() { return new Response(); }",
    });
    const loaded = await loadHandlerModule({
      ...project,
      modulePath: join(project.projectDir, ROUTE),
      allowHostProjectCodeExecution: true,
    });
    assertEquals(loaded?.maxBodySize, 42);
  });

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

  it("loads the TypeScript file that a .js import names", async () => {
    for (const ending of [".ts", ".tsx"]) {
      const files = { [ROUTE]: routeFor("@/lib/typed.js"), [`lib/typed${ending}`]: TYPED(ending) };
      assertEquals(await answer(await hostedProject(files)), ending);
      assertEquals(await answer(await hostedProject(files, { exactReads: true })), ending);
      assertEquals(await answer(await localProject(files)), ending);
      const both = { ...files, "lib/typed.js": PLAIN("js") };
      assertEquals(await answer(await hostedProject(both)), "js");
      assertEquals(await answer(await localProject(both)), "js");
    }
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

  for (
    const [name, missing] of [
      ["the API's 404", () => Object.assign(new Error("API request failed"), { status: 404 })],
      ["an unreadable path", () => Object.assign(new Error("Denied"), { code: "EACCES" })],
      ["Deno's unreadable path", () => new Deno.errors.PermissionDenied("Denied")],
      ["a path Deno may not read", () => new Deno.errors.NotCapable("Denied")],
    ] as const
  ) {
    it(`goes on to the next file after ${name}`, async () => {
      const load = async (files: Files) => {
        const project = await hostedProject(files, { exactReads: true });
        const readFile = project.adapter.fs.readFile;
        project.adapter.fs.readFile = (path) =>
          readFile(path).catch(() => {
            throw missing();
          });
        return await answer(project);
      };
      const route = { [ROUTE]: routeFor("@/lib/x") };
      assertEquals(await load({ ...route, "lib/x.tsx": PLAIN("file") }), "file");
      assertEquals(await load({ ...route, "lib/x/index.ts": PLAIN("folder") }), "folder");
      await assertRejects(() => load(route), Error, "lib/x");
    });
  }

  it("uses settings above a stored project only to find the project's files", async () => {
    const route = (name: string) =>
      `import { text } from "${name}";\nexport const GET = () => new Response(text);`;
    for (
      const [target, isFound] of [["./hosted/helper.ts", true], ["./other.ts", false]] as const
    ) {
      const { projectDir, adapter } = await hostedProject({
        "helper.ts": `export const text = "PROJECT_FILE";`,
        "package.ts": route("#from-package"),
        "config.ts": route("#from-config"),
      });
      Object.assign(adapter.fs, {
        isVeryfrontAdapter: () => true,
        isMultiProjectMode: () => true,
        getUnderlyingAdapter: () => adapter.fs,
        getAdapterType: () => "MultiProjectFSAdapter",
      });
      const above = dirname(projectDir);
      const other = `export const text = "OTHER_FILE";`;
      const settings = {
        "package.json": { imports: { "#from-package": target } },
        "tsconfig.json": { compilerOptions: { paths: { "#from-config": [target] } } },
      };
      await fs.mkdir(projectDir, { recursive: true });
      // A copy on this computer makes the setting lead somewhere. The stored file is used.
      await fs.writeTextFile(join(projectDir, "helper.ts"), other);
      await fs.writeTextFile(join(above, "other.ts"), other);
      for (const [name, value] of Object.entries(settings)) {
        await fs.writeTextFile(join(above, name), JSON.stringify(value));
      }
      for (const name of ["package.ts", "config.ts"]) {
        const answer = await prepareHandlerModule({
          projectDir,
          modulePath: join(projectDir, name),
          adapter,
        }).then(({ source }) => source, (error) => String(error));
        const label = `${target} ${name}: ${answer.slice(0, 300)}`;
        assertEquals(answer.includes("PROJECT_FILE"), isFound, label);
        assertEquals(answer.includes("OTHER_FILE"), false, label);
      }
    }
  });

  it("loads local files beside paths that cannot be read", async () => {
    const looped = await localProject({ [ROUTE]: routeFor("@/lib/x"), "lib/x.ts": PLAIN("x") });
    await symlink(join(looped.projectDir, "lib/x"), join(looped.projectDir, "lib/x"));
    assertEquals(await answer(looped), "x");

    const linked = await localProject({
      [ROUTE]: routeFor("@/lib/out/a.js"),
      "lib/real.js": PLAIN("real"),
    });
    const outside = await makeTempDir();
    await symlink(join(linked.projectDir, "lib/real.js"), join(outside, "a.js"));
    await symlink(outside, join(linked.projectDir, "lib/out"));
    assertEquals(await answer(linked), "real");
  });

  it("takes no folder while the file of the same name cannot be found", async () => {
    for (const ending of [".ts", ".js", ".mjs"]) {
      const project = await hostedProject({
        [ROUTE]: routeFor("@/lib/x"),
        [`lib/x${ending}`]: PLAIN("file"),
        "lib/x/index.ts": PLAIN("folder"),
      });
      const readFile = project.adapter.fs.readFile;
      project.adapter.fs.readFile = (path) =>
        /lib\/x(\.\w+)?$/.test(path)
          ? Promise.reject(Object.assign(new Error("API request failed"), { status: 404 }))
          : readFile(path);
      await assertRejects(() => answer(project), Error, "lib/x");
      project.adapter.fs.readFile = readFile;
      assertEquals(await answer(project), "file");
    }
  });

  it("takes no folder while the folder around it cannot be listed", async () => {
    const project = await hostedProject({
      [ROUTE]: routeFor("@/lib/x"),
      "lib/x.ts": PLAIN("file"),
      "lib/x/index.ts": PLAIN("folder"),
    });
    const { fs } = project.adapter;
    const { readFile, readDir } = fs;
    const missing = () => Object.assign(new Error("API request failed"), { status: 404 });
    fs.readFile = (path) =>
      /lib\/x(\.\w+)?$/.test(path) ? Promise.reject(missing()) : readFile(path);
    fs.readDir = (path) => {
      if (path.endsWith("/lib")) throw missing();
      return readDir(path);
    };
    await assertRejects(() => answer(project), Error, "lib/x");
    Object.assign(fs, { readFile, readDir });
    assertEquals(await answer(project), "file");
  });

  it("loads a folder beside a stylesheet and a text of the same name", async () => {
    const files = {
      [ROUTE]: routeFor("@/lib/x"),
      "lib/x.css": "b {}",
      "lib/x.md": "# Text",
      "lib/x/index.ts": PLAIN("folder"),
    };
    assertEquals(await answer(await localProject(files)), "folder");
    assertEquals(await answer(await hostedProject(files, { exactReads: true })), "folder");
  });

  it("keeps the file it read when the folder listing is out of date", async () => {
    const project = await hostedProject({
      [ROUTE]: routeFor("@/lib/x"),
      "lib/x.js": PLAIN("js"),
    });
    project.adapter.fs.readDir = async function* () {
      yield { name: "x.ts", isFile: true, isDirectory: false, isSymlink: false };
    };
    assertEquals(await answer(project), "js");
  });

  it("keeps the file it read when names differ only in case", async () => {
    const project = await hostedProject({
      [ROUTE]: routeFor("@/lib/X.js"),
      "lib/x.js": PLAIN("written"),
      "lib/X.ts": PLAIN("other"),
    });
    const readFile = project.adapter.fs.readFile;
    project.adapter.fs.readFile = (path) => readFile(path.replace(/X\.js$/, "x.js"));
    assertEquals(await answer(project), "written");
  });

  it("keeps files apart whose names differ only in case and whose contents are equal", async () => {
    const { projectDir, adapter } = await hostedProject({
      "lib/x.js": PLAIN("same"),
      "lib/X.ts": PLAIN("same"),
    });
    const readFile = adapter.fs.readFile;
    adapter.fs.readFile = (path) => readFile(path.replace(/X\.js$/, "x.js"));
    const snapshot = await createProjectSourceSnapshot(projectDir, adapter);
    const written = join(projectDir, "lib/X.js");
    assertEquals(await snapshot.locate(written), written);
  });

  it("takes no folder while a hosted content file of its name cannot be found", async () => {
    const files = { "lib/x.mdx": "export const value = 1;", "lib/x/index.ts": PLAIN("folder") };
    for (const [isHosted, expected] of [[true, null], [false, "lib/x/index.ts"]] as const) {
      const { projectDir, adapter } = await hostedProject(files, { exactReads: true });
      Object.assign(adapter.fs, {
        isVeryfrontAdapter: () => isHosted,
        getUnderlyingAdapter: () => adapter.fs,
        isMultiProjectMode: () => false,
      });
      const snapshot = await createProjectSourceSnapshot(projectDir, adapter);
      const located = await snapshot.locate(join(projectDir, "lib/x"));
      assertEquals(located, expected && join(projectDir, expected));
    }
  });

  it("lists a folder once for all its files", async () => {
    const { projectDir, adapter, listed } = await hostedProject({
      "lib/a.ts": PLAIN("a"),
      "lib/b.ts": PLAIN("b"),
    });
    const snapshot = await createProjectSourceSnapshot(projectDir, adapter);
    for (const name of ["a", "b", "a"]) {
      assertEquals(
        await snapshot.locate(join(projectDir, "lib", name)),
        join(projectDir, `lib/${name}.ts`),
      );
    }
    assertEquals(listed, ["lib"]);
  });

  it("asks nothing about a path outside the project", async () => {
    const { projectDir, adapter, listed } = await hostedProject({});
    const snapshot = await createProjectSourceSnapshot(projectDir, adapter);
    await assertRejects(() => snapshot.locate(join(projectDir, "..", "outside")));
    assertEquals(listed, []);
  });

  it("prefers every file that loads today to a folder's index file", async () => {
    for (const exactReads of [false, true]) {
      const files = {
        [ROUTE]: routeFor("@/lib/x"),
        "lib/x.mjs": PLAIN("mjs"),
        "lib/x/index.ts": PLAIN("folder"),
      };
      assertEquals(await answer(await hostedProject(files, { exactReads })), "mjs");
    }
  });

  it("keeps the loader's order for an adapter that reads exact paths", async () => {
    const endings = [".ts", ".tsx", ".js", ".jsx", ".mjs"];
    for (const [index, first] of endings.entries()) {
      const files: Files = { [ROUTE]: routeFor("@/lib/x"), "lib/x.mdx": "# Content" };
      for (const ending of endings.slice(index)) files[`lib/x${ending}`] = PLAIN(ending);
      assertEquals(await answer(await hostedProject(files, { exactReads: true })), first);
    }
  });

  it("takes no folder for an import that names a file ending", async () => {
    for (const ending of [".js", ".ts"]) {
      const files = { [ROUTE]: routeFor(`@/lib/x${ending}`), "lib/x/index.ts": PLAIN("folder") };
      await assertRejects(async () => answer(await hostedProject(files)), Error, `lib/x${ending}`);
    }
  });

  it("fails the build when a folder cannot be listed, and works on the next try", async () => {
    for (const file of ["lib/x.ts", "lib/x/index.ts"]) {
      const project = await hostedProject({
        [ROUTE]: routeFor("@/lib/x"),
        [file]: TYPED("second try"),
      });
      const { projectDir, adapter } = project;
      const readDir = adapter.fs.readDir;
      adapter.fs.readDir = () => {
        throw new Error("connection lost");
      };
      const snapshot = await createProjectSourceSnapshot(projectDir, adapter);
      await assertRejects(() => snapshot.locate(join(projectDir, "lib/x")), Error, "lost");
      assertEquals(snapshot.hasFailedRead(), true);
      await assertRejects(() => answer(project), Error, "connection lost");

      adapter.fs.readDir = readDir;
      assertEquals(await answer(project), "second try");
    }
  });

  it("does not take the next file when reading one fails", async () => {
    const files = {
      [ROUTE]: routeFor("@/lib/x"),
      "lib/x.ts": PLAIN("first"),
      "lib/x.tsx": PLAIN("second"),
    };
    const project = await hostedProject(files, { exactReads: true });
    const readFile = project.adapter.fs.readFile;
    project.adapter.fs.readFile = (path) =>
      path.endsWith("lib/x.ts") ? Promise.reject(new Error("connection lost")) : readFile(path);
    await assertRejects(() => answer(project), Error, "connection lost");
    project.adapter.fs.readFile = readFile;
    assertEquals(await answer(project), "first");
  });

  it("does not take a folder's index file when reading the file itself failed", async () => {
    const files = { [ROUTE]: routeFor("@/lib/x"), "lib/x/index.ts": PLAIN("folder") };
    const project = await hostedProject(files);
    const readFile = project.adapter.fs.readFile;
    project.adapter.fs.readFile = (path) =>
      path.endsWith("lib/x.mjs") ? Promise.reject(new Error("connection lost")) : readFile(path);
    await assertRejects(() => answer(project), Error, "connection lost");
  });

  it("lists a folder in the context of the request that started the build", async () => {
    const { projectDir, adapter } = await hostedProject({ "lib/x.ts": PLAIN("x") });
    const seen: unknown[] = [];
    const readDir = adapter.fs.readDir;
    adapter.fs.readDir = (path) => {
      seen.push(getCurrentRequestContext()?.projectSlug);
      return readDir(path);
    };
    const snapshot = await runWithRequestContext(
      { projectSlug: "first", token: "test-token" },
      () => createProjectSourceSnapshot(projectDir, adapter),
    );
    assertEquals(await snapshot.locate(join(projectDir, "lib/x")), join(projectDir, "lib/x.ts"));
    assertEquals(seen, ["first"]);
  });
});
