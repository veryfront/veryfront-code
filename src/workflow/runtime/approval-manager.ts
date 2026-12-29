import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { logger as baseLogger } from "#veryfront/utils";
import type {
  ApprovalDecision,
  PendingApproval,
  WaitNodeConfig,
  WorkflowContext,
  WorkflowRun,
} from "../types.ts";
import type { JsonSchema, Schema, ValidationIssue } from "#veryfront/extensions/schema/index.ts";
import { isOptionalSchema, schemaToInputJsonSchema } from "#veryfront/schemas/json-schema.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { generateId, parseDuration } from "../types.ts";
import {
  isSameWaitNodeExecution,
  type PersistedPendingApproval,
  updateRunIfStatus,
  type WorkflowBackend,
} from "../backends/types.ts";
import type { WorkflowExecutor } from "../executor/workflow-executor.ts";
import {
  callProjectFunction,
  isInterruptedProjectCall,
  PendingProjectCall,
  startProjectCall,
} from "../executor/project-callback.ts";
import { remoteSchemaDocuments } from "#veryfront/schemas/schema-identity.ts";
import { CONTROL_PLANE_DECISION } from "../dsl/validation.ts";
import { ApprovalDecisionSchema } from "../schemas/workflow.schema.ts";
import { unrefTimer } from "#veryfront/compat/process.ts";
import {
  assertApprovalDecisionPatchIsolation,
  reconcileWorkflowRunControl,
  type WorkflowRunControlReconcileOutcome,
} from "./workflow-run-control.ts";
import { projectPendingApproval, projectRunPendingApprovals } from "./pending-approval-metadata.ts";
import {
  assertFourEyes,
  normalizeApprovalIdentity,
} from "#veryfront/tool/approval-callback-gate.ts";
import {
  INVALID_ARGUMENT,
  ORCHESTRATION_ERROR,
  PERMISSION_DENIED,
  RESOURCE_NOT_FOUND,
} from "#veryfront/errors";
import {
  formatSchemaValidationErrors,
  toSchemaValidationErrors,
} from "#veryfront/schemas/validation-errors.ts";

const logger = baseLogger.component("approval-manager");

/**
 * One refused field of an approval answer (veryfront-issue-inbox#5601). `path` holds only keys the
 * responseSchema declares and array indexes (`[]` for the answer as a whole); `message` is a fixed
 * text for the issue code. Neither repeats the answer.
 */
export interface ApprovalAnswerError {
  path: (string | number)[];
  message: string;
}

/** At most this many field errors travel with a refused approval answer. */
export const MAX_APPROVAL_ANSWER_ERRORS = 20;
const MAX_APPROVAL_ANSWER_ERROR_PATH_DEPTH = 32;
const MAX_APPROVAL_ANSWER_ERROR_KEY_LENGTH = 200;

const APPROVAL_ANSWER_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  invalid_type: "Wrong type",
  too_small: "Too small or too short",
  too_big: "Too big or too long",
  invalid_format: "Wrong format",
  invalid_value: "Not an allowed value",
  unrecognized_keys: "Unknown field",
};

/** The input-free forms of each data mismatch: issue codes and declared paths, never validator text. */
const approvalDataMismatches = new WeakMap<
  object,
  { reason: string; errors: ApprovalAnswerError[] }
>();

const VALIDATION_ISSUE_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Say why an answer failed without repeating any of it: `invalid_type, custom`. A validator's
 * message can quote the submitted value and a path can hold a key the answer chose (a record keyed
 * by email), so only each issue's machine code is kept, once.
 */
export function describeApprovalDataIssues(issues: readonly ValidationIssue[]): string {
  const codes = new Set<string>();
  for (const issue of issues) {
    codes.add(issue.code && VALIDATION_ISSUE_CODE.test(issue.code) ? issue.code : "invalid");
  }
  return codes.size > 0 ? [...codes].join(", ") : "invalid";
}

/**
 * The control plane stores at most this much JSON per schema; a larger one is
 * reported as withheld. The control plane withholds one past its own bound too,
 * so the two bounds drifting never refuses the pause.
 */
export const MAX_APPROVAL_RESPONSE_SCHEMA_BYTES = 16_384;

/**
 * The JSON Schema a pause publishes for an approval `responseSchema`, or undefined when it is
 * withheld: an optional schema (a JSON Schema cannot say a decision may carry no data), one with no
 * JSON form, or one over {@link MAX_APPROVAL_RESPONSE_SCHEMA_BYTES} (`onTooLarge` gets its size).
 * It says what the runtime accepts, not what it returns, so an answer the runtime would coerce,
 * such as "12" for a coerced number, is not refused.
 */
export function publishedApprovalResponseSchema(
  schema: Schema<unknown>,
  onTooLarge?: (bytes: number) => void,
): JsonSchema | undefined {
  const remote = remoteSchemaDocuments(schema);
  if (remote ? remote.optional : isOptionalSchema(schema)) return undefined;
  const jsonSchema = remote ? remote.inputDocument : schemaToInputJsonSchema(schema);
  if (!jsonSchema) return undefined;
  const bytes = new TextEncoder().encode(privateJsonStringify(jsonSchema)).length;
  if (bytes <= MAX_APPROVAL_RESPONSE_SCHEMA_BYTES) return jsonSchema;
  onTooLarge?.(bytes);
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function declaredProperty(node: Record<string, unknown>, key: string): unknown {
  const declared = key.length <= MAX_APPROVAL_ANSWER_ERROR_KEY_LENGTH &&
    isRecord(node.properties) && Object.hasOwn(node.properties, key);
  return declared ? (node.properties as Record<string, unknown>)[key] : undefined;
}

function declaredItem(node: Record<string, unknown>, index: number): unknown {
  if (!Number.isSafeInteger(index) || index < 0) return undefined;
  if (Array.isArray(node.prefixItems) && index < node.prefixItems.length) {
    return node.prefixItems[index];
  }
  return isRecord(node.items) ? node.items : undefined;
}

/**
 * Every schema `node` declares for `segment`: a named property or an array item, in `node` itself
 * and in each `anyOf`, `oneOf` and `allOf` branch. Union variants can declare the same key
 * differently, so all of them are followed.
 */
function declaredChildSchemas(node: unknown, segment: string | number): unknown[] {
  if (!isRecord(node)) return [];
  const own = typeof segment === "string"
    ? declaredProperty(node, segment)
    : declaredItem(node, segment);
  const branches = ["anyOf", "oneOf", "allOf"].flatMap((keyword) => {
    const value = node[keyword];
    return Array.isArray(value) ? value : [];
  });
  return [
    ...(own === undefined ? [] : [own]),
    ...branches.flatMap((branch) => declaredChildSchemas(branch, segment)),
  ];
}

function childValue(value: unknown, segment: string | number): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, segment)
    ? (value as Record<string | number, unknown>)[segment]
    : undefined;
}

