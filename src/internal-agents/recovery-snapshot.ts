import { decodeNativeText } from "./native-recovery-text.ts";
import { copyPrivateMap, createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import {
  filterPrivateArray,
  flatMapPrivateArray,
  forEachPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import {
  applySkillDelegationOverridesToToolInput,
  extractSkillDelegationOverrides,
  type SkillDelegationOverrides,
} from "#veryfront/agent/runtime/skill-delegation-overrides.ts";
import { getTextFromMemoryParts } from "#veryfront/agent/memory/memory-interface.ts";
import { getToolResultError } from "#veryfront/tool/result.ts";
import {
  getEligiblePauseCheckpointSkillLoadResultRefs,
  getSkillActivationResult,
  restoreTrustedSkillLoadResultsFromPauseCheckpoint,
} from "#veryfront/agent/runtime/skill-policy-enforcement.ts";
import { readAttachedProviderMetadata } from "#veryfront/agent/runtime/provider-metadata.ts";
import { isDeepStrictEqual } from "node:util";
import { recoveryHistoryMessageDigest } from "./recovery-history.ts";
import { getAgentPauseCheckpointSchema } from "#veryfront/agent/runtime/manual-pause.ts";
import { defineSchema, getJsonValueSchema } from "#veryfront/schemas/index.ts";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import {
  getMessageSchema,
  getToolCallSchema,
  getToolResultPartSchema,
} from "#veryfront/agent/schemas/agent.schema.ts";
import {
  getExecutorProviderReplayCheckpointSchema,
  getExecutorToolExposureCheckpointSchema,
} from "#veryfront/agent/hosted/executor-persistence-schema.ts";
import {
  applyProviderReplayCheckpointsToMessages,
  parseServerResolvedProviderReplayCheckpoints,
} from "#veryfront/agent/runtime/provider-replay.ts";
import { getToolCallAdmissionReceiptSchema } from "#veryfront/runtime/tool-call-admission-receipt.ts";
import {
  getRecoveryAdmissionSchema,
  getRecoveryGenerationSchema,
} from "./recovery-admission-schema.ts";
import { getNativeRecoverySourceSchema } from "./native-recovery-source.ts";
import { getNativePhysicalBindingSchema } from "./native-installation-boot.ts";
import { getDurableRunIdentitySchema, snapshotDurableValue } from "./durable-run-home-schema.ts";

const getSnapshotBindingSchema = defineSchema(() =>
  getRecoveryAdmissionSchema().pick({ identity: true, generation: true, sourceBinding: true })
    .strict()
);
const getToolBoundaryBaseSchema = defineSchema((v) =>
  v.object({
    modelMessageId: v.string().min(1).max(256),
    toolName: v.string().min(1).max(256),
    admissionReceipt: getToolCallAdmissionReceiptSchema(),
    input: getJsonValueSchema(),
  }).strict()
);
const getToolBoundarySchema = defineSchema((v) =>
  v.discriminatedUnion("kind", [
    getToolBoundaryBaseSchema().extend({ kind: v.literal("admitted-intent") }).strict(),
    getToolBoundaryBaseSchema().extend({
      kind: v.literal("acknowledged-receipt"),
      result: getToolResultPartSchema().extend({ result: getJsonValueSchema() }).strict(),
      resultEventId: v.string().min(1).max(256),
      acknowledgedExternalSequence: v.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    }).strict(),
  ])
);
export const getRecoveryModelTurnSchema = defineSchema((v) =>
  v.object({
    messageId: v.string().min(1).max(256),
    acknowledgedExternalSequence: v.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    providerReplayCheckpoint: getExecutorProviderReplayCheckpointSchema().optional(),
  }).strict()
);
const getRecoveryMessageSchema = defineSchema(() =>
  getMessageSchema().omit({ metadata: true }).strict()
);
export const getRecoveryContinuationSchema = defineSchema((v) =>
  getAgentPauseCheckpointSchema().extend({
    messages: v.array(getRecoveryMessageSchema()).max(1_000),
  })
);
export const getRecoverySnapshotSchema = defineSchema((v) =>
  v.object({
    version: v.literal(1),
    runtimeContinuation: getRecoveryContinuationSchema().optional(),
    initialHistoryProviderReplayCheckpoints: v.array(getExecutorProviderReplayCheckpointSchema())
      .max(100).optional(),
    initialHistoryMessageIds: v.array(v.string().min(1).max(256)).max(1000).optional(),
    initialHistoryMessageDigests: v.array(v.string().regex(/^[0-9a-f]{64}$/)).max(1000).optional(),
    binding: getSnapshotBindingSchema(),
    acknowledgedEventId: v.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    acknowledgedExternalSequence: v.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    // Runtime credentials and enumerable private metadata are not checkpoint fields.
    messages: v.array(getRecoveryMessageSchema()).max(1_000),
    // Accumulated turns are bounded by serialized checkpoint/record bytes and message grammar.
    modelTurns: v.array(getRecoveryModelTurnSchema()),
    toolExposureCheckpoint: getExecutorToolExposureCheckpointSchema(),
    toolBoundaries: v.array(getToolBoundarySchema()).max(1_000),
  }).strict()
);
/** Native snapshots retain their execution source and physical custody without a release alias. */
export const getNativeRecoverySnapshotSchema = defineSchema((v) =>
  getRecoverySnapshotSchema().omit({ version: true, binding: true }).extend({
    version: v.literal(2),
    detachedFinalText: v.union([
      v.string().max(8 * 1024 * 1024),
      v.object({ breaks: v.array(v.number().int().min(1).max(8 * 1024 * 1024)).max(32768) })
        .strict(),
    ]),
    binding: v.object({
      identity: getDurableRunIdentitySchema(),
      generation: getRecoveryGenerationSchema(),
      source: getNativeRecoverySourceSchema(),
      physicalBinding: getNativePhysicalBindingSchema(),
    }).strict().refine(
      (binding) =>
        binding.identity.projectId === binding.source.projectId &&
        binding.identity.projectId === binding.physicalBinding.projectId &&
        binding.identity.sourceHash === binding.source.manifestHash,
      "Native snapshot source does not match its durable identity",
    ),
  }).strict()
);
export type NativeRecoverySnapshot = InferSchema<
  ReturnType<typeof getNativeRecoverySnapshotSchema>
>;

/** Data validation only; this parser never grants boot, generation or execution authority. */
export function parseNativeRecoverySnapshot(value: unknown): NativeRecoverySnapshot {
  const data = getNativeRecoverySnapshotSchema().parse(snapshotDurableValue(value));
  const temporary = getNativeRecoverySnapshotSchema().parse(snapshotDurableValue(data));
  decodeNativeText(data);
  return validateSnapshotData(data, temporary);
}

export type RecoverySnapshot = InferSchema<ReturnType<typeof getRecoverySnapshotSchema>>;
export type RecoverySnapshotBinding = RecoverySnapshot["binding"];
export type ExecutionRecoverySnapshot = RecoverySnapshot | NativeRecoverySnapshot;

/** Select an explicit wire version; no native-to-release conversion is permitted. */
export function parseExecutionRecoverySnapshot(value: unknown): ExecutionRecoverySnapshot {
  const data = snapshotDurableValue(value);
  if (typeof data === "object" && data !== null && "version" in data && data.version === 2) {
    return parseNativeRecoverySnapshot(data);
  }
  return parseRecoverySnapshot(data);
}

const invalid = () => new Error("Recovery snapshot is inconsistent or unsafe to restore");

/** Data validation only. Disk records, admission receipts and annotations cannot authorize effects. */
export function parseRecoverySnapshot(value: unknown): RecoverySnapshot {
  const dataOnlySnapshot = getRecoverySnapshotSchema().parse(snapshotDurableValue(value));
  // Provider correlation uses private message metadata while validating. Keep
  // those temporary message identities separate from the public parser result.
  const snapshot = getRecoverySnapshotSchema().parse(snapshotDurableValue(dataOnlySnapshot));
  return validateSnapshotData(dataOnlySnapshot, snapshot);
}

type SnapshotData = Omit<RecoverySnapshot, "version" | "binding"> & {
  binding: { identity: RecoverySnapshot["binding"]["identity"] };
};
function validateSnapshotData<T extends SnapshotData>(dataOnlySnapshot: T, snapshot: T): T {
  const history = validateHistory(snapshot);
  const turns = validateModelTurns(snapshot, history);
  const tools = collectTranscriptTools(snapshot, history.historyIds);
  const transcript = separateLocalEffects(snapshot, history.historyIds, turns.replay, tools);
  validateBoundaries(snapshot, turns, tools);
  const continuation = snapshot.runtimeContinuation;
  if (continuation) {
    validatePresentation(snapshot, history.historyIds, continuation);
    const trusted = validateTrustedSkills(snapshot, continuation);
    const overrides = validateSkillOverrides(snapshot, history.historyIds, continuation, trusted);
    validateResponses(continuation, history.historyIds, transcript, overrides);
    const { messages } = history;
    const generatedIds = continuation.runtimeGeneratedMessageIds ?? [];
    if (
      createPrivateSet(generatedIds).size !== generatedIds.length ||
      somePrivateArray(generatedIds, (id) => messages.get(id)?.role !== "user")
    ) throw invalid();
  }
  return dataOnlySnapshot;
}

type Continuation = NonNullable<SnapshotData["runtimeContinuation"]>;
type History = ReturnType<typeof validateHistory>;
type Turns = ReturnType<typeof validateModelTurns>;
type Tools = ReturnType<typeof collectTranscriptTools>;
type Transcript = ReturnType<typeof separateLocalEffects>;
type Entry = Continuation["toolCalls"][number];
const callKey = (messageId: string, toolCallId: string) =>
  `${messageId.length}:${messageId}${toolCallId}`;

function validateHistory(snapshot: SnapshotData) {
  if (
    createPrivateSet(snapshot.toolExposureCheckpoint.loadedToolNames).size !==
      snapshot.toolExposureCheckpoint.loadedToolNames.length
  ) throw invalid();
  if (
    snapshot.runtimeContinuation?.toolExposureCheckpoint &&
    !isDeepStrictEqual(
      snapshot.runtimeContinuation.toolExposureCheckpoint,
      snapshot.toolExposureCheckpoint,
    )
  ) throw invalid();
  const messages = createPrivateMap<string, RecoverySnapshot["messages"][number]>();
  forEachPrivateArray(snapshot.messages, (message) => messages.set(message.id, message));
  if (messages.size !== snapshot.messages.length) throw invalid();
  const historyIds = createPrivateSet(snapshot.initialHistoryMessageIds ?? []);
  if (
    historyIds.size !== (snapshot.initialHistoryMessageIds?.length ?? 0) ||
    (snapshot.initialHistoryMessageDigests?.length ?? 0) !== historyIds.size ||
    somePrivateArray(
      snapshot.initialHistoryMessageIds ?? [],
      (id, index) =>
        snapshot.messages[index]?.id !== id ||
        recoveryHistoryMessageDigest(snapshot.messages[index]!) !==
          snapshot.initialHistoryMessageDigests?.[index],
    )
  ) throw invalid();
  if (
    snapshot.runtimeContinuation &&
    !isDeepStrictEqual(
      mapPrivateArray(
        snapshot.runtimeContinuation.messages,
        ({ id, role, parts }) => ({ id, role, parts }),
      ),
      mapPrivateArray(snapshot.messages, ({ id, role, parts }) => ({ id, role, parts })),
    )
  ) throw invalid();
  const historicalReplay = parseServerResolvedProviderReplayCheckpoints(
    snapshot.initialHistoryProviderReplayCheckpoints ?? [],
  );
  for (let index = 0; index < historicalReplay.length; index++) {
    const checkpoint = historicalReplay[index]!;
    if (
      !historyIds.has(checkpoint.messageId) ||
      messages.get(checkpoint.messageId)?.role !== "assistant"
    ) throw invalid();
  }
  // Replay metadata is accepted only when its provider blocks match the anchored historical transcript.
  applyProviderReplayCheckpointsToMessages(snapshot.messages, historicalReplay);
  return { historyIds, messages };
}

function validateModelTurns(snapshot: SnapshotData, { historyIds, messages }: History) {
  const turnIds = createPrivateSet<string>();
  const turnSequences = createPrivateMap<string, number>();
  const replay: ReturnType<typeof parseServerResolvedProviderReplayCheckpoints> = [];
  let priorSequence = 0;
  for (let turnIndex = 0; turnIndex < snapshot.modelTurns.length; turnIndex++) {
    const turn = snapshot.modelTurns[turnIndex]!;
    if (
      turnIds.has(turn.messageId) || historyIds.has(turn.messageId) ||
      messages.get(turn.messageId)?.role !== "assistant" ||
      turn.acknowledgedExternalSequence > snapshot.acknowledgedExternalSequence ||
      turn.acknowledgedExternalSequence < priorSequence ||
      turn.providerReplayCheckpoint && turn.providerReplayCheckpoint.messageId !== turn.messageId
    ) throw invalid();
    turnIds.add(turn.messageId);
    turnSequences.set(turn.messageId, turn.acknowledgedExternalSequence);
    priorSequence = turn.acknowledgedExternalSequence;
    if (turn.providerReplayCheckpoint) pushPrivateArray(replay, turn.providerReplayCheckpoint);
  }
  validateProviderMetadata(snapshot, messages, replay);
  if (
    somePrivateArray(
      snapshot.messages,
      (message) =>
        message.role === "assistant" && !historyIds.has(message.id) && !turnIds.has(message.id),
    )
  ) throw invalid();
  return { turnIds, turnSequences, replay };
}

function validateProviderMetadata(
  snapshot: SnapshotData,
  messages: History["messages"],
  replay: ReturnType<typeof parseServerResolvedProviderReplayCheckpoints>,
) {
  const parsedReplay = parseServerResolvedProviderReplayCheckpoints(replay);
  if (snapshot.runtimeContinuation?.providerMetadata?.length) {
    applyProviderReplayCheckpointsToMessages(snapshot.messages, parsedReplay);
    const metadataIds = createPrivateSet<string>();
    for (let index = 0; index < snapshot.runtimeContinuation.providerMetadata.length; index++) {
      const entry = snapshot.runtimeContinuation.providerMetadata[index]!;
      const message = messages.get(entry.messageId);
      const expected = message && readAttachedProviderMetadata(message);
      if (
        metadataIds.has(entry.messageId) || expected === undefined ||
        !isDeepStrictEqual(entry.metadata, expected)
      ) throw invalid();
      metadataIds.add(entry.messageId);
    }
  }
}

function collectTranscriptTools(snapshot: SnapshotData, historyIds: Set<string>) {
  const latestCallKeys = createPrivateMap<string, string>();
  const resultMessageIds = createPrivateMap<string, string>();
  const calls = createPrivateMap<string, {
    messageId: string;
    toolName: string;
    input: unknown;
    inputText: unknown;
  }>();
  const results = createPrivateMap<
    string,
    InferSchema<ReturnType<typeof getToolResultPartSchema>>
  >();
  const providerCalls = createPrivateSet<string>();
  const providerResults = createPrivateMap<string, string>();

  type Message = SnapshotData["messages"][number];
  type ToolPart = Message["parts"][number] & { toolCallId: string; toolName: string };
  const recordResult = (message: Message, part: ToolPart) => {
    const key = latestCallKeys.get(part.toolCallId);
    if (
      (message.role !== "assistant" && message.role !== "tool") || !key || results.has(key)
    ) throw invalid();
    results.set(key, getToolResultPartSchema().parse(part));
    resultMessageIds.set(key, message.id);
    if ("providerExecuted" in part && part.providerExecuted === true) {
      providerResults.set(key, part.toolName);
    }
  };
  const recordCall = (message: Message, part: ToolPart) => {
    if (!("args" in part || "input" in part)) return;
    const key = callKey(message.id, part.toolCallId);
    if (message.role !== "assistant" || calls.has(key)) throw invalid();
    const preceding = latestCallKeys.get(part.toolCallId);
    if (preceding && !results.has(preceding)) throw invalid();
    latestCallKeys.set(part.toolCallId, key);
    if ("providerExecuted" in part && part.providerExecuted === true) {
      if (
        !historyIds.has(message.id) &&
        !somePrivateArray(
          snapshot.modelTurns,
          (turn) => turn.messageId === message.id && turn.providerReplayCheckpoint,
        )
      ) throw invalid();
      providerCalls.add(key);
    }
    calls.set(key, {
      messageId: message.id,
      toolName: part.toolName,
      input: "args" in part ? part.args : part.input,
      inputText: "inputText" in part ? part.inputText : undefined,
    });
  };
  for (let messageIndex = 0; messageIndex < snapshot.messages.length; messageIndex++) {
    const message = snapshot.messages[messageIndex]!;
    for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
      const part = message.parts[partIndex]!;
      if (!("toolCallId" in part) || !("toolName" in part)) continue;
      if (part.type === "tool-result") recordResult(message, part);
      else recordCall(message, part);
    }
  }
  return { calls, results, resultMessageIds, providerCalls, providerResults };
}

function separateLocalEffects(
  snapshot: SnapshotData,
  historyIds: Set<string>,
  replay: Turns["replay"],
  { calls, results, resultMessageIds, providerCalls, providerResults }: Tools,
) {
  // Keep the original full transcript facts. History and provider-owned calls
  // are excluded from local effect admission below, but may still be present
  // in native response bookkeeping.
  const transcriptCalls = copyPrivateMap(calls);
  const transcriptResults = copyPrivateMap(results);
  for (const [id, call] of calls) {
    if (!historyIds.has(call.messageId)) continue;
    if (!historyIds.has(resultMessageIds.get(id) ?? "") || !results.has(id)) throw invalid();
    calls.delete(id);
    results.delete(id);
    providerCalls.delete(id);
    providerResults.delete(id);
  }
  if (providerCalls.size || providerResults.size) {
    // Reuse the runtime's exact provider-block/transcript correlation before
    // excluding provider-owned effects from local dispatch admission coverage.
    applyProviderReplayCheckpointsToMessages(
      snapshot.messages,
      parseServerResolvedProviderReplayCheckpoints(replay),
    );
    for (const id of providerCalls) {
      const call = calls.get(id);
      if (!call || providerResults.get(id) !== call.toolName) throw invalid();
      calls.delete(id);
      results.delete(id);
      providerResults.delete(id);
    }
    if (providerResults.size) throw invalid();
  }
  return { transcriptCalls, transcriptResults };
}

function validateBoundaries(
  snapshot: SnapshotData,
  { turnIds, turnSequences }: Turns,
  { calls, results }: Tools,
) {
  const { identity } = snapshot.binding;
  const coveredCalls = createPrivateSet<string>();
  const occurrences = createPrivateSet<string>();
  const acknowledgedEventIds = createPrivateSet<string>();
  const publicToolCallIds = createPrivateSet<string>();
  for (let boundaryIndex = 0; boundaryIndex < snapshot.toolBoundaries.length; boundaryIndex++) {
    const boundary = snapshot.toolBoundaries[boundaryIndex]!;
    const receipt = boundary.admissionReceipt;
    if (
      occurrences.has(receipt.occurrenceId) || receipt.projectId !== identity.projectId ||
      receipt.runId !== identity.canonicalRunId || !turnIds.has(boundary.modelMessageId) ||
      publicToolCallIds.has(receipt.publicToolCallId) ||
      receipt.startEventId === receipt.admissionEventId ||
      acknowledgedEventIds.has(receipt.startEventId) ||
      acknowledgedEventIds.has(receipt.admissionEventId)
    ) throw invalid();
    occurrences.add(receipt.occurrenceId);
    publicToolCallIds.add(receipt.publicToolCallId);
    acknowledgedEventIds.add(receipt.startEventId);
    acknowledgedEventIds.add(receipt.admissionEventId);
    const key = callKey(boundary.modelMessageId, receipt.toolCallId);
    const call = calls.get(key);
    if (
      !call || call.messageId !== boundary.modelMessageId || call.toolName !== boundary.toolName ||
      !isDeepStrictEqual(call.input, boundary.input) ||
      coveredCalls.has(key)
    ) throw invalid();
    coveredCalls.add(key);
    if (boundary.kind === "acknowledged-receipt") {
      if (
        boundary.result.toolCallId !== receipt.toolCallId ||
        boundary.result.toolName !== boundary.toolName ||
        acknowledgedEventIds.has(boundary.resultEventId) ||
        boundary.resultEventId === receipt.admissionEventId ||
        boundary.resultEventId === receipt.startEventId ||
        boundary.acknowledgedExternalSequence <=
          (turnSequences.get(boundary.modelMessageId) ?? 0) ||
        boundary.acknowledgedExternalSequence > snapshot.acknowledgedExternalSequence ||
        !isDeepStrictEqual(results.get(key), boundary.result)
      ) throw invalid();
      acknowledgedEventIds.add(boundary.resultEventId);
      results.delete(key);
    }
  }
  if (coveredCalls.size !== calls.size || results.size !== 0) throw invalid();
}

function validatePresentation(
  snapshot: SnapshotData,
  historyIds: Set<string>,
  continuation: Continuation,
) {
  // Native interrupted-step recovery can retain a prior presentation or join
  // its recorded prefix with the next assistant text. Runtime bootstrap and
  // resumed tool messages can also follow the last presented model output.
  // Require source-backed text without assuming every assistant is a model
  // step or deriving independent step/budget state from transcript length.
  const assistantTexts = mapPrivateArray(
    filterPrivateArray(
      snapshot.messages,
      (message) => message.role === "assistant" && !historyIds.has(message.id),
    ),
    (message) => getTextFromMemoryParts(message.parts),
  );
  const presentations = createPrivateSet(assistantTexts);
  presentations.add("");
  const recoveryText = continuation.interruptedLocalToolBatchRecoveryText;
  if (recoveryText !== undefined) {
    if (
      !continuation.recoveredInterruptedLocalToolBatch ||
      !somePrivateArray(assistantTexts, (text) => text === recoveryText)
    ) throw invalid();
    presentations.add(recoveryText + (assistantTexts[assistantTexts.length - 1] ?? ""));
  }
  if (!presentations.has(continuation.latestAssistantText)) throw invalid();
}
const refKey = (messageId: string, partIndex: number) =>
  `${messageId.length}:${messageId}:${partIndex}`;

function validateTrustedSkills(snapshot: SnapshotData, continuation: Continuation) {
  const trustedIds = continuation.trustedSkillLoadResultIds ?? [];
  if (createPrivateSet(trustedIds).size !== trustedIds.length) throw invalid();
  const trustedRefs = continuation.trustedSkillLoadResultRefs ?? [];
  const trustedRefKeys = createPrivateSet(
    mapPrivateArray(trustedRefs, (ref) => refKey(ref.messageId, ref.partIndex)),
  );
  if (trustedRefKeys.size !== trustedRefs.length) throw invalid();
  if (trustedIds.length || trustedRefs.length) {
    // Reuse the runtime's own eligibility checks for unique successful skill
    // activation results instead of inventing a second result-shape policy.
    const eligibleRefs = getEligiblePauseCheckpointSkillLoadResultRefs(
      snapshot.messages,
      trustedIds,
      trustedRefs,
    );
    const eligibleIds = createPrivateSet(mapPrivateArray(eligibleRefs, (ref) => ref.toolCallId));
    if (somePrivateArray(trustedIds, (id) => !eligibleIds.has(id))) throw invalid();
    if (
      somePrivateArray(
        trustedRefs,
        (ref) =>
          !somePrivateArray(
            eligibleRefs,
            (eligible) =>
              eligible.messageIndex === ref.messageIndex &&
              eligible.messageId === ref.messageId && eligible.partIndex === ref.partIndex &&
              eligible.toolCallId === ref.toolCallId,
          ),
      )
    ) throw invalid();
  }
  const trustedIdSet = createPrivateSet(trustedIds);
  return { trustedIdSet, trustedRefKeys };
}

function validateSkillOverrides(
  snapshot: SnapshotData,
  historyIds: Set<string>,
  continuation: Continuation,
  { trustedIdSet, trustedRefKeys }: ReturnType<typeof validateTrustedSkills>,
) {
  const overridesAtResult = createPrivateMap<string, SkillDelegationOverrides | undefined>();
  const overrideCallKeys = createPrivateMap<string, string>();
  let activeOverrides: SkillDelegationOverrides | undefined;
  let reachedCurrentRun = false;
  const visitPart = (message: SnapshotData["messages"][number], partIndex: number) => {
    const part = message.parts[partIndex]!;
    if (!("toolCallId" in part)) return;
    if ("args" in part || "input" in part) {
      overrideCallKeys.set(part.toolCallId, callKey(message.id, part.toolCallId));
    }
    if (part.type !== "tool-result" || !("result" in part)) return;
    const key = overrideCallKeys.get(part.toolCallId);
    if (!key) throw invalid();
    overridesAtResult.set(key, activeOverrides);
    if (
      trustedIdSet.has(part.toolCallId) || trustedRefKeys.has(refKey(message.id, partIndex))
    ) {
      activeOverrides = extractSkillDelegationOverrides(getSkillActivationResult(part.result));
    }
  };
  for (let messageIndex = 0; messageIndex < snapshot.messages.length; messageIndex++) {
    const message = snapshot.messages[messageIndex]!;
    if (!historyIds.has(message.id) && !reachedCurrentRun) {
      // Native hydration restores history capabilities, never its delegation
      // policy. Only activations executed during this run may set that policy.
      activeOverrides = undefined;
      reachedCurrentRun = true;
    }
    for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
      visitPart(message, partIndex);
    }
  }
  if (
    !isDeepStrictEqual(
      continuation.activeSkillDelegationOverrides,
      reachedCurrentRun ? activeOverrides : undefined,
    )
  ) throw invalid();
  return { activeOverrides, overridesAtResult };
}

