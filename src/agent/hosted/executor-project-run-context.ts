import { defineSchema } from "#veryfront/schemas/index.ts";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import {
  type CapturedProjectConfiguration,
  snapshotCapturedProjectConfiguration,
} from "#veryfront/server/project-env/captured-configuration.ts";
import {
  type ExecutorProjectRunInstall,
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "./executor-runtime-install-schema.ts";
import {
  createExecutorConfigurationOperation,
  readExecutorConfiguration,
} from "./executor-configuration-transport.ts";
import type { ExecutorChannel } from "../executor/channel.ts";
const credentialsSchema = defineSchema((v) => {
  const token = v.string().min(1).max(16384).refine(
    (value) =>
      !Array.from(value).some((character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
      ),
    "Invalid execution credential",
  );
  return v.object({
    signature: token,
    invocationToken: token,
    eventToken: token,
    inferenceToken: token.optional(),
    stopToken: token.optional(),
  }).strict();
});
export type ExecutorProjectRunCredentials = InferSchema<ReturnType<typeof credentialsSchema>>;

export function snapshotExecutorProjectRunCredentials(
  input: unknown,
): ExecutorProjectRunCredentials {
  const snapshot = snapshotBoundedJsonValue(input);
  if (!snapshot.success) throw new TypeError("Invalid project run credentials");
  const parsed = credentialsSchema().safeParse(snapshot.value);
  if (!parsed.success) throw new TypeError("Invalid project run credentials");
  return Object.freeze(parsed.data);
}

/** One opaque read key per signed canonical attempt; never a global configuration selector. */
export function executorProjectRunContextId(input: ExecutorProjectRunInstall): string {
  const installed = parseExecutorInstallation(getExecutorProjectRunInstallSchema(), input);
  return `project-run/v1/${installed.canonicalRunId}/${installed.attemptId}/${installed.requestSha256}`;
}
export function snapshotExecutorProjectRunContext(
  value: unknown,
  expectedInput: ExecutorProjectRunInstall,
) {
  const expected = parseExecutorInstallation(getExecutorProjectRunInstallSchema(), expectedInput);
  const snapshot = snapshotBoundedJsonValue(value);
  if (
    !snapshot.success || !snapshot.value || typeof snapshot.value !== "object" ||
    Array.isArray(snapshot.value)
  ) {
    throw new TypeError("Invalid project run context");
  }
  const input = snapshot.value;
  const hostStop = Object.hasOwn(input, "hostStopExpiresAt");
  if (
    Object.keys(input).length !== (hostStop ? 4 : 3) || !Object.hasOwn(input, "installation") ||
    !Object.hasOwn(input, "configuration") || !Object.hasOwn(input, "credentials")
  ) {
    throw new TypeError("Invalid project run context");
  }
  const installed = parseExecutorInstallation(
    getExecutorProjectRunInstallSchema(),
    input.installation,
  );
  if (privateJsonStringify(installed) !== privateJsonStringify(expected)) {
    throw new TypeError("Project run context does not match installation");
  }
  const configuration = snapshotCapturedProjectConfiguration(
    input.configuration,
    expected.runtimeConfiguration,
  );
  const credentials = snapshotExecutorProjectRunCredentials(input.credentials);
  // An opaque capability can acknowledge stops but carries no polling expiry.
  let hostStopExpiresAt: number | null | undefined;
  if (hostStop) {
    const expiry = input.hostStopExpiresAt;
    if (
      credentials.stopToken !== undefined ||
      (expiry !== null && (typeof expiry !== "number" || !Number.isSafeInteger(expiry)))
    ) {
      throw new TypeError("Invalid host stop capability");
    }
    hostStopExpiresAt = expiry;
  }
  return Object.freeze({
    installation: expected,
    configuration,
    credentials,
    ...(hostStopExpiresAt === undefined ? {} : { hostStopExpiresAt }),
  });
}
/** Broker-side reverse operation, authenticated to the allocation before any context bytes are sent. */
export function createExecutorProjectRunContextOperation(
  input: ExecutorProjectRunInstall,
  configuration: CapturedProjectConfiguration,
  credentials: ExecutorProjectRunCredentials,
  hostStopExpiresAt?: number | null,
) {
  const context = snapshotExecutorProjectRunContext({
    installation: input,
    configuration,
    credentials,
    ...(hostStopExpiresAt === undefined ? {} : { hostStopExpiresAt }),
  }, input);
  const operation = createExecutorConfigurationOperation(
    context.installation.binding,
    executorProjectRunContextId(context.installation),
    context,
  );
  if (operation.mode !== "stream") {
    throw new TypeError("Project run context requires streaming transport");
  }
  let consumed = false;
  return {
    mode: "stream" as const,
    async *handle(
      value: Parameters<typeof operation.handle>[0],
      call: Parameters<typeof operation.handle>[1],
    ) {
      if (consumed) throw new Error("Project run context already consumed");
      consumed = true;
      yield* operation.handle(value, call);
    },
  };
}
/** Executor-side read; scope and content are validated before application bootstrap. */
export async function readExecutorProjectRunContext(
  channel: Pick<ExecutorChannel, "stream">,
  input: ExecutorProjectRunInstall,
  signal: AbortSignal,
  timeoutMs: number,
) {
  const expected = parseExecutorInstallation(getExecutorProjectRunInstallSchema(), input);
  const decoded = await readExecutorConfiguration(
    channel,
    "project.run.context",
    executorProjectRunContextId(expected),
    signal,
    timeoutMs,
  );
  return snapshotExecutorProjectRunContext(decoded, expected);
}