/**
 * `path` up to the first segment that could come from the answer: a key `schema` does not declare,
 * or an index the answer's own array does not have (a validator can report any number).
 */
function declaredPath(
  schema: JsonSchema | undefined,
  path: readonly (string | number)[],
  data: unknown,
): (string | number)[] {
  const declared: (string | number)[] = [];
  let nodes: unknown[] = [schema];
  let value = data;
  for (const segment of path.slice(0, MAX_APPROVAL_ANSWER_ERROR_PATH_DEPTH)) {
    if (typeof segment === "number" && !(Array.isArray(value) && segment < value.length)) break;
    nodes = nodes.flatMap((node) => declaredChildSchemas(node, segment));
    if (nodes.length === 0) break;
    declared.push(segment);
    value = childValue(value, segment);
  }
  return declared;
}

function approvalAnswerErrorMessage(code: string | undefined, missing: boolean): string {
  if (code === "invalid_type" && missing) return "Required";
  return code !== undefined && Object.hasOwn(APPROVAL_ANSWER_ERROR_MESSAGES, code)
    ? APPROVAL_ANSWER_ERROR_MESSAGES[code]!
    : "Invalid value";
}

/**
 * Name each refused field without repeating the answer. A path is cut at the first segment the
 * published `schema` does not declare (a record key the answer chose), so the error lands on the
 * nearest declared field; a withheld schema keeps no path. The message is a fixed text for the issue code, never the validator's.
 */
export function toApprovalAnswerErrors(
  issues: readonly ValidationIssue[],
  schema: JsonSchema | undefined,
  data: unknown,
): ApprovalAnswerError[] {
  return issues.slice(0, MAX_APPROVAL_ANSWER_ERRORS).map((issue) => {
    const path = declaredPath(schema, issue.path, data);
    const missing = path.length === issue.path.length &&
      path.reduce(childValue, data) === undefined;
    return { path, message: approvalAnswerErrorMessage(issue.code, missing) };
  });
}

/**
 * The error a decision gets when its `data` does not match the wait node's
 * `responseSchema`. Nothing was applied: the approval stays open for another
 * answer (veryfront-issue-inbox#5586). `message` goes to the caller that sent
 * the data; `reason` and `errors` are the input-free forms that may be recorded.
 */
export function createApprovalDataMismatch(
  approvalId: string,
  message: string,
  reason: string,
  errors: ApprovalAnswerError[] = [],
): Error {
  const error = INVALID_ARGUMENT.create({
    detail:
      `Approval "${approvalId}" data does not match the wait node's responseSchema: ${message}`,
  });
  approvalDataMismatches.set(error, { reason, errors });
  return error;
}

/** The input-free reason `error` refused a decision's data, leaving the approval open. */
export function approvalDataMismatchReason(error: unknown): string | undefined {
  return typeof error === "object" && error !== null
    ? approvalDataMismatches.get(error)?.reason
    : undefined;
}

/** The refused fields of an approval data mismatch; `[]` for any other error. */
export function approvalDataMismatchErrors(error: unknown): ApprovalAnswerError[] {
  return typeof error === "object" && error !== null
    ? approvalDataMismatches.get(error)?.errors ?? []
    : [];
}

/** Default interval for checking expired approvals */
const DEFAULT_EXPIRATION_CHECK_INTERVAL_MS = 60_000;
const DEFAULT_DECISION_CLAIM_RECOVERY_DELAY_MS = 30_000;
const DEFAULT_DECISION_CLAIM_CHECK_INTERVAL_MS = 60_000;
const MIN_DECISION_CLAIM_RECOVERY_LEASE_MS = 1_000;
const MAX_DECISION_RECONCILIATION_ATTEMPTS = 8;
const APPROVAL_CREATION_ALREADY_SETTLED = Symbol("approval-creation-already-settled");

function shouldRetainDecisionClaim(
  outcome: WorkflowRunControlReconcileOutcome,
  decision: ApprovalDecision,
  canResume: boolean,
): boolean {
  const failedRunMayStillRetry = outcome.status === "skipped-terminal" &&
    outcome.run?.status === "failed";
  return failedRunMayStillRetry ||
    (decision.approved && outcome.run?.status === "waiting" && !canResume);
}

function reconstructApprovalDecision(
  approval: PersistedPendingApproval,
): ApprovalDecision {
  if (approval.status !== "approved" && approval.status !== "rejected") {
    throw ORCHESTRATION_ERROR.create({
      detail: `Approval decision claim "${approval.id}" has undecided status "${approval.status}"`,
    });
  }
  return ApprovalDecisionSchema.parse({
    approved: approval.status === "approved",
    approver: approval.decidedBy,
    ...(approval.comment === undefined ? {} : { comment: approval.comment }),
    ...(approval.decisionData === undefined ? {} : { data: approval.decisionData }),
  });
}

type PreparedApprovalDecisionClaim = {
  approval: PersistedPendingApproval;
  decision: ApprovalDecision;
};

async function prepareApprovalDecisionClaims(
  backend: WorkflowBackend,
  runId: string,
): Promise<PreparedApprovalDecisionClaim[]> {
  const listClaims = backend.listApprovalDecisionClaims;
  if (!listClaims) return [];
  const claims = await listClaims.call(backend, runId);
  const prepared: PreparedApprovalDecisionClaim[] = [];
  for (const claim of claims) {
    if (claim.runId !== runId) continue;
    const { approval } = claim;
    if (!approval.decidedAt || !Number.isFinite(approval.decidedAt.getTime())) {
      throw ORCHESTRATION_ERROR.create({
        detail: `Approval decision claim "${approval.id}" has no valid decision time`,
      });
    }
    prepared.push({ approval, decision: reconstructApprovalDecision(approval) });
  }
  return prepared;
}

