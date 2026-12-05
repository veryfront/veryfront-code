import {
  estimateMessageTokenBreakdown,
  estimateTokens,
  type HistoricalToolOutputCompactionDiagnostic,
  type MessageTokenBreakdown,
} from "../../chat/message-prep.ts";
import { defineSchema } from "../../schemas/index.ts";
import type { InferSchema } from "../../extensions/schema/index.ts";
import type { AgentRuntimeMessage } from "../runtime/message-adapter.ts";
import { isActiveSkillContextId } from "#veryfront/skill/active-skill-context-id.ts";
import { type PreservedSkillReference, restoreActiveSkillPair } from "./active-skill-context.ts";

export const AGENT_RUN_CONTEXT_COMPACTED_EVENT_TYPE = "AGENT_RUN_CONTEXT_COMPACTED" as const;

export const getContextCompactionSummarySchema = defineSchema((v) =>
  v.object({
    text: v.string().min(1),
  })
);

const getPreservedSkillSchema = defineSchema((v) =>
  v.object({
    callMessageId: v.string().min(1).max(512),
    resultMessageId: v.string().min(1).max(512),
    toolCallId: v.string().min(1).max(256),
  }).strict()
);

export const getContextCompactionEventPayloadSchema = defineSchema((v) =>
  v.object({
    type: v.literal(AGENT_RUN_CONTEXT_COMPACTED_EVENT_TYPE),
    summary: v.object({
      text: v.string().min(1),
      preservedSkill: getPreservedSkillSchema().optional(),
    }),
    firstKeptEntryId: v.string().min(1),
    preservedMessageIds: v.array(v.string().min(1)).max(1).optional(),
    tokensBefore: v.number().int().nonnegative(),
    tokensAfter: v.number().int().nonnegative(),
    tokenBudget: v.number().int().positive(),
    reserveTokens: v.number().int().nonnegative(),
    reason: v.enum(["context_window", "transport_body"]),
  }).superRefine((event, ctx) => {
    if (
      event.preservedMessageIds &&
      new Set(event.preservedMessageIds).size !== event.preservedMessageIds.length
    ) {
      ctx.addIssue({
        code: "custom",
        message: "preservedMessageIds must contain unique identifiers",
        path: ["preservedMessageIds"],
      });
    }
    const usableBudget = event.tokenBudget - event.reserveTokens;
    if (usableBudget <= 0) {
      ctx.addIssue({
        code: "custom",
        message: "reserveTokens must be lower than tokenBudget",
        path: ["reserveTokens"],
      });
    }
    if (event.tokensAfter > usableBudget) {
      ctx.addIssue({
        code: "custom",
        message: "tokensAfter must fit within the usable token budget",
        path: ["tokensAfter"],
      });
    }
    if (event.tokensAfter > event.tokensBefore) {
      ctx.addIssue({
        code: "custom",
        message: "tokensAfter cannot exceed tokensBefore",
        path: ["tokensAfter"],
      });
    }
  })
);

export type ContextCompactionSummary = InferSchema<
  ReturnType<typeof getContextCompactionSummarySchema>
>;

export type ContextCompactionEventPayload = InferSchema<
  ReturnType<typeof getContextCompactionEventPayloadSchema>
>;

export type ContextCompactionReason = ContextCompactionEventPayload["reason"];

export type ContextSummaryGenerator = (input: {
  messagesToSummarize: AgentRuntimeMessage[];
  retainedMessages: AgentRuntimeMessage[];
  customInstructions?: string;
}) => Promise<ContextCompactionSummary> | ContextCompactionSummary;

export type ContextBudgetManagerOptions = {
  tokenBudget: number;
  reserveTokens: number;
  recentTailTokens: number;
  minimumRecentTurns?: number;
  maxSummaryTokens?: number;
  customInstructions?: string;
  reason?: ContextCompactionReason;
  now?: () => number;
  summaryGenerator: ContextSummaryGenerator;
  /** Message ids whose repeated segments must cross the compaction boundary together. */
  atomicMessageIds?: readonly string[];
};

