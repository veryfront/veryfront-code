/**
 * Validate version-two native recovery snapshots as data.
 * This parser grants no execution, installation, or recovery authority.
 * Configure the schema validator before calling it.
 * @module runtime/native-recovery-snapshot
 */
export {
  type NativeRecoverySnapshot as NativeRecoverySnapshotV2,
  parseNativeRecoverySnapshot as parseNativeRecoverySnapshotV2,
} from "../internal-agents/recovery-snapshot.ts";
export { decodeNativeText, recoverNativeText } from "../internal-agents/native-recovery-text.ts";
