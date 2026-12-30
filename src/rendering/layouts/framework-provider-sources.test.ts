import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  type FrameworkProviderSources,
  memoizeFrameworkProviderSources,
  readFrameworkProviderSources,
  readProductionFrameworkProviderSources,
} from "./framework-provider-sources.ts";

function fakeSources(label: string): FrameworkProviderSources {
  const bytes = new TextEncoder().encode(label);
  return {
    contextModuleInfo: { path: `/framework/${label}/context.tsx` },
    routerModuleInfo: { path: `/framework/${label}/router.tsx` },
    contextSource: bytes,
    routerSource: bytes,
  } as FrameworkProviderSources;
}

describe("framework provider sources", () => {
  it("reads once and shares the result across sequential and concurrent callers", async () => {
    let reads = 0;
    const read = memoizeFrameworkProviderSources(() => {
      reads++;
      return Promise.resolve(fakeSources("one"));
    });

    const [first, second] = await Promise.all([read(), read()]);
    const third = await read();

    assertEquals(reads, 1);
    assertStrictEquals(first, second);
    assertStrictEquals(first, third);
  });

  it("does not keep a failed read, so the next caller retries", async () => {
    let reads = 0;
    const read = memoizeFrameworkProviderSources(() => {
      reads++;
      return reads === 1
        ? Promise.reject(new Error("framework sources unavailable"))
        : Promise.resolve(fakeSources("retry"));
    });

    await assertRejects(() => read(), Error, "framework sources unavailable");
    const recovered = await read();

    assertEquals(reads, 2);
    assertEquals(recovered.contextModuleInfo.path, "/framework/retry/context.tsx");
  });

  it("returns the same framework files as a direct read", async () => {
    const direct = await readFrameworkProviderSources();
    const cached = await readProductionFrameworkProviderSources();

    assertEquals(cached.contextModuleInfo.path, direct.contextModuleInfo.path);
    assertEquals(cached.routerModuleInfo.path, direct.routerModuleInfo.path);
    assertEquals(cached.contextSource, direct.contextSource);
    assertEquals(cached.routerSource, direct.routerSource);
    assertStrictEquals(await readProductionFrameworkProviderSources(), cached);
  });
});