export type ContextBudgetDiagnostics = {
  compacted: boolean;
  tokensBefore: number;
  tokensAfter: number;
  beforeBreakdown: MessageTokenBreakdown;
  afterBreakdown: MessageTokenBreakdown;
  tokenBudget: number;
  reserveTokens: number;
  summaryTokens: number;
  retainedTailTokens: number;
  reason: ContextCompactionReason;
};

export type ContextBudgetManagerResult = {
  messages: AgentRuntimeMessage[];
  eventPayload?: ContextCompactionEventPayload;
  diagnostics: ContextBudgetDiagnostics;
  /** Set when compaction removed the active skill instructions. */
  droppedActiveSkill?: HistoricalToolOutputCompactionDiagnostic;
};

export class ContextCompactionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ContextCompactionError";
  }
}

function getUsableTokenBudget(
  options: Pick<ContextBudgetManagerOptions, "tokenBudget" | "reserveTokens">,
): number {
  return options.tokenBudget - options.reserveTokens;
}

function getMessageTokens(message: AgentRuntimeMessage): number {
  return estimateTokens(message);
}

function getMessageListTokens(messages: readonly AgentRuntimeMessage[]): number {
  return estimateTokens(messages);
}

function isUserMessage(message: AgentRuntimeMessage): boolean {
  return message.role === "user";
}

function findLatestUserMessageIndex(messages: readonly AgentRuntimeMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && isUserMessage(message)) {
      return index;
    }
  }
  return Math.max(0, messages.length - 1);
}

function findRecentTailStartIndex(
  messages: readonly AgentRuntimeMessage[],
  options: Pick<ContextBudgetManagerOptions, "recentTailTokens" | "minimumRecentTurns">,
): number {
  const latestUserIndex = findLatestUserMessageIndex(messages);
  const minimumRecentTurns = Math.max(1, options.minimumRecentTurns ?? 1);
  let tokenTotal = 0;
  let userTurnCount = 0;
  let startIndex = messages.length - 1;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) {
      continue;
    }

    tokenTotal += getMessageTokens(message);
    if (isUserMessage(message)) {
      userTurnCount += 1;
    }
    startIndex = index;

    if (
      tokenTotal >= options.recentTailTokens &&
      startIndex <= latestUserIndex &&
      userTurnCount >= minimumRecentTurns
    ) {
      break;
    }
  }

  return startIndex;
}

function collectToolPairs(messages: readonly AgentRuntimeMessage[]): {
  pendingCalls: Map<string, number[]>;
  pairs: { callIndexes: number[]; resultIndex: number }[];
} {
  const pendingCalls = new Map<string, number[]>();
  const pairs: { callIndexes: number[]; resultIndex: number }[] = [];
  for (const [index, message] of messages.entries()) {
    for (const part of message.parts) {
      if (!("toolCallId" in part) || typeof part.toolCallId !== "string") continue;
      if (part.type === "tool-result") {
        const callIndexes = pendingCalls.get(part.toolCallId);
        if (callIndexes) {
          pairs.push({ callIndexes, resultIndex: index });
          pendingCalls.delete(part.toolCallId);
        }
      } else {
        const callIndexes = pendingCalls.get(part.toolCallId) ?? [];
        callIndexes.push(index);
        pendingCalls.set(part.toolCallId, callIndexes);
      }
    }
  }

  return { pendingCalls, pairs };
}

function expandTailForToolPairs(
  messages: readonly AgentRuntimeMessage[],
  initialStartIndex: number,
): number {
  const { pendingCalls, pairs } = collectToolPairs(messages);

  let startIndex = initialStartIndex;
  // Consume results in reverse order so moving the boundary includes earlier dependencies.
  // A completed provider identifier can be reused without linking unrelated calls.
  for (let index = pairs.length - 1; index >= 0; index--) {
    const pair = pairs[index];
    if (!pair || pair.resultIndex < startIndex) continue;
    if (pair.callIndexes.length > 1) {
      throw new ContextCompactionError("Retained tool identifier has overlapping pending calls");
    }
    startIndex = Math.min(startIndex, pair.callIndexes[0] ?? pair.resultIndex);
  }
  for (const callIndexes of pendingCalls.values()) {
    if (callIndexes.length > 1 && callIndexes.some((index) => index >= startIndex)) {
      throw new ContextCompactionError("Retained tool identifier has overlapping pending calls");
    }
  }

  return startIndex;
}

