import { isDeepStrictEqual } from "node:util";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { finalizeConversationAgentRun } from "../conversation/durable.ts";
import { terminalRoute } from "../conversation/terminal-route.ts";

import type { Schema, SchemaValidator } from "#veryfront/extensions/schema/index.ts";
import { defineSchema } from "../../schemas/define.ts";
import { lazySchema } from "../../schemas/lazy.ts";
import { NETWORK_ERROR } from "#veryfront/errors";
import {
  type AgentWorkerRuntimeOwnershipProbe,
  type AgentWorkerRuntimeOwnershipProbeCredentials,
  type AgentWorkerRuntimeOwnershipProbeResult,
  type AgentWorkerRuntimeOwnershipProbeRun,
  createAgentWorkerRuntimeOwnershipProbeFromHostEnv,
} from "./agent-worker-runtime-ownership-probe.ts";

const DateParse = Date.parse;
const NumberIsFinite = Number.isFinite;
const NativeNumber = Number;
const NumberIsSafeInteger = Number.isSafeInteger;
const regExpExec = RegExp.prototype.exec;
const RETRY_AFTER_SECONDS = /^\d+$/;

/** Public API contract for external agent worker. */
export interface ExternalAgentWorker {
  id: string;
  project_id: string;
  implementation_kind: string;
  worker_key: string;
  display_name?: string | null;
  status?: string;
  /** Connection state derived from registration and the latest heartbeat. Older APIs omit it. */
  connection_status?: "online" | "offline" | "disabled";
  metadata?: unknown | null;
  last_heartbeat_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

/** Public API contract for external agent worker request snapshot. */
export interface ExternalAgentWorkerRequestSnapshot {
  taskId?: string;
  messages: Array<{
    id: string;
    role: string;
    parts: Array<{ type: string } & Record<string, unknown>>;
    metadata?: Record<string, unknown>;
    createdAt?: string;
  }>;
  tools: unknown[];
  context: unknown[];
  forwardedProps?: Record<string, unknown>;
  traceContext?: unknown;
}

/** Public API contract for external agent worker session. */
export interface ExternalAgentWorkerSession {
  id: string;
  run_id: string;
  implementation_kind: string;
  worker_id: string | null;
  session_key: string;
  status: string;
  metadata?: unknown | null;
  created_at?: string;
  updated_at?: string;
  ended_at?: string | null;
}

/** Public API contract for external agent worker run. */
export interface ExternalAgentWorkerRun {
  run_id: string;
  /** Canonical run identifier, or null when no canonical run exists. Older APIs omit it. */
  canonical_run_id?: string | null;
  /** Execution fence returned by the claim. Older APIs omit it. */
  execution_id?: string;
  conversation_id: string;
  message_id: string;
  project_id: string | null;
  agent_id: string;
  status: string;
  request_snapshot: ExternalAgentWorkerRequestSnapshot | null;
  source_target_kind?: string | null;
  source_target_environment_id?: string | null;
  source_target_branch_id?: string | null;
  source_target_release_version?: string | null;
  runtime_target_kind?: string | null;
  runtime_target_environment_id?: string | null;
  runtime_target_branch_id?: string | null;
  latest_event_id: number;
  latest_external_event_sequence: number;
  created_at?: string;
  started_at?: string | null;
  claimed_at?: string | null;
  last_heartbeat_at?: string | null;
  finished_at?: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  /** Effective run-tree deadline, when configured. Older APIs omit it. */
  effective_deadline_at?: string;
  worker_session: ExternalAgentWorkerSession | null;
}

function externalAgentWorker(v: SchemaValidator): Schema<ExternalAgentWorker> {
  return v.object({
    id: v.string().uuid(),
    project_id: v.string().uuid(),
    implementation_kind: v.string(),
    worker_key: v.string(),
    display_name: v.string().nullable().optional(),
    status: v.string().optional(),
    connection_status: v.enum(["online", "offline", "disabled"]).optional(),
    metadata: v.unknown().nullable().optional(),
    last_heartbeat_at: v.string().nullable().optional(),
    created_at: v.string().optional(),
    updated_at: v.string().optional(),
  });
}

/** Zod schema for external agent worker. */
export const ExternalAgentWorkerSchema = lazySchema(
  defineSchema<ExternalAgentWorker>(externalAgentWorker),
);

function externalAgentWorkerRequestMessage(
  v: SchemaValidator,
): Schema<ExternalAgentWorkerRequestSnapshot["messages"][number]> {
  return v.object({
    id: v.string(),
    role: v.string(),
    parts: v.array(v.object({ type: v.string() }).passthrough()).default([]),
    metadata: v.record(v.string(), v.unknown()).optional(),
    createdAt: v.string().optional(),
  });
}

// These aliases belong to the REST envelope. Nested values use their native protocol keys.
const snapshotAliases = {
  task_id: "taskId",
  task_input: "taskInput",
  agent_service_id: "agentServiceId",
  agent_source: "agentSource",
  managed_runtime_source: "managedRuntimeSource",
  allow_delegation: "allowDelegation",
  agent_config: "agentConfig",
  required_tools: "requiredTools",
  agent_identity: "agentIdentity",
  server_resolved_platform_tools: "serverResolvedPlatformTools",
  server_resolved_client_tool_catalog: "serverResolvedClientToolCatalog",
  local_noncharge_admission: "localNonchargeAdmission",
  forwarded_props: "forwardedProps",
  integration_connection_bindings: "integrationConnectionBindings",
  trace_context: "traceContext",
  trigger_principal: "triggerPrincipal",
} as const;

function externalAgentWorkerRequestSnapshot(
  v: SchemaValidator,
): Schema<ExternalAgentWorkerRequestSnapshot> {
  const snapshot = v.record(v.string(), v.unknown()).superRefine((input, ctx) => {
    for (const [canonical, legacy] of Object.entries(snapshotAliases)) {
      if (
        input[canonical] !== undefined && input[legacy] !== undefined &&
        !isDeepStrictEqual(input[canonical], input[legacy])
      ) {
        ctx.addIssue({
          code: "custom",
          path: [canonical],
          message: `${canonical} conflicts with ${legacy}`,
        });
      }
    }
  }).transform((input) => {
    const normalized = { ...input };
    for (const [canonical, legacy] of Object.entries(snapshotAliases)) {
      if (input[canonical] !== undefined) normalized[legacy] = input[canonical];
    }
    return normalized;
  });
  return snapshot.pipe(v.object({
    taskId: v.string().optional(),
    messages: v.array(externalAgentWorkerRequestMessage(v)),
    tools: v.array(v.unknown()).default([]),
    context: v.array(v.unknown()).default([]),
    forwardedProps: v.record(v.string(), v.unknown()).optional(),
    traceContext: v.unknown().optional(),
  }));
}

/** Zod schema for external agent worker request snapshot. */
export const ExternalAgentWorkerRequestSnapshotSchema = lazySchema(
  defineSchema<ExternalAgentWorkerRequestSnapshot>(externalAgentWorkerRequestSnapshot),
);

function externalAgentWorkerSession(v: SchemaValidator): Schema<ExternalAgentWorkerSession> {
  return v.object({
    id: v.string().uuid(),
    run_id: v.string(),
    implementation_kind: v.string(),
    worker_id: v.string().uuid().nullable(),
    session_key: v.string(),
    status: v.string(),
    metadata: v.unknown().nullable().optional(),
    created_at: v.string().optional(),
    updated_at: v.string().optional(),
    ended_at: v.string().nullable().optional(),
  });
}

/** Zod schema for external agent worker session. */
export const ExternalAgentWorkerSessionSchema = lazySchema(
  defineSchema<ExternalAgentWorkerSession>(externalAgentWorkerSession),
);

function externalAgentWorkerRun(v: SchemaValidator): Schema<ExternalAgentWorkerRun> {
  return v.object({
    run_id: v.string(),
    canonical_run_id: v.string().uuid().nullable().optional(),
    execution_id: v.string().optional(),
    conversation_id: v.string().uuid(),
    message_id: v.string().uuid(),
    project_id: v.string().uuid().nullable(),
    agent_id: v.string(),
    status: v.string(),
    request_snapshot: externalAgentWorkerRequestSnapshot(v).nullable(),
    source_target_kind: v.string().nullable().optional(),
    source_target_environment_id: v.string().uuid().nullable().optional(),
    source_target_branch_id: v.string().uuid().nullable().optional(),
    source_target_release_version: v.string().nullable().optional(),
    runtime_target_kind: v.string().nullable().optional(),
    runtime_target_environment_id: v.string().uuid().nullable().optional(),
    runtime_target_branch_id: v.string().uuid().nullable().optional(),
    latest_event_id: v.number(),
    latest_external_event_sequence: v.number(),
    created_at: v.string().optional(),
    started_at: v.string().nullable().optional(),
    claimed_at: v.string().nullable().optional(),
    last_heartbeat_at: v.string().nullable().optional(),
    finished_at: v.string().nullable().optional(),
    lease_owner: v.string().nullable(),
    lease_expires_at: v.string().nullable(),
    effective_deadline_at: v.string().optional(),
    worker_session: externalAgentWorkerSession(v).nullable().default(null),
  });
}

/** Zod schema for external agent worker run. */
export const ExternalAgentWorkerRunSchema = lazySchema(
  defineSchema<ExternalAgentWorkerRun>(externalAgentWorkerRun),
);

/**
 * A claimed run as the exact worker routes return it: the latest physical event
 * ID is canonical decimal text, so IDs past `Number.MAX_SAFE_INTEGER` stay exact.
 */
export interface ExternalAgentWorkerExactRun
  extends Omit<ExternalAgentWorkerRun, "latest_event_id"> {
  event_id_encoding: "postgres-bigint-decimal-v1";
  /** Latest physical event ID as canonical decimal text, for example `"9007199254740993"`. */
  latest_event_id: string;
}

const EXACT_EVENT_ID_PATTERN = /^(0|[1-9]\d*)$/;

function externalAgentWorkerExactRun(v: SchemaValidator): Schema<ExternalAgentWorkerExactRun> {
  return externalAgentWorkerRun(v).omit({ latest_event_id: true }).extend({
    event_id_encoding: v.literal("postgres-bigint-decimal-v1" as const),
    latest_event_id: v.string().regex(EXACT_EVENT_ID_PATTERN),
  });
}

/** Zod schema for external agent worker exact run. */
export const ExternalAgentWorkerExactRunSchema = lazySchema(
  defineSchema<ExternalAgentWorkerExactRun>(externalAgentWorkerExactRun),
);

/** A worker run as either worker route family returns it; the ownership probe reads only these fields. */
type ExternalAgentWorkerClaimedRun = ExternalAgentWorkerRun | ExternalAgentWorkerExactRun;

const RegisterExternalAgentWorkerResponseSchema = lazySchema(
  defineSchema<{ worker: ExternalAgentWorker; token: string }>((v) =>
    v.object({
      worker: externalAgentWorker(v),
      token: v.string().min(1),
    })
  ),
);

const ExternalAgentWorkerDeletionSchema = lazySchema(
  defineSchema<ExternalAgentWorkerDeletion>((v) => v.object({ ok: v.literal(true) })),
);

type RunCredentials = {
  auth_token: string;
  helper_token?: string;
  run_event_token: string;
  run_terminal_token: string;
  inference_token?: string;
};
const privateWorkerCredentials = createPrivateWeakStore<
  ExternalAgentWorkerClient,
  (runId: string) => RunCredentials
>();
/** @internal Trusted local runtime access, excluded from public exports. */
export function readExternalAgentWorkerRunAuthority(
  client: ExternalAgentWorkerClient,
  runId: string,
) {
  const read = privateWorkerCredentials.get(client);
  if (!read) throw new Error("Trusted worker claim authority is unavailable.");
  return read(runId);
}
const NativeMap = Map;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapDelete = Map.prototype.delete;
const apply = Reflect.apply;
const responseJson = Response.prototype.json;
const responseText = Response.prototype.text;
const responseOk = Object.getOwnPropertyDescriptor(Response.prototype, "ok")!.get!;
const responseHeaders = Object.getOwnPropertyDescriptor(Response.prototype, "headers")!.get!;
const headersGet = Headers.prototype.get;
const responseStatus = Object.getOwnPropertyDescriptor(Response.prototype, "status")!.get!;
const stringIncludes = String.prototype.includes;
const parseJson = JSON.parse;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

function readProblemCode(body: string): string | undefined {
  try {
    const problem: unknown = parseJson(body);
    if (problem === null || typeof problem !== "object") return undefined;
    const code: unknown = getOwnPropertyDescriptor(problem, "code")?.value;
    return typeof code === "string" ? code : undefined;
  } catch {
    // Older API responses can contain plain text instead of problem details.
    return undefined;
  }
}

function errorMessageIncludes(error: unknown, expected: string): boolean {
  if (error === null || typeof error !== "object") return false;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && (apply(stringIncludes, message, [expected]) as boolean);
}

function isOwnershipProbeCursorFailure(error: unknown): boolean {
  return errorMessageIncludes(error, "ownership probe append cursor is unavailable") ||
    errorMessageIncludes(error, "ownership probe append outcome is ambiguous") ||
    errorMessageIncludes(error, "ownership probe stale generation outcome is ambiguous");
}

type WorkerClaimResponse<R> = {
  run: R | null;
  credentials?: RunCredentials;
  outcome?: "idle" | "claimed";
};
type WorkerLeaseResponse<R> = {
  run: R | null;
  credentials?: RunCredentials;
  outcome?: "renewed" | "lease_lost" | "run_terminal";
};
type WorkerLeaseResult<R> = {
  outcome: WorkerLeaseResponse<R>["outcome"];
  run: R | null;
};

function runCredentials(v: SchemaValidator): Schema<RunCredentials> {
  return v.object({
    auth_token: v.string().min(1),
    helper_token: v.string().min(1).max(16384).optional(),
    run_event_token: v.string().min(1),
    run_terminal_token: v.string().min(1),
    inference_token: v.string().min(1).optional(),
  });
}

const WorkerClaimSchema = lazySchema(
  defineSchema<WorkerClaimResponse<ExternalAgentWorkerRun>>((v) =>
    v.object({
      run: externalAgentWorkerRun(v).nullable(),
      credentials: runCredentials(v).optional(),
      outcome: v.enum(["idle", "claimed"]).optional(),
    })
  ),
);

const ExactWorkerClaimSchema = lazySchema(
  defineSchema<WorkerClaimResponse<ExternalAgentWorkerExactRun>>((v) =>
    v.object({
      run: externalAgentWorkerExactRun(v).nullable(),
      credentials: runCredentials(v).optional(),
      outcome: v.enum(["idle", "claimed"]).optional(),
    })
  ),
);

const WorkerLeaseSchema = lazySchema(
  defineSchema<WorkerLeaseResponse<ExternalAgentWorkerRun>>((v) =>
    v.object({
      run: externalAgentWorkerRun(v).nullable(),
      credentials: runCredentials(v).optional(),
      outcome: v.enum(["renewed", "lease_lost", "run_terminal"]).optional(),
    })
  ),
);

const ExactWorkerLeaseSchema = lazySchema(
  defineSchema<WorkerLeaseResponse<ExternalAgentWorkerExactRun>>((v) =>
    v.object({
      run: externalAgentWorkerExactRun(v).nullable(),
      credentials: runCredentials(v).optional(),
      outcome: v.enum(["renewed", "lease_lost", "run_terminal"]).optional(),
    })
  ),
);

/** The numeric and exact worker routes differ only in path suffix and response schema. */
type WorkerRouteFamily<R extends ExternalAgentWorkerClaimedRun> = {
  suffix: "" | "/exact";
  schema: Schema<WorkerClaimResponse<R>>;
  leaseSchema: Schema<WorkerLeaseResponse<R>>;
};
const NUMERIC_ROUTES: WorkerRouteFamily<ExternalAgentWorkerRun> = {
  suffix: "",
  schema: WorkerClaimSchema,
  leaseSchema: WorkerLeaseSchema,
};
const EXACT_ROUTES: WorkerRouteFamily<ExternalAgentWorkerExactRun> = {
  suffix: "/exact",
  schema: ExactWorkerClaimSchema,
  leaseSchema: ExactWorkerLeaseSchema,
};

/** Options accepted by external agent worker client. */
export interface ExternalAgentWorkerClientOptions {
  apiUrl: string;
  authToken: string;
  fetch?: typeof fetch;
  ownershipProbe?: AgentWorkerRuntimeOwnershipProbe;
}

/** Input payload for create external agent worker. */
export interface CreateExternalAgentWorkerInput {
  projectReference: string;
  implementationKind: string;
  implementationDisplayName: string;
  workerKey: string;
  displayName?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Previous name of {@link CreateExternalAgentWorkerInput}.
 *
 * @deprecated Use {@link CreateExternalAgentWorkerInput}.
 */
export type RegisterExternalAgentWorkerInput = CreateExternalAgentWorkerInput;

/** Input payload for claim external agent worker run. */
export interface ClaimExternalAgentWorkerRunInput {
  workerId: string;
  /** Claim only this canonical run, or preserve FIFO when omitted. */
  canonicalRunId?: string;
  leaseDurationSeconds: number;
}

/** Input payload for renew external agent worker run lease. */
export type RenewExternalAgentWorkerRunLeaseInput = ClaimExternalAgentWorkerRunInput & {
  runId: string;
  /** Bind writes to this claim when retaining a run across a later reclaim. */
  executionId?: string;
};

/** Input payload for update external agent worker run session. */
export interface UpdateExternalAgentWorkerRunSessionInput {
  workerId: string;
  runId: string;
  /** Bind writes to this claim when retaining a run across a later reclaim. */
  executionId?: string;
  sessionKey: string;
  status?: "active" | "completed" | "failed" | "cancelled";
  metadata?: Record<string, unknown>;
}

/**
 * Previous name of {@link UpdateExternalAgentWorkerRunSessionInput}.
 *
 * @deprecated Use {@link UpdateExternalAgentWorkerRunSessionInput}.
 */
export type RecordExternalAgentWorkerSessionInput = UpdateExternalAgentWorkerRunSessionInput;

/** Result of delete external agent worker: the API acknowledgement. */
export interface ExternalAgentWorkerDeletion {
  ok: true;
}

/** Input payload for complete external agent worker run. */
export interface CompleteExternalAgentWorkerRunInput {
  runId: string;
  status: "completed" | "failed" | "cancelled";
  output?: unknown;
  terminalErrorCode?: string;
  terminalErrorMessage?: string;
}

/** Input payload for append external agent worker run events. */
export interface AppendExternalAgentWorkerRunEventsInput {
  conversationId: string;
  runId: string;
  events: unknown[];
  expectedPreviousExternalEventSequence?: number;
}

/** Public API contract for external agent worker client. */
export interface ExternalAgentWorkerClient {
  /**
   * Create a worker for a project. Calls the Veryfront API operation
   * `createAgentWorker` (`POST /agent-workers/projects/{project_reference}/workers`).
   */
  createWorker(input: CreateExternalAgentWorkerInput): Promise<ExternalAgentWorker>;
  /** @deprecated Use {@link ExternalAgentWorkerClient.createWorker}. */
  registerWorker(input: CreateExternalAgentWorkerInput): Promise<ExternalAgentWorker>;
  /**
   * Report that a worker is alive. Calls the Veryfront API operation
   * `heartbeatAgentWorker` (`POST /agent-workers/workers/{worker_id}/heartbeat`).
   */
  heartbeat(workerId: string): Promise<ExternalAgentWorker>;
  /** @deprecated Use {@link ExternalAgentWorkerClient.heartbeat}. */
  heartbeatWorker(workerId: string): Promise<ExternalAgentWorker>;
  /**
   * Claim the next queued run for a worker. Calls the Veryfront API operation
   * `claimAgentWorkerRun` (`POST /agent-workers/workers/{worker_id}/claim`).
   * Returns `null` when no run is queued.
   */
  claimRun(input: ClaimExternalAgentWorkerRunInput): Promise<ExternalAgentWorkerRun | null>;
  /**
   * Extend the lease on a claimed run. Calls the Veryfront API operation
   * `renewAgentWorkerRunLease`
   * (`POST /agent-workers/workers/{worker_id}/runs/{run_id}/lease`).
   * Returns `null` when the lease cannot be renewed.
   */
  renewRunLease(input: RenewExternalAgentWorkerRunLeaseInput): Promise<
    ExternalAgentWorkerRun | null
  >;
  /**
   * Renew the lease and report the API outcome. Stop on `lease_lost` or
   * `run_terminal`. Only `run_terminal` preserves the returned run for inspection
   * after the claim ends. Older API responses leave `outcome` undefined.
   */
  renewRunLeaseWithOutcome(input: RenewExternalAgentWorkerRunLeaseInput): Promise<
    WorkerLeaseResult<ExternalAgentWorkerRun>
  >;
  /**
   * Claim the next queued run, or only `canonicalRunId`, with exact event IDs.
   * Calls the Veryfront API operation `claimExactAgentWorkerRun`
   * (`POST /agent-workers/workers/{worker_id}/claim/exact`). Returns `null` when
   * no run is queued.
   */
  claimExactRun(input: ClaimExternalAgentWorkerRunInput): Promise<
    ExternalAgentWorkerExactRun | null
  >;
  /**
   * Extend the lease on a claimed run with exact event IDs. Calls the Veryfront
   * API operation `renewExactAgentWorkerRunLease`
   * (`POST /agent-workers/workers/{worker_id}/runs/{run_id}/lease/exact`).
   * Returns `null` when the lease cannot be renewed.
   */
  renewExactRunLease(input: RenewExternalAgentWorkerRunLeaseInput): Promise<
    ExternalAgentWorkerExactRun | null
  >;
  /**
   * Renew the lease with exact event IDs and report the API outcome. Stop on
   * `lease_lost` or `run_terminal`. Only `run_terminal` preserves the returned run
   * for inspection after the claim ends. Older API responses leave `outcome` undefined.
   */
  renewExactRunLeaseWithOutcome(input: RenewExternalAgentWorkerRunLeaseInput): Promise<
    WorkerLeaseResult<ExternalAgentWorkerExactRun>
  >;
  /** @deprecated Use {@link ExternalAgentWorkerClient.renewRunLease}. */
  renewLease(input: RenewExternalAgentWorkerRunLeaseInput): Promise<
    ExternalAgentWorkerRun | null
  >;
  /**
   * Update the worker session for a claimed run. Calls the Veryfront API operation
   * `updateAgentWorkerRunSession`
   * (`PUT /agent-workers/workers/{worker_id}/runs/{run_id}/session`).
   * Throws {@link ExternalAgentWorkerRunLeaseLostError} (code `RUN_LEASE_LOST`)
   * when the API reports a lost lease with HTTP 400. Stop updating the session
   * on that outcome, as with `renewRunLeaseWithOutcome`'s `lease_lost` outcome.
   * Older API errors without this code retain the `NETWORK_ERROR` behavior.
   */
  updateRunSession(input: UpdateExternalAgentWorkerRunSessionInput): Promise<
    ExternalAgentWorkerSession
  >;
  /** @deprecated Use {@link ExternalAgentWorkerClient.updateRunSession}. */
  recordSession(input: UpdateExternalAgentWorkerRunSessionInput): Promise<
    ExternalAgentWorkerSession
  >;
  /**
   * Delete a worker so it stops claiming runs for its project. Calls the
   * Veryfront API operation `deleteAgentWorker`
   * (`DELETE /agent-workers/workers/{worker_id}`) with the client's API token,
   * which needs the `project.runtime.manage` permission.
   */
  deleteWorker(workerId: string): Promise<ExternalAgentWorkerDeletion>;
  appendRunEvents(input: AppendExternalAgentWorkerRunEventsInput): Promise<void>;
  completeRun(input: CompleteExternalAgentWorkerRunInput): Promise<void>;
}

/** A session update was refused because the worker no longer holds the run lease. */
export class ExternalAgentWorkerRunLeaseLostError extends Error {
  readonly code = "RUN_LEASE_LOST" as const;