async function finalizeReconciledApprovalDecisions(
  backend: WorkflowBackend,
  runId: string,
  approvalIds: string[],
): Promise<void> {
  const finalizeDecision = backend.finalizeApprovalDecision;
  if (!finalizeDecision) return;
  for (const approvalId of approvalIds) {
    try {
      await finalizeDecision.call(backend, runId, approvalId);
    } catch (error) {
      logger.error(
        "Failed to finalize a reconciled approval decision during retry",
        { approvalId, runId },
        error,
      );
    }
  }
}

/** @internal Apply retained decisions after retry reactivates a failed run. */
export async function reconcileApprovalDecisionClaimsBeforeRetry(
  backend: WorkflowBackend,
  runId: string,
): Promise<void> {
  const prepared = await prepareApprovalDecisionClaims(backend, runId);
  const finalizedApprovalIds: string[] = [];
  for (const { approval, decision } of prepared) {
    const run = await backend.getRun(runId);
    if (!run) throw RESOURCE_NOT_FOUND.create({ detail: `Run not found: ${runId}` });

    const currentState = run.nodeStates[approval.nodeId];
    if (
      !isSameWaitNodeExecution(approval, {
        nodeId: approval.nodeId,
        waitInstanceId: currentState?._waitInstanceId,
      })
    ) {
      finalizedApprovalIds.push(approval.id);
      continue;
    }

    if (currentState?.status !== "completed") {
      const outcome = await reconcileWorkflowRunControl({
        backend,
        operation: {
          type: "approval-decision",
          runId,
          approvalId: approval.id,
          nodeId: approval.nodeId,
          decision,
          decidedAt: approval.decidedAt,
          maxAttempts: MAX_DECISION_RECONCILIATION_ATTEMPTS,
        },
      });
      if (outcome.status === "skipped-terminal") continue;
    }
    finalizedApprovalIds.push(approval.id);
  }

  // Every node outcome has committed before cleanup starts. A cleanup failure
  // must not make retry restore the old failed snapshot: claims already cleaned
  // up could no longer replay their now-reverted node outcome. Leave only the
  // failed cleanup durable for the normal decision-claim recovery pass instead.
  await finalizeReconciledApprovalDecisions(backend, runId, finalizedApprovalIds);
}

/** Receives detached approval and run snapshots. Mutating them does not change persisted state. */
export type ApprovalNotifier = (
  approval: PendingApproval,
  run: WorkflowRun,
) => Promise<void>;

export interface ApprovalResponseSchemaResolverInput {
  run: WorkflowRun;
  approval: PendingApproval;
}

export type ApprovalResponseSchemaResolver = (
  input: ApprovalResponseSchemaResolverInput,
) => Schema<unknown> | undefined | Promise<Schema<unknown> | undefined>;

export interface InternalApprovalResponseSchemaResolverInput {
  run: WorkflowRun;
  approval: PersistedPendingApproval;
}

export type InternalApprovalResponseSchemaResolver = (
  input: InternalApprovalResponseSchemaResolverInput,
) => Schema<unknown> | undefined | Promise<Schema<unknown> | undefined>;

export interface ApprovalManagerConfig {
  /** Backend for persistence */
  backend: WorkflowBackend;
  /** Workflow executor for resuming after approval */
  executor?: WorkflowExecutor;
  /** Notification callback. Approvals are persisted before this callback runs. */
  notifier?: ApprovalNotifier;
  /** Resolve a wait node response schema for persisted approvals. */
  responseSchemaResolver?: ApprovalResponseSchemaResolver;
  /** Resolve a response schema from backend-only approval metadata. */
  internalResponseSchemaResolver?: InternalApprovalResponseSchemaResolver;
  /** Check expired approvals interval (ms) */
  expirationCheckInterval?: number;
  /** Age after which an unfinished decision claim is recoverable after a process exit (ms). */
  decisionClaimRecoveryDelay?: number;
  /** Interval for discovering decision claims abandoned by another process (ms). */
  decisionClaimCheckInterval?: number;
  /** Enable debug logging */
  debug?: boolean;
}

export interface ApprovalRequest {
  /** Approval ID */
  approvalId: string;
  /** Run ID */
  runId: string;
  /** Node ID */
  nodeId: string;
  /** Message for approver */
  message: string;
  /** Payload with context */
  payload: unknown;
  /** When approval expires */
  expiresAt?: Date;
  /**
   * Set when notifying approvers failed. The approval was still created and the
   * workflow is paused, but approvers were NOT informed. The caller should
   * re-notify or alert an operator rather than assume delivery.
   */
  notificationError?: string;
}

function projectApprovalRequest(
  runId: string,
  approval: PersistedPendingApproval,
): ApprovalRequest {
  return {
    approvalId: approval.id,
    runId,
    nodeId: approval.nodeId,
    message: approval.message,
    payload: approval.payload,
    expiresAt: approval.expiresAt,
    notificationError: approval.notificationError,
  };
}

/** Manages pending approvals, processing decisions, and resuming workflows */
export class ApprovalManager {
  private config: ApprovalManagerConfig;
  private expirationTimer?: ReturnType<typeof setInterval>;
  private readonly expirationMaintenance = new Set<Promise<void>>();
  private destroyed = false;
  private shuttingDown = false;
  private responseSchemas = new Map<string, Schema<unknown>>();
  private activeDecisionClaims = new Set<string>();
  private decisionClaimReconciliation?: Promise<void>;
  private decisionClaimRecoveryTimer?: ReturnType<typeof setTimeout>;
  private decisionClaimRecoveryAt?: number;
  private decisionClaimCheckTimer?: ReturnType<typeof setInterval>;

  constructor(config: ApprovalManagerConfig) {
    this.config = {
      expirationCheckInterval: DEFAULT_EXPIRATION_CHECK_INTERVAL_MS,
      decisionClaimRecoveryDelay: DEFAULT_DECISION_CLAIM_RECOVERY_DELAY_MS,
      decisionClaimCheckInterval: DEFAULT_DECISION_CLAIM_CHECK_INTERVAL_MS,
      debug: false,
      ...config,
    };

    this.startDecisionClaimRecovery();

    const interval = this.config.expirationCheckInterval ?? 0;
    if (interval > 0) {
      this.startExpirationChecker();
    }
  }