function expandTailForRecentAssistantTurn(
  messages: readonly AgentRuntimeMessage[],
  initialStartIndex: number,
): number {
  const firstRetainedMessage = messages[initialStartIndex];
  const previousMessage = messages[initialStartIndex - 1];
  return firstRetainedMessage?.role === "user" && previousMessage?.role === "assistant"
    ? initialStartIndex - 1
    : initialStartIndex;
}

function expandTailForAtomicMessageIds(
  messages: readonly AgentRuntimeMessage[],
  initialStartIndex: number,
  atomicMessageIds: readonly string[] | undefined,
): number {
  if (!atomicMessageIds || atomicMessageIds.length === 0) return initialStartIndex;
  const atomicIds = new Set(atomicMessageIds);
  let startIndex = initialStartIndex;
  let changed = true;

  while (changed) {
    changed = false;
    const retainedAtomicIds = new Set(
      messages.slice(startIndex)
        .map((message) => message.id)
        .filter((id) => atomicIds.has(id)),
    );
    for (let index = 0; index < startIndex; index += 1) {
      const message = messages[index];
      if (message && retainedAtomicIds.has(message.id)) {
        startIndex = index;
        changed = true;
        break;
      }
    }
  }

  return startIndex;
}

function expandTailForDependencies(
  messages: readonly AgentRuntimeMessage[],
  initialStartIndex: number,
  atomicMessageIds: readonly string[] | undefined,
): number {
  let startIndex = initialStartIndex;
  while (true) {
    const withToolPairs = expandTailForToolPairs(messages, startIndex);
    const withAtomicMessages = expandTailForAtomicMessageIds(
      messages,
      withToolPairs,
      atomicMessageIds,
    );
    if (withAtomicMessages === startIndex) return startIndex;
    startIndex = withAtomicMessages;
  }
}

/**
 * Move a tail that starts at a restored skill message past the restored pair. Replay
 * cannot anchor there, because the copies are not stored. The pair is then restored again.
 */
function skipRestoredSkillMessages(
  messages: readonly AgentRuntimeMessage[],
  initialStartIndex: number,
): number {
  const isRestored = (index: number): boolean => {
    const message = messages[index];
    return message !== undefined && isActiveSkillContextId(message.id);
  };
  let startIndex = initialStartIndex;
  while (isRestored(startIndex)) startIndex++;
  if (startIndex < messages.length) return startIndex;
  startIndex = initialStartIndex;
  while (startIndex > 0 && isRestored(startIndex)) startIndex--;
  return startIndex;
}

function createSyntheticSummaryMessage(input: {
  text: string;
  firstKeptEntryId: string;
  timestamp: number;
}): AgentRuntimeMessage {
  return {
    id: `context_compaction_summary:${input.firstKeptEntryId}`,
    role: "system",
    parts: [{
      type: "text",
      text: `Previous context summary:\n${input.text}`,
    }],
    timestamp: input.timestamp,
  };
}

/** Skip a reference that replay could not use. The run continues without it. */
function getValidPreservedSkill(
  reference: PreservedSkillReference | undefined,
): PreservedSkillReference | undefined {
  // The ids may be equal: one UI message projects to both the call and the result.
  // toolCallId picks the two parts, so replay still finds the pair.
  if (!reference) return undefined;
  const parsed = getPreservedSkillSchema().safeParse(reference);
  return parsed.success ? parsed.data : undefined;
}

function enforceSummaryLimit(
  summary: ContextCompactionSummary,
  maxSummaryTokens?: number,
): ContextCompactionSummary {
  if (!maxSummaryTokens || estimateTokens(summary.text) <= maxSummaryTokens) {
    return summary;
  }

  throw new ContextCompactionError("Context compaction summary exceeded maxSummaryTokens");
}

