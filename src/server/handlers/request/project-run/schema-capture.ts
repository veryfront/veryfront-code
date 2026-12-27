/**
 * Records the input and output schemas of a run before its code starts.
 *
 * @module server/handlers/request/project-run/schema-capture
 */

import {
  readRunReply,
  type RunEventAppend,
} from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import { isAbortSignalAborted } from "#veryfront/platform/compat/abort-signal.ts";
import {
  type RunSchemaPairSnapshot,
  serializeCapturedRunSchemaPair,
  snapshotRunSchemaPair,
} from "#veryfront/schemas/schema-identity.ts";
import type { ProjectRunExecuteRequest } from "./contract.ts";
import {
  cancelAcknowledgementBody,
  createDirectRunEventAppend,
  getProjectRunObservationAbortReason,
  PROJECT_RUN_OBSERVATION_APPEND_TIMEOUT_MS,
  requireProjectRunObservationParent,
  withProjectRunObservationDeadline,
} from "./observation-request.ts";

// Captured before project code runs, which shares these globals.
const ReflectApply = Reflect.apply;
const ArrayIsArray = Array.isArray;
const NumberIsSafeInteger = Number.isSafeInteger;
const TaskAbortSignalAny = AbortSignal.any;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !ArrayIsArray(value);
}

export type CapturedRunSchemas = Extract<RunSchemaPairSnapshot, { state: "captured" }>;

export type HostSchemaCapture = (
  definition: { readonly inputSchema?: unknown; readonly outputSchema?: unknown },
  signal?: AbortSignal,
) => Promise<CapturedRunSchemas>;

export function createHostSchemaCapture(
  request: ProjectRunExecuteRequest,
  eventToken: string | undefined,
  abortSignal: AbortSignal,
  hostAppend: RunEventAppend | undefined,
): HostSchemaCapture {
  const parent = requireProjectRunObservationParent(request, eventToken);
  const append = hostAppend ?? createDirectRunEventAppend(parent.canonicalRunId, parent.eventToken);
  return async (definition, executionSignal) => {
    const signal = executionSignal === undefined
      ? abortSignal
      : ReflectApply(TaskAbortSignalAny, AbortSignal, [[
        abortSignal,
        executionSignal,
      ]]) as AbortSignal;
    const pair = await snapshotRunSchemaPair(definition);
    if (pair.state !== "captured") throw new Error("Run schema snapshot is unavailable");
    await withProjectRunObservationDeadline({
      operationName: "schema_snapshot",
      abortSignal: signal,
      timeoutMs: PROJECT_RUN_OBSERVATION_APPEND_TIMEOUT_MS,
      operation: async (signal) => {
        const response = await append(
          "events",
          `{"events":[],"schema_snapshot":${serializeCapturedRunSchemaPair(pair)}}`,
          signal,
        );
        if (response.status !== 200) {
          await cancelAcknowledgementBody(response);
          throw new Error(`Run schema snapshot acknowledgment failed (HTTP ${response.status})`);
        }
        const body = await readRunReply(response);
        if (
          !isRecord(body) || body.run_id !== parent.canonicalRunId || body.appended_count !== 0 ||
          !NumberIsSafeInteger(body.latest_event_id) || typeof body.latest_event_id !== "number" ||
          body.latest_event_id < 0 ||
          !isRecord(body.schema_snapshot_ack) || body.schema_snapshot_ack.version !== 1 ||
          (body.schema_snapshot_ack.outcome !== "stored" &&
            body.schema_snapshot_ack.outcome !== "exact_replay" &&
            body.schema_snapshot_ack.outcome !== "mismatch_warning")
        ) {
          throw new Error("Run schema snapshot acknowledgment is invalid");
        }
        if (isAbortSignalAborted(signal)) throw getProjectRunObservationAbortReason(signal);
      },
    });
    return pair;
  };
}
