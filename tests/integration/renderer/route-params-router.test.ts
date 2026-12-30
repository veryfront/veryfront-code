import { assertEquals } from "#veryfront/testing/assert";
import { mkdir, remove, writeTextFile } from "#veryfront/compat/fs.ts";
import { join } from "#veryfront/compat/path";
import { describe, it } from "#veryfront/testing/bdd";
import { createRenderer } from "../../../src/rendering/index.ts";
import { withTestContext } from "../../_helpers/context.ts";

describe(
  "route parameters with a pages folder inside the app folder",
  // React's server rendering leaves a MessagePort open.
  { sanitizeResources: false, sanitizeOps: false },
  () => {
    it("follow the router that the project sets", async () => {
      await withTestContext("route-params-router", async ({ projectDir }) => {
        await remove(join(projectDir, "app"), { recursive: true });
        const folder = join(projectDir, "src", "pages", "[id]");
        await mkdir(folder, { recursive: true });
        await writeTextFile(
          join(projectDir, "veryfront.config.js"),
          `export default { router: "pages", directories: { app: "src", pages: "src/pages" } };`,
        );
        await writeTextFile(
          join(folder, "page.tsx"),
          `export const getServerData = ({ params }) => ({ props: { id: params.id } });
export default function Page({ id }) { return <p>{id}</p>; }`,
        );

        const url = new URL("http://localhost/7/page");
        const renderer = await createRenderer({ projectDir, mode: "development" });
        const { params, props } = await renderer.resolvePageData("7/page", {
          url,
          request: new Request(url),
        });
        assertEquals([params, props], [{ id: "7" }, { id: "7" }]);
      });
    });
  },
);
