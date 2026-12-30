import {
  assertProviderFetchablePayloadFileUrls,
  isGeminiFileUri,
  isImageFileInput,
  jsonValuesEqual,
  type ModelRuntimeCallOptions,
  type ModelRuntimePromptMessage,
  type ModelRuntimeToolDefinition,
  type PayloadFileUrlReader,
  readInlineFileData,
  readRecord,
  readRemoteFileUrl,
  type RemoteFileUrlPolicy,
  type RuntimeReasoningOption,
  unsupportedFileInputError,
  unwrapToolInputSchema,
} from "veryfront/internal/provider/shared";
import {
  createGoogleToolCallCorrelationRegistry,
  GOOGLE_CODE_EXECUTION_TOOL_NAME,
  googleCodeExecutionInput,
  googleCodeExecutionOutput,
  readGoogleCodeExecutionResult,
  readGoogleExecutableCode,
  readGooglePartDataField,
} from "./google-content-parts.ts";
import { readGoogleRawAssistantReplay } from "./google-thought-signatures.ts";

const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;

export interface OpenAICompatibleLanguageOptions extends ModelRuntimeCallOptions {
  requestLabels?: Record<string, string>;
  googleCachedContent?: string;
  googleSafetySettings?: ReadonlyArray<{
    category: string;
    threshold: string;
  }>;
}

/** @deprecated Import `ModelRuntimeToolDefinition` from `veryfront/internal/provider/shared` instead. */
export type RuntimeToolDefinition = ModelRuntimeToolDefinition;

type WarningCollector = {
  push(warning: {
    type: "unsupported-setting" | "other";
    setting?: string;
    details?: string;
    provider: string;
  }): void;
  drain(): Array<{
    type: "unsupported-setting" | "other";
    setting?: string;
    details?: string;
    provider: string;
  }>;
};

type GoogleCompatibleContent = {
  role: "user" | "model";
  parts: readonly Record<string, unknown>[];
};

type GoogleCompatibleRequest = {
  contents: GoogleCompatibleContent[];
  systemInstruction?: {
    parts: Array<{ text: string }>;
  };
  tools?: Array<Record<string, unknown>>;
  toolConfig?: {
    functionCallingConfig: Record<string, unknown>;
  };
  generationConfig?: Record<string, unknown>;
  [key: string]: unknown;
};

function defineGoogleProviderOption(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  objectDefineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function mergeGoogleProviderOptions(
  target: GoogleCompatibleRequest,
  providerOptions: Record<string, unknown>,
): void {
  const optionNames = objectKeys(providerOptions);
  for (let index = 0; index < optionNames.length; index++) {
    const optionName = optionNames[index]!;
    const descriptor = objectGetOwnPropertyDescriptor(providerOptions, optionName);
    if (!descriptor || !descriptor.enumerable || !objectHasOwn(descriptor, "value")) continue;
    defineGoogleProviderOption(target, optionName, descriptor.value);
  }
}

function readGoogleProviderBucketInto(
  output: Record<string, unknown>,
  bucket: Record<string, unknown>,
  providerName: string,
): void {
  let keys: string[];
  try {
    keys = objectKeys(bucket);
  } catch {
    throw new TypeError(`Provider options for "${providerName}" could not be enumerated`);
  }
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const optionName = keys[keyIndex]!;
    let optionDescriptor: PropertyDescriptor | undefined;
    try {
      optionDescriptor = objectGetOwnPropertyDescriptor(bucket, optionName);
    } catch {
      throw new TypeError(`Provider options for "${providerName}" could not be enumerated`);
    }
    if (
      !optionDescriptor || !optionDescriptor.enumerable ||
      !objectHasOwn(optionDescriptor, "value")
    ) {
      continue;
    }
    defineGoogleProviderOption(output, optionName, optionDescriptor.value);
  }
}

function readGoogleProviderOptions(
  providerOptions: Record<string, unknown> | undefined,
  ...providerNames: string[]
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  if (!providerOptions) return output;

  for (let providerIndex = 0; providerIndex < providerNames.length; providerIndex++) {
    const providerName = providerNames[providerIndex]!;
    let bucketDescriptor: PropertyDescriptor | undefined;
    try {
      bucketDescriptor = objectGetOwnPropertyDescriptor(providerOptions, providerName);
    } catch {
      throw new TypeError(`Provider options for "${providerName}" could not be read`);
    }
    if (!bucketDescriptor) continue;
    if (!objectHasOwn(bucketDescriptor, "value")) {
      throw new TypeError(`Provider options for "${providerName}" must be a data property`);
    }
    const bucket = bucketDescriptor.value;
    if (!bucket || typeof bucket !== "object" || arrayIsArray(bucket)) continue;

    readGoogleProviderBucketInto(output, bucket as Record<string, unknown>, providerName);
  }

  return output;
}

