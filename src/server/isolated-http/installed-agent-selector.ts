import {
  executorNodeClock,
  scheduleExecutorNodeDeadline,
} from "#veryfront/agent/hosted/executor-node-deadline.ts";
import type { HostedExecutorSessionClock } from "#veryfront/agent/hosted/executor-session.ts";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { projectDeclarativeAgent } from "#veryfront/agent/hosted/declarative-agent-projection.ts";
import { getHostedExecutorImageSchema } from "#veryfront/agent/hosted/executor-session-schema.ts";
import { getRuntimeAgentEntrypointSchema } from "#veryfront/agent/runtime/agent-invocation-contract.ts";
import {
  type RuntimeConfigurationReference,
  snapshotRuntimeConfigurationReference,
} from "#veryfront/agent/runtime/runtime-configuration-reference.ts";
import { snapshotOwnDataRecords } from "#veryfront/security/own-data-record.ts";
import { snapshotCapturedProjectConfiguration } from "../project-env/captured-configuration.ts";

type Selection = Readonly<{
  configuration: RuntimeConfigurationReference;
  image: string;
  entrypoint: string;
  agentId: string;
  runId: string;
}>;

/**
 * Deployment-only reader. Authenticate the admitted manifest and the actual
 * resolution of both SDK imports independently of the project and executor.
 * This check can refuse a run. It never grants knowledge access.
 */
export interface InstalledSelectorEvidence {
  readonly sdkRevision: string;
  readonly read: (selection: Selection, signal: AbortSignal) => Promise<{
    selection: Selection;
    exportName: "default";
    sdkRevision: string;
    source: string;
    sourceSha256: string;
  }>;
}

export function createInstalledSelectorCheck(evidence: InstalledSelectorEvidence) {
  const { sdkRevision, read } = evidence;
  if (
    typeof sdkRevision !== "string" || !/^[a-f0-9]{40}$/.test(sdkRevision) ||
    typeof read !== "function"
  ) {
    throw new TypeError("Installed selector evidence is invalid");
  }
  return async (input: {
    reference: unknown;
    configuration: unknown;
    image: string;
    agentEntrypoint: unknown;
    agentId: string;
    runId: string;
    signal: AbortSignal;
    clock?: HostedExecutorSessionClock;
    prepareDeadlineAt: number;
  }) => {
    const { runId, agentId, clock = executorNodeClock, prepareDeadlineAt } = input;
    const timeout = new AbortController();
    const signal = AbortSignal.any([input.signal, timeout.signal]);
    const expire = () =>
      timeout.abort(new Error("Installed selector preparation deadline exceeded"));
    const checkDeadline = () => {
      const now = clock.now();
      if (
        !Number.isFinite(now) || !Number.isFinite(prepareDeadlineAt) || now >= prepareDeadlineAt
      ) expire();
      signal.throwIfAborted();
    };
    checkDeadline();
    const cancel = scheduleExecutorNodeDeadline(clock, prepareDeadlineAt, expire);
    try {
      const reference = snapshotRuntimeConfigurationReference(input.reference);
      const captured = snapshotCapturedProjectConfiguration(input.configuration, reference);
      const selection = Object.freeze({
        configuration: reference,
        image: getHostedExecutorImageSchema().parse(input.image),
        entrypoint: getRuntimeAgentEntrypointSchema().parse(input.agentEntrypoint).path,
        agentId,
        runId,
      });
      const result = await awaitAbortable(read(selection, signal), signal);
      checkDeadline();
      const { source, sourceSha256, exportName, sdkRevision: resolved, selection: selected } =
        result;
      if (
        !isDeepStrictEqual(snapshotOwnDataRecords(selection), snapshotOwnDataRecords(selected)) ||
        exportName !== "default" || resolved !== sdkRevision ||
        typeof source !== "string" || source.length > 4 * 1024 * 1024 || !source.isWellFormed() ||
        new TextEncoder().encode(source).length > 4 * 1024 * 1024 ||
        createHash("sha256").update(source, "utf8").digest("hex") !== sourceSha256
      ) throw new TypeError("Selection mismatch");
      const projection = await projectDeclarativeAgent(
        source,
        agentId,
        captured.environmentName,
        captured.variables,
        signal,
      );
      checkDeadline();
      return (definition: unknown) => {
        checkDeadline();
        return projection.verify(definition);
      };
    } catch {
      signal.throwIfAborted();
      throw new TypeError("Installed selector evidence unavailable");
    } finally {
      cancel();
    }
  };
}