  constructor() {
    super("The worker no longer holds the run lease.");
    this.name = "ExternalAgentWorkerRunLeaseLostError";
  }
}

class DefaultExternalAgentWorkerClient implements ExternalAgentWorkerClient {
  readonly #apiUrl: string;
  readonly #authToken: string;
  readonly #fetch: typeof fetch;
  readonly #runCredentials = new NativeMap<string, RunCredentials>();
  readonly #runClaims = new NativeMap<
    string,
    { workerId: string; run: ExternalAgentWorkerClaimedRun }
  >();
  // Retain fences after losing credentials: a late write must never become a legacy write.
  readonly #executionIds = new NativeMap<string, string>();
  readonly #workerTokensByWorkerId = new NativeMap<string, string>();
  readonly #ownershipProbe?: AgentWorkerRuntimeOwnershipProbe;

  constructor(options: ExternalAgentWorkerClientOptions) {
    privateWorkerCredentials.set(this, (runId) => this.#credentialsFor(runId));
    this.#apiUrl = options.apiUrl.replace(/\/$/, "");
    this.#authToken = options.authToken;
    this.#fetch = options.fetch ?? fetch;
    this.#ownershipProbe = options.ownershipProbe ??
      createAgentWorkerRuntimeOwnershipProbeFromHostEnv();
  }

  async #request<T>(
    path: string,
    schema: Schema<T>,
    init: RequestInit = {},
    options: { workerId?: string; sessionUpdate?: boolean } = {},
  ): Promise<T> {
    const token = options.workerId
      ? (apply(mapGet, this.#workerTokensByWorkerId, [options.workerId]) as string | undefined) ??
        this.#authToken
      : this.#authToken;
    const response = await this.#fetch(`${this.#apiUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...init.headers,
      },
    });