type CanonicalProviderCall = {
  id: string;
  name: string;
  input: unknown;
};

type CanonicalProviderResult = {
  id: string;
  name: string;
  result: unknown;
  isError: boolean;
};

type GoogleToolEventKind =
  | "ordinary-call"
  | "provider-call"
  | "provider-result";

type GoogleToolEvent = {
  kind: GoogleToolEventKind;
  id: string;
};

type GoogleRawToolHistory = {
  ordinaryCalls: CanonicalProviderCall[];
  legacyOrdinaryCalls: CanonicalProviderCall[];
  providerCalls: CanonicalProviderCall[];
  providerResults: CanonicalProviderResult[];
  toolEvents: GoogleToolEvent[];
  legacyToolEvents: GoogleToolEvent[];
};

function invalidGoogleProviderHistory(): TypeError {
  return new TypeError(
    "Google raw assistant metadata did not match canonical provider tool history",
  );
}

function readGoogleRawFunctionCall(part: Record<string, unknown>) {
  const functionCall = readRecord(part.functionCall);
  const functionCallArgs = functionCall?.args === undefined ? {} : readRecord(functionCall.args);
  if (
    !functionCall ||
    typeof functionCall.name !== "string" ||
    !functionCallArgs
  ) {
    throw invalidGoogleProviderHistory();
  }
  const providerId = typeof functionCall.id === "string" ? functionCall.id : undefined;
  return {
    functionCall: functionCall as Record<string, unknown> & { name: string },
    functionCallArgs,
    providerId,
  };
}

function readGoogleRawToolHistory(
  rawAssistantParts: readonly Record<string, unknown>[],
  rawAssistantPartIndexes: readonly number[],
  toolCallScope?: string,
): GoogleRawToolHistory {
  const registry = createGoogleToolCallCorrelationRegistry(toolCallScope);
  const ordinaryCalls: CanonicalProviderCall[] = [];
  const legacyOrdinaryCalls: CanonicalProviderCall[] = [];
  const providerCalls: CanonicalProviderCall[] = [];
  const providerResults: CanonicalProviderResult[] = [];
  const toolEvents: GoogleToolEvent[] = [];
  const legacyToolEvents: GoogleToolEvent[] = [];
  let anonymousFunctionCallIndex = 0;

  for (let partIndex = 0; partIndex < rawAssistantParts.length; partIndex += 1) {
    const part = rawAssistantParts[partIndex];
    if (part === undefined) {
      throw invalidGoogleProviderHistory();
    }
    const dataField = readGooglePartDataField(part);
    if (dataField === "functionCall") {
      const { functionCall, functionCallArgs, providerId } = readGoogleRawFunctionCall(part);
      const id = registry.registerFunctionCall(
        rawAssistantPartIndexes[partIndex] ?? partIndex,
        providerId,
      );
      // Histories persisted before raw-position ids used the anonymous-call
      // occurrence instead. Build both complete projections so validation
      // cannot accept a mixture that no implementation ever emitted.
      const legacyId = providerId === undefined && toolCallScope === undefined
        ? `tool-${anonymousFunctionCallIndex++}`
        : id;
      const call = {
        name: functionCall.name,
        input: functionCallArgs,
      };
      ordinaryCalls.push({ id, ...call });
      legacyOrdinaryCalls.push({ id: legacyId, ...call });
      toolEvents.push({ kind: "ordinary-call", id });
      legacyToolEvents.push({ kind: "ordinary-call", id: legacyId });
      continue;
    }
    if (dataField === "executableCode") {
      const executableCode = readGoogleExecutableCode(part.executableCode);
      const id = registry.registerCodeExecution(executableCode.providerId);
      providerCalls.push({
        id,
        name: GOOGLE_CODE_EXECUTION_TOOL_NAME,
        input: googleCodeExecutionInput(executableCode),
      });
      toolEvents.push({ kind: "provider-call", id });
      legacyToolEvents.push({ kind: "provider-call", id });
      continue;
    }
    if (dataField !== "codeExecutionResult") {
      continue;
    }

    const result = readGoogleCodeExecutionResult(part.codeExecutionResult);
    const id = registry.resolveCodeExecutionResult(result.providerId);
    providerResults.push({
      id,
      name: GOOGLE_CODE_EXECUTION_TOOL_NAME,
      result: googleCodeExecutionOutput(result),
      isError: result.isError,
    });
    toolEvents.push({ kind: "provider-result", id });
    legacyToolEvents.push({ kind: "provider-result", id });
  }
  registry.assertSettled();
  return {
    ordinaryCalls,
    legacyOrdinaryCalls,
    providerCalls,
    providerResults,
    toolEvents,
    legacyToolEvents,
  };
}

