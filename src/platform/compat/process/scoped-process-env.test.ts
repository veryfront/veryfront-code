import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createProjectScopedDenoEnvView,
  createProjectScopedProcessEnvView,
  deleteProjectScopedEnv,
  projectScopedEnvRecord,
  readProjectScopedEnv,
  writeProjectScopedEnv,
} from "./scoped-process-env.ts";
import type { ProjectEnvSnapshot } from "./project-env-contract.ts";

describe("scoped environment views with in-memory hosts", () => {
  it("keeps writes and deletions attached to snapshot identity", () => {
    const first = Object.freeze({ SHARED: "original" });
    const second = Object.freeze({ SHARED: "original" });
    writeProjectScopedEnv(first, "ADDED", "new");
    deleteProjectScopedEnv(first, "SHARED");
    assertEquals(projectScopedEnvRecord(first), { ADDED: "new" });
    assertEquals(readProjectScopedEnv(second, "SHARED"), "original");
    assertEquals(readProjectScopedEnv(second, "ADDED"), undefined);
    assertEquals(first, { SHARED: "original" });
    const detached = projectScopedEnvRecord(first);
    detached.ADDED = "changed";
    assertEquals(readProjectScopedEnv(first, "ADDED"), "new");
  });
  it("makes a captured process view follow the active snapshot", () => {
    const host = { HOST: "host" };
    let active: ProjectEnvSnapshot | undefined;
    const view = createProjectScopedProcessEnvView(host, () => active);
    assertEquals(view.HOST, "host");
    active = Object.freeze({ PROJECT: "project" });
    assertEquals(view.HOST, undefined);
    assertEquals("HOST" in view, false);
    view.ADDED = "new";
    delete view.PROJECT;
    assertEquals(Object.keys(view), ["ADDED"]);
    assertEquals(Object.getOwnPropertyDescriptor(view, "ADDED")?.value, "new");
    active = undefined;
    assertEquals(view.HOST, "host");
    assertEquals(view.ADDED, undefined);
    assertEquals(host, { HOST: "host" });
  });
  it("shares scoped mutations between Deno and process views without host calls", () => {
    const snapshot = Object.freeze({ PROJECT: "original" });
    const unexpected = () => {
      throw new Error("host environment accessed");
    };
    const deno = createProjectScopedDenoEnvView({
      get: unexpected,
      set: unexpected,
      delete: unexpected,
      has: unexpected,
      toObject: unexpected,
    }, () => snapshot);
    const process = createProjectScopedProcessEnvView({}, () => snapshot);
    deno.set("ADDED", "new");
    assertEquals(process.ADDED, "new");
    process.PROJECT = "changed";
    assertEquals(deno.get("PROJECT"), "changed");
    deno.delete("PROJECT");
    assertEquals(deno.has("PROJECT"), false);
    assertEquals(deno.toObject(), { ADDED: "new" });
  });
});
