import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { DISCOVERY_GLOBAL_VERYFRONT_MODULES } from "./import-rewriter.ts";
import {
  type DiscoveryRuntimeModules,
  loadDiscoveryRuntimeModules,
  registerDiscoveryRuntimeModules,
  registerDiscoveryRuntimeModulesLoader,
} from "./runtime-modules.ts";

describe("loadDiscoveryRuntimeModules", () => {
  it("runs the registered loader once on first use and returns every discovery module", async () => {
    let loads = 0;
    registerDiscoveryRuntimeModulesLoader(() => {
      loads++;
      return import("./runtime-modules-bootstrap.ts");
    });

    const modules = await loadDiscoveryRuntimeModules();
    await loadDiscoveryRuntimeModules();

    assertEquals(loads, 1);

    assertEquals(Object.keys(modules).sort(), [...DISCOVERY_GLOBAL_VERYFRONT_MODULES].sort());
    for (const name of DISCOVERY_GLOBAL_VERYFRONT_MODULES) {
      assertEquals(typeof modules[name], "object", `${name} must be a module namespace`);
    }
  });

  it("returns an already registered registry without reloading or replacing it", async () => {
    const real = await loadDiscoveryRuntimeModules();
    const registered = Object.fromEntries(
      DISCOVERY_GLOBAL_VERYFRONT_MODULES.map((name) => [name, { name }]),
    ) as DiscoveryRuntimeModules;

    registerDiscoveryRuntimeModules(registered);
    try {
      assertStrictEquals(await loadDiscoveryRuntimeModules(), registered);
    } finally {
      registerDiscoveryRuntimeModules(real);
    }
    assertStrictEquals(await loadDiscoveryRuntimeModules(), real);
  });
});