function callsMatch(
  left: CanonicalProviderCall,
  right: CanonicalProviderCall,
): boolean {
  return left.id === right.id &&
    left.name === right.name &&
    jsonValuesEqual(left.input, right.input, true);
}

function resultsMatch(
  left: CanonicalProviderResult,
  right: CanonicalProviderResult,
): boolean {
  return left.id === right.id &&
    left.name === right.name &&
    left.isError === right.isError &&
    jsonValuesEqual(left.result, right.result);
}

function orderedProjectionMatches<T extends object>(
  left: readonly T[],
  right: readonly T[],
  entryMatches: (left: T, right: T) => boolean,
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const entry = left[index];
    const matchingEntry = right[index];
    if (
      entry === undefined ||
      matchingEntry === undefined ||
      !entryMatches(entry, matchingEntry)
    ) {
      return false;
    }
  }
  return true;
}

function rejectDuplicateIds(
  entries: readonly { id: string }[],
): void {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) {
      throw invalidGoogleProviderHistory();
    }
    ids.add(entry.id);
  }
}

function survivingToolEvents(
  events: readonly GoogleToolEvent[],
  activeKinds: ReadonlySet<GoogleToolEventKind>,
): GoogleToolEvent[] {
  const surviving: GoogleToolEvent[] = [];
  for (const event of events) {
    if (activeKinds.has(event.kind)) {
      surviving.push(event);
    }
  }
  return surviving;
}

function recordGoogleContentCallId(
  ids: Set<string>,
  part: { readonly toolCallId: string },
): void {
  if (ids.has(part.toolCallId)) throw invalidGoogleProviderHistory();
  ids.add(part.toolCallId);
}

function readGoogleCanonicalContentHistory(
  message: Extract<ModelRuntimePromptMessage, { readonly role: "assistant" }>,
) {
  const contentProviderCalls: CanonicalProviderCall[] = [];
  const ordinaryCalls: CanonicalProviderCall[] = [];
  const providerResults: CanonicalProviderResult[] = [];
  const contentToolEvents: GoogleToolEvent[] = [];
  const contentCallIds = new Set<string>();
  for (const part of message.content) {
    if (part.type === "tool-call") {
      recordGoogleContentCallId(contentCallIds, part);
      const call = {
        id: part.toolCallId,
        name: part.toolName,
        input: part.input,
      };
      const callKind = part.providerExecuted === true ? "provider" : "ordinary";
      (callKind === "provider" ? contentProviderCalls : ordinaryCalls).push(call);
      contentToolEvents.push({
        kind: callKind === "provider" ? "provider-call" : "ordinary-call",
        id: call.id,
      });
      continue;
    }
    if (part.type !== "tool-result" || part.providerExecuted !== true) {
      continue;
    }
    providerResults.push({
      id: part.toolCallId,
      name: part.toolName,
      result: part.result,
      isError: part.isError === true,
    });
    contentToolEvents.push({
      kind: "provider-result",
      id: part.toolCallId,
    });
  }
  rejectDuplicateIds(providerResults);
  return { contentProviderCalls, ordinaryCalls, providerResults, contentToolEvents };
}

function selectGoogleCanonicalProviderCalls(
  providerToolCalls: CanonicalProviderCall[],
  contentProviderCalls: CanonicalProviderCall[],
): CanonicalProviderCall[] {
  let canonicalProviderCalls: CanonicalProviderCall[];
  if (providerToolCalls.length > 0 && contentProviderCalls.length > 0) {
    if (
      !orderedProjectionMatches(
        providerToolCalls,
        contentProviderCalls,
        callsMatch,
      )
    ) {
      throw invalidGoogleProviderHistory();
    }
    // `providerToolCalls` is the historical message-level projection of the
    // same provider-executed content. Validate both sources above, but compare
    // the replay only once.
    canonicalProviderCalls = providerToolCalls;
  } else {
    canonicalProviderCalls = providerToolCalls.length > 0
      ? providerToolCalls
      : contentProviderCalls;
  }
  return canonicalProviderCalls;
}