  private async findApprovalCreationCollision(
    runId: string,
    approval: PersistedPendingApproval,
  ): Promise<PersistedPendingApproval | typeof APPROVAL_CREATION_ALREADY_SETTLED | null> {
    const pending = (await this.config.backend.getPendingApprovals(runId)).find((candidate) =>
      isSameWaitNodeExecution(candidate, approval)
    );
    if (pending) return pending;

    const claims = await this.config.backend.listApprovalDecisionClaims?.(runId) ?? [];
    const claim = claims.find((candidate) =>
      candidate.runId === runId && isSameWaitNodeExecution(candidate.approval, approval)
    );
    if (claim) return claim.approval;

    const run = await this.config.backend.getRun(runId);
    if (
      !run || run.status === "completed" || run.status === "failed" || run.status === "cancelled"
    ) {
      return APPROVAL_CREATION_ALREADY_SETTLED;
    }
    const currentState = run.nodeStates[approval.nodeId];
    if (
      !isSameWaitNodeExecution(approval, {
        nodeId: approval.nodeId,
        waitInstanceId: currentState?._waitInstanceId,
      }) || currentState?.status === "completed" || currentState?.status === "failed"
    ) {
      return APPROVAL_CREATION_ALREADY_SETTLED;
    }
    return null;
  }

  private startDecisionClaimRecovery(): void {
    if ((this.config.decisionClaimCheckInterval ?? 0) <= 0) return;
    void this.checkApprovalDecisionClaims().catch((error) => {
      logger.error("Approval decision claim recovery failed", error);
    });
    this.startDecisionClaimChecker();
  }

  /** Create a pending approval request */
  async createApproval(
    run: WorkflowRun,
    nodeId: string,
    waitConfig: WaitNodeConfig,
    context: WorkflowContext,
    options: {
      responseSchemaId?: string;
      notify?: boolean;
      /** Who asked for the approval; they may never approve it. */
      requestedBy?: string;
      /** People who wrote what the approval allows; none of them may approve it. */
      makers?: readonly string[];
    } = {},
  ): Promise<ApprovalRequest> {
    const runId = run.id;
    const workerId = run.workerId;
    const timeoutMs = waitConfig.timeout ? parseDuration(waitConfig.timeout) : undefined;
    const payload = typeof waitConfig.payload === "function"
      ? await callProjectFunction(waitConfig.payload, waitConfig, [context])
      : waitConfig.payload;

    const nodeStartedAt = run.nodeStates[nodeId]?.startedAt;
    const nodeStartedAtMs = nodeStartedAt === undefined
      ? Number.NaN
      : new Date(nodeStartedAt).getTime();
    const timeoutBaseMs = Number.isFinite(nodeStartedAtMs) ? nodeStartedAtMs : Date.now();
    const expiresAt = timeoutMs ? new Date(timeoutBaseMs + timeoutMs) : undefined;

    const approval: PersistedPendingApproval = {
      id: generateId("apr"),
      nodeId,
      message: waitConfig.message || "Approval required",
      payload,
      approvers: waitConfig.approvers,
      requestedAt: new Date(),
      expiresAt,
      status: "pending",
      ...(run.nodeStates[nodeId]?._waitInstanceId === undefined
        ? {}
        : { waitInstanceId: run.nodeStates[nodeId]._waitInstanceId }),
      ...(options.responseSchemaId === undefined
        ? {}
        : { responseSchemaId: options.responseSchemaId }),
      ...(options.requestedBy === undefined ? {} : { requestedBy: options.requestedBy }),
      ...(options.makers === undefined ? {} : { makers: [...options.makers] }),
    };

    logger.debug("Creating approval", {
      approvalId: approval.id,
      runId,
    });

    const responseSchemaKey = waitConfig.responseSchema
      ? this.responseSchemaKey(runId, approval.id)
      : undefined;
    if (responseSchemaKey && waitConfig.responseSchema) {
      this.responseSchemas.set(responseSchemaKey, waitConfig.responseSchema);
    }

    // Persist before notifying for both owner-bound and ownerless callers. The
    // backend atomically rejects a second live approval for this node, so only
    // the winner is allowed to notify approvers.
    const ownerBound = workerId !== undefined;
    try {
      if (ownerBound) {
        const saveOwned = this.config.backend.savePendingApprovalIfStatusAndWorker;
        const saved = saveOwned
          ? await saveOwned.call(
            this.config.backend,
            runId,
            ["waiting"],
            workerId,
            approval,
          )
          : false;
        if (!saved) {
          const collision = await this.findApprovalCreationCollision(runId, approval);
          if (collision) {
            if (responseSchemaKey) this.responseSchemas.delete(responseSchemaKey);
            return projectApprovalRequest(
              runId,
              collision === APPROVAL_CREATION_ALREADY_SETTLED ? approval : collision,
            );
          }
          throw ORCHESTRATION_ERROR.create({
            detail: "Workflow execution ownership changed before approval persistence",
          });
        }
      } else {
        const saveIfAbsent = this.config.backend.savePendingApprovalIfAbsent;
        if (!saveIfAbsent) {
          throw ORCHESTRATION_ERROR.create({
            detail: "Backend does not support atomic ownerless approval creation",
          });
        }
        const saved = await saveIfAbsent.call(this.config.backend, runId, approval);
        if (!saved) {
          const collision = await this.findApprovalCreationCollision(runId, approval);
          if (responseSchemaKey) this.responseSchemas.delete(responseSchemaKey);
          if (collision) {
            return projectApprovalRequest(
              runId,
              collision === APPROVAL_CREATION_ALREADY_SETTLED ? approval : collision,
            );
          }
          throw ORCHESTRATION_ERROR.create({
            detail: "Atomic approval creation lost without an existing approval",
          });
        }
      }
    } catch (error) {
      if (responseSchemaKey) this.responseSchemas.delete(responseSchemaKey);
      throw error;
    }

    if (approval.expiresAt && new Date() >= approval.expiresAt) {
      await this.expireApproval(runId, approval);
      return projectApprovalRequest(runId, approval);
    }

    if (options.notify !== false) await this.notifyApproval(run, approval);

    return projectApprovalRequest(runId, approval);
  }

