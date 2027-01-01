import { renderToString } from "react-dom/server";
import { join, toFileUrl } from "#veryfront/compat/path";
import { writeTextFile } from "#veryfront/compat/fs.ts";
import { wrapWithServerRenderContext } from "#veryfront/react/server-render-context.ts";
import { jsx } from "#veryfront/rendering/rsc/server-jsx/jsx-runtime.ts";
import { registerClientExports } from "#veryfront/rendering/rsc/server-jsx/source.ts";
import { assertStringIncludes } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, remove } from "#veryfront/testing/deno-compat.ts";

// Exercise the transformed ESM directly. The separate SSR dependency validator
// rejects cyclic project graphs before rendering.
for (const forwarded of ["{ Counter }", "*"]) {
  it(`registers cyclic client re-exports through export ${forwarded}`, async () => {
    const dir = await makeTempDir({ prefix: "rsc-barrel-" });
    try {
      const entry = join(dir, "counter.js");
      const barrel = join(dir, "barrel.js");
      await writeTextFile(
        entry,
        `import { label } from "./barrel.js";
export const Counter = () => label;`,
      );
      const source = `"use client";
export const label = "Count";
export ${forwarded} from "./counter.js";`;
      await writeTextFile(barrel, await registerClientExports(source, barrel, dir, "cycle"));
      const { Counter } = await import(toFileUrl(entry).href);
      const html = renderToString(wrapWithServerRenderContext(jsx(Counter, {}), {
        clientBoundaryScope: "cycle",
        registerHeadPayload: () => "",
      }));
      assertStringIncludes(html, 'data-client-ref="/_vf_modules/barrel.js.js?vf_source=exact#Counter"');
      assertStringIncludes(html, "Count</veryfront-client-boundary>");
    } finally {
      await remove(dir, { recursive: true });
    }
  });
}