function validateGoogleToolReplay(
  message: Extract<ModelRuntimePromptMessage, { readonly role: "assistant" }>,
  rawAssistantParts: readonly Record<string, unknown>[],
  rawAssistantPartIndexes: readonly number[],
  toolCallScope?: string,
): void {
  const providerToolCalls = (message.providerToolCalls ?? []).map((call) => ({
    id: call.toolCallId,
    name: call.toolName,
    input: call.input,
  }));
  rejectDuplicateIds(providerToolCalls);

  const { contentProviderCalls, ordinaryCalls, providerResults, contentToolEvents } =
    readGoogleCanonicalContentHistory(message);

  const canonicalProviderCalls = selectGoogleCanonicalProviderCalls(
    providerToolCalls,
    contentProviderCalls,
  );
  rejectDuplicateIds([...ordinaryCalls, ...canonicalProviderCalls]);

  let rawHistory: GoogleRawToolHistory;
  try {
    rawHistory = readGoogleRawToolHistory(
      rawAssistantParts,
      rawAssistantPartIndexes,
      toolCallScope,
    );
  } catch {
    throw invalidGoogleProviderHistory();
  }

  // Exact wire history may outlive an absent canonical projection, for example
  // after compaction. Once any projection survives, however, it must correlate
  // one-for-one and in occurrence order; maps or sets would silently accept
  // reordered or duplicated calls/results.
  if (
    canonicalProviderCalls.length > 0 &&
    !orderedProjectionMatches(
      rawHistory.providerCalls,
      canonicalProviderCalls,
      callsMatch,
    )
  ) {
    throw invalidGoogleProviderHistory();
  }
  if (
    providerResults.length > 0 &&
    !orderedProjectionMatches(
      rawHistory.providerResults,
      providerResults,
      resultsMatch,
    )
  ) {
    throw invalidGoogleProviderHistory();
  }
  const activeContentEventKinds = new Set<GoogleToolEventKind>();
  if (ordinaryCalls.length > 0) {
    activeContentEventKinds.add("ordinary-call");
  }
  if (contentProviderCalls.length > 0) {
    activeContentEventKinds.add("provider-call");
  }
  if (providerResults.length > 0) {
    activeContentEventKinds.add("provider-result");
  }
  const currentRawSurvivingEvents = survivingToolEvents(
    rawHistory.toolEvents,
    activeContentEventKinds,
  );
  const legacyRawSurvivingEvents = survivingToolEvents(
    rawHistory.legacyToolEvents,
    activeContentEventKinds,
  );
  const canonicalSurvivingEvents = survivingToolEvents(
    contentToolEvents,
    activeContentEventKinds,
  );
  const currentIdsMatch = (
    ordinaryCalls.length === 0 ||
    orderedProjectionMatches(rawHistory.ordinaryCalls, ordinaryCalls, callsMatch)
  ) &&
    orderedProjectionMatches(
      currentRawSurvivingEvents,
      canonicalSurvivingEvents,
      (left, right) => left.kind === right.kind && left.id === right.id,
    );
  const legacyIdsMatch = (
    ordinaryCalls.length === 0 ||
    orderedProjectionMatches(
      rawHistory.legacyOrdinaryCalls,
      ordinaryCalls,
      callsMatch,
    )
  ) &&
    orderedProjectionMatches(
      legacyRawSurvivingEvents,
      canonicalSurvivingEvents,
      (left, right) => left.kind === right.kind && left.id === right.id,
    );
  if (!currentIdsMatch && !legacyIdsMatch) {
    throw invalidGoogleProviderHistory();
  }
}

function toGoogleAssistantContent(
  message: Extract<ModelRuntimePromptMessage, { readonly role: "assistant" }>,
): GoogleCompatibleContent {
  const rawAssistantReplay = readGoogleRawAssistantReplay(message.providerMetadata);
  if (rawAssistantReplay) {
    validateGoogleToolReplay(
      message,
      rawAssistantReplay.parts,
      rawAssistantReplay.partIndexes,
      rawAssistantReplay.toolCallScope,
    );
    return { role: "model", parts: rawAssistantReplay.parts };
  }

  const parts: Array<Record<string, unknown>> = [];
  for (const part of message.content) {
    if (part.type === "text") {
      parts.push({ text: part.text });
      continue;
    }
    if (part.type === "reasoning") {
      continue;
    }
    if (part.type === "tool-result") {
      throw new TypeError(
        "Google provider-executed assistant tool results require exact raw replay metadata",
      );
    }
    if (part.providerExecuted === true) {
      throw new TypeError(
        "Google provider-executed assistant tool calls require exact raw replay metadata",
      );
    }
    parts.push({
      functionCall: {
        id: part.toolCallId,
        name: part.toolName,
        args: part.input,
      },
    });
  }
  return { role: "model", parts };
}

