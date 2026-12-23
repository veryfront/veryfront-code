import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";

type WorkerHelper = {
  baseUrl: string;
  runToken: string;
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
  if (!helper || (runToken !== undefined && runToken !== helper.runToken)) return undefined;
  return { baseUrl: helper.baseUrl, token: helper.token };
}

// Give each framework module its reader once at load time. Project imports cannot
// retrieve an ambient credential, even from inside a running worker.
let knowledgeClaimed = false;
let integrationsClaimed = false;
export function claimWorkerHelperReader(consumer: "knowledge" | "integrations") {
  if (consumer === "knowledge" ? knowledgeClaimed : integrationsClaimed) {
    throw new Error("Worker helper reader already claimed");
  }
  if (consumer === "knowledge") knowledgeClaimed = true;
  else integrationsClaimed = true;
  return resolveWorkerHelper;
}