    if (!apply(responseOk, response, [])) {
      const httpStatus = apply(responseStatus, response, []) as number;
      const body = await (apply(responseText, response, []) as Promise<string>).catch(() => "");
      const code = readProblemCode(body);
      if (options.sessionUpdate && httpStatus === 400 && code === "RUN_LEASE_LOST") {
        throw new ExternalAgentWorkerRunLeaseLostError();
      }
      const context: { httpStatus: number; code?: string; retryAfterSeconds?: number } =
        code === undefined ? { httpStatus } : { httpStatus, code };
      if (httpStatus === 429) {
        const headers = apply(responseHeaders, response, []) as Headers;
        const retryAfter = apply(headersGet, headers, ["Retry-After"]) as string | null;
        if (retryAfter !== null && apply(regExpExec, RETRY_AFTER_SECONDS, [retryAfter]) !== null) {
          const seconds = NativeNumber(retryAfter);
          if (NumberIsSafeInteger(seconds)) context.retryAfterSeconds = seconds;
        }
      }
      throw NETWORK_ERROR.create({
        detail: body || `Veryfront API returned HTTP ${httpStatus}`,
        context,
      });
    }

    return schema.parse(await apply(responseJson, response, []));
  }

  async createWorker(
    input: CreateExternalAgentWorkerInput,
  ): Promise<ExternalAgentWorker> {
    const response = await this.#request(
      `/agent-workers/projects/${encodeURIComponent(input.projectReference)}/workers`,
      RegisterExternalAgentWorkerResponseSchema,
      {
        method: "POST",
        body: JSON.stringify({
          implementation_kind: input.implementationKind,
          implementation_display_name: input.implementationDisplayName,
          worker_key: input.workerKey,
          display_name: input.displayName,
          metadata: input.metadata,
        }),
      },
    );