function toGoogleContents(
  prompt: readonly ModelRuntimePromptMessage[],
  fileUrlPolicy: RemoteFileUrlPolicy,
): {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: GoogleCompatibleContent[];
} {
  const systemParts: string[] = [];
  const contents: GoogleCompatibleContent[] = [];

  for (const message of prompt) {
    switch (message.role) {
      case "system":
        if (message.content.length > 0) {
          systemParts.push(message.content);
        }
        break;
      case "user":
        contents.push({
          role: "user",
          parts: toGoogleUserParts(message.content, fileUrlPolicy),
        });
        break;
      case "assistant": {
        const content = toGoogleAssistantContent(message);
        contents.push(content);
        break;
      }
      case "tool":
        contents.push({
          role: "user",
          parts: message.content.map((part) => ({
            functionResponse: {
              id: part.toolCallId,
              name: part.toolName,
              response: {
                result: part.output.value,
              },
            },
          })),
        });
        break;
    }
  }

  return {
    ...(systemParts.length > 0
      ? { systemInstruction: { parts: systemParts.map((text) => ({ text })) } }
      : {}),
    contents,
  };
}

/**
 * Inline types Gemini reads, besides images, audio, video, `text/*`, and
 * `+json`/`+xml` types.
 * Other types, such as archives, fail before inference.
 */
const GOOGLE_INLINE_DOCUMENT_TYPES: ReadonlySet<string> = new Set([
  "application/pdf",
  "application/json",
  "application/xml",
  "application/rtf",
  "application/javascript",
  "application/x-javascript",
  "application/x-python",
  "application/x-typescript",
  "application/typescript",
  "application/yaml",
  "application/x-yaml",
]);

function isGoogleInlineMediaType(mimeType: string): boolean {
  return /^(image|audio|video|text)\//.test(mimeType) || /\+(json|xml)$/.test(mimeType) ||
    GOOGLE_INLINE_DOCUMENT_TYPES.has(mimeType);
}

function toGoogleUserParts(
  parts: Extract<ModelRuntimePromptMessage, { readonly role: "user" }>["content"],
  fileUrlPolicy: RemoteFileUrlPolicy,
): Array<Record<string, unknown>> {
  const content: Array<Record<string, unknown>> = [];

  for (const part of parts) {
    if (part.type === "text") {
      if (part.text.length > 0) {
        content.push({ text: part.text });
      }
      continue;
    }

    const mimeType = part.mediaType.toLowerCase();
    const data = readInlineFileData(part);
    if (data !== undefined) {
      if (!isGoogleInlineMediaType(mimeType)) {
        throw unsupportedFileInputError(
          "Google",
          part,
          "Send a supported type such as an image, audio, video, PDF, or text file.",
        );
      }
      content.push({ inlineData: { mimeType, data } });
    } else if (isGeminiFileUri(part.url)) {
      content.push({ fileData: { mimeType, fileUri: part.url } });
    } else if (isImageFileInput(part)) {
      content.push({
        fileData: { mimeType, fileUri: readRemoteFileUrl("Google", part, fileUrlPolicy) },
      });
    } else {
      throw unsupportedFileInputError(
        "Google",
        part,
        "Send non-image files as inline data, for example with fileFromBytes, or as a Gemini Files API URI.",
      );
    }
  }

  return content;
}

const GOOGLE_CODE_EXECUTION_TOOL_ID = "google.code_execution";
const GOOGLE_SEARCH_TOOL_ID = "google.google_search";
const GOOGLE_SEARCH_TOOL_NAME = "google_search";
const GOOGLE_SEARCH_ARGUMENT_KEYS = new Set(["searchTypes", "timeRangeFilter"]);
const GOOGLE_SEARCH_TYPE_KEYS = new Set(["webSearch", "imageSearch"]);
const GOOGLE_TIME_RANGE_KEYS = new Set(["startTime", "endTime"]);
const RFC_3339_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  subject: string,
): void {
  if (objectKeys(record).some((key) => !allowedKeys.has(key))) {
    throw new TypeError(`${subject} contained an unsupported field`);
  }
}

function readEmptyGoogleToolObject(value: unknown, subject: string): Record<string, never> {
  const record = readRecord(value);
  if (!record || objectKeys(record).length > 0) {
    throw new TypeError(`${subject} must be an empty object`);
  }
  return {};
}

function readGoogleTimestamp(value: unknown, subject: string): string {
  const timestamp = typeof value === "string" ? value : undefined;
  const match = timestamp === undefined ? null : RFC_3339_TIMESTAMP.exec(timestamp);
  if (!match || timestamp === undefined) {
    throw new TypeError(`${subject} must be an RFC 3339 timestamp`);
  }
  const [
    ,
    yearText,
    monthText,
    dayText,
    hourText,
    minuteText,
    secondText,
    offsetHourText,
    offsetMinuteText,
  ] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const offsetHour = offsetHourText === undefined ? 0 : Number(offsetHourText);
  const offsetMinute = offsetMinuteText === undefined ? 0 : Number(offsetMinuteText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ][month - 1];
  if (
    year < 1 ||
    daysInMonth === undefined ||
    day < 1 ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59 ||
    !Number.isFinite(Date.parse(timestamp))
  ) {
    throw new TypeError(`${subject} must be an RFC 3339 timestamp`);
  }
  return timestamp;
}

