import { isDeepStrictEqual } from "node:util";
import type { ExecutionRecoverySnapshot } from "./recovery-snapshot.ts";
import {
  getVerifiedControlPlaneRecoveryAdmission,
  type VerifiedControlPlaneRequestClaims,
} from "./control-plane-auth.ts";
import { getVerifiedNativeRecoveryExecutionView } from "./native-recovery-execution-view.ts";
import type { RecoveryAdmission } from "./recovery-admission-schema.ts";
import type { NativeRecoveryExecutionView } from "./native-recovery-execution-view.ts";

/** A native member exists only after protected boot and live API ownership join. */
export type RecoveryExecutionAdmission = RecoveryAdmission | NativeRecoveryExecutionView;
export function getVerifiedRecoveryExecutionAdmission(
  claims: VerifiedControlPlaneRequestClaims,
): RecoveryExecutionAdmission | undefined {
  return getVerifiedNativeRecoveryExecutionView(claims) ??
    getVerifiedControlPlaneRecoveryAdmission(claims);
}

/** Preserve the actual source grammar when the common writer publishes a snapshot. */
export function recoveryExecutionSnapshotEnvelope(admission: RecoveryExecutionAdmission) {
  return admission.version === 2
    ? {
      version: 2 as const,
      binding: {
        identity: admission.identity,
        generation: admission.generation,
        source: admission.source,
        physicalBinding: admission.physicalBinding,
      },
    }
    : {
      version: 1 as const,
      binding: {
        identity: admission.identity,
        generation: admission.generation,
        sourceBinding: admission.sourceBinding,
      },
    };
}

export function matchesRecoveryExecutionSnapshotSource(
  snapshot: ExecutionRecoverySnapshot,
  admission: RecoveryExecutionAdmission,
): boolean {
  if (admission.version === 1) {
    return snapshot.version === 1 &&
      isDeepStrictEqual(snapshot.binding.sourceBinding, admission.sourceBinding);
  }
  if (snapshot.version !== 2 || !isDeepStrictEqual(snapshot.binding.source, admission.source)) {
    return false;
  }
  // Process, Pod and StatefulSet replacement may occur only inside the same installation/PVC.
  const { processId: _oldProcess, podUid: _oldPod, statefulSetUid: _oldSet, ...previous } =
    snapshot.binding.physicalBinding;
  const { processId: _newProcess, podUid: _newPod, statefulSetUid: _newSet, ...current } =
    admission.physicalBinding;
  return isDeepStrictEqual(previous, current);
}
