import type { Page } from "npm:playwright@1.61.1";
import { createOfflineReactModuleResponseForTests } from "../../src/testing/offline-react-transport.ts";

/** Serve the repository-pinned React graph without a browser CDN dependency. */
export async function installBrowserReactModules(page: Page): Promise<void> {
  await page.route("https://esm.sh/**", async (route) => {
    const response = await createOfflineReactModuleResponseForTests(new URL(route.request().url()));
    if (!response) {
      await route.abort("blockedbyclient");
      return;
    }
    await route.fulfill({
      status: response.status,
      headers: { ...Object.fromEntries(response.headers), "access-control-allow-origin": "*" },
      body: await response.text(),
    });
  });
}