    apply(mapSet, this.#workerTokensByWorkerId, [response.worker.id, response.token]);
    return response.worker;
  }

  registerWorker(input: CreateExternalAgentWorkerInput): Promise<ExternalAgentWorker> {
    return this.createWorker(input);
  }

  async heartbeat(workerId: string): Promise<ExternalAgentWorker> {
    const response = await this.#request(
      `/agent-workers/workers/${encodeURIComponent(workerId)}/heartbeat`,
      lazySchema(
        defineSchema<{ worker: ExternalAgentWorker }>((v) =>
          v.object({ worker: externalAgentWorker(v) })
        ),
      ),
      { method: "POST" },
      { workerId },
    );
    return response.worker;
  }

  heartbeatWorker(workerId: string): Promise<ExternalAgentWorker> {
    return this.heartbeat(workerId);
  }

  async deleteWorker(workerId: string): Promise<ExternalAgentWorkerDeletion> {
    const response = await this.#request(
      `/agent-workers/workers/${encodeURIComponent(workerId)}`,
      ExternalAgentWorkerDeletionSchema,
      { method: "DELETE" },
    );
    apply(mapDelete, this.#workerTokensByWorkerId, [workerId]);
    return response;
  }

  #probeCredentials(
    runId: string,
    credentials: RunCredentials,
  ): AgentWorkerRuntimeOwnershipProbeCredentials {
    return {
      authToken: credentials.auth_token,
      inferenceToken: credentials.inference_token,
      assertInferenceCredentialActive: () => {
        if (apply(mapGet, this.#runCredentials, [runId]) !== credentials) {
          throw new Error("Current worker inference authority is required");
        }
      },
      runEventToken: credentials.run_event_token,
      runTerminalToken: credentials.run_terminal_token,
    };
  }

  #validatedTerminalRoute(
    run: ExternalAgentWorkerClaimedRun,
    credentials: RunCredentials,
  ): ReturnType<typeof terminalRoute> {
    return terminalRoute(credentials.run_terminal_token, run.run_id);
  }

  #probeRun(
    run: ExternalAgentWorkerClaimedRun,
    credentials: RunCredentials,
  ): AgentWorkerRuntimeOwnershipProbeRun {
    const route = this.#validatedTerminalRoute(run, credentials);
    const leaseExpiresAtMs = run.lease_expires_at === null
      ? undefined
      : DateParse(run.lease_expires_at);
    return {
      runId: run.run_id,
      canonicalRunId: route.id,
      projectId: run.project_id,
      agentId: run.agent_id,
      latestExternalEventSequence: run.latest_external_event_sequence,
      leaseExpiresAtMs: leaseExpiresAtMs !== undefined && NumberIsFinite(leaseExpiresAtMs)
        ? leaseExpiresAtMs
        : undefined,
    };
  }

  #withProbeCursor<R extends ExternalAgentWorkerClaimedRun>(
    run: R,
    latestExternalEventSequence: number | undefined,
  ): R {
    if (latestExternalEventSequence === undefined) return run;
    if (latestExternalEventSequence === run.latest_external_event_sequence) return run;
    return { ...run, latest_external_event_sequence: latestExternalEventSequence };
  }

  async #observeOwnershipProbe<T>(
    operation: () => Promise<T> | T,
  ): Promise<T | undefined> {
    try {
      return await operation();
    } catch {
      return undefined;
    }
  }

  async #observeOwnershipProbeCursor(
    operation: () =>
      | Promise<AgentWorkerRuntimeOwnershipProbeResult | void>
      | AgentWorkerRuntimeOwnershipProbeResult
      | void,
  ): Promise<number | undefined> {
    try {
      const result = await operation();
      return result?.latestExternalEventSequence;
    } catch (error) {
      if (isOwnershipProbeCursorFailure(error)) throw error;
      return undefined;
    }
  }

  async #recoverRunAfterProbeCursorFailure<R extends ExternalAgentWorkerClaimedRun>(
    routes: WorkerRouteFamily<R>,
    input: {
      workerId: string;
      runId: string;
      leaseDurationSeconds: number;
      executionId?: string;
    },
  ): Promise<R | null> {
    const response = await this.#request(
      `/agent-workers/workers/${encodeURIComponent(input.workerId)}/runs/${
        encodeURIComponent(input.runId)
      }/lease${routes.suffix}`,
      routes.leaseSchema,
      {
        method: "POST",
        body: JSON.stringify({
          lease_duration_seconds: input.leaseDurationSeconds,
          execution_id: input.executionId,
        }),
      },
      { workerId: input.workerId },
    );
    if (response.run) {
      response.run = this.#withExecutionId(response.run, input.executionId);
    }
    if (
      response.outcome !== "lease_lost" && response.outcome !== "run_terminal" &&
      response.run && response.credentials
    ) {
      // The lease route names one run. A response for any other run proves nothing about
      // the requested one and must not install credentials under either id.
      if (response.run.run_id !== input.runId) {
        throw new Error("Recovered worker run does not match the requested run");
      }
      this.#validatedTerminalRoute(response.run, response.credentials);
      apply(mapSet, this.#runCredentials, [response.run.run_id, response.credentials]);
      apply(mapSet, this.#runClaims, [response.run.run_id, {
        workerId: input.workerId,
        run: response.run,
      }]);
      return response.run;
    }
    apply(mapDelete, this.#runCredentials, [input.runId]);
    apply(mapDelete, this.#runClaims, [input.runId]);
    return null;
  }

  claimRun(
    input: ClaimExternalAgentWorkerRunInput,
  ): Promise<ExternalAgentWorkerRun | null> {
    return this.#claim(NUMERIC_ROUTES, input);
  }

  claimExactRun(
    input: ClaimExternalAgentWorkerRunInput,
  ): Promise<ExternalAgentWorkerExactRun | null> {
    return this.#claim(EXACT_ROUTES, input);
  }

  async #claim<R extends ExternalAgentWorkerClaimedRun>(
    routes: WorkerRouteFamily<R>,
    input: ClaimExternalAgentWorkerRunInput,
  ): Promise<R | null> {
    const response = await this.#request(
      `/agent-workers/workers/${encodeURIComponent(input.workerId)}/claim${routes.suffix}`,
      routes.schema,
      {
        method: "POST",
        body: JSON.stringify({
          lease_duration_seconds: input.leaseDurationSeconds,
          ...(input.canonicalRunId ? { canonical_run_id: input.canonicalRunId } : {}),
        }),
      },
      { workerId: input.workerId },
    );
    if (response.outcome === "idle") return null;
    if (response.run?.execution_id !== undefined) {
      apply(mapSet, this.#executionIds, [response.run.run_id, response.run.execution_id]);
    }
    if (response.run && response.credentials) {
      const responseCredentials = response.credentials;
      const probeRun = this.#probeRun(response.run, responseCredentials);
      apply(mapSet, this.#runCredentials, [response.run.run_id, responseCredentials]);
      let probeCursor: number | undefined;
      try {
        probeCursor = await this.#observeOwnershipProbeCursor(
          () =>
            this.#ownershipProbe?.afterClaim({
              apiUrl: this.#apiUrl,
              fetch: this.#fetch,
              workerId: input.workerId,
              run: probeRun,
              credentials: this.#probeCredentials(probeRun.runId, responseCredentials),
            }),
        );
      } catch (error) {
        const runId = response.run.run_id;
        const recovered = await this.#recoverRunAfterProbeCursorFailure(routes, {
          workerId: input.workerId,
          runId,
          leaseDurationSeconds: input.leaseDurationSeconds,
          executionId: response.run.execution_id,
        }).catch(() => null);
        if (recovered) return recovered;
        apply(mapDelete, this.#runCredentials, [runId]);
        apply(mapDelete, this.#runClaims, [runId]);
        throw error;
      }
      response.run = this.#withProbeCursor(response.run, probeCursor);
      apply(mapSet, this.#runClaims, [response.run.run_id, {
        workerId: input.workerId,
        run: response.run,
      }]);
    }
    if (response.run && !response.credentials) {
      apply(mapDelete, this.#runCredentials, [response.run.run_id]);
      apply(mapDelete, this.#runClaims, [response.run.run_id]);
    }
    return response.run;
  }

  renewLease(
    input: RenewExternalAgentWorkerRunLeaseInput,
  ): Promise<ExternalAgentWorkerRun | null> {
    return this.renewRunLease(input);
  }

  renewRunLease(
    input: RenewExternalAgentWorkerRunLeaseInput,
  ): Promise<ExternalAgentWorkerRun | null> {
    return this.#renewLease(NUMERIC_ROUTES, input);
  }

  renewRunLeaseWithOutcome(
    input: RenewExternalAgentWorkerRunLeaseInput,
  ): Promise<WorkerLeaseResult<ExternalAgentWorkerRun>> {
    return this.#renewLeaseWithOutcome(NUMERIC_ROUTES, input);
  }

  renewExactRunLease(
    input: RenewExternalAgentWorkerRunLeaseInput,
  ): Promise<ExternalAgentWorkerExactRun | null> {
    return this.#renewLease(EXACT_ROUTES, input);
  }

  renewExactRunLeaseWithOutcome(
    input: RenewExternalAgentWorkerRunLeaseInput,
  ): Promise<WorkerLeaseResult<ExternalAgentWorkerExactRun>> {
    return this.#renewLeaseWithOutcome(EXACT_ROUTES, input);
  }

  async #renewLease<R extends ExternalAgentWorkerClaimedRun>(
    routes: WorkerRouteFamily<R>,
    input: RenewExternalAgentWorkerRunLeaseInput,
  ): Promise<R | null> {
    const { outcome, run } = await this.#renewLeaseWithOutcome(routes, input);
    return outcome === "run_terminal" ? null : run;
  }

  async #renewLeaseWithOutcome<R extends ExternalAgentWorkerClaimedRun>(
    routes: WorkerRouteFamily<R>,
    input: RenewExternalAgentWorkerRunLeaseInput,
  ): Promise<WorkerLeaseResult<R>> {
    const knownExecutionId = this.#executionIdFor(input.runId);
    if (
      input.executionId !== undefined && knownExecutionId !== undefined &&
      input.executionId !== knownExecutionId
    ) {
      return { outcome: "lease_lost", run: null };
    }
    const executionId = input.executionId ?? knownExecutionId;
    const previousCredentials = apply(mapGet, this.#runCredentials, [input.runId]) as
      | RunCredentials
      | undefined;
    const response = await this.#request(
      `/agent-workers/workers/${encodeURIComponent(input.workerId)}/runs/${
        encodeURIComponent(input.runId)
      }/lease${routes.suffix}`,
      routes.leaseSchema,
      {
        method: "POST",
        body: JSON.stringify({
          lease_duration_seconds: input.leaseDurationSeconds,
          execution_id: executionId,
        }),
      },
      { workerId: input.workerId },
    );
    // A newer claim may have arrived while this renewal was in flight.
    if (this.#executionIdFor(input.runId) !== knownExecutionId) {
      return { outcome: "lease_lost", run: null };
    }
    const { outcome } = response;
    const stopped = outcome === "lease_lost" || outcome === "run_terminal";
    if (!stopped && response.run) {
      response.run = this.#withExecutionId(response.run, executionId);
    }
    if (!stopped && response.run && response.credentials) {
      const responseCredentials = response.credentials;
      const probeRun = this.#probeRun(response.run, responseCredentials);
      apply(mapSet, this.#runCredentials, [response.run.run_id, responseCredentials]);
      let probeCursor: number | undefined;
      try {
        probeCursor = await this.#observeOwnershipProbeCursor(
          () =>
            this.#ownershipProbe?.afterRenew({
              apiUrl: this.#apiUrl,
              fetch: this.#fetch,
              workerId: input.workerId,
              run: probeRun,
              credentials: this.#probeCredentials(probeRun.runId, responseCredentials),
              previousCredentials: previousCredentials
                ? this.#probeCredentials(input.runId, previousCredentials)
                : undefined,
            }),
        );
      } catch (error) {
        const runId = response.run.run_id;
        const recovered = await this.#recoverRunAfterProbeCursorFailure(routes, {
          workerId: input.workerId,
          runId,
          leaseDurationSeconds: input.leaseDurationSeconds,
          executionId: response.run.execution_id,
        }).catch(() => null);
        if (recovered) return { outcome, run: recovered };
        apply(mapDelete, this.#runCredentials, [runId]);
        apply(mapDelete, this.#runClaims, [runId]);
        throw error;
      }
      response.run = this.#withProbeCursor(response.run, probeCursor);
      apply(mapSet, this.#runClaims, [response.run.run_id, {
        workerId: input.workerId,
        run: response.run,
      }]);
    } else {
      const previousClaim = apply(mapGet, this.#runClaims, [input.runId]) as
        | { workerId: string; run: ExternalAgentWorkerClaimedRun }
        | undefined;
      apply(mapDelete, this.#runCredentials, [input.runId]);
      apply(mapDelete, this.#runClaims, [input.runId]);
      if (previousCredentials && previousClaim) {
        await this.#observeOwnershipProbe(() =>
          this.#ownershipProbe?.afterLeaseLost({
            apiUrl: this.#apiUrl,
            fetch: this.#fetch,
            workerId: previousClaim.workerId,
            run: this.#probeRun(previousClaim.run, previousCredentials),
            credentials: this.#probeCredentials(input.runId, previousCredentials),
          })
        );
      }
    }
    return { outcome, run: outcome === "lease_lost" ? null : response.run };
  }

  recordSession(
    input: UpdateExternalAgentWorkerRunSessionInput,
  ): Promise<ExternalAgentWorkerSession> {
    return this.updateRunSession(input);
  }

  async updateRunSession(
    input: UpdateExternalAgentWorkerRunSessionInput,
  ): Promise<ExternalAgentWorkerSession> {
    const knownExecutionId = this.#executionIdFor(input.runId);
    if (
      input.executionId !== undefined && knownExecutionId !== undefined &&
      input.executionId !== knownExecutionId
    ) {
      throw new ExternalAgentWorkerRunLeaseLostError();
    }
    const response = await this.#request(
      `/agent-workers/workers/${encodeURIComponent(input.workerId)}/runs/${
        encodeURIComponent(input.runId)
      }/session`,
      lazySchema(
        defineSchema<{ session: ExternalAgentWorkerSession }>((v) =>
          v.object({ session: externalAgentWorkerSession(v) })
        ),
      ),
      {
        method: "PUT",
        body: JSON.stringify({
          execution_id: input.executionId ?? knownExecutionId,
          session_key: input.sessionKey,
          status: input.status,
          metadata: input.metadata,
        }),
      },
      { workerId: input.workerId, sessionUpdate: true },
    );
    return response.session;
  }

  #executionIdFor(runId: string): string | undefined {
    return apply(mapGet, this.#executionIds, [runId]) as string | undefined;
  }

  #withExecutionId<R extends ExternalAgentWorkerClaimedRun>(run: R, fallback?: string): R {
    const executionId = run.execution_id ?? fallback;
    if (executionId === undefined) return run;
    apply(mapSet, this.#executionIds, [run.run_id, executionId]);
    return { ...run, execution_id: executionId };
  }

  #credentialsFor(runId: string): RunCredentials {
    const credentials = apply(mapGet, this.#runCredentials, [runId]) as RunCredentials | undefined;
    if (!credentials) throw new Error("Current worker claim authority is required");
    return credentials;
  }

  async appendRunEvents(input: AppendExternalAgentWorkerRunEventsInput): Promise<void> {
    const credentials = this.#credentialsFor(input.runId);
    const route = terminalRoute(credentials.run_terminal_token, input.runId);
    await this.#request(
      `/runs/${route.id}/events`,
      lazySchema(defineSchema((v) => v.unknown())),
      {
        method: "POST",
        headers: { Authorization: `Bearer ${credentials.run_event_token}` },
        body: JSON.stringify({
          events: input.events,
          expected_previous_external_event_sequence: input.expectedPreviousExternalEventSequence,
        }),
      },
    );
  }

  async completeRun(input: CompleteExternalAgentWorkerRunInput): Promise<void> {
    const credentials = this.#credentialsFor(input.runId);
    await finalizeConversationAgentRun({
      ...input,
      authToken: credentials.auth_token,
      terminalAuthToken: credentials.run_terminal_token,
      apiUrl: this.#apiUrl,
      conversationId: "",
      provider: "",
      model: "",
      fetch: this.#fetch,
    });
    const claim = apply(mapGet, this.#runClaims, [input.runId]) as
      | { workerId: string; run: ExternalAgentWorkerClaimedRun }
      | undefined;
    if (claim) {
      const probeInput = {
        apiUrl: this.#apiUrl,
        fetch: this.#fetch,
        workerId: claim.workerId,
        run: this.#probeRun(claim.run, credentials),
        credentials: this.#probeCredentials(input.runId, credentials),
      };
      if (input.status === "cancelled") {
        await this.#observeOwnershipProbe(() => this.#ownershipProbe?.afterCancelled(probeInput));
      } else {
        await this.#observeOwnershipProbe(() => this.#ownershipProbe?.afterTerminal?.(probeInput));
      }
    }
    if (apply(mapGet, this.#runCredentials, [input.runId]) === credentials) {
      apply(mapDelete, this.#runCredentials, [input.runId]);
      apply(mapDelete, this.#runClaims, [input.runId]);
    }
  }
}

/** Create external agent worker client. */
export function createExternalAgentWorkerClient(
  options: ExternalAgentWorkerClientOptions,
): ExternalAgentWorkerClient {
  return new DefaultExternalAgentWorkerClient(options);
}
