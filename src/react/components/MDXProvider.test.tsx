import "#veryfront/schemas/_test-setup.ts";
import { createContext } from "react";
import { assertNotStrictEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { getMDXContext } from "./MDXProvider.tsx";

it("shares the MDX context only within the same React runtime", () => {
  const otherRuntime: typeof createContext = (value) => createContext(value);
  const host = getMDXContext(createContext);
  const project = getMDXContext(otherRuntime);
  assertNotStrictEquals(host, project);
  assertStrictEquals(getMDXContext(createContext), host);
  assertStrictEquals(getMDXContext(otherRuntime), project);
});