function assertValidContextBudgetOptions(options: ContextBudgetManagerOptions): void {
  if (!Number.isInteger(options.tokenBudget) || options.tokenBudget <= 0) {
    throw new ContextCompactionError("Context compaction tokenBudget must be a positive integer");
  }
  if (!Number.isInteger(options.reserveTokens) || options.reserveTokens < 0) {
    throw new ContextCompactionError(
      "Context compaction reserveTokens must be a nonnegative integer",
    );
  }
  if (options.reserveTokens >= options.tokenBudget) {
    throw new ContextCompactionError(
      "Context compaction reserveTokens must be lower than tokenBudget",
    );
  }
  if (!Number.isInteger(options.recentTailTokens) || options.recentTailTokens <= 0) {
    throw new ContextCompactionError(
      "Context compaction recentTailTokens must be a positive integer",
    );
  }
  if (
    options.minimumRecentTurns !== undefined &&
    (!Number.isInteger(options.minimumRecentTurns) || options.minimumRecentTurns <= 0)
  ) {
    throw new ContextCompactionError(
      "Context compaction minimumRecentTurns must be a positive integer",
    );
  }
  if (
    options.maxSummaryTokens !== undefined &&
    (!Number.isInteger(options.maxSummaryTokens) || options.maxSummaryTokens <= 0)
  ) {
    throw new ContextCompactionError(
      "Context compaction maxSummaryTokens must be a positive integer",
    );
  }
}

function selectRetainedTail(
  messages: readonly AgentRuntimeMessage[],
  options: ContextBudgetManagerOptions,
  usableBudget: number,
): { tailStartIndex: number; preservedRequest?: AgentRuntimeMessage } {
  const initialTailStartIndex = findRecentTailStartIndex(messages, options);
  const conversationTailStartIndex = expandTailForRecentAssistantTurn(
    messages,
    initialTailStartIndex,
  );
  let tailStartIndex = skipRestoredSkillMessages(
    messages,
    expandTailForDependencies(messages, conversationTailStartIndex, options.atomicMessageIds),
  );
  const latestUserIndex = findLatestUserMessageIndex(messages);
  let preservedRequest: AgentRuntimeMessage | undefined;
  const latestUserMessage = messages[latestUserIndex];
  const requestHasRepeatedSegments = latestUserMessage &&
    messages.some((message, index) =>
      index !== latestUserIndex && message.id === latestUserMessage.id
    );
  const availableUserTurns = messages.filter(isUserMessage).length;
  const effectiveMinimumRecentTurns = Math.min(options.minimumRecentTurns ?? 1, availableUserTurns);
  // A long tool loop can belong to one user turn. Keeping that entire turn
  // makes compaction ineffective; retain its request and a dependency-safe tail.
  if (
    effectiveMinimumRecentTurns === 1 &&
    !requestHasRepeatedSegments &&
    getMessageListTokens(messages.slice(tailStartIndex)) >=
      usableBudget - (options.maxSummaryTokens ?? Math.min(2048, Math.floor(usableBudget / 4)))
  ) {
    let tailTokens = 0;
    let boundedStart = messages.length - 1;
    for (let index = messages.length - 1; index > latestUserIndex; index -= 1) {
      tailTokens += getMessageTokens(messages[index]!);
      boundedStart = index;
      if (tailTokens >= options.recentTailTokens) break;
    }
    const boundedTailStart = skipRestoredSkillMessages(
      messages,
      expandTailForDependencies(messages, boundedStart, options.atomicMessageIds),
    );
    if (boundedTailStart > latestUserIndex && messages[latestUserIndex]?.role === "user") {
      tailStartIndex = boundedTailStart;
      preservedRequest = messages[latestUserIndex];
    }
  }
  return { tailStartIndex, preservedRequest };
}

