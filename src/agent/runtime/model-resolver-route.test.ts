import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createEphemeralAgentWithRuntimeOptions } from "../factory.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";
import {
  type AgentModelRuntimeResolver,
  registerModelRuntimeResolverRoute,
  routeModelRuntimeResolver,
} from "./model-transport.ts";

const CONFIGURED_MODEL = "openai/gpt-test";
const ROUTED_MODEL = "veryfront-cloud/openai/gpt-routed";

/** A private resolver that serves one scripted model under `servedModelId`. */
function routedResolver(
  servedModelId: string,
  route: (model: string | undefined) => string | undefined,
) {
  const model = scriptedModel([{ text: "answer from the routed model" }], {
    repeatLastTurn: true,
  });
  const resolved: string[] = [];
  const routed: Array<string | undefined> = [];
  const resolver: AgentModelRuntimeResolver = (id) => {
    resolved.push(id);
    return id === servedModelId ? model : undefined;
  };
  registerModelRuntimeResolverRoute(resolver, (configured) => {
    routed.push(configured);
    return Promise.resolve(route(configured));
  });
  return { resolver, model, resolved, routed };
}

function runAgent(resolver: AgentModelRuntimeResolver, model = CONFIGURED_MODEL) {
  return createEphemeralAgentWithRuntimeOptions(
    { id: "route-agent", system: "Answer briefly.", model, skills: false },
    { resolveModelRuntime: resolver },
  );
}

describe("private resolver model routes", () => {
  it("routes nothing for a resolver without a route", async () => {
    assertEquals(await routeModelRuntimeResolver(undefined, CONFIGURED_MODEL), undefined);
    assertEquals(await routeModelRuntimeResolver(() => undefined, CONFIGURED_MODEL), undefined);
  });

  it("resolves the model a resolver's route names through that resolver", async () => {
    const { resolver, model, resolved, routed } = routedResolver(ROUTED_MODEL, () => ROUTED_MODEL);

    const response = await runAgent(resolver).generate({ input: "hello" });

    assertEquals(response.text, "answer from the routed model", "the routed model answers");
    assertEquals(routed, [CONFIGURED_MODEL], "the route is asked once, for the configured model");
    assert(resolved.includes(ROUTED_MODEL), "the resolver is asked for the routed model");
    assertEquals(
      resolved.filter((id) => id !== ROUTED_MODEL),
      [],
      "the resolver is asked for no other model",
    );
    assertEquals(model.callCount, 1, "the routed model is called once");
  });

  it("routes a request-level model instead of the configured one", async () => {
    const { resolver, routed, model } = routedResolver(ROUTED_MODEL, () => ROUTED_MODEL);

    await runAgent(resolver).generate({ input: "hello", model: "openai/gpt-other" });

    assertEquals(routed, ["openai/gpt-other"], "the request's model is routed");
    assertEquals(model.callCount, 1, "the routed model is called");
  });

  it("keeps the configured model when the route names none", async () => {
    const configured = "veryfront-cloud/openai/gpt-configured";
    const { resolver, resolved, routed, model } = routedResolver(configured, () => undefined);

    await runAgent(resolver, configured).generate({ input: "hello" });

    assertEquals(routed, [configured], "the route is asked");
    assert(resolved.includes(configured), "the resolver is asked for the configured model");
    assertEquals(model.callCount, 1, "the configured model is called");
  });
});
