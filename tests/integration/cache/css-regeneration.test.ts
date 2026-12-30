import "#veryfront/schemas/_test-setup.ts";
import { register, unregister } from "#veryfront/extensions/contracts.ts";
import { type CSSProcessor, CSSProcessorName } from "#veryfront/extensions/css/index.ts";
import {
  cacheCSSAsync,
  clearCSSCache,
  generateTailwindCSS,
  hashCSS,
  invalidateCompiler,
  regenerateCSSByHash,
} from "#veryfront/html/styles-builder/tailwind-compiler.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";

for (const firstToken of ["", "expired"]) {
  it(`isolates concurrent CSS regeneration from a ${firstToken || "missing"} credential`, async () => {
    register(
      CSSProcessorName,
      {
        cacheIdentity: "test-processor:credential-regeneration",
        defaultStylesheet: "sheet",
        compile: (stylesheet) =>
          Promise.resolve({ build: (candidates) => `${stylesheet}|${candidates.join(",")}` }),
      } satisfies CSSProcessor,
    );
    const inScope = <T>(token: string, fn: () => T): T =>
      runWithRuntimeRequestContext({
        projectId: "credential-project",
        projectSlug: "compiler-scope",
        token,
        productionMode: true,
      }, fn);
    try {
      await withEnv({
        PROXY_MODE: "1",
        VF_CACHE_BACKEND: "",
        VERYFRONT_API_BASE_URL: "https://api.example.com",
      }, async () => {
        const generated = await generateTailwindCSS("sheet", ["alpha"], { minify: true });
        const hash = hashCSS(generated.css);
        const entry = JSON.stringify({
          css: generated.css,
          candidates: ["alpha"],
          stylesheet: "sheet",
          pipelineIdentity: generated.cacheIdentity,
        });
        let reads = 0;
        let writes = 0;
        clearCSSCache();
        await withMockFetch((_input, init) => {
          if (new Headers(init?.headers).get("Authorization") !== "Bearer good") {
            return Promise.resolve(new Response(null, { status: 401 }));
          }
          if (init?.method === "GET") {
            reads++;
            return Promise.resolve(Response.json({ value: entry }));
          }
          writes++;
          return Promise.resolve(Response.json({}));
        }, async () => {
          const regenerate = (token: string) =>
            inScope(token, () => regenerateCSSByHash(hash, "compiler-scope"));
          assertEquals(
            await Promise.all([regenerate(firstToken), regenerate("good"), regenerate("good")]),
            [undefined, generated.css, generated.css],
          );
          assertEquals(reads, 1, "same-credential callers share the cache read");
          assertEquals(writes, 1, "same-credential callers publish only once");
        });
      });
    } finally {
      unregister(CSSProcessorName);
      clearCSSCache();
      invalidateCompiler();
    }
  });
}

it("publishes regenerated CSS for every cache project sharing a compiler scope", async () => {
  const processor: CSSProcessor = {
    cacheIdentity: "test-processor:regeneration-publication",
    defaultStylesheet: "sheet",
    compile: (stylesheet) =>
      Promise.resolve({
        build: (candidates) => `${stylesheet}|${candidates.join(",")}`,
      }),
  };
  register(CSSProcessorName, processor);
  const writes: string[] = [];
  const inProject = <T>(projectId: string, fn: () => T): T =>
    runWithRuntimeRequestContext({
      projectId,
      projectSlug: "compiler-scope",
      token: "test-cache-token",
      productionMode: true,
    }, fn);
  try {
    await withEnv({
      PROXY_MODE: "1",
      VF_CACHE_BACKEND: "",
      VERYFRONT_API_BASE_URL: "https://api.example.com",
    }, () =>
      withMockFetch((input, init) => {
        if (init?.method === "PUT") {
          writes.push(new URL(String(input)).pathname);
        }
        return Promise.resolve(Response.json({}));
      }, async () => {
        const stylesheet = "sheet";
        const candidates = ["alpha"];
        const options = { minify: true, projectSlug: "compiler-scope" };
        const generated = await generateTailwindCSS(stylesheet, candidates, options);
        const hash = hashCSS(generated.css);
        await inProject("seed", () =>
          cacheCSSAsync(generated.css, hash, {
            candidates,
            stylesheet,
            pipelineIdentity: generated.cacheIdentity,
          }));
        assertEquals(writes.length, 1);

        for (const [first, second] of [["a", "b"], ["b", "a"]] as const) {
          writes.length = 0;
          const regenerate = (project: string) =>
            inProject(project, () => regenerateCSSByHash(hash, options.projectSlug));
          assertEquals(
            await Promise.all([regenerate(first), regenerate(second), regenerate(second)]),
            [
              generated.css,
              generated.css,
              generated.css,
            ],
          );
          assertEquals(
            writes.map((path) => /\/projects\/([^/]+)\/cache\//.exec(path)?.[1]).sort(),
            [
              "a",
              "b",
            ],
          );
        }
      }));
  } finally {
    unregister(CSSProcessorName);
    clearCSSCache();
    invalidateCompiler();
  }
});