function readGoogleSearchTypes(value: unknown): Record<string, unknown> {
  const searchTypes = readRecord(value);
  if (!searchTypes) {
    throw new TypeError("google.google_search searchTypes must be an object");
  }
  rejectUnknownKeys(
    searchTypes,
    GOOGLE_SEARCH_TYPE_KEYS,
    "google.google_search searchTypes",
  );
  return {
    ...(searchTypes.webSearch !== undefined
      ? {
        webSearch: readEmptyGoogleToolObject(
          searchTypes.webSearch,
          "google.google_search webSearch",
        ),
      }
      : {}),
    ...(searchTypes.imageSearch !== undefined
      ? {
        imageSearch: readEmptyGoogleToolObject(
          searchTypes.imageSearch,
          "google.google_search imageSearch",
        ),
      }
      : {}),
  };
}

function readGoogleSearchArguments(value: unknown): Record<string, unknown> {
  const args = readRecord(value);
  if (!args) {
    throw new TypeError("google.google_search args must be an object");
  }
  rejectUnknownKeys(args, GOOGLE_SEARCH_ARGUMENT_KEYS, "google.google_search args");

  const normalized: Record<string, unknown> = {};
  if (args.searchTypes !== undefined) {
    normalized.searchTypes = readGoogleSearchTypes(args.searchTypes);
  }

  if (args.timeRangeFilter !== undefined) {
    const timeRangeFilter = readRecord(args.timeRangeFilter);
    if (!timeRangeFilter) {
      throw new TypeError("google.google_search timeRangeFilter must be an object");
    }
    rejectUnknownKeys(
      timeRangeFilter,
      GOOGLE_TIME_RANGE_KEYS,
      "google.google_search timeRangeFilter",
    );
    const hasStart = timeRangeFilter.startTime !== undefined;
    const hasEnd = timeRangeFilter.endTime !== undefined;
    if (hasStart !== hasEnd) {
      throw new TypeError(
        "google.google_search timeRangeFilter requires both startTime and endTime",
      );
    }
    if (hasStart && hasEnd) {
      const startTime = readGoogleTimestamp(
        timeRangeFilter.startTime,
        "google.google_search startTime",
      );
      const endTime = readGoogleTimestamp(
        timeRangeFilter.endTime,
        "google.google_search endTime",
      );
      if (Date.parse(startTime) > Date.parse(endTime)) {
        throw new TypeError(
          "google.google_search timeRangeFilter startTime must not be after endTime",
        );
      }
      normalized.timeRangeFilter = { startTime, endTime };
    } else {
      normalized.timeRangeFilter = {};
    }
  }

  return normalized;
}

function toGoogleProviderTool(
  tool: Extract<ModelRuntimeToolDefinition, { type: "provider" }>,
): { id: string; wireTool: Record<string, unknown> } {
  if (typeof tool.id !== "string") {
    throw new TypeError("Google provider tool id must be a string");
  }

  switch (tool.id) {
    case GOOGLE_CODE_EXECUTION_TOOL_ID:
      if (tool.name !== GOOGLE_CODE_EXECUTION_TOOL_NAME) {
        throw new TypeError(
          "google.code_execution provider tool name must be code_execution",
        );
      }
      return {
        id: tool.id,
        wireTool: {
          codeExecution: readEmptyGoogleToolObject(
            tool.args,
            "google.code_execution args",
          ),
        },
      };
    case GOOGLE_SEARCH_TOOL_ID:
      if (tool.name !== GOOGLE_SEARCH_TOOL_NAME) {
        throw new TypeError(
          "google.google_search provider tool name must be google_search",
        );
      }
      return {
        id: tool.id,
        wireTool: { googleSearch: readGoogleSearchArguments(tool.args) },
      };
    default:
      throw new TypeError(
        tool.id.startsWith("google.")
          ? "Unsupported Google provider tool id"
          : "Google requests cannot contain a provider tool for another provider",
      );
  }
}

