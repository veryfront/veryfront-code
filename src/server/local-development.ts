import { getTrustedProjectEnvSnapshot } from "#veryfront/platform/compat/process/env.ts";
import { isHostedServer } from "#veryfront/security/host-execution-policy.ts";
import { isDevApprovalGateInstalled } from "#veryfront/tool/approval-dev-gate.ts";

/**
 * Whether the current execution belongs to the local `veryfront dev` command.
 * Returns false for `veryfront start`, hosted runtimes and hosted project scopes.
 * Uses the runtime lifecycle rather than request headers or project environment values.
 * Reports process mode, not the caller's location. Restrict network access to the dev server separately.
 */
export function isLocalDevelopment(): boolean {
  return isDevApprovalGateInstalled() && !isHostedServer() &&
    getTrustedProjectEnvSnapshot() === undefined;
}
