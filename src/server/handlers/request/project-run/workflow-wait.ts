import type { JsonSchema } from "#veryfront/extensions/schema/index.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import type {
  WorkflowResumeSignal,
  WorkflowWaitingDependency,
  WorkflowWaitingDetails,
} from "./contract.ts";

/** Prefix of a `wait_id` that lists one short hash per wait record of the pause. */
export const WAIT_ID_PREFIX = "w";
const WAIT_ID_HASH_LENGTH = 16;
const WAIT_ID_MAX_LENGTH = 256;
const NumberIsFinite = Number.isFinite;

/** A resume that releases wait records, as opposed to a manual resume of a paused run. */
export type WorkflowWaitResumeSignal = Exclude<WorkflowResumeSignal, { type: "manual" }>;

export interface WorkflowRunView {
  status: string;
  output?: unknown;
  /** The nodes a `waiting` run is parked on. */
  currentNodes?: ReadonlyArray<string>;
  nodeStates?: Readonly<
    Record<string, { input?: unknown; status?: string; _waitInstanceId?: string } | undefined>
  >;
  error?: { message?: string; code?: string; detail?: unknown } | null;
  pendingApprovals?: ReadonlyArray<
    {
      id: string;
      nodeId: string;
      status?: string;
      expiresAt?: Date | string;
      message?: string;
      payload?: unknown;
      approvers?: readonly string[];
    }
  >;
}

export interface WorkflowEventWaitView {
  id?: string;
  nodeId: string;
  eventName: string;
  waitKind: string;
  status?: string;
  expiresAt?: Date | string;
}

/** True when a `waiting` run is parked on an approval node, whose record every durable backend saves. */
export function isParkedOnApproval(run: WorkflowRunView): boolean {
  return (run.currentNodes ?? []).some((nodeId) => {
    const input = run.nodeStates?.[nodeId]?.input;
    return typeof input === "object" && input !== null &&
      (input as { type?: unknown }).type === "approval";
  });
}

export interface PendingWorkflowWaits {
  approvals: NonNullable<WorkflowRunView["pendingApprovals"]>;
  eventWaits: WorkflowEventWaitView[];
  childRunWaits: Array<{ nodeId: string; runIds: string[]; waitInstanceId: string }>;
}

function deadlineMs(value: Date | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = new Date(value).getTime();
  return NumberIsFinite(ms) ? ms : undefined;
}

/**
 * What a durably paused run is parked on: the approval nodes still pending,
 * the events it awaits (a `delay()` exposes no internal event name), the
 * earliest deadline among them, which the control plane uses to dispatch the
 * run again when nothing else will (#2110), and the id of this boundary.
 */
export async function describeWorkflowWait(
  parked: PendingWorkflowWaits,
  responseSchemas?: Record<string, JsonSchema | null>,
): Promise<WorkflowWaitingDetails> {
  const { approvals, eventWaits } = parked;
  const deadlines = [...approvals, ...eventWaits]
    .map((entry) => deadlineMs(entry.expiresAt))
    .filter((deadline): deadline is number => deadline !== undefined);
  const events = eventWaits
    .filter((wait) => wait.waitKind === "event")
    .map((wait) => wait.eventName);

  return {
    ...(approvals.length
      ? {
        pending_approvals: approvals.map((approval) => approval.nodeId),
        approval_approvers: approvals.map(({ nodeId, approvers }) => ({
          node_id: nodeId,
          approvers: approvers ?? [],
        })),
      }
      : {}),
    ...(events.length ? { event: events[0], events } : {}),
    ...(deadlines.length ? { resume_at: new Date(Math.min(...deadlines)).toISOString() } : {}),
    ...(responseSchemas ? { approval_response_schemas: responseSchemas } : {}),
    ...describeApprovalRequests(approvals),
    wait_id: await waitBoundaryId(parked),
  };
}

/** The control plane withholds a larger payload too; this bound keeps the pause report small. */
const MAX_APPROVAL_PAYLOAD_BYTES = 65_536;

/** Each pending approval's message and payload, keyed by node id, for its Approval card (#5671). */
function describeApprovalRequests(
  approvals: PendingWorkflowWaits["approvals"],
): Pick<WorkflowWaitingDetails, "approval_requests"> {
  const entries = approvals.flatMap((approval) => {
    const message = typeof approval.message === "string" && approval.message.trim()
      ? approval.message
      : undefined;
    let payload = approval.payload;
    try {
      const encoded = payload === undefined ? undefined : JSON.stringify(payload);
      if (
        encoded === undefined ||
        new TextEncoder().encode(encoded).byteLength > MAX_APPROVAL_PAYLOAD_BYTES
      ) payload = undefined;
    } catch {
      payload = undefined;
    }
    if (message === undefined && payload === undefined) return [];
    return [
      [approval.nodeId, {
        ...(message !== undefined ? { message } : {}),
        ...(payload !== undefined ? { payload } : {}),
      }] as const,
    ];
  });
  // Own properties even for a node id such as `__proto__`.
  return entries.length ? { approval_requests: Object.fromEntries(entries) } : {};
}