function responseKey(
  entry: Entry,
  transcriptCalls: Transcript["transcriptCalls"],
  historyIds: Set<string>,
  responseCallKeys: Set<string>,
) {
  // Native response bookkeeping accumulates calls in execution order. The
  // provider may reuse an ID in another model turn, never within one turn.

  let historyKey: string | undefined;
  let hasCurrentCall = false;
  for (const [key, candidate] of transcriptCalls) {
    if (key !== callKey(candidate.messageId, entry.id)) continue;
    if (historyIds.has(candidate.messageId)) {
      if (!responseCallKeys.has(key)) historyKey ??= key;
    } else {
      hasCurrentCall = true;
      if (!responseCallKeys.has(key)) return key;
    }
  }
  // Never fall back to history after consuming a current-run occurrence.
  return hasCurrentCall ? undefined : historyKey;
}

function validateResponses(
  continuation: Continuation,
  historyIds: Set<string>,
  { transcriptCalls, transcriptResults }: Transcript,
  { activeOverrides, overridesAtResult }: ReturnType<typeof validateSkillOverrides>,
) {
  const responseCallKeys = createPrivateSet<string>();
  for (let entryIndex = 0; entryIndex < continuation.toolCalls.length; entryIndex++) {
    const entry = continuation.toolCalls[entryIndex]!;
    const key = responseKey(entry, transcriptCalls, historyIds, responseCallKeys);
    const call = key ? transcriptCalls.get(key) : undefined;
    const result = key ? transcriptResults.get(key) : undefined;
    if (
      !key || !call || entry.name !== call.toolName ||
      entry.inputText !== call.inputText
    ) throw invalid();
    if (!isDeepStrictEqual(entry.args, call.input)) {
      const input = getToolCallSchema().pick({ args: true }).safeParse({ args: call.input });
      if (
        !input.success ||
        !isDeepStrictEqual(
          entry.args,
          applySkillDelegationOverridesToToolInput(
            call.toolName,
            input.data.args,
            overridesAtResult.has(key) ? overridesAtResult.get(key) : activeOverrides,
          ),
        )
      ) throw invalid();
    }
    responseCallKeys.add(key);
    validateResponseResult(entry, result);
  }
}

