import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import { getCurrentToolCallInvocation } from "#veryfront/runtime/tool-call-occurrence.ts";

type DispatchContext = { toolCallId?: string };

interface DispatchAttempt {
  stopped: boolean;
  outcome?: unknown;
  context: DispatchContext;
  invocation: string | undefined;
}

const currentAttempt = createPrivateAsyncLocalStorage<DispatchAttempt>();
const sameValue = Object.is;

/** Track one transport attempt separately from any later reconciliation. */
export function createToolDispatchAttempt(context: DispatchContext) {
  const attempt: DispatchAttempt = {
    stopped: false,
    context,
    invocation: getCurrentToolCallInvocation(context.toolCallId),
  };
  return {
    run<T>(operation: () => T): T {
      return currentAttempt.run(attempt, operation);
    },
    didNotStart(outcome: unknown): boolean {
      return attempt.stopped && sameValue(attempt.outcome, outcome);
    },
  };
}

/** Record an outcome only at a host boundary that has not invoked the tool. */
export function recordToolDispatchNotStarted(
  outcome: unknown,
  context: DispatchContext | undefined,
): void {
  const attempt = currentAttempt.getStore();
  if (!attempt || !context || context.toolCallId !== attempt.context.toolCallId) return;
  const invocation = getCurrentToolCallInvocation(context.toolCallId);
  if (invocation !== attempt.invocation) return;
  // Older runtimes have no invocation scope. Require the exact context there,
  // rather than treating an uncorrelated nested call as evidence for this one.
  if (invocation === undefined && context !== attempt.context) return;
  attempt.stopped = true;
  attempt.outcome = outcome;
}
