import type { BrokerRuntimeAgentIngress } from "./broker-ingress.ts";
import { BrokerIngressError } from "./broker-ingress.ts";

/** The owner of one canonical run, held by the broker and never sent to the executor. */
export type ManagedBrokerRunScope =
  | Readonly<{ scopeKind: "project"; projectId: string }>
  | Readonly<{
    /**
     * A published account agent acting in the consuming account's execution
     * home, for one person, through one publication access grant.
     */
    scopeKind: "account-agent-publication";
    /** The consuming account's execution home: the run's project. */
    projectId: string;
    accountId: string;
    publicationId: string;
    publicationAccessKey: string;
    sourceProjectId: string;
    releaseId: string;
    agentId: string;
    requestedByUserId: string;
  }>;

const lower = (value: string) => value.toLowerCase();
const sameId = (left: string, right: string) => lower(left) === lower(right);

/**
 * Decide which owner a signed canonical run belongs to before any API call,
 * admission claim or executor preparation.
 *
 * A run whose agent comes from its own project keeps the project scope, as
 * before. A dispatch shaped like a publication (another project's release
 * selected by exact entrypoint), or one carrying a publication binding, is
 * served only when the deployment opted in with `accountAgentPublications`,
 * and only for the exact execution home, source, release, agent and person
 * the API bound it to. Everything else is refused with 403.
 */
export function resolveManagedBrokerRunScope(
  ingress: Pick<BrokerRuntimeAgentIngress<unknown>, "executor" | "privateAuthority">,
  accountAgentPublications: boolean,
): ManagedBrokerRunScope {
  const { executor, privateAuthority } = ingress;
  const run = executor.run;
  const binding = privateAuthority.accountAgentPublication;
  const source = executor.sourceProject ?? run.project;
  const crossProject = !sameId(source.projectId, run.project.projectId);
  const publicationShaped = crossProject && executor.agentEntrypoint !== undefined;
  if (!publicationShaped && binding === undefined) {
    return Object.freeze({ scopeKind: "project", projectId: run.project.projectId });
  }
  const denied = () => new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  if (!accountAgentPublications || !publicationShaped || binding === undefined) throw denied();
  const agentSource = executor.agentSource;
  if (
    agentSource.type !== "release" ||
    binding.releaseId !== agentSource.releaseId ||
    binding.agentId !== run.agentId ||
    !sameId(binding.requestedByUserId, run.requestedByUserId) ||
    !sameId(binding.executionProjectId, run.project.projectId) ||
    !sameId(binding.sourceProjectId, source.projectId)
  ) throw denied();
  return Object.freeze({
    scopeKind: "account-agent-publication",
    projectId: run.project.projectId,
    accountId: binding.accountId,
    publicationId: binding.publicationId,
    publicationAccessKey: binding.publicationAccessKey,
    sourceProjectId: source.projectId,
    releaseId: binding.releaseId,
    agentId: binding.agentId,
    requestedByUserId: run.requestedByUserId,
  });
}
