import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { agentRegistry } from "#veryfront/agent/composition/index.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { discoverProjectAgentRuntime } from "#veryfront/agent/project/agent-runtime.ts";
import { discoverAll, readDiscoveredSelector } from "./discovery-engine.ts";

async function discover(source: string) {
  const adapter = createMockAdapter();
  const path = "agents/authored.ts";
  await adapter.fs.writeFile("/project/" + path, source);
  const result = await discoverAll({
    baseDir: "/project",
    allowHostProjectCodeExecution: true,
    toolDirs: [],
    skillDirs: [],
    resourceDirs: [],
    promptDirs: [],
    workflowDirs: [],
    taskDirs: [],
    scheduleDirs: [],
    webhookDirs: [],
    evalDirs: [],
    fsAdapter: adapter.fs,
    agentEntrypoint: { path },
    cacheNamespace: crypto.randomUUID(),
  });
  assertEquals(result.errors, []);
  return result;
}
describe("exact agent selector observation", () => {
  it("preserves the original observation only on the returned project runtime", async () => {
    const adapter = createMockAdapter();
    const path = "agents/authored.ts";
    await adapter.fs.writeFile(
      "/project/" + path,
      `import {agent} from "veryfront/agent";
      export default agent({id:"one",tools:false,knowledge:false});`,
    );
    const result = await discoverProjectAgentRuntime({
      projectDir: "/project",
      agentEntrypoint: { path },
      fsAdapter: adapter.fs,
      adapter,
      config: {},
      cacheKey: crypto.randomUUID(),
      allowHostProjectCodeExecution: true,
    });
    assertEquals(result.errors, []);
    const selected = result.agents.get("one")!;
    assertEquals(readDiscoveredSelector(result, "one", selected), {
      agentId: "one",
      exportName: "default",
      path,
      selector: { includeAll: false, includes: [], excludes: [] },
    });
    assertEquals(readDiscoveredSelector({ ...result }, "one", selected), undefined);
  });

  afterEach(() => agentRegistry.clear());
  afterAll(() => stopEsbuild());
  it("binds the selected export and distinguishes an absent selector from false", async () => {
    const result = await discover(`import {agent} from "veryfront/agent";
      export const first = agent({id:"one",knowledge:false});
      export const second = agent({id:"two"});`);
    const first = result.agents.get("one")!;
    const second = result.agents.get("two")!;
    const read = () => readDiscoveredSelector(result, "one", first);
    assertEquals(read(), {
      agentId: "one",
      exportName: "first",
      path: "agents/authored.ts",
      selector: { includeAll: false, includes: [], excludes: [] },
    });
    assertEquals(readDiscoveredSelector(result, "two", second), {
      agentId: "two",
      exportName: "second",
      path: "agents/authored.ts",
      selector: null,
    });
    assertEquals(readDiscoveredSelector({ ...result }, "one", first), undefined);
    assertEquals(readDiscoveredSelector(result, "one", second), undefined);
    result.agents.set("one", second);
    assertEquals(read(), undefined);
  });
  it("preserves authored selectors when tools are disabled without enabling knowledge", async () => {
    const result = await discover(`import {agent} from "veryfront/agent";
      export const denied = agent({id:"denied",tools:false,knowledge:false});
      export const absent = agent({id:"absent",tools:false});
      export const scoped = agent({id:"scoped",tools:false,knowledge:["knowledge/reports/**"]});
      export const allowed = agent({id:"allowed",tools:false,knowledge:true});`);
    const read = (id: string) => {
      const agent = result.agents.get(id)!;
      assertEquals(agent.config.tools, false);
      assertEquals(agent.config.knowledge, undefined);
      return readDiscoveredSelector(result, id, agent)?.selector;
    };
    assertEquals(read("denied"), { includeAll: false, includes: [], excludes: [] });
    assertEquals(read("absent"), null);
    assertEquals(read("scoped"), {
      includeAll: false,
      includes: ["knowledge/reports/**"],
      excludes: [],
    });
    assertEquals(read("allowed"), { includeAll: true, includes: [], excludes: [] });
    const denied = result.agents.get("denied")!;
    Reflect.set(denied.config, "knowledge", true);
    assertEquals(readDiscoveredSelector(result, "denied", denied), undefined);
  });
  it("does not accept an altered selector or mutate the original observation", async () => {
    const result = await discover(
      `export default {generate(){}, id:"one", config:{id:"one",knowledge:{"knowledge/**":true,"knowledge/private/**":false}}};`,
    );
    const first = result.agents.get("one")!;
    const observed = readDiscoveredSelector(result, "one", first)!;
    assertEquals(observed.exportName, "default");
    assertEquals(Object.isFrozen(observed), true);
    assertEquals(Object.isFrozen(observed.selector!.excludes), true);
    (first.config.knowledge as Record<string, boolean>)["knowledge/private/**"] = true;
    assertEquals(readDiscoveredSelector(result, "one", first), undefined);
    assertEquals(observed.selector!.excludes, ["knowledge/private/**"]);
  });
  it("rejects sparse or accessor arrays and never coerces arbitrary elements", async () => {
    const result = await discover(`
      let fired=false;
      const paths=["knowledge/**"];
      Object.defineProperty(paths,0,{get(){fired=true;return "knowledge/**";}});
      const bad={toString(){fired=true;return "knowledge/**"}};
      export const a={generate(){},id:"one",config:{id:"one",knowledge:paths}};
      export const b={generate(){},id:"two",config:{id:"two",knowledge:[bad]}};
      export const c={generate(){},id:"three",config:{id:"three",knowledge:Array(2)}};
      export const d={generate(){return fired},id:"four",config:{id:"four",knowledge:["knowledge/**"]}};
    `);
    for (const id of ["one", "two", "three"]) {
      assertEquals(readDiscoveredSelector(result, id, result.agents.get(id)!), undefined);
    }
    const good = result.agents.get("four")!;
    assertEquals(readDiscoveredSelector(result, "four", good)?.selector?.includes, [
      "knowledge/**",
    ]);
    assertEquals(Reflect.apply(good.generate, good, []), false);
  });
  it("never invokes a selector accessor or treats malformed values as absent", async () => {
    const result = await discover(
      `export const a={generate(){},id:"one",config:{id:"one",get knowledge(){this.fired=true;return true}}};
      export const b={generate(){},id:"two",config:{id:"two",knowledge:[123]}};
      export const c={generate(){},id:"three",config:Object.assign(Object.create({knowledge:true}),{id:"three"})};`,
    );
    assertEquals(result.agents.size, 3);
    for (const [id, agent] of result.agents) {
      assertEquals(readDiscoveredSelector(result, id, agent), undefined);
      assertEquals(Object.hasOwn(agent.config, "fired"), false);
    }
  });
});
