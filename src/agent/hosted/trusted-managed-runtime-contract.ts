import type { ExecutorChannel } from "#veryfront/agent/executor/channel.ts";
import type { ExecutorOperationGate } from "#veryfront/agent/executor/operation-gate.ts";
import type { ExecutorBinding } from "#veryfront/agent/executor/protocol.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import type { HostedExecutorOwnedWork } from "#veryfront/agent/hosted/executor-session.ts";
import type { ExecutorRuntimeInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import type { ExecutorProjectToolSource } from "#veryfront/agent/hosted/executor-project-tools.ts";
import type { ExecutorToolLimits } from "#veryfront/agent/hosted/executor-tool-schema.ts";
import type { HostedPersonAction } from "#veryfront/agent/hosted/project-person-action.ts";
import type { HostedKnowledgeExecutionContext } from "#veryfront/agent/hosted/chat-runtime-tool-assembly.ts";

/** Internal trusted-process composition, supplied only at broker construction. */
export interface TrustedManagedRuntimeOptions {
  binding: ExecutorBinding;
  defaultTimeoutMs: number;
  installation: ExecutorRuntimeInstall;
  projectChannel: ExecutorChannel;
  projectToolNames: readonly string[];
  callerToolNames?: readonly string[];
  toolLimits: ExecutorToolLimits;
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  hostedKnowledgeContext?: HostedKnowledgeExecutionContext;
  /** Host-only: runs a declared person action. Present only for a bound publication run. */
  personActions?: HostedPersonAction;
  createGate(projectTools: ExecutorProjectToolSource): ExecutorOperationGate;
  signal: AbortSignal;
  runOwned: HostedExecutorOwnedWork;
  requestSessionClose(): void;
}

/** Local work must retire independently of the owning session's settlement. */
export interface TrustedManagedRuntime {
  readonly channel: ExecutorChannel;
  readonly gate: ExecutorOperationGate;
  readonly settled: Promise<void>;
  close(): Promise<void>;
}

export type TrustedManagedRuntimeFactory = (
  options: TrustedManagedRuntimeOptions,
) => Promise<TrustedManagedRuntime>;