  /** Notify after the execution lock has released for an already-persisted approval. */
  async notifyPendingApproval(run: WorkflowRun, nodeId: string): Promise<void> {
    if (!this.config.notifier) return;
    const state = run.nodeStates[nodeId];
    const approval = (await this.config.backend.getPendingApprovals(run.id)).find((candidate) =>
      isSameWaitNodeExecution(candidate, {
        nodeId,
        waitInstanceId: state?._waitInstanceId,
      })
    );
    if (approval) await this.notifyApproval(run, approval);
  }

  private async notifyApproval(
    run: WorkflowRun,
    approval: PersistedPendingApproval,
  ): Promise<void> {
    try {
      await this.config.notifier?.(
        structuredClone(projectPendingApproval(approval)),
        structuredClone(projectRunPendingApprovals(run)),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      approval.notificationError = message;
      logger.error(
        "Failed to notify approvers; approval created but approvers were NOT informed",
        { approvalId: approval.id, runId: run.id, error: message },
      );
    }

    if (approval.notificationError) {
      const updatePendingApproval = this.config.backend.updatePendingApproval;
      if (!updatePendingApproval) {
        logger.warn(
          "Backend cannot persist approval notification state; the failed notification is " +
            "reported only to this caller",
          { approvalId: approval.id, runId: run.id },
        );
      } else {
        try {
          await updatePendingApproval.call(
            this.config.backend,
            run.id,
            approval.id,
            { notificationError: approval.notificationError },
          );
        } catch (error) {
          logger.error(
            "Failed to persist approval notification state",
            { approvalId: approval.id, runId: run.id },
            error,
          );
        }
      }
    }
  }

  /** Get pending approval by ID */
  async getApproval(
    runId: string,
    approvalId: string,
  ): Promise<PendingApproval | null> {
    const approval = await this.getPersistedApproval(runId, approvalId);
    return approval ? projectPendingApproval(approval) : null;
  }

  /**
   * The `responseSchema` a decision's `data` must satisfy, or undefined when the
   * approval declares none. The same schema {@link processDecision} validates against.
   */
  async getResponseSchema(
    runId: string,
    approvalId: string,
  ): Promise<Schema<unknown> | undefined> {
    const approval = await this.getPersistedApproval(runId, approvalId);
    return approval ? await this.resolveResponseSchema(runId, approval) : undefined;
  }

  private async getPersistedApproval(
    runId: string,
    approvalId: string,
  ): Promise<PersistedPendingApproval | null> {
    if (this.config.backend.getPendingApproval) {
      return this.config.backend.getPendingApproval(runId, approvalId);
    }

    const all = await this.config.backend.getPendingApprovals(runId);
    return all.find((a) => a.id === approvalId) ?? null;
  }

  /** Get all pending approvals for a run */
  async getPendingApprovals(runId: string): Promise<PendingApproval[]> {
    const approvals = await this.config.backend.getPendingApprovals(runId);
    return approvals.map(projectPendingApproval);
  }

  private responseSchemaKey(runId: string, approvalId: string): string {
    return `${runId}::${approvalId}`;
  }

  private async resolveResponseSchema(
    runId: string,
    approval: PersistedPendingApproval,
  ): Promise<Schema<unknown> | undefined> {
    const localSchema = this.responseSchemas.get(this.responseSchemaKey(runId, approval.id));
    if (localSchema) return localSchema;

    const run = await this.config.backend.getRun(runId);
    if (!run) return undefined;

    if (this.config.responseSchemaResolver) {
      const publicSchema = await this.config.responseSchemaResolver({
        run: projectRunPendingApprovals(run),
        approval: projectPendingApproval(approval),
      });
      if (publicSchema) return publicSchema;
    }

    return await this.config.internalResponseSchemaResolver?.({ run, approval });
  }

  /** Resolves with whether the approval's schema was checked in another process. */
  private async validateDecisionData(
    runId: string,
    approval: PersistedPendingApproval,
    decision: ApprovalDecision,
  ): Promise<boolean> {
    // A denial answers nothing (veryfront-issue-inbox#5586): only an approval must carry the answer.
    if (!decision.approved) return false;
    const schema = await this.resolveResponseSchema(runId, approval);
    if (!schema) return false;

    let issues: readonly ValidationIssue[] = [];
    let message: string;
    try {
      const call = startProjectCall(schema.safeParse, schema, [decision.data]);
      const remote = call instanceof PendingProjectCall;
      const result = remote ? await call.answer : call;
      if (result.success) return remote;
      issues = result.issues;
      message = result.error instanceof Error
        ? result.error.message
        : formatSchemaValidationErrors(toSchemaValidationErrors(issues));
    } catch (error) {
      // Without an answer from the schema nothing is known about the decision: keep the approval
      // open so the same decision can be sent again.
      if (isInterruptedProjectCall(error)) throw error;
      message = error instanceof Error ? error.message : String(error);
    }
    let published: JsonSchema | undefined;
    try {
      published = publishedApprovalResponseSchema(schema);
    } catch {
      // Withheld from the pause as well: the errors below keep no path.
    }
    throw createApprovalDataMismatch(
      approval.id,
      message,
      describeApprovalDataIssues(issues),
      toApprovalAnswerErrors(issues, published, decision.data),
    );
  }

  /** Wait for in-flight decision recovery without starting another scan. */
  async waitForDecisionClaimRecovery(): Promise<void> {
    await this.decisionClaimReconciliation;
  }

  /** Reconcile durable decisions left behind by an interrupted process. */
  checkApprovalDecisionClaims(): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    if (this.decisionClaimReconciliation) return this.decisionClaimReconciliation;
    if (this.shuttingDown) return Promise.resolve();

    const reconciliation = this.reconcileApprovalDecisionClaims();
    this.decisionClaimReconciliation = reconciliation;
    void reconciliation.then(
      () => {
        if (this.decisionClaimReconciliation === reconciliation) {
          this.decisionClaimReconciliation = undefined;
        }
      },
      () => {
        if (this.decisionClaimReconciliation === reconciliation) {
          this.decisionClaimReconciliation = undefined;
        }
      },
    );
    return reconciliation;
  }