function toGoogleTools(
  tools: readonly ModelRuntimeToolDefinition[] | undefined,
): Array<Record<string, unknown>> | undefined {
  if (!tools) {
    return undefined;
  }

  const functionDeclarations: Array<Record<string, unknown>> = [];
  const providerEntries: Array<Record<string, unknown>> = [];
  const providerToolIds = new Set<string>();

  for (const tool of tools) {
    if (tool.type === "function") {
      functionDeclarations.push({
        name: tool.name,
        ...(typeof tool.description === "string" ? { description: tool.description } : {}),
        parametersJsonSchema: unwrapToolInputSchema(tool.inputSchema),
      });
      continue;
    }
    if (tool.type !== "provider") {
      throw new TypeError("Google tool type must be function or provider");
    }

    const providerTool = toGoogleProviderTool(tool);
    if (providerToolIds.has(providerTool.id)) {
      throw new TypeError("Google provider tool id was duplicated");
    }
    providerToolIds.add(providerTool.id);
    providerEntries.push(providerTool.wireTool);
  }

  const result: Array<Record<string, unknown>> = [];
  if (functionDeclarations.length > 0) {
    result.push({ functionDeclarations });
  }
  result.push(...providerEntries);
  return result.length > 0 ? result : undefined;
}

function normalizeGoogleToolChoice(toolChoice: unknown):
  | GoogleCompatibleRequest["toolConfig"]
  | undefined {
  if (toolChoice === undefined) {
    return undefined;
  }

  if (typeof toolChoice === "string") {
    switch (toolChoice) {
      case "none":
        return { functionCallingConfig: { mode: "NONE" } };
      case "any":
      case "required":
        return { functionCallingConfig: { mode: "ANY" } };
      default:
        return { functionCallingConfig: { mode: "AUTO" } };
    }
  }

  const record = readRecord(toolChoice);
  if (!record) return undefined;

  // Native `{ type: "tool", name }` or the neutral `{ type: "tool", toolName }`.
  const toolName = [record.name, record.toolName].find((name) => typeof name === "string");
  if (record.type === "tool" && typeof toolName === "string") {
    return {
      functionCallingConfig: {
        mode: "ANY",
        allowedFunctionNames: [toolName],
      },
    };
  }

  if (record.type === "tools" && Array.isArray(record.names)) {
    const names = record.names.filter((n): n is string => typeof n === "string");
    if (names.length > 0) {
      return {
        functionCallingConfig: {
          mode: "ANY",
          allowedFunctionNames: names,
        },
      };
    }
  }

  if (record.type === "auto") {
    return { functionCallingConfig: { mode: "AUTO" } };
  }
  if (record.type === "none") {
    return { functionCallingConfig: { mode: "NONE" } };
  }
  if (record.type === "any" || record.type === "required") {
    return { functionCallingConfig: { mode: "ANY" } };
  }

  return undefined;
}

function resolveGoogleThinkingConfig(
  option: RuntimeReasoningOption | undefined,
  modelId: string | undefined,
): Record<string, unknown> | undefined {
  if (
    option?.budgetTokens !== undefined &&
    (!numberIsSafeInteger(option.budgetTokens) || option.budgetTokens < 0)
  ) {
    throw new TypeError(
      "Google reasoning budgetTokens must be a non-negative safe integer",
    );
  }
  if (option?.enabled === false) {
    // Omitting the setting leaves provider thinking enabled by default on these models.
    switch (modelId?.split("/").at(-1)) {
      case "gemini-2.5-flash":
        return { thinkingBudget: 0 };
      case "gemini-3.5-flash":
        return { thinkingLevel: "MINIMAL" };
    }
  }
  if (!option || option.enabled !== true) {
    return undefined;
  }
  const config: Record<string, unknown> = { includeThoughts: true };
  if (option.budgetTokens !== undefined) {
    config.thinkingBudget = option.budgetTokens;
    return config;
  }
  switch (option.effort) {
    case "low":
      config.thinkingBudget = 512;
      break;
    case "high":
      config.thinkingBudget = 8192;
      break;
    case "max":
      config.thinkingBudget = -1;
      break;
    case "medium":
    default:
      config.thinkingBudget = 2048;
      break;
  }
  return config;
}

/**
 * Map a framework response format onto Gemini generation config keys.
 *
 * Gemini constrains generation with `responseMimeType` plus, for arbitrary
 * JSON Schema documents, `responseJsonSchema`. It has no counterpart for the
 * format name, description, or strict flag, which are therefore not sent.
 */
function buildGoogleStructuredOutputConfig(
  responseFormat: OpenAICompatibleLanguageOptions["responseFormat"],
): Record<string, unknown> {
  if (!responseFormat || responseFormat.type === "text") return {};
  return {
    responseMimeType: "application/json",
    ...(responseFormat.type === "json_schema"
      ? { responseJsonSchema: unwrapToolInputSchema(responseFormat.schema) }
      : {}),
  };
}

