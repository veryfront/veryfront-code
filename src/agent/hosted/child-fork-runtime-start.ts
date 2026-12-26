import { bindHostedTaskInputAuthority, inheritHostedTaskInputAuthority } from "./task-input.ts";
import {
  hostedInheritedInferenceModelResolver,
  hostedInheritedRootRunId,
  hostedInheritedTaskInput,
} from "./terminal-credential.ts";
import { bindHostedPlatformDependencyRuntime } from "./platform-dependency-credential.ts";
import { inheritHostedChildInferenceAuthority } from "./inference-credential.ts";
import type { HostToolTraceAttributes } from "#veryfront/tool";
import { inheritAccountApprovalRules } from "#veryfront/tool/account-approval-rules.ts";
import {
  type ForkRuntimeStreamResult,
  startAgentRuntimeForkWithHostTools,
  type StartAgentRuntimeForkWithHostToolsInput,
} from "../streaming/fork-runtime-stream.ts";
import {
  type HostedChildRunIdentifiers,
  monitorHostedChildRunStatus,
  type MonitorHostedChildRunStatusInput,
} from "./child-status.ts";
import { composeAbortSignals } from "./child-stream-watchdog.ts";

/** Public API contract for hosted child run status monitor. */
export type HostedChildRunStatusMonitor = (
  input: MonitorHostedChildRunStatusInput,
) => Promise<void>;

/** Input payload for start hosted child fork runtime with host tools. */
export type StartHostedChildForkRuntimeWithHostToolsInput<
  TAttributes extends HostToolTraceAttributes = HostToolTraceAttributes,
> = StartAgentRuntimeForkWithHostToolsInput<TAttributes> & {
  durableChildRun?: HostedChildRunIdentifiers;
  childRunMonitorPollIntervalMs?: number;
  monitorChildRunStatus?: HostedChildRunStatusMonitor;
};

/** Public API contract for started hosted child fork runtime. */
export interface StartedHostedChildForkRuntime {
  forkStreamAbortController: AbortController;
  childRunMonitorAbortController: AbortController | null;
  childRunMonitorPromise: Promise<void>;
  streamResult: ForkRuntimeStreamResult;
  forkToolNames: string[];
}

/** Starts hosted child fork runtime with host tools. */
export function startHostedChildForkRuntimeWithHostTools<
  TAttributes extends HostToolTraceAttributes = HostToolTraceAttributes,
>(
  input: StartHostedChildForkRuntimeWithHostToolsInput<TAttributes>,
): StartedHostedChildForkRuntime {
  const {
    durableChildRun,
    childRunMonitorPollIntervalMs,
    monitorChildRunStatus,
    abortSignal,
    ...runtimeInput
  } = input;
  inheritHostedChildInferenceAuthority(runtimeInput, input);
  inheritAccountApprovalRules(runtimeInput, input);
  const taskInput = durableChildRun
    ? hostedInheritedTaskInput(durableChildRun, runtimeInput.projectId ?? "")
    : undefined;
  bindHostedTaskInputAuthority(runtimeInput, taskInput, {
    projectId: runtimeInput.projectId,
    runId: durableChildRun?.childRunId,
    rootRunId: taskInput && durableChildRun
      ? hostedInheritedRootRunId(durableChildRun, runtimeInput.projectId ?? "") ??
        taskInput.rootRunId
      : undefined,
  });
  const forkStreamAbortController = new AbortController();
  const forkStreamAbortSignal = composeAbortSignals([
    abortSignal,
    forkStreamAbortController.signal,
  ]);

  const childRunMonitorAbortController = durableChildRun ? new AbortController() : null;
  const childRunMonitorSignal = childRunMonitorAbortController
    ? composeAbortSignals([abortSignal, childRunMonitorAbortController.signal])
    : undefined;
  const monitor = monitorChildRunStatus ?? monitorHostedChildRunStatus;
  const abortForkStream = (error: Error) => {
    if (!forkStreamAbortController.signal.aborted) {
      forkStreamAbortController.abort(error);
    }
  };
  const childRunMonitorPromise = durableChildRun
    ? monitor({
      authToken: runtimeInput.authToken,
      apiUrl: runtimeInput.apiUrl,
      identifiers: durableChildRun,
      abortSignal: childRunMonitorSignal,
      pollIntervalMs: childRunMonitorPollIntervalMs ?? 2_000,
      onTerminal: abortForkStream,
      onMonitoringExhausted: abortForkStream,
    })
    : Promise.resolve();

  const forkInput = {
    ...runtimeInput,
    ...(durableChildRun
      ? { createModelRuntimeResolver: () => hostedInheritedInferenceModelResolver(durableChildRun) }
      : {}),
    abortSignal: forkStreamAbortSignal,
  };
  inheritHostedChildInferenceAuthority(forkInput, runtimeInput);
  inheritHostedTaskInputAuthority(forkInput, runtimeInput);
  inheritAccountApprovalRules(forkInput, runtimeInput);
  if (durableChildRun) bindHostedPlatformDependencyRuntime(forkInput, durableChildRun);
  const { streamResult, forkToolNames } = startAgentRuntimeForkWithHostTools(forkInput);

  return {
    forkStreamAbortController,
    childRunMonitorAbortController,
    childRunMonitorPromise,
    streamResult,
    forkToolNames,
  };
}
