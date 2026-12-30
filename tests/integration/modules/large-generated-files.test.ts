import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { stop } from "#veryfront/extensions/bundler/index.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";

async function createProject(id: string, files: Record<string, string>, dev = true) {
  const projectDir = await makeTempDirWithOptions({ prefix: `vf-${id}-` });
  await Deno.mkdir(`${projectDir}/pages`);
  await Deno.mkdir(`${projectDir}/lib`);
  for (const [path, source] of Object.entries(files)) {
    await Deno.writeTextFile(`${projectDir}/${path}`, source);
  }
  return {
    async serve(path: string) {
      const response = await serveModule(
        new Request(`http://localhost/_vf_modules/${path}`),
        { projectId: id, projectDir, adapter: denoAdapter, dev },
      );
      return { status: response.status, body: await response.text() };
    },
    remove: () => Deno.remove(projectDir, { recursive: true }),
  };
}

describe("large generated files on the module server", () => {
  afterAll(() => stop());

  it("handles a page with many calls next to other pages", async () => {
    const page = "export default () => null;";
    const calls = Array.from({ length: 4_000 }, (_, i) => `require("../lib/a${i}");`).join("");
    const names = Array.from({ length: 10 }, (_, i) => `n${i}`);
    const large = await createProject("first", {
      "pages/index.tsx": calls + page,
      "pages/errors.tsx": `export const a = 1; ${"a = 2;".repeat(6_000)}${page}`,
    });
    const other = await createProject("second", {
      ...Object.fromEntries(
        names.map((name) => [`pages/${name}.tsx`, `export const ${name} = 1;${page}`]),
      ),
      "pages/after.tsx": page,
    });
    try {
      const pending = Promise.all([large.serve("pages/index.js"), large.serve("pages/errors.js")]);
      const others = await Promise.all(names.map((name) => other.serve(`pages/${name}.js`)));
      assertEquals(others.map(({ status }) => status), names.map(() => 200));
      assert(others.every(({ body }, i) => body.includes(names[i]!)));
      assertEquals((await pending).map(({ status }) => status), [200, 200]);
      assertEquals((await other.serve("pages/after.js")).status, 200);
    } finally {
      await large.remove();
      await other.remove();
    }
  });

  for (const first of ["pages/other.js", "pages/index.js"]) {
    it(`handles an imported file with many calls when ${first} is opened first`, async () => {
      const calls = Array.from({ length: 4_000 }, (_, i) => `require("../lib/a${i}");`).join("");
      const project = await createProject(`imports-${first.replace(/\W/g, "-")}`, {
        "lib/large.ts":
          `import { part } from "./part.ts"; export const large = part; export const run = () => {${calls}};`,
        "lib/part.ts": "export const part = 1;",
        "pages/index.tsx":
          `import { large } from "../lib/large.ts"; export default () => <p>{large}</p>;`,
        "pages/other.tsx": "export default () => <p>Other</p>;",
      });
      try {
        for (
          const path of [first, "pages/other.js", "pages/index.js", "lib/large.js", "lib/part.js"]
        ) assertEquals((await project.serve(path)).status, 200, path);
      } finally {
        await project.remove();
      }
    });
  }

  it("refuses a page with many errors, and serves the other pages", async () => {
    const page = "export default () => null;";
    const names = Array.from({ length: 10 }, (_, i) => `n${i}`);
    const project = await createProject("minified", {
      "pages/errors.tsx": `export const a = 1; ${"a = 2;".repeat(3_000)}${page}`,
      "pages/large.tsx": `export const a = 1; ${"globalThis.a = 2;".repeat(3_000)}${page}`,
      ...Object.fromEntries(names.map((name) => [`pages/${name}.tsx`, page])),
    }, false);
    try {
      const paths = ["errors", "large", ...names].map((name) => `pages/${name}.js`);
      const answers = await Promise.all(paths.map((path) => project.serve(path)));
      assertEquals(answers.map(({ status }) => status), [500, 200, ...names.map(() => 200)]);
    } finally {
      await project.remove();
    }
  });
});
