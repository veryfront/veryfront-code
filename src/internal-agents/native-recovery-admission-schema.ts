import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { getRecoveryGenerationSchema, MAX_RECOVERY_LEASE_MS } from "./recovery-admission-schema.ts";
import { getNativeRecoverySourceSchema } from "./native-recovery-source.ts";
import { getNativePhysicalBindingSchema } from "./native-installation-boot.ts";

export const getNativeRecoveryIdentitySchema = defineSchema((v) =>
  v.object({
    projectId: v.string().uuid(),
    canonicalRunId: v.string().uuid(),
    publicRunId: v.string().min(1).max(256),
    agentId: v.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/),
    threadId: v.string().uuid(),
  }).strict()
);

/** Data grammar only. Parsing cannot establish signed or boot installation authority. */
export const getNativeRecoveryAdmissionSchema = defineSchema((v) =>
  v.object({
    version: v.literal(2),
    identity: getNativeRecoveryIdentitySchema(),
    generation: getRecoveryGenerationSchema(),
    source: getNativeRecoverySourceSchema(),
    physicalBinding: getNativePhysicalBindingSchema(),
    eventPersistence: v.literal("runtime-owned-v1"),
    acknowledgedEventId: v.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    acknowledgedExternalSequence: v.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    leaseRemainingMs: v.number().int().min(1).max(MAX_RECOVERY_LEASE_MS),
    expiresAt: v.number().int().positive(),
  }).strict().refine(
    (value) =>
      value.identity.projectId === value.source.projectId &&
      value.identity.projectId === value.physicalBinding.projectId,
    "Native custody must belong to the original project",
  )
);

/** Live API observation; data validation alone does not grant local custody. */
export const getNativeRecoveryOwnershipReceiptSchema = defineSchema((v) =>
  v.object({
    version: v.literal(2),
    identity: getNativeRecoveryIdentitySchema(),
    generation: getRecoveryGenerationSchema(),
    source: getNativeRecoverySourceSchema(),
    physicalBinding: getNativePhysicalBindingSchema(),
    acknowledgedEventId: v.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    acknowledgedExternalSequence: v.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    leaseRemainingMs: v.number().int().min(1).max(MAX_RECOVERY_LEASE_MS),
  }).strict().refine(
    (value) =>
      value.identity.projectId === value.source.projectId &&
      value.identity.projectId === value.physicalBinding.projectId,
    "Native ownership must belong to the original project",
  )
);
export type NativeRecoveryAdmission = InferSchema<
  ReturnType<typeof getNativeRecoveryAdmissionSchema>
>;
export type NativeRecoveryOwnershipReceipt = InferSchema<
  ReturnType<typeof getNativeRecoveryOwnershipReceiptSchema>
>;
