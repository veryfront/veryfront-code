import { defineSchema } from "#veryfront/schemas/index.ts";
import { AGENT_ERROR, AGENT_TIMEOUT } from "#veryfront/errors";
import { sleep } from "#veryfront/utils";
import type {
  InferInput,
  InferSchema,
  SchemaValidator,
  ValidationIssue,
} from "#veryfront/extensions/schema/index.ts";
import { getAgUiRuntimeRunIdSchema } from "../runtime/ag-ui-contract.ts";
import { RunCancelledError, RunResumeSessionManager } from "../runtime/index.ts";

const TOOL_CALL_ID_SCHEMA = (v: SchemaValidator) => v.string().min(1).max(128);

/** Zod schema for get human input option. */
export const getHumanInputOptionSchema = defineSchema((v) =>
  v.object({
    value: v.string(),
    label: v.string(),
    description: v.string().optional(),
    recommended: v.boolean().optional(),
  })
);

// Common base fields shared by every human-input field variant. Factored as a
// shape-helper because the contract DSL doesn't expose `Schema.shape` access
// nor a way to share field defaults across discriminated-union members other
// than constructing the shape repeatedly.
const baseHumanInputFieldFields = (v: SchemaValidator) => ({
  name: v.string().min(1).max(128),
  label: v.string().min(1).max(256),
  description: v.string().max(1024).optional(),
  required: v.boolean().optional().default(false),
  secret: v.boolean().optional().default(false),
});

/** Zod schema for get human input field. */
export const getHumanInputFieldSchema = defineSchema((v) =>
  v.discriminatedUnion("type", [
    v.object({
      ...baseHumanInputFieldFields(v),
      type: v.enum(["text", "email", "url", "password", "number"] as const),
      placeholder: v.string().max(512).optional(),
      defaultValue: v.string().optional(),
      pattern: v.string().max(512).optional(),
      minLength: v.number().int().nonnegative().optional(),
      maxLength: v.number().int().positive().optional(),
      min: v.number().optional(),
      max: v.number().optional(),
    }),
    v.object({
      ...baseHumanInputFieldFields(v),
      type: v.literal("textarea"),
      placeholder: v.string().max(512).optional(),
      defaultValue: v.string().optional(),
      minLength: v.number().int().nonnegative().optional(),
      maxLength: v.number().int().positive().optional(),
      rows: v.number().int().positive().optional().default(3),
    }),
    v.object({
      ...baseHumanInputFieldFields(v),
      type: v.literal("select"),
      options: v.array(getHumanInputOptionSchema()).min(1),
      multiple: v.boolean().optional(),
      allowOther: v.boolean().optional(),
      defaultValue: v.union([v.string(), v.array(v.string())]).optional(),
      placeholder: v.string().max(512).optional(),
    }),
    v.object({
      ...baseHumanInputFieldFields(v),
      type: v.literal("checkbox"),
      defaultValue: v.boolean().optional().default(false),
    }),
    v.object({
      ...baseHumanInputFieldFields(v),
      type: v.literal("radio"),
      options: v.array(getHumanInputOptionSchema()).min(1),
      multiple: v.boolean().optional(),
      allowOther: v.boolean().optional(),
      defaultValue: v.union([v.string(), v.array(v.string())]).optional(),
    }),
    v.object({
      ...baseHumanInputFieldFields(v),
      type: v.literal("confirm"),
      details: v.array(
        v.object({ label: v.string().min(1).max(1000), value: v.string().max(20000) }),
      ).max(100).optional(),
      confirmLabel: v.string().max(64).optional().default("Yes"),
      denyLabel: v.string().max(64).optional().default("No"),
    }),
  ])
);

// Base shape for HumanInputRequest so the same fields can be reused without
// `metadata` to derive `formInputToolInputSchema` (the contract DSL doesn't
// expose `.omit`).
export const humanInputRequestBaseFields = (v: SchemaValidator) => ({
  title: v.string().min(1).max(256),
  description: v.string().max(2048).optional(),
  fields: v.array(getHumanInputFieldSchema()).min(1),
  submitLabel: v.string().max(64).optional().default("Submit"),
});

/** Zod schema for get human input request. */
export const getHumanInputRequestSchema = defineSchema((v) =>
  v.object({
    ...humanInputRequestBaseFields(v),
    metadata: v.record(v.string(), v.unknown()).optional(),
  })
);

export const getHumanInputResponseValuesSchema = defineSchema((v) =>
  v.record(
    v.string(),
    v.union([v.string(), v.boolean(), v.number(), v.null(), v.array(v.string())]),
  )
);