export function childRunDependencies(parked: PendingWorkflowWaits): WorkflowWaitingDependency[] {
  return parked.childRunWaits.flatMap(({ nodeId, runIds }) =>
    runIds.map((runId) => ({
      kind: "run" as const,
      run_id: runId,
      correlation: { kind: "workflow_node" as const, id: nodeId },
    }))
  );
}

/**
 * The approval and wait records a run is parked on. A later pause, even on
 * the same node (a loop), creates new records, so the keys change with it.
 */
export function waitKeys({ approvals, eventWaits, childRunWaits }: PendingWorkflowWaits): string[] {
  return [
    ...approvals.map((approval) => `approval:${approval.id}`),
    ...eventWaits.map(eventWaitKey),
    ...childRunWaits.flatMap(({ runIds, waitInstanceId }) =>
      runIds.map((runId) => `child:${waitInstanceId}:${runId}`)
    ),
  ].sort((left, right) => left.localeCompare(right));
}

function eventWaitKey(wait: WorkflowEventWaitView): string {
  const identity = wait.id ?? `${wait.nodeId}:${wait.eventName}`;
  return `wait:${identity}`;
}

export function sameKeys(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

export function isParkedOnNothing(
  { approvals, eventWaits, childRunWaits }: PendingWorkflowWaits,
): boolean {
  return approvals.length === 0 && eventWaits.length === 0 && childRunWaits.length === 0;
}

/**
 * A run paused at a safe boundary on request. A wait pause always names the
 * nodes it is parked on; a manual pause names none and holds no wait record.
 */
export function isManualPause(run: WorkflowRunView, parked: PendingWorkflowWaits): boolean {
  return run.status === "waiting" && run.currentNodes !== undefined &&
    run.currentNodes.length === 0 && isParkedOnNothing(parked);
}

async function waitKeyHash(key: string): Promise<string> {
  return (await computeHash(key)).slice(0, WAIT_ID_HASH_LENGTH);
}

/**
 * Identifies a pause by its wait records: one short hash per record, so a
 * decision for one of several parallel waits still matches after another of
 * them was released. A pause on too many records to list falls back to one
 * hash of the whole set.
 */
async function waitBoundaryId(parked: PendingWorkflowWaits): Promise<string> {
  const keys = waitKeys(parked);
  const hashes = await Promise.all(keys.map(waitKeyHash));
  const id = [WAIT_ID_PREFIX, ...hashes].join(".");
  return id.length <= WAIT_ID_MAX_LENGTH ? id : computeHash(keys.join("\n"));
}

/** The wait-record hashes a listed `wait_id` names, or undefined for a whole-set hash. */
function listedWaitHashes(waitId: string): Set<string> | undefined {
  const [prefix, ...hashes] = waitId.split(".");
  return prefix === WAIT_ID_PREFIX ? new Set(hashes) : undefined;
}

/**
 * Matches the runtime's expiry sweeps, which release a wait only once the
 * clock is past its deadline, not at the deadline itself.
 */
export function hasDueWait(
  { approvals, eventWaits }: PendingWorkflowWaits,
  nowMs: number,
): boolean {
  return [...approvals, ...eventWaits].some((wait) => {
    const deadline = deadlineMs(wait.expiresAt);
    return deadline !== undefined && deadline < nowMs;
  });
}

/**
 * Whether a decision was issued for a different boundary than the one the run
 * is parked on now: an earlier dispatch applied it and the run moved on before
 * its response reached the control plane. Such a retry reports where the run
 * is and applies nothing, so it cannot decide a later boundary (#2102).
 *
 * An approval or event decision is checked against the waits it targets, so
 * the second of two parallel waits still accepts its decision after the first
 * was released. A deadline releases every due wait, so it applies only while
 * every pending wait belongs to the pause it was scheduled for.
 */
export async function isStaleDecision(
  resume: WorkflowWaitResumeSignal,
  parked: PendingWorkflowWaits,
): Promise<boolean> {
  if (resume.wait_id === undefined) return false;
  if (isParkedOnNothing(parked)) return false;
  const named = listedWaitHashes(resume.wait_id);
  if (!named) return resume.wait_id !== await waitBoundaryId(parked);

  const pending = waitKeys(parked);
  const targeted = targetedWaitKeys(resume, parked);
  const hashes = await Promise.all(pending.map(waitKeyHash));
  const isNamed = (key: string) => named.has(hashes[pending.indexOf(key)]!);
  if (resume.type === "child_run") {
    return targeted.length === 0 || !targeted.every(isNamed);
  }
  if (resume.type === "deadline" || targeted.length === 0) return !pending.every(isNamed);
  return !targeted.some(isNamed);
}

/** The pending wait records an approval or event decision would release. */
function targetedWaitKeys(
  resume: WorkflowWaitResumeSignal,
  parked: PendingWorkflowWaits,
): string[] {
  if (resume.type === "child_run") {
    return waitKeys({ approvals: [], eventWaits: [], childRunWaits: parked.childRunWaits });
  }
  if (resume.type === "approval") {
    return parked.approvals
      .filter((approval) => approval.nodeId === resume.node_id)
      .map((approval) => `approval:${approval.id}`);
  }
  if (resume.type === "event") {
    return parked.eventWaits
      .filter((wait) => wait.waitKind === "event" && wait.eventName === resume.name)
      .map(eventWaitKey);
  }
  return [];
}
