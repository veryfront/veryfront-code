import { RENDER_ERROR } from "#veryfront/errors";
import { getModuleSourceId } from "#veryfront/modules/environment-source.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { renderErrorForResponse } from "./response-error.ts";

describe("renderErrorForResponse", () => {
  it("keeps the typed error and its cause while naming the plain source", () => {
    const source = "release-render";
    const load = () => getModuleSourceId("render-errors", source);
    runWithProjectEnv({ A: "first" }, load);
    const copy = runWithProjectEnv({ A: "second" }, load);
    const cause = new TypeError(`Missing "/cache/${copy}"`);
    const error = RENDER_ERROR.create({ detail: `Failed /cache/${copy}/page.ts`, cause });
    error.stack = `at /cache/${copy}/page.ts:1:2`;
    const result = renderErrorForResponse(error);
    assertStrictEquals(result, error);
    assertStrictEquals(result.cause, cause);
    assertEquals(result.slug, RENDER_ERROR.slug);
    assertEquals(result.message, `Failed /cache/${source}/page.ts`);
    assertEquals(result.detail, `Failed /cache/${source}/page.ts`);
    assertEquals(result.stack, `at /cache/${source}/page.ts:1:2`);
    assertEquals(cause.message, `Missing "/cache/${source}"`);
  });
});