/** Zod schema for get human input result. */
export const getHumanInputResultSchema = defineSchema((v) =>
  v.discriminatedUnion("submitted", [
    v.object({
      submitted: v.literal(true),
      values: getHumanInputResponseValuesSchema(),
    }),
    v.object({
      submitted: v.literal(false),
      values: getHumanInputResponseValuesSchema().default({}),
    }),
  ])
);

/** Zod schema for get human input pending request. */
export const getHumanInputPendingRequestSchema = defineSchema((v) =>
  v.object({
    runId: getAgUiRuntimeRunIdSchema(),
    toolCallId: TOOL_CALL_ID_SCHEMA(v),
    request: getHumanInputRequestSchema(),
  })
);

/** Public API contract for human input option. */
export type HumanInputOption = InferSchema<ReturnType<typeof getHumanInputOptionSchema>>;
/** Public API contract for human input field. */
export type HumanInputField = InferSchema<ReturnType<typeof getHumanInputFieldSchema>>;
/** Input payload for human input field. */
export type HumanInputFieldInput = InferInput<ReturnType<typeof getHumanInputFieldSchema>>;
/** Request payload for human input. */
export type HumanInputRequest = InferSchema<ReturnType<typeof getHumanInputRequestSchema>>;
/** Input payload for human input request. */
export type HumanInputRequestInput = InferInput<ReturnType<typeof getHumanInputRequestSchema>>;
/** Result returned from human input. */
export type HumanInputResult = InferSchema<ReturnType<typeof getHumanInputResultSchema>>;
/** Request payload for human input pending. */
export type HumanInputPendingRequest = InferSchema<
  ReturnType<typeof getHumanInputPendingRequestSchema>
>;

/** Public API contract for human input resume value. */
export type HumanInputResumeValue = {
  result: unknown;
  isError: boolean;
};

/** Result returned from durable human input flow. */
export type DurableHumanInputFlowResult<TCreatedRequest> = {
  result: HumanInputResult;
  createdRequest: TCreatedRequest;
};

/** Options accepted by execute durable human input flow. */
export interface ExecuteDurableHumanInputFlowOptions<
  TCreatedRequest,
  TSnapshot,
> {
  sessionManager?: RunResumeSessionManager<HumanInputResumeValue> | undefined;
  runId: string;
  threadId: string;
  toolCallId: string;
  request: HumanInputRequestInput;
  timeoutMs: number;
  pollIntervalMs: number;
  onRequest: (
    request: HumanInputPendingRequest,
  ) => TCreatedRequest | Promise<TCreatedRequest>;
  onCreatedRequest?: ((request: TCreatedRequest) => void | Promise<void>) | undefined;
  getSnapshot: (request: TCreatedRequest) => TSnapshot | Promise<TSnapshot>;
  resolveSnapshot: (snapshot: TSnapshot) => HumanInputResult | undefined;
}

/** Options accepted by wait for durable human input resolution. */
export interface WaitForDurableHumanInputResolutionOptions<TSnapshot> {
  abortSignal?: AbortSignal;
  deadline: number;
  pollIntervalMs: number;
  getSnapshot: () => TSnapshot | Promise<TSnapshot>;
  resolveSnapshot: (snapshot: TSnapshot) => HumanInputResult | undefined;
}

/** Options accepted by wait for human input. */
export interface WaitForHumanInputOptions {
  abortSignal?: AbortSignal;
  sessionManager: RunResumeSessionManager<HumanInputResumeValue>;
  runId: string;
  toolCallId: string;
  request: HumanInputRequestInput;
  onRequest?: ((request: HumanInputPendingRequest) => void | Promise<void>) | undefined;
}

/** Error shape for human input resume. */
export class HumanInputResumeError extends Error {
  constructor(readonly detail: unknown) {
    super(
      typeof detail === "string" ? detail : "Human input resume failed",
    );
    this.name = "HumanInputResumeError";
  }
}

/** Error shape for invalid human input result. */
export class InvalidHumanInputResultError extends Error {
  constructor(readonly detail: ValidationIssue[]) {
    super("Invalid human input resume payload");
    this.name = "InvalidHumanInputResultError";
  }
}

/** Execute durable human input flow. */
export async function executeDurableHumanInputFlow<
  TCreatedRequest,
  TSnapshot,