function buildGoogleGenerationConfig(
  options: OpenAICompatibleLanguageOptions,
  modelId: string | undefined,
): Record<string, unknown> | undefined {
  const thinkingConfig = resolveGoogleThinkingConfig(options.reasoning, modelId);
  const config: Record<string, unknown> = {
    ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.topP !== undefined ? { topP: options.topP } : {}),
    ...(options.topK !== undefined ? { topK: options.topK } : {}),
    ...(options.stopSequences && options.stopSequences.length > 0
      ? { stopSequences: options.stopSequences }
      : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(thinkingConfig ? { thinkingConfig } : {}),
    ...buildGoogleStructuredOutputConfig(options.responseFormat),
  };

  return objectKeys(config).length > 0 ? config : undefined;
}

function warnUnsupportedGoogleSettings(
  options: OpenAICompatibleLanguageOptions,
  warnings: WarningCollector,
): void {
  if (options.presencePenalty !== undefined) {
    warnings.push({
      type: "unsupported-setting",
      provider: "google",
      setting: "presencePenalty",
      details: "Gemini generateContent does not accept presencePenalty; the value was dropped.",
    });
  }
  if (options.frequencyPenalty !== undefined) {
    warnings.push({
      type: "unsupported-setting",
      provider: "google",
      setting: "frequencyPenalty",
      details: "Gemini generateContent does not accept frequencyPenalty; the value was dropped.",
    });
  }
}

function readGoogleRequestLabels(
  options: OpenAICompatibleLanguageOptions,
): Record<string, string> | undefined {
  if (options.requestLabels && objectKeys(options.requestLabels).length > 0) {
    return options.requestLabels;
  }
  if (typeof options.userId === "string" && options.userId.length > 0) {
    return { user_id: options.userId };
  }
  return undefined;
}

export function buildGoogleGenerateContentRequest(
  providerName: string,
  options: OpenAICompatibleLanguageOptions,
  warnings: WarningCollector,
  fileUrlPolicy: RemoteFileUrlPolicy = {},
  modelId?: string,
): GoogleCompatibleRequest {
  warnUnsupportedGoogleSettings(options, warnings);

  const { systemInstruction, contents } = toGoogleContents(options.prompt, fileUrlPolicy);
  const generationConfig = buildGoogleGenerationConfig(options, modelId);
  const tools = toGoogleTools(options.tools);
  const toolConfig = normalizeGoogleToolChoice(options.toolChoice);
  const labels = readGoogleRequestLabels(options);
  const body: GoogleCompatibleRequest = {
    contents,
    ...(systemInstruction ? { systemInstruction } : {}),
    ...(tools ? { tools } : {}),
    ...(toolConfig ? { toolConfig } : {}),
    ...(generationConfig ? { generationConfig } : {}),
    ...(labels ? { labels } : {}),
    ...(typeof options.googleCachedContent === "string" && options.googleCachedContent.length > 0
      ? { cachedContent: options.googleCachedContent }
      : {}),
    ...(options.googleSafetySettings && options.googleSafetySettings.length > 0
      ? { safetySettings: options.googleSafetySettings }
      : {}),
  };

  mergeGoogleProviderOptions(
    body,
    readGoogleProviderOptions(options.providerOptions, "google", providerName),
  );
  // Provider options replace `generationConfig` wholesale, so re-pin the
  // runtime-owned structured-output keys the caller asked for.
  const structuredOutput = buildGoogleStructuredOutputConfig(options.responseFormat);
  if (objectKeys(structuredOutput).length > 0) {
    const generationConfig = { ...readRecord(body.generationConfig) };
    if ("responseJsonSchema" in structuredOutput) {
      delete generationConfig.responseSchema;
    }
    body.generationConfig = { ...generationConfig, ...structuredOutput };
  }
  // Provider options can replace `contents` and `systemInstruction`, so check
  // the URLs the provider would fetch in the final payload, not only in the prompt.
  assertProviderFetchablePayloadFileUrls(
    "Google",
    [body.systemInstruction, body.contents],
    GOOGLE_PAYLOAD_FILE_URLS,
    fileUrlPolicy,
  );
  return body;
}

/**
 * Google fetches the `fileUri` of a `fileData` part. Function-call arguments
 * and function responses are data sent to the model, never fetched; the
 * `parts` of a function response can carry `fileData` and are still checked.
 */
const GOOGLE_PAYLOAD_FILE_URLS: PayloadFileUrlReader = {
  readFileUrl: (record, key) => key === "fileData" ? record.fileUri : undefined,
  isOpaque: (_record, key, recordKey) =>
    (recordKey === "functionCall" && key === "args") ||
    (recordKey === "functionResponse" && key === "response"),
};
