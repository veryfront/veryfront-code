import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertNotEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { markProjectEnvUnavailable } from "#veryfront/platform/compat/process/project-env-contract.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { getTrustedProjectEnvSnapshot } from "#veryfront/platform/compat/process/env.ts";
import { getModuleSourceId } from "./environment-source.ts";

function sourceFor(project: string, source: string, env?: Record<string, string>): string {
  const get = () => getModuleSourceId(project, source);
  return env ? runWithProjectEnv(env, get) : get();
}

describe("modules/environment-source", () => {
  it("keeps the plain source for the first environment and for equal variables", () => {
    assertEquals(sourceFor("same", "release-1", { A: "1", B: "2" }), "release-1");
    assertEquals(sourceFor("same", "release-1", { B: "2", A: "1" }), "release-1");
  });

  it("gives each other set of variables its own source", () => {
    const envs: Record<string, string>[] = [{ A: "1" }, { A: "2" }, { A: "1", B: "" }, {}];
    const places = envs.map((env) => sourceFor("other", "release-1", env));
    assertEquals(new Set(places).size, envs.length);
    assertEquals(envs.map((env) => sourceFor("other", "release-1", env)), places);
  });

  it("names no variable or value in the source", () => {
    sourceFor("names", "release-1", { SETTING: "first-value" });
    assertEquals(
      sourceFor("names", "release-1", { SETTING: "second-value" }),
      "release-1.env-2",
    );
  });

  it("compares every variable that a module can read", () => {
    for (const name of ["VERYFRONT_API_TOKEN", "VERYFRONT_API_TOKEN_FILE"]) {
      assertEquals(sourceFor(name, "r", { A: "1", [name]: "x" }), "r");
      assertEquals(sourceFor(name, "r", { A: "1", [name]: "y" }), "r.env-2");
    }
  });

  it("keeps an unknown environment and no project environment apart from an empty one", () => {
    const unknown = () =>
      runWithProjectEnv({}, () => {
        markProjectEnvUnavailable(getTrustedProjectEnvSnapshot()!);
        return getModuleSourceId("unknown", "r");
      });
    const places = [sourceFor("unknown", "r", {}), unknown(), sourceFor("unknown", "r")];
    assertEquals(new Set(places).size, 3);
    assertEquals(unknown(), places[1]);
  });

  it("keeps a source apart whose own name looks like a numbered one", () => {
    sourceFor("named", "preview-main", { A: "1" });
    const second = sourceFor("named", "preview-main", { A: "2" });
    assertNotEquals(sourceFor("named", second, { A: "1" }), second);
  });

  it("keeps projects and sources apart, and passes on a missing source", () => {
    sourceFor("first", "r", { A: "1" });
    assertEquals(sourceFor("second", "r", { A: "2" }), "r");
    assertEquals(sourceFor("first", "r2", { A: "2" }), "r2");
    assertEquals(getModuleSourceId("first", undefined), undefined);
  });
});
