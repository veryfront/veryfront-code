import { getVerifiedRecoveryExecutionAdmission as getVerifiedControlPlaneRecoveryAdmission } from "./recovery-execution-admission.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { type VerifiedControlPlaneRequestClaims } from "./control-plane-auth.ts";
import type { NativeRecoveryExecutionView } from "./native-recovery-execution-view.ts";
import type { AgentRunSessionManager } from "./session-manager.ts";
import type { InternalAgentStreamRequest, RuntimeRunAgentInput } from "./schema.ts";
import { recoverySuffixPayloadHash } from "./recovery-suffix.ts";
import { assertManagedRecoveryAdmissionSize } from "./managed-recovery-admission-size.ts";

// Object identity connects the exact signed request to the sanitized runtime input.
// Neither forwarded props nor a copied claims/input object can carry this authority.
const claimsByInput = createPrivateWeakStore<
  RuntimeRunAgentInput,
  VerifiedControlPlaneRequestClaims
>();

/** Compare the executed source before project-controlled discovery or environment setup. */
export function assertManagedRecoveryExecutionBinding(
  input: InternalAgentStreamRequest,
  claims: VerifiedControlPlaneRequestClaims | undefined,
): void {
  if (!claims) return;
  const admission = getVerifiedControlPlaneRecoveryAdmission(claims);
  if (!admission) return;
  assertManagedRecoveryAdmissionSize(input, admission);
  // Admission binds the immutable source definition, not a request-scoped
  // replacement's prompt, model or tools. Never restore against an override.
  if (input.agentConfig !== undefined) {
    throw new Error("Managed recovery does not support request-scoped agent configuration");
  }
  if (admission.version === 2) {
    assertNativeRecoveryExecutionBinding(input, admission, claims.project_id);
    return;
  }
  const sourceEnvironmentId = input.sourceProject
    ? input.sourceProject.sourceTargetEnvironmentId ??
      input.sourceProject.runtimeTargetEnvironmentId
    : input.sourceTargetEnvironmentId ?? input.runtimeTargetEnvironmentId;
  if (
    admission.identity.publicRunId !== input.runId ||
    admission.identity.agentId !== input.agentId ||
    admission.identity.threadId !== input.threadId ||
    input.agentSource.type === "branch" ||
    input.agentSource.releaseId !== admission.sourceBinding.releaseId ||
    sourceEnvironmentId !== admission.sourceBinding.environmentId ||
    (input.sourceProject?.projectId ?? claims.project_id) !== admission.sourceBinding.projectId
  ) throw new Error("Managed recovery execution does not match signed identity or source");
}

/** Compare projected selectors only; this does not create recovery authority. */
export function assertNativeRecoveryExecutionBinding(
  input: InternalAgentStreamRequest,
  admission: Pick<NativeRecoveryExecutionView, "identity" | "physicalBinding">,
  signedProjectId: string,
): void {
  if (
    admission.identity.publicRunId !== input.runId ||
    admission.identity.agentId !== input.agentId ||
    admission.identity.threadId !== input.threadId || input.sourceProject !== undefined ||
    admission.identity.projectId !== signedProjectId ||
    (input.runtimeTargetEnvironmentId != null &&
      input.runtimeTargetEnvironmentId !== admission.physicalBinding.environmentId)
  ) {
    throw new Error("Native recovery execution does not match signed identity or installation");
  }
}

export function bindManagedRecoveryInput(
  input: RuntimeRunAgentInput,
  claims: VerifiedControlPlaneRequestClaims | undefined,
): void {
  if (!claims) return;
  const admission = getVerifiedControlPlaneRecoveryAdmission(claims);
  if (!admission) return;
  if (
    admission.identity.publicRunId !== input.runId ||
    admission.identity.threadId !== input.threadId
  ) {
    throw new Error("Managed recovery input does not match signed run identity");
  }
  claimsByInput.set(input, claims);
}

export function getManagedRecoveryInputClaims(
  input: RuntimeRunAgentInput,
): VerifiedControlPlaneRequestClaims | undefined {
  const claims = claimsByInput.get(input);
  if (claims && !getVerifiedControlPlaneRecoveryAdmission(claims)) {
    throw new Error("Managed recovery input admission expired");
  }
  return claims;
}

export type ManagedRecoveryRunSession = Awaited<
  ReturnType<AgentRunSessionManager["startManagedRecoveryRun"]>
>;

/** A replacement must preserve the first admitted request's execution semantics. */
export async function assertManagedRecoveryRequestBinding(
  input: InternalAgentStreamRequest,
  session: ManagedRecoveryRunSession,
): Promise<void> {
  session.signal.throwIfAborted();
  // Bind every stable execution selector, not just model-visible inputs. Messages and
  // server-resolved replay/history evidence are reconciled with the authenticated
  // checkpoint separately; credentials and admission rotate on replacement.
  const {
    credentials: _credentials,
    managedRecoveryAdmission: _admission,
    messages: _messages,
    serverResolvedProviderReplayCheckpoints: _providerReplay,
    serverResolvedTrustedHostedHistoryMessageIds: _trustedHistory,
    ...execution
  } = input;
  const requestHash = recoverySuffixPayloadHash(execution);
  await session.owner.assertExecutionBinding(requestHash);
  session.signal.throwIfAborted();
}
const sessionsByInput = createPrivateWeakStore<
  RuntimeRunAgentInput,
  { session: ManagedRecoveryRunSession; consumed: boolean; onConsumed: () => void }
>();

/** Transfer only the authenticated handler's already acquired owner into this exact input. */
export function bindManagedRecoveryRunSession(
  input: RuntimeRunAgentInput,
  session: ManagedRecoveryRunSession,
  onConsumed: () => void,
): void {
  const claims = getManagedRecoveryInputClaims(input);
  if (!claims || sessionsByInput.get(input)) throw new Error("Invalid recovery session transfer");
  session.owner.assertAdmittedClaims(claims);
  sessionsByInput.set(input, { session, consumed: false, onConsumed });
}

export function takeManagedRecoveryRunSession(
  input: RuntimeRunAgentInput,
): ManagedRecoveryRunSession | undefined {
  const reservation = sessionsByInput.get(input);
  if (!reservation) return undefined;
  if (reservation.consumed) throw new Error("Recovery session already consumed");
  reservation.consumed = true;
  reservation.onConsumed();
  return reservation.session;
}
