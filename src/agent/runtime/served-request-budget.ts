import type { ModelRuntime } from "#veryfront/provider";
import { readReceivedCatalogScopeForModel } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import {
  currentVeryfrontCloudCatalogScopeKey,
  isVeryfrontCloudCatalogLoadedForScope,
  readServedVeryfrontCloudCatalogModel,
  readVeryfrontCloudModelFacts,
} from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import {
  filterPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import type { AgentSystem, Message } from "../types.ts";
import { projectHistoricalToolResultsForBudget } from "./aggregate-tool-result-projection.ts";
import { fitDeferredToolSchemasToBudget } from "./deferred-schema-budget.ts";
import {
  inspectProviderRequestBudget,
  memoizeRequestBudgetInspection,
  type ProviderRequestBudgetInput,
  type ServedRequestLimit,
} from "./final-request-budget.ts";
import { propagateSyntheticMessageMarks } from "./input-utils.ts";
import { isOversizedAttachment } from "./oversized-attachments.ts";
import {
  isRuntimeGeneratedUserMessage,
  markRuntimeGeneratedUserMessage,
} from "./runtime-message-origin.ts";
import { buildAttachmentContextFromParts } from "./text-generation-runtime-message-converter.ts";
import {
  createToolExposureCheckpoint,
  type ToolExposureCheckpoint,
  type ToolExposurePlan,
  type ToolExposureState,
} from "./tool-exposure.ts";
import type { ToolResultContext } from "./tool-result-context.ts";

export async function persistToolExposureCheckpointBeforeContinuation(input: {
  checkpoint: ToolExposureCheckpoint;
  persist: ((checkpoint: ToolExposureCheckpoint) => void | Promise<void>) | undefined;
  required: boolean;
}): Promise<void> {
  if (!input.persist) {
    if (input.required) {
      throw new Error("Tool exposure checkpoint persistence is required before continuation");
    }
    return;
  }
  await input.persist(input.checkpoint);
}

/** Internal admission boundary: external validators never receive preparation callbacks. */
export type TurnProviderRequestAdmission = (
  system: AgentSystem,
  messages: Message[],
  preparation?: {
    /** Prepare durable state; false means no dispatch or pause was accepted. */
    beforeAcceptance?: () => Promise<void | boolean>;
    /** Validate a pause preview without accepting a provider request. */
    deferAcceptance?: boolean;
  },
) => Promise<void>;

/** The parts of an assembled step request that the served budget inspects. */
export type ServedBudgetStepRequest = {
  providerSystemPrompt: ProviderRequestBudgetInput["system"];
  providerMessages: ProviderRequestBudgetInput["messages"];
  runtimeTools: ProviderRequestBudgetInput["tools"];
};

/**
 * Served token limits for a Veryfront Cloud model, when its served catalog
 * declares them. A model built here names its own catalog; a managed hosted
 * proxy registers no facts, so it reads the catalog its run scope carries.
 */
/** Catalog scope of a model this process did not build: one it received, else the ambient one. */
function readUnbuiltModelCatalogScopeKey(languageModel: ModelRuntime) {
  const received = readReceivedCatalogScopeForModel(languageModel);
  if (received !== undefined) return received;
  return languageModel.provider === "veryfront-cloud"
    ? currentVeryfrontCloudCatalogScopeKey()
    : undefined;
}

export function readServedModelLimit(
  languageModel: ModelRuntime,
  model: string,
): ServedRequestLimit | undefined {
  const facts = readVeryfrontCloudModelFacts(languageModel);
  const catalogScopeKey = facts
    ? facts.catalogScopeKey
    : readUnbuiltModelCatalogScopeKey(languageModel);
  if (catalogScopeKey === undefined) return facts?.servedLimit;
  // A settled model keeps the limit it was built with, so a bounded catalog
  // cache evicting its scope cannot turn the budget check off.
  return isVeryfrontCloudCatalogLoadedForScope(catalogScopeKey)
    ? readServedVeryfrontCloudCatalogModel(catalogScopeKey, model)?.limit
    : facts?.servedLimit;
}

/**
 * Whether a turn on this model needs transactional admission for the served
 * request budget. It does when the served catalog declares any limit, since
 * either an output or a context ceiling can reject the request before
 * dispatch, and, conservatively, while that catalog has not loaded yet, since
 * a limit may still arrive. A loaded catalog without a limit can never reject
 * a request on size, so the turn keeps the cheaper, concurrent
 * non-transactional path.
 */
export function requiresServedModelAdmission(languageModel: ModelRuntime, model: string): boolean {
  const facts = readVeryfrontCloudModelFacts(languageModel);
  if (!facts && languageModel.provider !== "veryfront-cloud") return false;
  if (readServedModelLimit(languageModel, model) !== undefined) return true;
  const catalogScopeKey = facts
    ? facts.catalogScopeKey
    : readUnbuiltModelCatalogScopeKey(languageModel);
  return catalogScopeKey !== undefined && !isVeryfrontCloudCatalogLoadedForScope(catalogScopeKey);
}

/**
 * Turns admitted on the non-transactional path because their served catalog
 * declared no limit when the turn started. Such a turn has already committed
 * its input, so a limit that a concurrent catalog refresh adds mid-turn must
 * not reject it: that rejection could not roll the input back. The admission
 * snapshot (no limit) holds for the whole turn; the next turn reads the
 * refreshed catalog and is admitted transactionally.
 */
const unlimitedServedAdmissions = new WeakSet<TurnProviderRequestAdmission>();

export function admitWithoutServedLimit(admission: TurnProviderRequestAdmission): void {
  unlimitedServedAdmissions.add(admission);
}

/** Project the same upload references for budget inspection, validation and dispatch. */
export function projectOversizedAttachments(messages: Message[], context?: number): Message[] {
  return mapPrivateArray(messages, (message) => {
    if (
      message.role !== "user" ||
      !somePrivateArray(message.parts, (part) => isOversizedAttachment(part, context))
    ) {
      return message;
    }
    const parts = filterPrivateArray(
      message.parts,
      (part) => !isOversizedAttachment(part, context),
    );
    const annotation = buildAttachmentContextFromParts(message.parts, context);
    if (annotation) pushPrivateArray(parts, { type: "text", text: annotation });
    const projected = { ...message, parts };
    propagateSyntheticMessageMarks(message, projected);
    if (isRuntimeGeneratedUserMessage(message)) markRuntimeGeneratedUserMessage(projected);
    return projected;
  });
}

/**
 * Fit one step's request to the served context window before dispatch: first
 * project old tool results to retrievable references, then unload previously
 * loaded deferred schemas. Source history and authorization stay unchanged.
 */
export async function fitRuntimeStepRequestToServedBudget<
  Request extends ServedBudgetStepRequest,
>(input: {
  sourceMessages: Message[];
  modelMessages: Message[];
  plan: ToolExposurePlan;
  assembleRequest: (
    messages: Message[],
    plan?: ToolExposurePlan,
  ) => Request;
  toolResultContext: ToolResultContext | undefined;
  supportsToolCalling: boolean;
  deferredToolLoading: boolean;
  languageModel: ModelRuntime;
  model: string;
  reasoning: unknown;
  providerOptions: unknown;
  responseFormat: unknown;
  requestedOutputTokens: number;
  maxStepOutputTokens?: number;
  explicitOutputTokens: boolean;
  additionalOutputTokens: number;
  toolExposureState: ToolExposureState;
  persistToolExposureCheckpoint: Parameters<
    typeof persistToolExposureCheckpointBeforeContinuation
  >[0]["persist"];
  requireToolExposureCheckpointPersistence: boolean;
  /** The turn's provider admission, whose served-limit snapshot applies. */
  turnAdmission: TurnProviderRequestAdmission;
}): Promise<{
  modelMessages: Message[];
  plan: ToolExposurePlan;
  budgetFor: (request: Request) => ProviderRequestBudgetInput;
  /**
   * Apply and checkpoint schema evictions. Call only once the request has
   * passed final enforcement and provider-request validation, so a rejected
   * turn keeps its previously loaded tools for a corrected retry.
   */
  commitToolExposure: () => Promise<void>;
}> {
  const modelLimit = unlimitedServedAdmissions.has(input.turnAdmission)
    ? undefined
    : readServedModelLimit(input.languageModel, input.model);
  const ceiling = input.maxStepOutputTokens;
  const servedLimit = ceiling === undefined ? modelLimit : {
    ...modelLimit,
    output: modelLimit?.output === undefined ? ceiling : Math.min(modelLimit.output, ceiling),
  };
  const requestedOutputTokens = ceiling === undefined ? input.requestedOutputTokens : Math.min(
    input.requestedOutputTokens,
    Math.max(1, ceiling - input.additionalOutputTokens),
  );
  let modelMessages = projectOversizedAttachments(input.modelMessages, servedLimit?.context);
  let plan = input.plan;
  let commitToolExposure = async () => {};
  // Inspection, initial dispatch and upload recovery must use the same served limits.
  const budgetFor = (
    request: Request,
  ): ProviderRequestBudgetInput => ({
    model: input.languageModel,
    ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
    ...(input.providerOptions === undefined ? {} : { providerOptions: input.providerOptions }),
    system: request.providerSystemPrompt,
    messages: request.providerMessages,
    tools: request.runtimeTools,
    responseFormat: input.responseFormat,
    limit: servedLimit,
    authoredOutputLimit: ceiling !== undefined && ceiling === servedLimit?.output,
    requestedOutputTokens,
    explicitOutputTokens: input.explicitOutputTokens,
    additionalOutputTokens: input.additionalOutputTokens,
  });
  if (servedLimit?.context === undefined) {
    return { modelMessages, plan, budgetFor, commitToolExposure };
  }
  const inspect = memoizeRequestBudgetInspection(
    (
      messages: Message[],
      candidatePlan: ToolExposurePlan,
    ) => inspectProviderRequestBudget(budgetFor(input.assembleRequest(messages, candidatePlan))),
    () => (input.toolResultContext?.size ?? 0) > 0,
  );
  if (input.supportsToolCalling && input.toolResultContext) {
    modelMessages = projectHistoricalToolResultsForBudget({
      sourceMessages: input.sourceMessages,
      modelMessages,
      context: input.toolResultContext,
      inspect: (messages) => inspect(messages, plan),
    });
  }
  if (input.deferredToolLoading) {
    const fitted = fitDeferredToolSchemasToBudget({
      plan,
      sourceMessages: input.sourceMessages,
      inspect: (candidatePlan) => inspect(modelMessages, candidatePlan),
    });
    plan = fitted.plan;
    // Keep loaded schemas when the request still cannot fit: final enforcement
    // rejects it, and a smaller retry must not lose previously loaded tools.
    if (fitted.evictedNames.length > 0 && inspect(modelMessages, plan).fits) {
      commitToolExposure = async () => {
        await persistToolExposureCheckpointBeforeContinuation({
          checkpoint: createToolExposureCheckpoint(fitted.plan.authorized, {
            loadedToolNames: fitted.plan.loadedToolNames,
          }),
          persist: input.persistToolExposureCheckpoint,
          required: input.requireToolExposureCheckpointPersistence,
        });
        // Publish the in-memory exposure only after its durable checkpoint exists.
        input.toolExposureState.loadedToolNames.clear();
        for (const name of fitted.plan.loadedToolNames) {
          input.toolExposureState.loadedToolNames.add(name);
        }
      };
    }
  }
  return { modelMessages, plan, budgetFor, commitToolExposure };
}
