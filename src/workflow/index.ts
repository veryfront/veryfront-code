/**
 * DAG-based agentic workflows with human-in-the-loop support.
 *
 * @module workflow
 *
 * @example Simple sequential workflow
 * ```typescript
 * import { workflow, step } from "veryfront/workflow";
 *
 * const pipeline = workflow({
 *   id: "summarize",
 *   steps: () => [
 *     step("fetch", { tool: "webScraper" }),
 *     step("summarize", { agent: "writer" }),
 *   ],
 * });
 * ```
 *
 * @example Parallel steps and human-in-the-loop
 * ```typescript
 * import { workflow, step, parallel, branch, waitForApproval } from "veryfront/workflow";
 *
 * const contentPipeline = workflow({
 *   id: "content-pipeline",
 *   steps: ({ input }) => [
 *     step("research", { agent: "researcher" }),
 *     parallel("generate", [
 *       step("write", { agent: "writer" }),
 *       step("images", { tool: "imageGenerator" }),
 *     ]),
 *     branch("review", {
 *       condition: () => input.requiresApproval,
 *       then: [waitForApproval("human-review", { timeout: "24h" })],
 *     }),
 *     step("publish", { agent: "publisher" }),
 *   ],
 * });
 * ```
 */

import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-schema-validator.ts";

// Workflow files build schemas (for example a `waitForApproval` responseSchema)
// with `defineSchema`, also in scripts that run outside the runtime bootstrap,
// such as a workflow client started with `npx tsx`. Register the built-in
// validator when none is, so those schemas resolve; a registered one still wins.
ensureBuiltinSchemaValidator();

// =============================================================================
// Core Types
// =============================================================================
export type {
  CapturedTenantContext,
  PendingEventWait,
  WorkflowContext,
  WorkflowDefinition,
  WorkflowNode,
  WorkflowNodeConfig,
  WorkflowRun,
  WorkflowStatus,
} from "./types.ts";

export { generateId, parseDuration } from "./types.ts";

// =============================================================================
// DSL Builders
// =============================================================================
export {
  agentStep,
  branch,
  dag,
  delay,
  dependsOn,
  doWhile,
  loop,
  map,
  parallel,
  sequence,
  step,
  subWorkflow,
  times,
  toolStep,
  unless,
  waitForApproval,
  waitForEvent,
  waitForRuns,
  when,
  workflow,
} from "./dsl/index.ts";

export type {
  BranchOptions,
  LoopOptions,
  MapOptions,
  ParallelOptions,
  StepOptions,
  SubWorkflowOptions,
  WaitForApprovalOptions,
  WaitForEventOptions,
  WaitForRunsOptions,
  Workflow,
  WorkflowOptions,
} from "./dsl/index.ts";

// =============================================================================
// Backend
// =============================================================================
export type {
  BackendConfig,
  RunEventEnvelope,
  TerminalRunRetentionBatch,
  TerminalRunRetentionCandidate,
  TerminalWorkflowStatus,
  WithChildRunWaitBoundaryUpdateSupport,
  WithTerminalRunRetentionSupport,
  WorkflowBackend,
  WorkflowQueueDelivery,
  WorkflowRunObservation,
  WorkflowRunObservedState,
  WorkflowRunUpdate,
} from "./backends/types.ts";
export type { WorkflowChildRunWaitBoundary } from "./types.ts";
export {
  hasChildRunWaitBoundaryUpdateSupport,
  hasEventWaitSupport,
  hasRunObservationSupport,
  hasTerminalRunRetentionSupport,
  hasWorkerSupport,
} from "./backends/types.ts";

export { reapTerminalRuns } from "./retention.ts";
export type { TerminalRunRetentionOptions, TerminalRunRetentionResult } from "./retention.ts";

export { MemoryBackend } from "./backends/memory.ts";

// =============================================================================
// Tool approvals on a workflow store
// =============================================================================
export { createWorkflowApprovalGate } from "./tool-approval-gate.ts";
export type {
  PendingWorkflowToolApproval,
  WorkflowApprovalGate,
  WorkflowApprovalGateOptions,
  WorkflowToolApprovalCall,
  WorkflowToolApprovalDecision,
} from "./tool-approval-gate.ts";

export { RedisBackend } from "./backends/redis.ts";
export type { RedisAdapter, RedisBackendConfig } from "./backends/redis.ts";

// =============================================================================
// Graph metadata
//
// The same node/agent/tool description the dev dashboard renders. Node ids match
// the keys the executor writes into `run.nodeStates`, including composite
// children, so a project can join metadata to run state to build its own view.
// =============================================================================
export {
  getAllWorkflowIds,
  getWorkflow,
  registerWorkflow,
  workflowRegistry,
} from "./registry-public.ts";
export type { NodeInfo, WorkflowMetadata } from "./registry-public.ts";

// =============================================================================
// Client API
// =============================================================================
export { createWorkflowClient, WorkflowClient } from "./api/index.ts";
export type {
  PublishEventOutcome,
  WorkflowClientConfig,
  WorkflowRunEventsResult,
} from "./api/index.ts";

// =============================================================================
// React Hooks (re-exported for convenience)
// Note: For tree-shaking, prefer importing from 'veryfront/workflow/react'
// =============================================================================
export {
  useApproval,
  useWorkflow,
  useWorkflowList,
  useWorkflowStart,
} from "#veryfront/workflow/react";

export type {
  UseApprovalOptions,
  UseApprovalResult,
  UseWorkflowListOptions,
  UseWorkflowListResult,
  UseWorkflowOptions,
  UseWorkflowResult,
  UseWorkflowStartOptions,
  UseWorkflowStartResult,
} from "#veryfront/workflow/react";

// =============================================================================
// Executor
// =============================================================================
export {
  WorkflowExecutor,
  type WorkflowExecutorConfig,
  type WorkflowHandle,
  type WorkflowStartOptions,
} from "./executor/workflow-executor.ts";
export { getWorkflowTenant } from "./executor/step-executor.ts";

// =============================================================================
// Context-Aware API
// =============================================================================
export { api } from "./api.ts";

// =============================================================================
// HTTP surface for the React hooks
// =============================================================================
export { createWorkflowHandler } from "./http/handler.ts";
export type { WorkflowHandlerOptions, WorkflowHandlers } from "./http/handler.ts";
export type {
  WorkflowApprovalSummary,
  WorkflowNodeStateSummary,
  WorkflowRunSummary,
} from "#veryfront/workflow/http/run-summary.ts";
export { deriveRunEvents, isTerminalRunStatus, snapshotRun } from "./events.ts";
export type {
  RunEventSnapshot,
  WorkflowApprovalPendingEvent,
  WorkflowRunEvent,
  WorkflowRunEventObservation,
  WorkflowRunStatusEvent,
  WorkflowStepCompletedEvent,
  WorkflowStepFailedEvent,
  WorkflowStepSkippedEvent,
  WorkflowStepStartedEvent,
} from "./events.ts";
