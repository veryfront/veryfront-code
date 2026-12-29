import { captureNativePhysicalBoot } from "./native-installation-boot.ts";
import {
  createNativeRecoveryExecutionView,
  getVerifiedNativeRecoveryExecutionView,
} from "./native-recovery-execution-view.ts";
import {
  getVerifiedControlPlaneNativeRecoveryAdmission,
  type VerifiedControlPlaneRequestClaims,
} from "./control-plane-auth.ts";
import { somePrivateArray } from "#veryfront/security/private-array.ts";
import { isAbsolute, join } from "node:path";
import { existsSync, lstatSync } from "node:fs";
import { getCapturedDenoRuntime } from "#veryfront/platform/compat/runtime.ts";
import { getHostBootEnv } from "#veryfront/platform/compat/process/env.ts";
import { getRecoverySourceBindingSchema } from "./recovery-admission-schema.ts";
import {
  createManagedRecoveryHostFactory,
  createNativeRecoveryHostFactory,
} from "./managed-recovery-host.ts";
import { createManagedRecoveryHttpTransport } from "./managed-recovery-http.ts";
import { DurableRunHome } from "./durable-run-home.ts";
import { parseExecutionRecoverySnapshot, parseRecoverySnapshot } from "./recovery-snapshot.ts";
import type { ManagedRecoveryOwnerFactory } from "./session-manager.ts";

export function readManagedRecoveryBootConfig(
  read: (key: Parameters<typeof getHostBootEnv>[0]) => string | undefined,
) {
  const enabled = read("VERYFRONT_MANAGED_RECOVERY_ENABLED");
  if (enabled !== undefined && enabled !== "true" && enabled !== "false") {
    throw new Error("Managed recovery boot flag must be true or false");
  }
  const directory = read("VERYFRONT_MANAGED_RECOVERY_DIRECTORY");
  const projectId = read("VERYFRONT_MANAGED_RECOVERY_SOURCE_PROJECT_ID");
  const environmentId = read("VERYFRONT_MANAGED_RECOVERY_SOURCE_ENVIRONMENT_ID");
  const releaseId = read("VERYFRONT_MANAGED_RECOVERY_SOURCE_RELEASE_ID");
  const configured = somePrivateArray(
    [directory, projectId, environmentId, releaseId],
    (value) => value !== undefined,
  );
  if (enabled !== "true" && !configured) return undefined;
  const sourceBinding = getRecoverySourceBindingSchema().parse({
    projectId,
    environmentId,
    releaseId,
  });
  if (!directory || !isAbsolute(directory)) {
    throw new Error("Managed recovery requires an absolute durable root");
  }
  if (enabled !== "true") return undefined;
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Managed recovery requires a trusted mounted directory");
  }
  const apiOrigin = read("VERYFRONT_API_BASE_URL") ?? read("VERYFRONT_API_URL") ??
    "https://api.veryfront.com";
  return Object.freeze({ directory, sourceBinding: Object.freeze(sourceBinding), apiOrigin });
}

let initialized = false;
let bootFactory: ManagedRecoveryOwnerFactory | undefined;
let nativeBoot: ReturnType<typeof captureNativePhysicalBoot> | undefined;
let nativeOwnershipReader:
  | ((claims: VerifiedControlPlaneRequestClaims) => Promise<unknown>)
  | undefined;

/** Prepare before source discovery, using only the early-captured host and original paired credentials. */
export async function prepareBootNativeRecoveryAdmission(
  claims: VerifiedControlPlaneRequestClaims,
) {
  if (!getVerifiedControlPlaneNativeRecoveryAdmission(claims)) return undefined;
  const existing = getVerifiedNativeRecoveryExecutionView(claims);
  if (existing) {
    await existing.assertCurrentOwnership();
    return existing;
  }
  if (!initialized || !nativeBoot || !nativeOwnershipReader) {
    throw new Error("Native recovery lacks protected boot custody");
  }
  const readOwnership = nativeOwnershipReader;
  return await createNativeRecoveryExecutionView({
    claims,
    boot: nativeBoot,
    validateCurrentOwnership: () => readOwnership(claims),
  });
}

/** Called exactly once while the global runtime manager is built, before project evaluation. */
export function getBootManagedRecoveryFactory(): ManagedRecoveryOwnerFactory | undefined {
  if (initialized) return bootFactory;
  // Isolated project workers also import the SDK. Never probe a host mount
  // outside their read grant. Native admission still requires captured custody.
  const path = "/var/run/veryfront/native-installation/receipt.json";
  const deno = getCapturedDenoRuntime();
  const canProbe = !deno || deno.permissions?.querySync({ name: "read", path }).state === "granted";
  if (canProbe && existsSync(path)) {
    nativeBoot = captureNativePhysicalBoot();
    const apiOrigin = getHostBootEnv("VERYFRONT_API_BASE_URL") ??
      getHostBootEnv("VERYFRONT_API_URL") ?? "https://api.veryfront.com";
    const transport = createManagedRecoveryHttpTransport(apiOrigin);
    nativeOwnershipReader = transport.readOwnership;
    bootFactory = createNativeRecoveryHostFactory({
      boot: nativeBoot,
      validateCurrentOwnership: transport.readOwnership,
      readNativeSource: transport.readNativeSource,
      createEventAppender: transport.createEventAppender,
      createToolAdmissionBinder: transport.createToolAdmissionBinder,
      readRecoverySuffixPage: transport.readRecoverySuffixPage,
      loadAcknowledgedSnapshot: async (identity) => {
        const home = await DurableRunHome.open({
          directory: join("/data", `${identity.canonicalRunId}.snapshot`),
          identity,
        });
        const records = await home.read();
        const stored = records[records.length - 1];
        return stored ? parseExecutionRecoverySnapshot(stored.value) : undefined;
      },
    });
    initialized = true;
    return bootFactory;
  }
  const config = readManagedRecoveryBootConfig(getHostBootEnv);
  if (config) {
    const transport = createManagedRecoveryHttpTransport(config.apiOrigin);
    bootFactory = createManagedRecoveryHostFactory({
      createEventAppender: transport.createEventAppender,
      readRecoverySuffixPage: transport.readRecoverySuffixPage,
      createToolAdmissionBinder: transport.createToolAdmissionBinder,
      sourceBinding: config.sourceBinding,
      durableDirectory: config.directory,
      listImmutableReleaseFiles: transport.listImmutableReleaseFiles,
      validateCurrentOwnership: transport.readOwnership,
      loadAcknowledgedSnapshot: async (identity) => {
        const home = await DurableRunHome.open({
          directory: join(config.directory, `${identity.canonicalRunId}.snapshot`),
          identity,
        });
        const records = await home.read();
        const stored = records[records.length - 1];
        return stored ? parseRecoverySnapshot(stored.value) : undefined;
      },
    });
  }
  initialized = true;
  return bootFactory;
}
