import { readRunStopObserverExpiry } from "#veryfront/server/handlers/request/project-run-cancellation-observer.ts";
import { requireInferenceProviderCredential } from "#veryfront/provider/runtime-loader/provider-request-init.ts";
import { createRunCredentialVault } from "./run-credential-vault.ts";
import { createRunCredentialEgressOperation } from "./run-credential-egress.ts";
import { decodeProjectRunOutput } from "./project-run-output-stream.ts";
import {
  getHostedExecutorAllocationRequestSchema,
  parseHostedExecutorData,
} from "./executor-session-schema.ts";
import type { HostedExecutorSessionOptions } from "./executor-session.ts";
import type { HostedExecutorSessionPool } from "./executor-session-pool.ts";
import {
  type ExecutorProjectRunInstall,
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "./executor-runtime-install-schema.ts";
import {
  createExecutorProjectRunContextOperation,
  type ExecutorProjectRunCredentials,
  snapshotExecutorProjectRunCredentials,
} from "./executor-project-run-context.ts";
import {
  type CapturedProjectConfiguration,
  snapshotCapturedProjectConfiguration,
} from "#veryfront/server/project-env/captured-configuration.ts";
import type { ExecutorChannel, ExecutorOperation } from "../executor/channel.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";

/** One admitted attempt on the existing authenticated allocator/session lifecycle. No warm run reuse. */
export async function executeInstalledProjectRun(options: {
  sessions: Pick<HostedExecutorSessionPool, "start">;
  session: Omit<HostedExecutorSessionOptions, "createOperations">;
  installation: Omit<
    ExecutorProjectRunInstall,
    "binding" | "hostStopExpiresAt" | "hostEvents" | "hostTaskAdmission"
  >;
  configuration: CapturedProjectConfiguration;
  credentials: ExecutorProjectRunCredentials;
  rawBody: string;
  /** Trusted host routes only. A supplied stop capability stays in the host vault. */
  credentialEgress?: Omit<
    Parameters<typeof createRunCredentialEgressOperation>[0],
    "vault" | "signal" | "stream" | "taskParent"
  >;
}) {
  const rawBody = options.rawBody;
  const credentialEgress = options.credentialEgress
    ? {
      allowedOrigins: [...options.credentialEgress.allowedOrigins],
      routes: options.credentialEgress.routes.map((route) => ({ ...route })),
      fetch: options.credentialEgress.fetch,
    }
    : undefined;
  const session = {
    ...options.session,
    request: parseHostedExecutorData(
      getHostedExecutorAllocationRequestSchema(),
      options.session.request,
    ),
  };
  const sessions = options.sessions;
  if (session.request.executionProfile !== "project-runs") {
    throw new TypeError("Project run requires its explicit allocation profile");
  }

  const installation = parseExecutorInstallation(getExecutorProjectRunInstallSchema(), {
    ...options.installation,
    binding: {
      allocationId: session.request.allocationId,
      invocationId: session.request.invocationId,
      generation: 1,
    },
  });
  if (installation.hostStopExpiresAt !== undefined) {
    throw new TypeError("Only the broker can bind host stop authority");
  }
  if (installation.hostEvents !== undefined || installation.hostTaskAdmission !== undefined) {
    throw new TypeError("Only the broker can bind host events");
  }
  const configuration = snapshotCapturedProjectConfiguration(
    options.configuration,
    installation.runtimeConfiguration,
  );
  const credentials = snapshotExecutorProjectRunCredentials(options.credentials);
  const { stopToken, ...withoutStop } = credentials;
  const hostStop = credentialEgress && stopToken !== undefined;
  let hostStopExpiresAt: number | null | undefined;
  if (hostStop) {
    requireInferenceProviderCredential(stopToken, "Run stop token header");
    for (const id of ["run.cancellation-status", "run.cancellation-ack", "run.pause-ack"]) {
      const expectedMethod = id === "run.cancellation-status" ? "GET" : "POST";
      const route = credentialEgress.routes.find((candidate) => candidate.id === id);
      if (route?.credential !== "stopToken" || (route.method ?? "POST") !== expectedMethod) {
        throw new TypeError("Incomplete host stop routes");
      }
    }
    hostStopExpiresAt = readRunStopObserverExpiry(stopToken) ?? null;
  }
  if (credentialEgress) {
    for (const id of ["run.events", "run.embedding-contexts"]) {
      const route = credentialEgress.routes.find((candidate) => candidate.id === id);
      if (route?.credential !== "eventToken" || (route.method ?? "POST") !== "POST") {
        throw new TypeError("Incomplete host event routes");
      }
    }
  }
  const hostTaskAdmission = credentialEgress && installation.kind === "task";
  if (hostTaskAdmission) {
    const route = credentialEgress.routes.find((candidate) => candidate.id === "run.task-child");
    if (route?.credential !== "invocationToken" || (route.method ?? "POST") !== "POST") {
      throw new TypeError("Incomplete host task admission route");
    }
  }
  const admitted = {
    ...installation,
    ...(hostTaskAdmission ? { hostTaskAdmission: true as const } : {}),
    ...(hostStopExpiresAt === undefined ? {} : { hostStopExpiresAt }),
    ...(credentialEgress ? { hostEvents: true as const } : {}),
  };
  if (await computeHash(rawBody) !== installation.requestSha256) {
    throw new TypeError("Installed run request digest mismatch");
  }
  const request = session.request;
  if (
    request.owner.scopeKind !== "project" ||
    request.owner.projectId !== installation.runtimeConfiguration.projectId ||
    request.source.type !== "release" ||
    request.source.releaseId !== installation.runtimeConfiguration.releaseId
  ) {
    throw new TypeError("Installed run allocation source mismatch");
  }
  session.ownerSignal?.throwIfAborted();
  session.preparationSignal?.throwIfAborted();
  let connected: ExecutorChannel | undefined;
  const started = sessions.start({
    ...session,
    readMetricsProjectToken: () => credentials.invocationToken,
    createOperations(binding, signal) {
      const bound = parseExecutorInstallation(getExecutorProjectRunInstallSchema(), {
        ...admitted,
        binding: {
          allocationId: binding.allocationId,
          invocationId: binding.invocationId,
          generation: binding.generation,
        },
      });
      const operations = new Map<string, ExecutorOperation>();
      operations.set(
        "project.run.context",
        createExecutorProjectRunContextOperation(
          bound,
          configuration,
          hostStop ? withoutStop : credentials,
        ),
      );
      const vault = credentialEgress
        ? createRunCredentialVault({
          binding: bound.binding,
          credentials,
          expiresAtMs: session.request.hardDeadlineAt,
          signal,
        })
        : undefined;
      try {
        if (vault && credentialEgress) {
          operations.set(
            "vf.egress",
            createRunCredentialEgressOperation({
              ...credentialEgress,
              taskParent: hostTaskAdmission
                ? {
                  projectId: bound.runtimeConfiguration.projectId,
                  canonicalRunId: bound.canonicalRunId,
                }
                : undefined,
              stream(...args) {
                if (!connected) throw new Error("Run channel unavailable");
                return connected.stream(...args);
              },
              vault,
              signal,
            }),
          );
        }
        return {
          operations,
          revoke() {
            vault?.close();
            operations.clear();
          },
        };
      } catch (error) {
        vault?.close();
        throw error;
      }
    },
  });
  try {
    return await started.runOwned(async () => {
      const channel = await started.ready;
      const binding = started.binding;
      if (!binding) throw new Error("Project run allocation is not bound");
      const bound = parseExecutorInstallation(getExecutorProjectRunInstallSchema(), {
        ...admitted,
        binding: {
          allocationId: binding.allocationId,
          invocationId: binding.invocationId,
          generation: binding.generation,
        },
      });
      const installed = await channel.request("runtime.install", bound, { signal: started.signal });
      if (
        !installed || typeof installed !== "object" || Array.isArray(installed) ||
        Object.keys(installed).length !== 1 || installed.installed !== true
      ) {
        throw new Error("Project run installation acknowledgement is invalid");
      }
      started.signal.throwIfAborted();
      connected = channel;
      started.accept({
        kind: "execution",
        ...(session.ownerSignal ? { signal: session.ownerSignal } : {}),
      });
      return await decodeProjectRunOutput(
        channel.stream("project.run.execute", { attemptId: bound.attemptId, rawBody }, {
          signal: started.signal,
        }),
      );
    });
  } finally {
    connected = undefined;
    // The pool retains capacity until raw channel/allocator work has settled,
    // independently of this bounded release acknowledgement.
    await started.close(started.signal.aborted ? "canceled" : "completed");
  }
}