>(
  options: ExecuteDurableHumanInputFlowOptions<TCreatedRequest, TSnapshot>,
): Promise<DurableHumanInputFlowResult<TCreatedRequest>> {
  const sessionManager = options.sessionManager ??
    new RunResumeSessionManager<HumanInputResumeValue>();
  const abortSignal = sessionManager.startRun({
    runId: options.runId,
    threadId: options.threadId,
  });

  let resolveCreatedRequest: ((request: TCreatedRequest) => void) | null = null;
  const createdRequestPromise = new Promise<TCreatedRequest>((resolve) => {
    resolveCreatedRequest = resolve;
  });

  try {
    const result = await waitForHumanInput({
      abortSignal,
      sessionManager,
      runId: options.runId,
      toolCallId: options.toolCallId,
      request: options.request,
      onRequest: async (pendingRequest) => {
        const currentRequest = await options.onRequest(pendingRequest);
        if (!resolveCreatedRequest) {
          throw AGENT_ERROR.create({
            detail: "Durable human input flow could not track the created request",
          });
        }
        resolveCreatedRequest(currentRequest);
        await options.onCreatedRequest?.(currentRequest);

        void bridgeDurableHumanInputRequest({
          abortSignal,
          sessionManager,
          runId: options.runId,
          toolCallId: options.toolCallId,
          createdRequest: currentRequest,
          timeoutMs: options.timeoutMs,
          pollIntervalMs: options.pollIntervalMs,
          getSnapshot: options.getSnapshot,
          resolveSnapshot: options.resolveSnapshot,
        });
      },
    });

    const createdRequest = await createdRequestPromise;

    sessionManager.completeRun(options.runId, abortSignal);
    return {
      result,
      createdRequest,
    };
  } catch (error) {
    sessionManager.failRun(options.runId, abortSignal);
    throw error;
  }
}

/** Input payload for wait for human. */
export async function waitForHumanInput(
  options: WaitForHumanInputOptions,
): Promise<HumanInputResult> {
  options.sessionManager.prepareForSignal(options.runId, options.toolCallId);
  const pendingRequest = getHumanInputPendingRequestSchema().parse({
    runId: options.runId,
    toolCallId: options.toolCallId,
    request: options.request,
  });

  await options.onRequest?.(pendingRequest);

  if (options.abortSignal?.aborted) throw new RunCancelledError();
  const resumed = await options.sessionManager.waitForSignal(options.runId, options.toolCallId);
  if (resumed.isError) {
    throw new HumanInputResumeError(resumed.result);
  }

  const parsed = getHumanInputResultSchema().safeParse(resumed.result);
  if (!parsed.success) {
    throw new InvalidHumanInputResultError(parsed.issues);
  }

  return parsed.data;
}

/** Wait for durable human input resolution helper. */
export async function waitForDurableHumanInputResolution<TSnapshot>(
  options: WaitForDurableHumanInputResolutionOptions<TSnapshot>,
): Promise<HumanInputResult> {
  while (Date.now() < options.deadline) {
    options.abortSignal?.throwIfAborted();
    const snapshot = await options.getSnapshot();
    options.abortSignal?.throwIfAborted();
    const result = options.resolveSnapshot(snapshot);

    if (result) {
      return result;
    }

    await sleep(options.pollIntervalMs, options.abortSignal);
  }

  throw AGENT_TIMEOUT.create({
    detail: "Timed out while waiting for durable human input resolution",
  });
}

async function bridgeDurableHumanInputRequest<
  TCreatedRequest,
  TSnapshot,
>(input: {
  abortSignal: AbortSignal;
  sessionManager: RunResumeSessionManager<HumanInputResumeValue>;
  runId: string;
  toolCallId: string;
  createdRequest: TCreatedRequest;
  timeoutMs: number;
  pollIntervalMs: number;
  getSnapshot: (request: TCreatedRequest) => TSnapshot | Promise<TSnapshot>;
  resolveSnapshot: (snapshot: TSnapshot) => HumanInputResult | undefined;
}): Promise<void> {
  try {
    const resolved = await waitForDurableHumanInputResolution({
      abortSignal: input.abortSignal,
      deadline: Date.now() + input.timeoutMs,
      pollIntervalMs: input.pollIntervalMs,
      getSnapshot: () => input.getSnapshot(input.createdRequest),
      resolveSnapshot: input.resolveSnapshot,
    });

    if (
      input.abortSignal.aborted ||
      input.sessionManager.isSupersededRun(input.runId, input.abortSignal)
    ) return;
    submitHumanInputResumeValue(input.sessionManager, input.runId, input.toolCallId, {
      result: resolved,
      isError: false,
    });
  } catch (error) {
    if (
      input.abortSignal.aborted ||
      input.sessionManager.isSupersededRun(input.runId, input.abortSignal)
    ) return;
    submitHumanInputResumeValue(input.sessionManager, input.runId, input.toolCallId, {
      result: error instanceof Error ? error.message : String(error),
      isError: true,
    });
  }
}

function submitHumanInputResumeValue(
  sessionManager: RunResumeSessionManager<HumanInputResumeValue>,
  runId: string,
  toolCallId: string,
  value: HumanInputResumeValue,
) {
  try {
    sessionManager.submitSignal(runId, {
      waitKey: toolCallId,
      value,
    });
  } catch {
    // Ignore late resume submissions once the local wait has already completed
    // or the ephemeral session has been finalized.
  }
}
