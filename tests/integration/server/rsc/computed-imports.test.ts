import { join } from "#veryfront/compat/path";
import { mkdir, remove, writeTextFile } from "#veryfront/compat/fs.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { withTestContext } from "../../../_helpers/context.ts";
import { cleanupBundler } from "../../../../src/rendering/cleanup.ts";
import { startProductionServer } from "../../../../src/server/production-server.ts";

describe("App Router computed imports", { sanitizeOps: false, sanitizeResources: false }, () => {
  afterAll(cleanupBundler);
  for (const rsc of [false, true]) {
    it(`serves client modules and runtime targets with RSC ${rsc ? "on" : "off"}`, async () => {
      await withTestContext(`computed-module-${rsc}`, async (context) => {
        await writeTextFile(
          join(context.projectDir, "veryfront.config.js"),
          `export default { experimental: { rsc: ${rsc} } };`,
        );
        for (const dir of ["app", "pages"]) {
          await remove(join(context.projectDir, dir), { recursive: true });
        }
        for (const dir of ["app", "widgets", "lib"]) {
          await mkdir(join(context.projectDir, dir), { recursive: true });
        }
        await writeTextFile(
          join(context.projectDir, "app/page.tsx"),
          '"use client"; import {useState} from "react"; export {loadNested} from "../lib/loader.ts"; export const load = name => import(`../widgets/${name}.js`); export default function Page(){const [count,setCount]=useState(0);return <button onClick={()=>setCount(count+1)}>{count}</button>;}',
        );
        await writeTextFile(
          join(context.projectDir, "lib/loader.ts"),
          "export const loadNested = name => import(`../widgets/${name}.js`);",
        );
        await writeTextFile(
          join(context.projectDir, "widgets/Map.tsx"),
          'export const marker = "MAP";',
        );
        await writeTextFile(
          join(context.projectDir, "widgets/Private.server.ts"),
          '"use server"; export const secret = "PRIVATE_MARKER";',
        );
        const port = await context.allocatePort();
        const server = await startProductionServer({
          projectDir: context.projectDir,
          port,
          bindAddress: "127.0.0.1",
          defaultProjectId: context.projectId,
          defaultProjectSlug: context.projectId,
          localProjects: { [context.projectId]: context.projectDir },
        });
        context.trackResource(server);
        await server.ready;
        const base = `http://127.0.0.1:${port}`;
        const request = (path: string) =>
          fetch(base + path, { headers: { "user-agent": "Mozilla/5.0" } });
        for (
          const endpoint of [
            "/_vf_modules/app/page.js",
            "/_veryfront/rsc/module?rel=app%2Fpage.tsx",
          ]
        ) {
          const response = await request(endpoint);
          const source = await response.text();
          assertEquals(response.status, 200);
          assertStringIncludes(source, "../widgets/");
          assertEquals(source.includes("__glob"), false);
        }
        const target = await request("/_vf_modules/widgets/Map.js");
        assertEquals(target.status, 200);
        assertStringIncludes(await target.text(), "MAP");
        for (const path of ["Missing.js", "Private.server.js"]) {
          const rejected = await request("/_vf_modules/widgets/" + path);
          const body = await rejected.text();
          assertEquals(rejected.status, 404);
          assertEquals(body.includes("PRIVATE_MARKER"), false);
        }
      });
    });
  }
});
