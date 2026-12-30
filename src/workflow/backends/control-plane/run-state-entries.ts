/**
 * Turns the saved state of one run into named entries and back.
 *
 * Each step result, context value, approval, wait and event is an entry of its own, so a save
 * carries only what changed. Values are JSON text; dates are the only values that need help, and
 * the framework owns every field that holds one.
 *
 * @module workflow/backends/control-plane/run-state-entries
 */

import { ORCHESTRATION_ERROR } from "#veryfront/errors";
import type { NodeState, WorkflowContext, WorkflowRun } from "../../types.ts";
import type { MemoryRunState } from "../memory.ts";

/** Layout of the entries. Raise it when an older release could no longer read them. */
export const WORKFLOW_PROGRESS_FORMAT = 1;

export type WorkflowProgressEntryKind =
  | "run"
  | "node"
  | "context"
  | "approval"
  | "event-wait"
  | "event"
  | "event-delivery";

export interface WorkflowProgressEntry {
  kind: WorkflowProgressEntryKind;
  key: string;
  value: string;
}

const RUN_DATES = ["createdAt", "startedAt", "completedAt"];
const NODE_DATES = ["startedAt", "completedAt"];
const APPROVAL_DATES = ["requestedAt", "expiresAt", "decidedAt", "recoveryClaimedAt"];
const WAIT_DATES = ["requestedAt", "expiresAt", "claimedAt", "recoveryClaimedAt"];
const EVENT_DATES = ["publishedAt"];

/** Name of an entry across kinds. A kind never contains a line break. */
export function entryName(entry: { kind: string; key: string }): string {
  return `${entry.kind}\n${entry.key}`;
}

function reviveDates<T extends object>(record: T, fields: readonly string[]): T {
  const target = record as Record<string, unknown>;
  for (const field of fields) {
    if (typeof target[field] === "string") target[field] = new Date(target[field] as string);
  }
  return record;
}

/** Lists keep their order: it decides which event or approval is the oldest. */
function listEntries(
  kind: WorkflowProgressEntryKind,
  records: readonly { id: string }[],
): WorkflowProgressEntry[] {
  return records.map((record, position) => ({
    kind,
    key: record.id,
    value: JSON.stringify({ position, record }),
  }));
}

function readList<T extends object>(
  values: readonly string[],
  dates: readonly string[],
): T[] {
  return values
    .map((value) => JSON.parse(value) as { position: number; record: T })
    .sort((left, right) => left.position - right.position)
    .map(({ record }) => reviveDates(record, dates));
}

/** Everything a later execution needs, without the credential of this one. */
export function toProgressEntries(state: MemoryRunState): WorkflowProgressEntry[] {
  const {
    context,
    nodeStates,
    // Approvals are entries of their own, and a resumed run never reads checkpoints.
    pendingApprovals: _pendingApprovals,
    checkpoints: _checkpoints,
    // Liveness of this execution only.
    heartbeatAt: _heartbeatAt,
    _tenant,
    ...run
  } = state.run;
  const { token: _token, ...tenant } = _tenant ?? { token: "" };
  // The context may carry the same captured tenant; the run's copy is the one that is kept.
  const { _tenant: _contextTenant, ...savedContext } = context;
  return [
    { kind: "run", key: "", value: JSON.stringify({ ...run, ...(_tenant ? { tenant } : {}) }) },
    ...Object.entries(nodeStates).map(([key, node]) => ({
      kind: "node" as const,
      key,
      value: JSON.stringify(node),
    })),
    ...Object.entries(savedContext).flatMap(([key, value]) => {
      const text = JSON.stringify(value) as string | undefined;
      return text === undefined ? [] : [{ kind: "context" as const, key, value: text }];
    }),
    ...listEntries("approval", state.approvals),
    ...listEntries("event-wait", state.eventWaits),
    ...listEntries("event", state.events),
    ...state.eventClaims.map((claim) => ({
      kind: "event-delivery" as const,
      key: claim.event.id,
      value: JSON.stringify(claim),
    })),
  ];
}

/** Assigning would run the `__proto__` setter for a step of that name. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** The state `toProgressEntries` described, for an execution that holds `token`. */
export function fromProgressEntries(
  entries: Iterable<WorkflowProgressEntry>,
  token: string,
): MemoryRunState {
  const values = new Map<WorkflowProgressEntryKind, string[]>();
  const nodeStates: Record<string, NodeState> = {};
  const context = {} as WorkflowContext;
  for (const { kind, key, value } of entries) {
    if (kind === "node") setOwn(nodeStates, key, reviveDates(JSON.parse(value), NODE_DATES));
    else if (kind === "context") setOwn(context, key, JSON.parse(value));
    else values.set(kind, [...(values.get(kind) ?? []), value]);
  }
  const [savedRun] = values.get("run") ?? [];
  if (savedRun === undefined) {
    throw ORCHESTRATION_ERROR.create({ detail: "The saved workflow progress has no run" });
  }
  const { tenant, ...run } = JSON.parse(savedRun) as
    & Omit<WorkflowRun, "context" | "nodeStates">
    & { tenant?: Omit<NonNullable<WorkflowRun["_tenant"]>, "token"> };
  return {
    run: {
      ...reviveDates(run, RUN_DATES),
      context,
      nodeStates,
      checkpoints: [],
      pendingApprovals: [],
      ...(tenant ? { _tenant: { ...tenant, token } } : {}),
    },
    approvals: readList(values.get("approval") ?? [], APPROVAL_DATES),
    eventWaits: readList(values.get("event-wait") ?? [], WAIT_DATES),
    events: readList(values.get("event") ?? [], EVENT_DATES),
    eventClaims: (values.get("event-delivery") ?? []).map((value) => {
      const claim = reviveDates(JSON.parse(value), ["claimedAt"]);
      reviveDates(claim.wait, WAIT_DATES);
      reviveDates(claim.event, EVENT_DATES);
      return claim;
    }),
  };
}
