import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import {
  createPreparedDeclarativeConfigWorkerPayload,
  prepareDeclarativeConfigContext,
} from "../../config/declarative-evaluator.ts";
import { evaluatePreparedDeclarativeConfigInWorker } from "../../config/declarative-evaluator-worker-runner.ts";
import { agent, readAgentSelectorObservation } from "../factory.ts";
import { createRuntimeAgentDefinitionFromAgent } from "../project/agent-runtime.ts";
import { projectDeclarativeAgent } from "./declarative-agent-projection.ts";

const source =
  'import {agent} from "veryfront/agent"; import {getEnv} from "veryfront"; export default agent({id:"reader",system:"Synthetic",model:"openai/synthetic",knowledge:getEnv("ENABLE_READ") ? "knowledge/allowed/**" : false})';
const load = (code = source, environment: Record<string, string> = {}, signal?: AbortSignal) =>
  projectDeclarativeAgent(code, "reader", "staging", environment, signal);

Deno.test("declarative projection captures the original environment and matches SDK registration", async () => {
  const environment: Record<string, string> = {};
  const denied = load(source, environment);
  environment.ENABLE_READ = "1";
  const allowed = load(source, environment);
  delete environment.ENABLE_READ;
  const [unconfigured, configured] = await Promise.all([denied, allowed]);
  const absent = source.split(",knowledge:")[0];
  const cases = [
    [unconfigured, false],
    [configured, "knowledge/allowed/**"],
    [await load(source, { ENABLE_READ: "false" }), "knowledge/allowed/**"],
    [await load(source, { ENABLE_READ: "" }), false],
    [await load(absent + ",knowledge:false})"), false],
    [await load(absent + "})"), undefined],
  ] as const;
  for (const [result, knowledge] of cases) {
    const instance = agent({
      id: "reader",
      system: "Synthetic",
      model: "openai/synthetic",
      knowledge,
    });
    const wire = JSON.parse(JSON.stringify(await createRuntimeAgentDefinitionFromAgent(instance)));
    assertEquals(result.verify(wire), readAgentSelectorObservation(instance));
    for (
      const changed of [
        { knowledge: true },
        { knowledge: "knowledge/private/**" },
        { id: "sibling" },
        { model: "other" },
        { extra: true },
        { instructions: "Changed" },
      ]
    ) {
      assertThrows(() => result.verify({ ...wire, ...changed }));
    }
    let calls = 0;
    assertThrows(() =>
      result.verify({
        ...wire,
        get id() {
          calls++;
          return "reader";
        },
      })
    );
    assertEquals(calls, 0);
  }
});

Deno.test("declarative agent grammar rejects substituted imports and ambiguous definitions even on inactive branches", async () => {
  for (
    const bad of [
      source.replace('"veryfront"', '"other"'),
      source.replace("veryfront/agent", "veryfront"),
      source.replace(
        'import {agent} from "veryfront/agent"; import {getEnv}',
        "import {agent,getEnv}",
      ),
      source.replace("default agent", "default substitute"),
      source.replace("false", "arbitrary()"),
      source.replace('"reader"', '"other"'),
      source + "; arbitrary()",
      source.replace("knowledge:", "get knowledge(){ return true },knowledge:"),
      source.replace("knowledge:", "...{},knowledge:"),
      source.replace("knowledge:", "knowledge:false,knowledge:"),
      source.replace("knowledge:", '["knowledge"]:'),
      source.replace("knowledge:", "tools:false,knowledge:"),
      source.replace("false", "true"),
      source.replace("false", '{path:"test"}'),
      source.replace("false})", "false}, {})"),
      source.replace("export default", "const agent = fake; export default"),
      source.replace('getEnv("ENABLE_READ")', 'getEnv("ENABLE_READ", true)'),
      'export default {id:"reader",system:"Synthetic",model:"openai/synthetic"}',
    ]
  ) {
    await assertRejects(() => load(bad, { ENABLE_READ: "1" }));
  }
});

Deno.test("the configuration worker still rejects the same agent source", async () => {
  const context = await prepareDeclarativeConfigContext({
    environmentName: "staging",
    environment: {},
  });
  const payload = createPreparedDeclarativeConfigWorkerPayload(source, context);
  await assertRejects(
    () => evaluatePreparedDeclarativeConfigInWorker(payload),
    Error,
    "unsupported-import",
  );
});

Deno.test("declarative projection refuses inherited or accessor grants and respects cancellation", async () => {
  let calls = 0;
  await assertRejects(() =>
    load(source, {
      get ENABLE_READ() {
        calls++;
        return "1";
      },
    })
  );
  assertEquals(calls, 0);
  await assertRejects(() => load(source, Object.create({ ENABLE_READ: "1" })));
  await assertRejects(() => load(source, {}, AbortSignal.abort()));
});

Deno.test("declarative selectors preserve exclusions before overrides", async () => {
  const rule = { "knowledge/**": true, "knowledge/private/**": false };
  const expression = JSON.stringify(rule);
  const instance = agent({
    id: "reader",
    system: "Synthetic",
    model: "openai/synthetic",
    knowledge: rule,
  });
  const wire = JSON.parse(JSON.stringify(await createRuntimeAgentDefinitionFromAgent(instance)));
  const conditional = source.replace('"knowledge/allowed/**"', expression);
  const direct = source.replace(
    'getEnv("ENABLE_READ") ? "knowledge/allowed/**" : false',
    expression,
  );
  for (const projected of [await load(direct), await load(conditional, { ENABLE_READ: "yes" })]) {
    const selector = projected.verify(wire);
    assertEquals(selector, readAgentSelectorObservation(instance));
    assertEquals(selector?.excludes, ["knowledge/private/**"]);
    assertThrows(() => projected.verify({ ...wire, knowledge: { "knowledge/**": true } }));
    assertThrows(() =>
      projected.verify({ ...wire, knowledge: { ...rule, "knowledge/private/**": true } })
    );
  }
  const denied = await load(conditional);
  assertThrows(() => denied.verify(wire));
});

Deno.test("invalid selector maps are refused even in an inactive branch", async () => {
  for (
    const entry of [
      '"knowledge/**":true,"knowledge/**":false',
      '"knowledge/**":true,...{}',
      'get "knowledge/**"(){return true}',
      '["knowledge/**"]:true',
      '"knowledge/**":getEnv("OTHER")',
      '"__proto__":false',
      '"knowledge/**":"true"',
      '"../private":true',
      '"./knowledge/**":false,"knowledge/**":true',
      '"knowledge/\\u0000":true',
      '"knowledge/\\u007f":true',
    ]
  ) await assertRejects(() => load(source.replace('"knowledge/allowed/**"', "{" + entry + "}")));
});
