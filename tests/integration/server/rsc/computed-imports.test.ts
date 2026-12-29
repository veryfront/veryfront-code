import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { withInProcessProject } from "../../../_helpers/in-process-project.ts";
import { cleanupBundler } from "../../../../src/rendering/cleanup.ts";

describe("App Router computed imports", () => {
  afterAll(cleanupBundler);
  for (const rsc of [false, true]) {
    it(`serves client modules and runtime targets with RSC ${rsc ? "on" : "off"}`, async () => {
      await withInProcessProject(`computed-module-${rsc}`, {
        mode: "production",
        config: { experimental: { rsc } },
        files: {
          "app/page.tsx":
            '"use client"; import {useState} from "react"; export {loadNested} from "../lib/loader.ts"; export const load = name => import(`../widgets/${name}.js`); export default function Page(){const [count,setCount]=useState(0);return <button onClick={()=>setCount(count+1)}>{count}</button>;}',
          "lib/loader.ts": "export const loadNested = name => import(`../widgets/${name}.js`);",
          "widgets/Map.tsx": 'export const marker = "MAP";',
          "widgets/Private.server.ts": '"use server"; export const secret = "PRIVATE_MARKER";',
        },
      }, async (project) => {
        const request = (path: string) =>
          project.handle(path, { headers: { "user-agent": "Mozilla/5.0" } });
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
