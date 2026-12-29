import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { isDeepStrictEqual } from "node:util";
import {
  getVerifiedControlPlaneNativeRecoveryAdmission,
  type VerifiedControlPlaneRequestClaims,
} from "./control-plane-auth.ts";
import { assertNativePhysicalBootBinding } from "./native-installation-boot.ts";
import { getNativeRecoveryOwnershipReceiptSchema } from "./native-recovery-admission-schema.ts";

const admittedViews = createPrivateWeakStore<object, NativeRecoveryExecutionView>();

export type NativeRecoveryExecutionView = Awaited<
  ReturnType<typeof createNativeRecoveryExecutionView>
>;

export function getVerifiedNativeRecoveryExecutionView(claims: VerifiedControlPlaneRequestClaims) {
  const view = admittedViews.get(claims);
  if (view) getVerifiedControlPlaneNativeRecoveryAdmission(claims);
  return view;
}

const monotonicNow = performance.now.bind(performance);
const freeze = Object.freeze;

/**
 * Join exact-body native dispatch, protected local boot, and live paired API ownership.
 * This view supplies bindings to the existing continuation engine; it never creates
 * an execution, invents a release, or treats a signed dispatch as a renewable lease.
 */
export async function createNativeRecoveryExecutionView(input: {
  claims: VerifiedControlPlaneRequestClaims;
  boot: unknown;
  validateCurrentOwnership: () => Promise<unknown>;
}) {
  const admission = getVerifiedControlPlaneNativeRecoveryAdmission(input.claims);
  if (!admission) throw new Error("Native recovery admission is unavailable");
  const assertCurrentOwnership = async () => {
    assertNativePhysicalBootBinding(input.boot, admission.physicalBinding);
    const started = monotonicNow();
    const receipt = getNativeRecoveryOwnershipReceiptSchema().parse(
      await input.validateCurrentOwnership(),
    );
    if (
      !isDeepStrictEqual(receipt.identity, admission.identity) ||
      !isDeepStrictEqual(receipt.generation, admission.generation) ||
      !isDeepStrictEqual(receipt.source, admission.source) ||
      !isDeepStrictEqual(receipt.physicalBinding, admission.physicalBinding) ||
      receipt.acknowledgedEventId < admission.acknowledgedEventId ||
      receipt.acknowledgedExternalSequence < admission.acknowledgedExternalSequence ||
      monotonicNow() - started >= receipt.leaseRemainingMs
    ) throw new Error("Native recovery ownership is no longer current");
    assertNativePhysicalBootBinding(input.boot, admission.physicalBinding);
    return receipt;
  };
  await assertCurrentOwnership();
  // The actual sealed source manifest supplies the common journal identity hash.
  const identity = freeze({ ...admission.identity, sourceHash: admission.source.manifestHash });
  const view = freeze({
    version: 2 as const,
    expiresAt: admission.expiresAt / 1000,
    kind: "native" as const,
    identity,
    generation: admission.generation,
    source: admission.source,
    physicalBinding: admission.physicalBinding,
    acknowledgedEventId: admission.acknowledgedEventId,
    acknowledgedExternalSequence: admission.acknowledgedExternalSequence,
    assertCurrentOwnership,
  });
  admittedViews.set(input.claims, view);
  return view;
}