  private async reconcileApprovalDecisionClaims(): Promise<void> {
    const listClaims = this.config.backend.listApprovalDecisionClaims;
    const reserveClaim = this.config.backend.reserveApprovalDecisionClaim;
    if (!listClaims || !reserveClaim) return;
    const recoveryDelay = this.config.decisionClaimRecoveryDelay ??
      DEFAULT_DECISION_CLAIM_RECOVERY_DELAY_MS;
    const recoveryLease = Math.max(recoveryDelay, MIN_DECISION_CLAIM_RECOVERY_LEASE_MS);
    const claims = await listClaims.call(this.config.backend);

    for (const { runId, approval } of claims) {
      if (this.destroyed) return;
      await this.reconcileApprovalDecisionClaim(
        runId,
        approval,
        recoveryDelay,
        recoveryLease,
      );
    }
  }

  private async reconcileApprovalDecisionClaim(
    runId: string,
    approval: PersistedPendingApproval,
    recoveryDelay: number,
    recoveryLease: number,
  ): Promise<void> {
    const claimKey = this.decisionClaimKey(runId, approval.id);
    if (this.activeDecisionClaims.has(claimKey)) return;
    if (!approval.decidedAt || !Number.isFinite(approval.decidedAt.getTime())) return;

    const lastClaimedAt = approval.recoveryClaimedAt ?? approval.decidedAt;
    const requiredAge = approval.recoveryClaimedAt ? recoveryLease : recoveryDelay;
    const claimAge = Date.now() - lastClaimedAt.getTime();
    if (claimAge < requiredAge) {
      this.scheduleDecisionClaimRecovery(requiredAge - claimAge);
      return;
    }

    const decision = this.tryReconstructApprovalDecision(runId, approval);
    if (!decision) return;
    const recoveryClaimId = await this.reserveApprovalDecisionRecovery(
      runId,
      approval.id,
      recoveryLease,
    );
    if (!recoveryClaimId) return;
    await this.reconcileReservedApprovalDecision(
      runId,
      approval,
      decision,
      claimKey,
      recoveryClaimId,
    );
  }

  private tryReconstructApprovalDecision(
    runId: string,
    approval: PersistedPendingApproval,
  ): ApprovalDecision | null {
    try {
      return reconstructApprovalDecision(approval);
    } catch (error) {
      logger.error(
        "Cannot reconstruct a durable approval decision claim",
        { approvalId: approval.id, runId },
        error,
      );
      return null;
    }
  }

  private async reserveApprovalDecisionRecovery(
    runId: string,
    approvalId: string,
    recoveryLease: number,
  ): Promise<string | null> {
    const reserveClaim = this.config.backend.reserveApprovalDecisionClaim;
    if (!reserveClaim) return null;
    const recoveryClaimId = generateId("apr-recovery");
    const claimedAt = new Date();
    const reserved = await reserveClaim.call(
      this.config.backend,
      runId,
      approvalId,
      recoveryClaimId,
      claimedAt,
      new Date(claimedAt.getTime() - recoveryLease),
    );
    return reserved ? recoveryClaimId : null;
  }

  private async reconcileReservedApprovalDecision(
    runId: string,
    approval: PersistedPendingApproval,
    decision: ApprovalDecision,
    claimKey: string,
    recoveryClaimId: string,
  ): Promise<void> {
    this.activeDecisionClaims.add(claimKey);
    let releaseReservation = false;
    try {
      releaseReservation = await this.applyReservedApprovalDecision(
        runId,
        approval,
        decision,
        recoveryClaimId,
      );
    } catch (error) {
      logger.error(
        "Failed to recover an approval decision claim",
        { approvalId: approval.id, runId },
        error,
      );
    } finally {
      try {
        if (releaseReservation) {
          await this.config.backend.releaseApprovalDecisionClaim?.(
            runId,
            approval.id,
            recoveryClaimId,
          );
        }
      } finally {
        this.activeDecisionClaims.delete(claimKey);
      }
    }
  }

  /** Return true when the durable decision remains live and its reservation should be released. */
  private async applyReservedApprovalDecision(
    runId: string,
    approval: PersistedPendingApproval,
    decision: ApprovalDecision,
    recoveryClaimId: string,
  ): Promise<boolean> {
    const run = await this.config.backend.getRun(runId);
    if (!run) {
      await this.finalizeReservedApproval(runId, approval.id, recoveryClaimId);
      return false;
    }
    const currentState = run.nodeStates[approval.nodeId];
    if (
      !isSameWaitNodeExecution(approval, {
        nodeId: approval.nodeId,
        waitInstanceId: currentState?._waitInstanceId,
      })
    ) {
      // The old decision already resumed the run far enough to create a newer
      // execution of this reusable wait. Reapplying it would approve the new
      // iteration without its own human decision.
      await this.finalizeReservedApproval(runId, approval.id, recoveryClaimId);
      return false;
    }
    if (currentState?.status === "completed") {
      return await this.finishCommittedApprovalDecision(
        run,
        approval,
        decision,
        recoveryClaimId,
      );
    }

    const outcome = await reconcileWorkflowRunControl({
      backend: this.config.backend,
      operation: {
        type: "approval-decision",
        runId,
        approvalId: approval.id,
        nodeId: approval.nodeId,
        decision,
        decidedAt: approval.decidedAt!,
        maxAttempts: MAX_DECISION_RECONCILIATION_ATTEMPTS,
        resume: this.config.executor
          ? (id, expectedWorkerId) => this.config.executor!.resume(id, undefined, expectedWorkerId)
          : undefined,
      },
    });
    if (shouldRetainDecisionClaim(outcome, decision, this.config.executor !== undefined)) {
      return true;
    }
    await this.finalizeReservedApproval(runId, approval.id, recoveryClaimId);
    return false;
  }

  private async finishCommittedApprovalDecision(
    run: WorkflowRun,
    approval: PersistedPendingApproval,
    decision: ApprovalDecision,
    recoveryClaimId: string,
  ): Promise<boolean> {
    if (decision.approved && run.status === "waiting") {
      if (!this.config.executor) return true;
      await this.config.executor.resume(run.id, undefined, run.workerId);
    }
    await this.finalizeReservedApproval(run.id, approval.id, recoveryClaimId);
    return false;
  }

