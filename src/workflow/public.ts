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

export {
  agentStep,
  branch,
  createWorkflowApprovalGate,
  createWorkflowClient,
  createWorkflowHandler,
  dag,
  delay,
  dependsOn,
  doWhile,
  getAllWorkflowIds,
  getWorkflow,
  loop,
  map,
  MemoryBackend,
  parallel,
  reapTerminalRuns,
  RedisBackend,
  registerWorkflow,
  sequence,
  step,
  subWorkflow,
  times,
  toolStep,
  unless,
  useApproval,
  useWorkflow,
  useWorkflowList,
  useWorkflowStart,
  waitForApproval,
  waitForEvent,
  waitForRuns,
  when,
  workflow,
  WorkflowClient,
} from "./index.ts";
export type {
  BranchOptions,
  LoopOptions,
  MapOptions,
  NodeInfo,
  ParallelOptions,
  PendingEventWait,
  PendingWorkflowToolApproval,
  PublishEventOutcome,
  RedisBackendConfig,
  StepOptions,
  SubWorkflowOptions,
  TerminalRunRetentionOptions,
  TerminalRunRetentionResult,
  TerminalWorkflowStatus,
  UseApprovalOptions,
  UseApprovalResult,
  UseWorkflowListOptions,
  UseWorkflowListResult,
  UseWorkflowOptions,
  UseWorkflowResult,
  UseWorkflowStartOptions,
  UseWorkflowStartResult,
  WaitForApprovalOptions,
  WaitForEventOptions,
  WaitForRunsOptions,
  Workflow,
  WorkflowApprovalGate,
  WorkflowApprovalGateOptions,
  WorkflowApprovalPendingEvent,
  WorkflowApprovalSummary,
  WorkflowClientConfig,
  WorkflowContext,
  WorkflowDefinition,
  WorkflowHandle,
  WorkflowHandlerOptions,
  WorkflowHandlers,
  WorkflowMetadata,
  WorkflowNode,
  WorkflowNodeConfig,
  WorkflowNodeStateSummary,
  WorkflowOptions,
  WorkflowRun,
  WorkflowRunEvent,
  WorkflowRunEventObservation,
  WorkflowRunEventsResult,
  WorkflowRunStatusEvent,
  WorkflowRunSummary,
  WorkflowStartOptions,
  WorkflowStatus,
  WorkflowStepCompletedEvent,
  WorkflowStepFailedEvent,
  WorkflowStepSkippedEvent,
  WorkflowStepStartedEvent,
  WorkflowToolApprovalCall,
  WorkflowToolApprovalDecision,
} from "./index.ts";
