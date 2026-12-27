import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";

type WorkerHelper = {
  baseUrl: string;
  runToken: string;
  /** A delegated tool or request context can still hold the admitting run's token. */
  inheritedToken?: string;
  token: string;
};

const execution = createPrivateAsyncLocalStorage<() => WorkerHelper | undefined>();

/** The API authenticates a claim or child admission. Keep its credentials off tool contexts. */
export function runWithWorkerHelper<T>(
  read: () => WorkerHelper | undefined,
  operation: () => T,
): T {
  return execution.run(read, operation);
}

/** Read the current lease at dispatch, including when a child shadows a parent without a helper. */
function resolveWorkerHelper(runToken: string | undefined) {
  const helper = execution.getStore()?.();
  if (!helper) return undefined;
  if (
    runToken !== undefined && runToken !== helper.runToken && runToken !== helper.inheritedToken
  ) {
    return undefined;
  }
  return { baseUrl: helper.baseUrl, token: helper.token };
}

// Give each framework module its reader once at load time. Project imports cannot
// retrieve an ambient credential, even from inside a running worker.
const claimed = { knowledge: false, hostedKnowledge: false, integrations: false };
export function claimWorkerHelperReader(consumer: keyof typeof claimed) {
  if (
    (consumer !== "knowledge" && consumer !== "hostedKnowledge" && consumer !== "integrations") ||
    claimed[consumer]
  ) {
    throw new Error("Worker helper reader already claimed");
  }
  claimed[consumer] = true;
  return resolveWorkerHelper;
}