  private async finalizeReservedApproval(
    runId: string,
    approvalId: string,
    recoveryClaimId: string,
  ): Promise<void> {
    await this.config.backend.finalizeApprovalDecision?.(
      runId,
      approvalId,
      recoveryClaimId,
    );
  }

  private decisionClaimKey(runId: string, approvalId: string): string {
    return `${runId}\0${approvalId}`;
  }

  private scheduleDecisionClaimRecovery(delayMs: number): void {
    if (this.destroyed || this.shuttingDown) return;
    const dueAt = Date.now() + Math.max(1, delayMs);
    if (
      this.decisionClaimRecoveryTimer !== undefined &&
      this.decisionClaimRecoveryAt !== undefined &&
      this.decisionClaimRecoveryAt <= dueAt
    ) return;

    if (this.decisionClaimRecoveryTimer !== undefined) {
      clearTimeout(this.decisionClaimRecoveryTimer);
    }
    this.decisionClaimRecoveryAt = dueAt;
    this.decisionClaimRecoveryTimer = runOutsideRequests(() =>
      setTimeout(() => {
        this.decisionClaimRecoveryTimer = undefined;
        this.decisionClaimRecoveryAt = undefined;
        if (this.destroyed || this.shuttingDown) return;
        void this.checkApprovalDecisionClaims().catch((error) => {
          logger.error("Approval decision claim recovery failed", error);
        });
      }, Math.max(1, dueAt - Date.now()))
    );
    unrefTimer(this.decisionClaimRecoveryTimer);
  }

