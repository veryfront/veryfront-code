import { CONFIG_INVALID } from "#veryfront/errors";
import { readOwnDataProperty } from "../runtime/data-property-descriptor.ts";
import { snapshotConfiguredToolBootstrapNames } from "../runtime/runtime-tool-config.ts";
import type { HostedHostToolPolicy } from "./chat-runtime-tool-assembly.ts";

const arrayIsArray = Array.isArray;
const ownKeys = Reflect.ownKeys;
const field = "hostToolPolicy.optionalEagerToolsByScope";

/** Check both chat levels before serving requests, including for direct runtime callers. */
export function snapshotScopedStartupTools(
  policy: HostedHostToolPolicy | undefined,
): HostedHostToolPolicy["optionalEagerToolsByScope"] {
  if (!policy) return undefined;
  const scopes = readOwnDataProperty(policy, "optionalEagerToolsByScope", "hostToolPolicy", false);
  if (scopes === undefined) return undefined;
  if (typeof scopes !== "object" || scopes === null || arrayIsArray(scopes)) {
    throw CONFIG_INVALID.create({
      detail: `${field} must be an object with account or project lists`,
    });
  }
  const account = readOwnDataProperty(scopes, "account", field, false);
  const project = readOwnDataProperty(scopes, "project", field, false);
  for (const key of ownKeys(scopes)) {
    if (key !== "account" && key !== "project") {
      throw CONFIG_INVALID.create({ detail: `${field} accepts only account and project keys` });
    }
  }
  return {
    account: snapshotConfiguredToolBootstrapNames(account, `${field}.account`),
    project: snapshotConfiguredToolBootstrapNames(project, `${field}.project`),
  };
}

/** Validate the operator's discovery default without invoking policy getters. */
export function snapshotBroadToolLoading(
  policy: HostedHostToolPolicy | undefined,
): HostedHostToolPolicy["broadToolLoading"] {
  if (!policy) return undefined;
  const mode = readOwnDataProperty(policy, "broadToolLoading", "hostToolPolicy", false);
  if (mode === undefined || mode === "deferred" || mode === "proxy") return mode;
  throw CONFIG_INVALID.create({
    detail: "hostToolPolicy.broadToolLoading must be deferred or proxy",
  });
}
