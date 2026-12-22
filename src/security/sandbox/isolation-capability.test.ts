import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  __setCompiledBinaryForTests,
  __setFrameworkResolverForTests,
  isIsolatedApiPreparationSupported,
  ISOLATED_API_PREPARATION_UNSUPPORTED_REASON,
} from "./isolation-capability.ts";

const unresolvable = (specifier: string): string => {
  throw new TypeError(`Unknown export for ${specifier}`);
};

afterEach(() => {
  __setCompiledBinaryForTests(undefined);
  __setFrameworkResolverForTests(undefined);
});

describe("isolation capability", () => {
  it("reports preparation supported when not running a compiled binary", () => {
    assertEquals(isIsolatedApiPreparationSupported(false), true);
    // A source run never consults framework resolution.
    assertEquals(isIsolatedApiPreparationSupported(false, unresolvable), true);
  });

  it("reports preparation supported in a compiled binary that links the framework", () => {
    assertEquals(isIsolatedApiPreparationSupported(true), true);
  });

  it("reports preparation unsupported in a compiled binary that cannot link the framework", () => {
    assertEquals(isIsolatedApiPreparationSupported(true, unresolvable), false);
    assertEquals(
      isIsolatedApiPreparationSupported(true, () => "file:///outside/framework/index.ts"),
      false,
    );
  });

  it("honours the test overrides in place of runtime detection", () => {
    __setCompiledBinaryForTests(true);
    assertEquals(isIsolatedApiPreparationSupported(), true);

    __setFrameworkResolverForTests(unresolvable);
    assertEquals(isIsolatedApiPreparationSupported(), false);

    __setCompiledBinaryForTests(false);
    assertEquals(isIsolatedApiPreparationSupported(), true);
  });

  it("restores runtime detection when the overrides are cleared", () => {
    __setCompiledBinaryForTests(true);
    __setFrameworkResolverForTests(unresolvable);
    __setCompiledBinaryForTests(undefined);
    __setFrameworkResolverForTests(undefined);

    // `deno test` never runs from a compiled binary.
    assertEquals(isIsolatedApiPreparationSupported(), true);
  });

  it("states the real blocker, which is module linkage rather than transpilation", () => {
    assert(ISOLATED_API_PREPARATION_UNSUPPORTED_REASON.includes("framework"));
    assert(ISOLATED_API_PREPARATION_UNSUPPORTED_REASON.includes("data:"));
  });
});
