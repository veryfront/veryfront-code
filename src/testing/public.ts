/**
 * Cross-runtime BDD assertions and test helpers.
 *
 * @example
 * ```ts
 * import { assertEquals, describe, it } from "veryfront/testing";
 *
 * describe("math", () => {
 *   it("adds numbers", () => {
 *     assertEquals(1 + 1, 2);
 *   });
 * });
 * ```
 *
 * @module testing
 */
export {
  afterAll,
  afterEach,
  assert,
  assertEquals,
  assertExists,
  assertGreater,
  assertGreaterOrEqual,
  assertInstanceOf,
  assertLess,
  assertLessOrEqual,
  assertMatch,
  assertNotEquals,
  assertNotStrictEquals,
  assertObjectMatch,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
  beforeAll,
  beforeEach,
  describe,
  fail,
  it,
  test,
  waitFor,
  withEnv,
  withTempDir,
  withTempFile,
} from "./index.ts";
export type { BddTestContext, TestOptions } from "./index.ts";
