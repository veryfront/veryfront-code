import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type SiteRequest, type StoredSite, withStoredSite } from "./stored-site.test-helpers.ts";

const page = (name: string) => `export default function Page() { return <p>Page ${name}</p>; }`;
const FILES: Record<"app" | "pages", Record<string, string>> = {
  app: {
    "app/layout.tsx":
      "export default function Layout({ children }) { return <html><body>{children}</body></html>; }",
    "app/page.tsx": page("app"),
    "app/guide/page.tsx": page("app"),
  },
  pages: { "pages/index.tsx": page("pages"), "pages/guide.tsx": page("pages") },
};

async function assertShown(request: SiteRequest, name: string, message: string): Promise<void> {
  for (const address of ["/", "/guide", "/_veryfront/page-data/guide.json"]) {
    const response = await request(address);
    assertEquals(response.status, 200, `${message}: ${address}`);
    const shown = address.endsWith(".json") ? `"pagePath":"${name}/` : `Page ${name}`;
    assertStringIncludes(await response.text(), shown, `${message}: ${address}`);
  }
}

describe("each release and preview branch uses its own router", () => {
  for (const configured of [true, false]) {
    for (const previewRouter of ["app", "pages"] as const) {
      const releaseRouter = previewRouter === "app" ? "pages" : "app";
      it(`${previewRouter} preview, ${configured ? "configured" : "detected"}`, async () => {
        const project = `router-per-source-${previewRouter}-${configured}`;
        const preview: StoredSite = {
          name: "preview",
          project,
          router: configured ? previewRouter : undefined,
          environment: "preview",
          files: FILES[previewRouter],
        };
        const release: StoredSite = {
          name: "release",
          project,
          environment: "production",
          files: FILES[releaseRouter],
        };
        await withStoredSite(
          preview,
          (previewRequest) =>
            withStoredSite(release, async (releaseRequest) => {
              await assertShown(previewRequest, previewRouter, "preview first");
              await assertShown(releaseRequest, releaseRouter, "release after preview");
              await assertShown(previewRequest, previewRouter, "preview after release");
            }),
        );
      });
    }
  }
});