/** Apply hosted-chat context budget management. */
export async function applyContextBudget(
  messages: readonly AgentRuntimeMessage[],
  options: ContextBudgetManagerOptions,
): Promise<ContextBudgetManagerResult> {
  assertValidContextBudgetOptions(options);
  const reason = options.reason ?? "context_window";
  const tokensBefore = getMessageListTokens(messages);
  const beforeBreakdown = estimateMessageTokenBreakdown(messages);
  const usableBudget = getUsableTokenBudget(options);

  if (tokensBefore <= usableBudget) {
    const retainedMessages = [...messages];
    const afterBreakdown = estimateMessageTokenBreakdown(retainedMessages);
    return {
      messages: retainedMessages,
      diagnostics: {
        compacted: false,
        tokensBefore,
        tokensAfter: tokensBefore,
        beforeBreakdown,
        afterBreakdown,
        tokenBudget: options.tokenBudget,
        reserveTokens: options.reserveTokens,
        summaryTokens: 0,
        retainedTailTokens: tokensBefore,
        reason,
      },
    };
  }

  if (messages.length === 0) {
    throw new ContextCompactionError("Context compaction requires at least one message");
  }

  const { tailStartIndex, preservedRequest } = selectRetainedTail(messages, options, usableBudget);
  const messagesToSummarize = messages.slice(0, tailStartIndex)
    .filter((message) => message !== preservedRequest);
  const retainedTail = messages.slice(tailStartIndex);
  const retainedMessages = preservedRequest ? [preservedRequest, ...retainedTail] : retainedTail;
  if (getMessageListTokens(retainedMessages) >= usableBudget) {
    throw new ContextCompactionError("Context compaction result exceeded usable token budget");
  }
  const firstKeptEntryId = retainedTail[0]?.id;

  if (!firstKeptEntryId) {
    throw new ContextCompactionError("Context compaction could not select a retained tail");
  }

  if (
    preservedRequest &&
    messages.filter((message) => message.id === firstKeptEntryId).length !== 1
  ) {
    throw new ContextCompactionError("Context compaction retained tail anchor is ambiguous");
  }

  let summary: ContextCompactionSummary;
  try {
    summary = getContextCompactionSummarySchema().parse(
      await options.summaryGenerator({
        messagesToSummarize,
        retainedMessages,
        customInstructions: options.customInstructions,
      }),
    );
    summary = enforceSummaryLimit(summary, options.maxSummaryTokens);
  } catch (error) {
    if (error instanceof ContextCompactionError) {
      throw error;
    }
    throw new ContextCompactionError("Context compaction summary generation failed", {
      cause: error,
    });
  }

  const summaryMessage = createSyntheticSummaryMessage({
    text: summary.text,
    firstKeptEntryId,
    timestamp: options.now?.() ?? Date.now(),
  });
  const { messages: compactedMessages, preservedSkill, droppedActiveSkill } =
    restoreActiveSkillPair({
      messages,
      tailStartIndex,
      summaryMessage,
      retainedMessages,
      preservedRequest,
      usableBudget,
    });
  const tokensAfter = getMessageListTokens(compactedMessages);
  const afterBreakdown = estimateMessageTokenBreakdown(compactedMessages);
  if (tokensAfter > usableBudget) {
    throw new ContextCompactionError("Context compaction result exceeded usable token budget");
  }

  const validPreservedSkill = getValidPreservedSkill(preservedSkill);
  const eventPayload = getContextCompactionEventPayloadSchema().parse({
    type: AGENT_RUN_CONTEXT_COMPACTED_EVENT_TYPE,
    summary: {
      ...summary,
      ...(validPreservedSkill ? { preservedSkill: validPreservedSkill } : {}),
    },
    firstKeptEntryId,
    ...(preservedRequest ? { preservedMessageIds: [preservedRequest.id] } : {}),
    tokensBefore,
    tokensAfter,
    tokenBudget: options.tokenBudget,
    reserveTokens: options.reserveTokens,
    reason,
  });

  return {
    messages: compactedMessages,
    eventPayload,
    ...(droppedActiveSkill ? { droppedActiveSkill } : {}),
    diagnostics: {
      compacted: true,
      tokensBefore,
      tokensAfter,
      beforeBreakdown,
      afterBreakdown,
      tokenBudget: options.tokenBudget,
      reserveTokens: options.reserveTokens,
      summaryTokens: estimateTokens(summary.text),
      retainedTailTokens: getMessageListTokens(retainedMessages),
      reason,
    },
  };
}
