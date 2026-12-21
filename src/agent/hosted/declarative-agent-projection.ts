import { isDeepStrictEqual } from "node:util";
import {
  createPreparedDeclarativeConfigWorkerPayload,
  prepareDeclarativeConfigContext,
} from "../../config/declarative-evaluator.ts";
import { evaluatePreparedDeclarativeAgentInWorker } from "../../config/declarative-evaluator-worker-runner.ts";
import { snapshotOwnDataRecords } from "#veryfront/security/own-data-record.ts";
import { createEphemeralAgent, readAgentSelectorObservation } from "../factory.ts";
import { createRuntimeAgentDefinitionFromAgent } from "../project/agent-runtime.ts";
import {
  discoverySuccess,
  getExecutorAgentDefinitionSchema,
  parseDiscoveryData,
} from "./executor-discovery-schema.ts";

function isPathMap(value: unknown): value is Record<string, boolean> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every((flag) => typeof flag === "boolean");
}

/**
 * Independently project a single default agent without importing project code.
 * The caller must separately authenticate source, SDK resolution and environment.
 * A matching description alone never authorizes a knowledge read.
 * @internal
 */
export async function projectDeclarativeAgent(
  source: string,
  agentId: string,
  environmentName: string,
  environment: Readonly<Record<string, string>>,
  signal?: AbortSignal,
) {
  const context = await prepareDeclarativeConfigContext({ environmentName, environment });
  const payload = createPreparedDeclarativeConfigWorkerPayload(source, context);
  const snapshot = await evaluatePreparedDeclarativeAgentInWorker(payload, { signal });
  const { id, system, model, knowledge } = snapshot;
  if (
    typeof id !== "string" || id !== agentId || typeof system !== "string" ||
    typeof model !== "string" ||
    !(knowledge === undefined || knowledge === false || typeof knowledge === "string" ||
      isPathMap(knowledge)) ||
    Object.keys(snapshot).some((k) => !["id", "system", "model", "knowledge"].includes(k))
  ) throw new Error("Unsupported declarative agent");
  const agent = createEphemeralAgent({ id, system, model, knowledge });
  const definition = parseDiscoveryData(
    getExecutorAgentDefinitionSchema(),
    await createRuntimeAgentDefinitionFromAgent(agent),
    true,
  );
  if (
    definition.id !== agentId ||
    !isDeepStrictEqual(
      snapshotOwnDataRecords(definition.knowledge),
      snapshotOwnDataRecords(knowledge),
    )
  ) {
    throw new Error("Agent projection changed");
  }
  // Compare exactly what discovery transmits, including omitted optional fields.
  const wire = discoverySuccess(definition);
  if (!wire || typeof wire !== "object" || Array.isArray(wire) || !("value" in wire)) {
    throw new Error("Invalid projected agent");
  }
  const expected = snapshotOwnDataRecords(wire.value);
  return Object.freeze({
    verify(description: unknown) {
      if (!isDeepStrictEqual(expected, snapshotOwnDataRecords(description))) {
        throw new Error("Agent description mismatch");
      }
      const selector = readAgentSelectorObservation(agent);
      if (selector === undefined) throw new Error("Invalid agent selector");
      return selector;
    },
  });
}