  /** Process an approval decision */
  async processDecision(
    runId: string,
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<void> {
    return this.applyDecision(runId, approvalId, decision);
  }

  [CONTROL_PLANE_DECISION](
    runId: string,
    approvalId: string,
    decision: ApprovalDecision,
    targets: readonly string[],
  ): Promise<void> {
    return this.applyDecision(runId, approvalId, decision, targets);
  }

  private async applyDecision(
    runId: string,
    approvalId: string,
    decision: ApprovalDecision,
    targets?: readonly string[],
  ): Promise<void> {
    decision = ApprovalDecisionSchema.parse(decision);
    logger.debug("Processing decision", {
      approvalId,
      approved: decision.approved,
    });

    // Fast-path read: fetch the approval to validate expiry and approver
    // authorization before mutating anything. The pending-status check here is
    // only an early-out for the common already-decided case. It is NOT the
    // authoritative gate, because a concurrent decision could slip in between
    // this read and the write below.
    const approval = await this.getPersistedApproval(runId, approvalId);
    if (!approval) {
      throw RESOURCE_NOT_FOUND.create({ detail: `Approval not found: ${approvalId}` });
    }
    this.assertDecisionCanApply(approval, decision, targets);

    const waitedForSchema = await this.validateDecisionData(runId, approval, decision);
    // The approval can expire while another process checks the answer.
    if (waitedForSchema) this.assertDecisionCanApply(approval, decision, targets);

    // Replacement-map backends cannot preserve two dependency-free approval
    // outcomes that race from the same run snapshot. Fence before either
    // decision leaves the pending set, while every sibling is still visible.
    await assertApprovalDecisionPatchIsolation(this.config.backend, runId, approvalId);

    // Authoritative gate: the backend applies the decision only while the
    // approval is still pending and reports whether it won the race. If another
    // decision resolved this approval first, `applied` is false and we must not
    // proceed to touch the run.
    const applied = await this.config.backend.updateApproval(runId, approvalId, decision);
    if (applied === false) {
      throw INVALID_ARGUMENT.create({ detail: `Approval already processed: ${approvalId}` });
    }
    this.responseSchemas.delete(this.responseSchemaKey(runId, approvalId));

    // The approval decision is already durable. Reconcile it onto whichever
    // worker owns the run now, retrying if ownership changes between the read,
    // conditional patch, and resume. Without this loop, a successful approval
    // update could be consumed while leaving the workflow permanently waiting.
    const claimKey = this.decisionClaimKey(runId, approvalId);
    this.activeDecisionClaims.add(claimKey);
    try {
      const outcome = await this.reconcileAppliedDecision(runId, approvalId, approval, decision);
      if (!shouldRetainDecisionClaim(outcome, decision, this.config.executor !== undefined)) {
        try {
          await this.config.backend.finalizeApprovalDecision?.(runId, approvalId);
        } catch (error) {
          logger.error(
            "Failed to finalize an approval decision claim",
            { approvalId, runId },
            error,
          );
        }
      }
    } catch (error) {
      if (decision.approved && this.config.executor) {
        logger.error("Failed to resume workflow", error);
      }
      throw error;
    } finally {
      this.activeDecisionClaims.delete(claimKey);
    }
  }

  private assertDecisionCanApply(
    approval: PersistedPendingApproval,
    decision: ApprovalDecision,
    targets?: readonly string[],
  ): void {
    if (approval.status !== "pending") {
      throw INVALID_ARGUMENT.create({ detail: `Approval already processed: ${approval.status}` });
    }
    if (approval.expiresAt && new Date() >= approval.expiresAt) {
      throw INVALID_ARGUMENT.create({ detail: "Approval has expired" });
    }
    const approvers = approval.approvers;
    // An explicit empty list names nobody: nobody may decide, rather than anybody.
    if (approvers !== undefined && approvers.length === 0) {
      throw PERMISSION_DENIED.create({
        detail: "This approval names no approvers, so nobody may decide it",
      });
    }
    // A signed account resolution applies only to the exact selectors on this durable wait.
    // Ordinary SDK decisions retain their literal identity check.
    const allowed = targets
      ? decision.approver.startsWith("user:") && targets.length > 0 &&
        targets.length === approvers?.length &&
        targets.every((key, index) => key === approvers[index])
      : !approvers?.length || approvers.includes(decision.approver);
    if (!allowed) {
      throw PERMISSION_DENIED.create({ detail: "Not authorized to approve this request" });
    }
    // Four eyes: whoever asked for the approval, or wrote what it allows, never approves it.
    if (decision.approved && approval.requestedBy !== undefined) {
      assertFourEyes({
        requester: approval.requestedBy,
        responder: decision.approver,
        makers: approval.makers,
      });
    } else if (decision.approved && approval.makers?.length) {
      const responder = normalizeApprovalIdentity(decision.approver);
      if (approval.makers.some((maker) => normalizeApprovalIdentity(maker) === responder)) {
        throw PERMISSION_DENIED.create({ detail: "A maker of the change cannot approve it" });
      }
    }
  }

  private async reconcileAppliedDecision(
    runId: string,
    approvalId: string,
    approval: PersistedPendingApproval,
    decision: ApprovalDecision,
  ): Promise<WorkflowRunControlReconcileOutcome> {
    return await reconcileWorkflowRunControl({
      backend: this.config.backend,
      operation: {
        type: "approval-decision",
        runId,
        approvalId,
        nodeId: approval.nodeId,
        decision,
        decidedAt: new Date(),
        maxAttempts: MAX_DECISION_RECONCILIATION_ATTEMPTS,
        resume: this.config.executor
          ? (id, expectedWorkerId) => this.config.executor!.resume(id, undefined, expectedWorkerId)
          : undefined,
      },
    });
  }

  private submitDecision(
    runId: string,
    approvalId: string,
    approver: string,
    approved: boolean,
    comment?: string,
    data?: unknown,
  ): Promise<void> {
    return this.processDecision(runId, approvalId, {
      approved,
      approver,
      comment,
      ...(data === undefined ? {} : { data }),
    });
  }

  /** Approve an approval request */
  approve(
    runId: string,
    approvalId: string,
    approver: string,
    comment?: string,
    data?: unknown,
  ): Promise<void> {
    return this.submitDecision(runId, approvalId, approver, true, comment, data);
  }

  /** Reject an approval request */
  reject(
    runId: string,
    approvalId: string,
    approver: string,
    comment?: string,
    data?: unknown,
  ): Promise<void> {
    return this.submitDecision(runId, approvalId, approver, false, comment, data);
  }

  /** List all pending approvals across workflows */
  listAllPending(filter?: {
    workflowId?: string;
    approver?: string;
  }): Promise<Array<{ runId: string; approval: PendingApproval }>> {
    const list = this.config.backend.listPendingApprovals?.bind(
      this.config.backend,
    );
    if (!list) {
      logger.warn(
        "[ApprovalManager] listPendingApprovals not supported by backend",
      );
      return Promise.resolve([]);
    }

    return list({ ...filter, status: "pending" }).then((entries) =>
      entries.map(({ runId, approval }) => ({
        runId,
        approval: projectPendingApproval(approval),
      }))
    );
  }

  /** Check and expire stale approvals */
  async checkExpiredApprovals(targetRunId?: string): Promise<void> {
    if (this.destroyed || this.shuttingDown) {
      return;
    }

    const list = this.config.backend.listPendingApprovals?.bind(
      this.config.backend,
    );
    if (!list) {
      return;
    }

    const pending = await list({ status: "pending" });
    const now = new Date();

    for (const { runId, approval } of pending) {
      if (targetRunId !== undefined && runId !== targetRunId) continue;
      if (!approval.expiresAt || now < approval.expiresAt) {
        continue;
      }

      await this.expireApproval(runId, approval);
    }
  }

  private async expireApproval(
    runId: string,
    approval: PersistedPendingApproval,
  ): Promise<void> {
    logger.debug("Expiring approval", {
      approvalId: approval.id,
    });

    const expired = await this.config.backend.updateApproval(runId, approval.id, {
      approved: false,
      approver: "system",
      comment: "Approval expired",
    });
    // A concurrent decision may have resolved this approval between the read
    // and here; if so the atomic gate skipped it, so don't fail the run.
    if (expired === false) {
      return;
    }
    this.responseSchemas.delete(this.responseSchemaKey(runId, approval.id));

    const failed = await updateRunIfStatus(
      this.config.backend,
      runId,
      ["pending", "running", "waiting"],
      {
        status: "failed",
        error: { message: `Approval "${approval.id}" expired` },
        completedAt: new Date(),
      },
    );
    if (!failed) {
      const latest = await this.config.backend.getRun(runId);
      if (
        latest && latest.status !== "completed" && latest.status !== "cancelled"
      ) return;
    }
    try {
      await this.config.backend.finalizeApprovalDecision?.(runId, approval.id);
    } catch (error) {
      logger.error(
        "Failed to finalize an expired approval decision claim",
        { approvalId: approval.id, runId },
        error,
      );
    }
  }

  private startExpirationChecker(): void {
    this.expirationTimer = runOutsideRequests(() =>
      setInterval(() => {
        void this.runMaintenance();
      }, this.config.expirationCheckInterval)
    );
  }

  private startDecisionClaimChecker(): void {
    this.decisionClaimCheckTimer = runOutsideRequests(() =>
      setInterval(() => {
        void this.checkApprovalDecisionClaims().catch((error) => {
          logger.error("Approval decision claim recovery failed", error);
        });
      }, this.config.decisionClaimCheckInterval)
    );
    unrefTimer(this.decisionClaimCheckTimer);
  }

  private async runMaintenance(): Promise<void> {
    if (this.destroyed || this.shuttingDown) return;

    const maintenance = this.checkExpiredApprovals().catch((error) => {
      logger.error("Expiration check failed", error);
    });
    this.expirationMaintenance.add(maintenance);
    try {
      await maintenance;
    } finally {
      this.expirationMaintenance.delete(maintenance);
    }
  }

  /** Wait for an expiration pass that started before shutdown. */
  async waitForExpirationMaintenance(): Promise<void> {
    await Promise.all(this.expirationMaintenance);
  }

  /** Stop the approval manager */
  stop(): void {
    this.destroyed = true;
    this.beginShutdown();
  }

  /** Stop background checks while allowing existing decision recovery to finish. */
  beginShutdown(): void {
    this.shuttingDown = true;

    if (this.decisionClaimRecoveryTimer !== undefined) {
      clearTimeout(this.decisionClaimRecoveryTimer);
      this.decisionClaimRecoveryTimer = undefined;
      this.decisionClaimRecoveryAt = undefined;
    }

    if (this.decisionClaimCheckTimer !== undefined) {
      clearInterval(this.decisionClaimCheckTimer);
      this.decisionClaimCheckTimer = undefined;
    }

    if (this.expirationTimer !== undefined) {
      clearInterval(this.expirationTimer);
      this.expirationTimer = undefined;
    }
  }
}
