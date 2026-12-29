import { lstatSync, realpathSync, Stats } from "node:fs";
import { isAbsolute, join } from "node:path";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";

/** Private immutable source descriptor; parsing does not establish signed authority. */
export const getNativeRecoverySourceSchema = defineSchema((v) =>
  v.object({
    kind: v.literal("execution_snapshot"),
    projectId: v.string().uuid(),
    executionSnapshotId: v.string().uuid(),
    manifestVersion: v.literal(1),
    manifestHash: v.string().regex(/^[a-f0-9]{64}$/),
    fileCount: v.number().int().min(0).max(10_000),
    totalBytes: v.number().int().min(0).max(64 * 1024 * 1024),
  }).strict()
);
export type NativeRecoverySource = InferSchema<ReturnType<typeof getNativeRecoverySourceSchema>>;

const getBootSchema = defineSchema((v) =>
  v.object({
    projectId: v.string().uuid(),
    installationId: v.string().uuid(),
    durableDirectory: v.string().min(1),
  }).strict()
);
const getBindingSchema = defineSchema((v) =>
  v.object({
    projectId: v.string().uuid(),
    installationId: v.string().uuid(),
    canonicalRunId: v.string().uuid(),
    source: getNativeRecoverySourceSchema(),
  }).strict()
);
const statDirectory = lstatSync;
const resolveDirectory = realpathSync;
const isDirectory = Stats.prototype.isDirectory;
const isSymbolicLink = Stats.prototype.isSymbolicLink;
const apply = Reflect.apply;
const freeze = Object.freeze;
const invalid = () => new Error("Native recovery source does not match fixed boot custody");

/**
 * Boot-only filesystem binding primitive, not a verified admission or capability.
 * The trusted installation producer must establish project/installation/volume
 * identity before using this closure. No invocation can choose its directory.
 * DurableRunHome remains responsible for safe per-record filesystem operations.
 */
export function captureNativeRecoveryBootCustody(raw: unknown) {
  const boot = getBootSchema().parse(raw);
  const directory = boot.durableDirectory;
  if (!isAbsolute(directory)) throw invalid();
  const initial = statDirectory(directory);
  const assertDirectory = () => {
    const current = statDirectory(directory);
    if (
      !apply(isDirectory, current, []) || apply(isSymbolicLink, current, []) ||
      resolveDirectory(directory) !== directory ||
      current.dev !== initial.dev || current.ino !== initial.ino
    ) throw invalid();
  };
  assertDirectory();
  return freeze({
    bind(rawBinding: unknown) {
      const binding = getBindingSchema().parse(rawBinding);
      if (
        binding.projectId !== boot.projectId || binding.source.projectId !== boot.projectId ||
        binding.installationId !== boot.installationId
      ) throw invalid();
      assertDirectory();
      return freeze({
        source: freeze(binding.source),
        directory: join(directory, binding.canonicalRunId),
      });
    },
  });
}