function validateResponseResult(
  entry: Entry,
  result: InferSchema<ReturnType<typeof getToolResultPartSchema>> | undefined,
) {
  if (!result) {
    if (
      (entry.status !== "pending" && entry.status !== "executing") ||
      entry.result !== undefined || entry.error !== undefined
    ) throw invalid();
    return;
  }
  const error = getToolResultError(result.result);
  if (error === undefined) {
    if (
      entry.status !== "completed" || entry.error !== undefined ||
      !isDeepStrictEqual(entry.result, result.result)
    ) throw invalid();
  } else if (
    entry.status !== "error" || entry.error !== error ||
    (entry.result !== undefined && !isDeepStrictEqual(entry.result, result.result))
  ) throw invalid();
}

/** Fail closed until an unresolved intent has a separately verified durable effect receipt. */
export function validateRecoverySnapshotForRestore(
  value: unknown,
  expectedBinding: RecoverySnapshotBinding,
): RecoverySnapshot {
  const snapshot = parseRecoverySnapshot(value);
  const expected = getSnapshotBindingSchema().parse(expectedBinding);
  if (!isDeepStrictEqual(snapshot.binding, expected)) throw invalid();
  return validateSnapshotRestorability(snapshot);
}

/** Native binding remains exact; predecessor generation selection belongs to the owner. */
export function validateNativeRecoverySnapshotForRestore(
  value: unknown,
  expectedBinding: NativeRecoverySnapshot["binding"],
): NativeRecoverySnapshot {
  const snapshot = parseNativeRecoverySnapshot(value);
  if (!isDeepStrictEqual(snapshot.binding, expectedBinding)) throw invalid();
  return validateSnapshotRestorability(snapshot);
}

function validateSnapshotRestorability<T extends ExecutionRecoverySnapshot>(snapshot: T): T {
  if (
    somePrivateArray(snapshot.toolBoundaries, (boundary) => boundary.kind === "admitted-intent")
  ) {
    throw invalid();
  }
  const replay = flatMapPrivateArray(
    snapshot.modelTurns,
    (turn) => turn.providerReplayCheckpoint ? [turn.providerReplayCheckpoint] : [],
  );
  applyProviderReplayCheckpointsToMessages(
    snapshot.messages,
    parseServerResolvedProviderReplayCheckpoints(
      snapshot.initialHistoryProviderReplayCheckpoints ?? [],
    ),
  );
  // Existing runtime checks reconstructibility and exact transcript/provider continuity.
  applyProviderReplayCheckpointsToMessages(
    snapshot.messages,
    parseServerResolvedProviderReplayCheckpoints(replay),
  );
  restoreTrustedSkillLoadResultsFromPauseCheckpoint(
    snapshot.messages,
    snapshot.runtimeContinuation?.trustedSkillLoadResultIds,
    snapshot.runtimeContinuation?.trustedSkillLoadResultRefs,
  );
  return snapshot;
}
