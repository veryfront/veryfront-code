import { EXECUTOR_MAX_TIMEOUT_MS } from "#veryfront/agent/executor/protocol.ts";
import type { InstalledProjectHttpBinding } from "../runtime-handler/installed-project.ts";
import type { ExecutorHttpApplicationConfiguration } from "./application-configuration.ts";
import type { HostedHttpInput } from "./hosted-http-broker.ts";

/**
 * The one step shared by every HTTP source authorization configuration: shared hosting
 * (`hosted-http-resolver.ts`) and dedicated installations (`installed-http-broker.ts`).
 * Each configuration authorizes the request its own way; both then bind the authorized
 * identity to one immutable image and configuration here, so the source credential rule,
 * the deadline rule and the executor input shape are defined once.
 */

const SOURCE_TOKEN = /^[\x21-\x7e]{1,8192}$/;

/** A source credential: 1 through 8192 printable ASCII characters, no whitespace. */
export function isHttpSourceToken(value: unknown): value is string {
  return typeof value === "string" && SOURCE_TOKEN.test(value);
}

/** Host-owned executor session fields; the request and expected image are derived here. */
export type AuthorizedHttpSession = Omit<HostedHttpInput["session"], "request" | "expectedImage">;

export interface AuthorizedHttpSource<Session extends AuthorizedHttpSession> {
  binding: Pick<InstalledProjectHttpBinding, "projectId" | "releaseId" | "environmentId">;
  /** Digest-pinned image bound to exactly this project release. */
  image: string;
  configuration: ExecutorHttpApplicationConfiguration;
  session: Session;
  /** When authorization started; brokers order generation changes by this time. */
  requestedAt: number;
  /** Preparation budget from the end of authorization. */
  prepareMs: number;
  /** Executor lifetime from the end of authorization; never shorter than preparation. */
  lifetimeMs: number;
}

/**
 * Build the executor input for an authorized source. The lifetime runs from the end of
 * authorization, and the allocation as a whole, authorization included, stays within the
 * executor session bound.
 */
export function buildAuthorizedHttpInput<Session extends AuthorizedHttpSession>(
  source: AuthorizedHttpSource<Session>,
) {
  const { binding, configuration, requestedAt } = source;
  const now = Date.now();
  const hardDeadlineAt = Math.min(now + source.lifetimeMs, requestedAt + EXECUTOR_MAX_TIMEOUT_MS);
  const owner = { scopeKind: "project" as const, projectId: binding.projectId };
  const release = { type: "release" as const, releaseId: binding.releaseId };
  return {
    session: {
      ...source.session,
      expectedImage: source.image,
      request: {
        allocationId: crypto.randomUUID(),
        invocationId: crypto.randomUUID(),
        owner,
        source: release,
        executionProfile: "http" as const,
        requestedAt,
        prepareDeadlineAt: Math.min(now + source.prepareMs, hardDeadlineAt),
        hardDeadlineAt,
      },
    },
    installation: {
      version: 1 as const,
      mode: "http" as const,
      owner,
      source: release,
      root: "project" as const,
      environmentId: binding.environmentId,
      configurationId: configuration.configurationId,
    },
    configuration,
  };
}
