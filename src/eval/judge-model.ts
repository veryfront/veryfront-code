import { resolveRuntimeModel } from "#veryfront/agent/runtime/model-resolution.ts";
import { resolveHostManagedJudgeModel } from "#veryfront/agent/runtime/host-model-resolver.ts";
import {
  createModelRuntimeResolverAbortGuard,
  resolveAgentModelTransport,
} from "#veryfront/agent/runtime/model-transport.ts";
import { createProjectRunInferenceModelResolver } from "#veryfront/agent/runtime/project-run-inference-credential.ts";
import {
  loadVeryfrontCloudModelCatalog,
  type ModelRuntime,
  resolveModel,
} from "#veryfront/provider";

/** Longest a judge waits for the served catalog before resolving its model. */
const CATALOG_MAX_WAIT_MS = 3_000;
const DEFAULT_JUDGE_MODEL = "auto";

async function resolveAmbientJudgeModel(
  model: string | undefined,
  signal?: AbortSignal,
): Promise<ModelRuntime> {
  // Whether the judge model routes through Veryfront Cloud reads the served catalog.
  // A cancelled evaluation stops waiting for it at once.
  await loadVeryfrontCloudModelCatalog({ maxWaitMs: CATALOG_MAX_WAIT_MS, signal });
  signal?.throwIfAborted();
  return resolveModel(resolveRuntimeModel(model ?? DEFAULT_JUDGE_MODEL));
}

let explainHostModelFailure: (error: unknown) => Promise<unknown> = (error) =>
  Promise.resolve(error);

/**
 * @internal A model the host calls fails here without the provider's own
 * error. Let `explain` return the error that a judge fails with instead.
 */
export function explainHostModelFailuresWith(explain: (error: unknown) => Promise<unknown>): void {
  explainHostModelFailure = explain;
}

/** Settle with `promise`, or reject as soon as `signal` aborts. */
async function settleUnlessAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await promise;
  let stopListening = () => {};
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => reject(new DOMException("The judge was cancelled", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    stopListening = () => signal.removeEventListener("abort", onAbort);
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    stopListening();
  }
}

/**
 * @internal Run one judge model call with the model the judge is configured for.
 *
 * Inside a project-run execution (a hosted eval), a model id resolves exactly
 * as an agent's does there: through the run's inference credential, with the
 * served catalog that credential sees. The run's ambient API credential is not
 * an inference credential, and Veryfront Cloud refuses it. The resolver is
 * single-call authority, so it is revoked when the call ends or is cancelled.
 * A model runtime the eval author passed is called as given.
 */
export async function withJudgeModel<T>(
  model: string | ModelRuntime | undefined,
  signal: AbortSignal | undefined,
  call: (model: ModelRuntime) => PromiseLike<T>,
): Promise<T> {
  if (model && typeof model === "object") return await call(model);
  const projectRunResolver = createProjectRunInferenceModelResolver();
  // Inside a project worker the host routes the model and makes its calls.
  const hostModel = projectRunResolver ? undefined : await settleUnlessAborted(
    resolveHostManagedJudgeModel(model ?? DEFAULT_JUDGE_MODEL),
    signal,
  );
  const resolver = projectRunResolver ?? hostModel?.resolver;
  if (!resolver) return await call(await resolveAmbientJudgeModel(model, signal));

  const guard = createModelRuntimeResolverAbortGuard(resolver, signal);
  try {
    signal?.throwIfAborted();
    // A cancelled evaluation stops waiting for the catalog at once, as on the
    // ambient path. The guard has revoked the resolver by then, so the
    // abandoned resolution can send nothing further.
    const transport = await settleUnlessAborted(
      resolveAgentModelTransport({
        agentId: "eval-judge",
        config: { model: model ?? DEFAULT_JUDGE_MODEL },
        context: undefined,
        modelOverride: hostModel?.modelId,
        mode: "generate",
        resolveModelRuntime: resolver,
      }),
      signal,
    );
    return await call(transport.languageModel);
  } catch (error) {
    signal?.throwIfAborted();
    throw hostModel ? await explainHostModelFailure(error) : error;
  } finally {
    guard.dispose();
  }
}
