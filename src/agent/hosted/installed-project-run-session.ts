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
import type { ExecutorOperation } from "../executor/channel.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";

/** One admitted attempt on the existing authenticated allocator/session lifecycle. No warm run reuse. */
export async function executeInstalledProjectRun(options: {
  sessions: Pick<HostedExecutorSessionPool, "start">;
  session: Omit<HostedExecutorSessionOptions, "createOperations">;
  installation: Omit<ExecutorProjectRunInstall, "binding">;
  configuration: CapturedProjectConfiguration;
  credentials: ExecutorProjectRunCredentials;
  rawBody: string;
  /** Trusted host routes only. Does not switch the legacy executor bootstrap to credential-free mode. */
  credentialEgress?: Omit<
    Parameters<typeof createRunCredentialEgressOperation>[0],
    "vault" | "signal"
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
  const configuration = snapshotCapturedProjectConfiguration(
    options.configuration,
    installation.runtimeConfiguration,
  );
  const credentials = snapshotExecutorProjectRunCredentials(options.credentials);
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
  const started = sessions.start({
    ...session,
    readMetricsProjectToken: () => credentials.invocationToken,
    createOperations(binding, signal) {
      const bound = parseExecutorInstallation(getExecutorProjectRunInstallSchema(), {
        ...installation,
        binding: {
          allocationId: binding.allocationId,
          invocationId: binding.invocationId,
          generation: binding.generation,
        },
      });
      const operations = new Map<string, ExecutorOperation>();
      operations.set(
        "project.run.context",
        createExecutorProjectRunContextOperation(bound, configuration, credentials),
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
        ...installation,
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
    // The pool retains capacity until raw channel/allocator work has settled,
    // independently of this bounded release acknowledgement.
    await started.close(started.signal.aborted ? "canceled" : "completed");
  }
}
