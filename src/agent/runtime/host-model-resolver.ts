/**
 * Model access for an agent that runs inside a project worker.
 *
 * A project worker holds no platform credential, so an agent that runs there
 * cannot build a Veryfront Cloud model itself. The worker script enables a
 * provider that asks the worker's host to route the model and to make its
 * calls. Everywhere else no provider is set and models resolve in the current
 * realm.
 *
 * @module agent/runtime/host-model-resolver
 */

import "#veryfront/agent/runtime/agent-code-required.ts";
import { NOT_SUPPORTED } from "#veryfront/errors";
import type { AgentConfig } from "../types.ts";
import { routesDirectWithoutCatalog } from "./model-resolution.ts";
import type { AgentModelRuntimeResolver } from "./model-transport.ts";

/** A model the host routed, and the resolver whose calls the host makes. */
export interface HostManagedModel {
  /** Runtime model ID the host routed the configured model to. */
  modelId: string;
  /** Single-run resolver. The caller owns it and revokes it when the run ends. */
  resolver: AgentModelRuntimeResolver;
}

/** Ask the host to route `model`. Resolves to `undefined` when the host does not serve it. */
export type HostModelProvider = (
  input: { model?: string },
) => Promise<HostManagedModel | undefined>;

let hostModelProvider: HostModelProvider | null = null;
let agentRefusal: string | null = null;

/** Route models through the host from now on. The worker script calls this once. */
export function enableHostModelProvider(provider: HostModelProvider): void {
  hostModelProvider = provider;
}

/**
 * Answer agents that need a host-managed model with `detail` from now on. A
 * work handler whose host does not record the events of an agent calls this.
 */
export function refuseHostModelsForAgents(detail: string): void {
  agentRefusal = detail;
}

/** @internal Clear the provider between tests. */
export function __resetHostModelProviderForTests(): void {
  hostModelProvider = null;
  agentRefusal = null;
}

/**
 * The host-managed model for one agent call, or `undefined` when the model
 * resolves in this realm: outside a project worker, for a local model, for an
 * agent with its own transport hook, and for a provider this realm can reach
 * with the project's own key or runtime.
 */
export async function resolveHostManagedModel(
  config: Pick<AgentConfig, "model" | "resolveModelTransport">,
  modelOverride: string | undefined,
): Promise<HostManagedModel | undefined> {
  if (config.resolveModelTransport !== undefined) return undefined;
  // An empty override means none, as it does when the transport resolves.
  const model = modelOverride === undefined || modelOverride === "" ? config.model : modelOverride;
  return await routeHostModel(model, agentRefusal);
}

/** The host-managed model of a judge, under the same conditions as an agent's. */
export async function resolveHostManagedJudgeModel(
  model: string,
): Promise<HostManagedModel | undefined> {
  return await routeHostModel(model, null);
}

async function routeHostModel(
  model: AgentConfig["model"],
  refusal: string | null,
): Promise<HostManagedModel | undefined> {
  const provider = hostModelProvider;
  if (!provider) return undefined;
  if (typeof model === "string" && model.startsWith("local/")) return undefined;
  if (routesDirectWithoutCatalog(model)) return undefined;
  if (refusal !== null) throw NOT_SUPPORTED.create({ detail: refusal });
  return await provider(model === undefined ? {} : { model });
}
