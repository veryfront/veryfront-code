import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import {
  getStarterPreparations,
  prepareStarterModules,
  STARTER_PACKAGES,
} from "./starter-module-preparation.ts";

const config = {} as VeryfrontConfig;

describe("server/starter-module-preparation", () => {
  it("prepares each package with dependency pinning on and off", () => {
    for (const { name, version } of STARTER_PACKAGES) {
      const modes = getStarterPreparations()
        .filter(({ source }) => source.includes(`from "${name}@${version}"`))
        .map(({ pinning }) => pinning.dependencyPinningCacheKey.split(":")[0]);
      assertEquals(modes.toSorted(), ["off", "on"]);
    }
  });

  it("stops when the server shuts down", async () => {
    const controller = new AbortController();
    const prepared = prepareStarterModules({
      projectDir: "/srv/app",
      config,
      signal: controller.signal,
    });
    controller.abort();
    assertEquals(await prepared, false);
  });
});
