import {
  type JsonSnapshotValue,
  readRecord,
  snapshotProviderJsonValue,
} from "veryfront/internal/provider/shared";
import {
  createGoogleToolCallCorrelationRegistry,
  type GoogleSupportedPartDataField,
  readGoogleCodeExecutionResult,
  readGoogleExecutableCode,
  readGooglePartDataField,
} from "./google-content-parts.ts";

const GOOGLE_METADATA_KEY = "google";
const RAW_ASSISTANT_PARTS_KEY = "rawAssistantParts";
const RAW_ASSISTANT_PART_INDEXES_KEY = "rawAssistantPartIndexes";
const TOOL_CALL_SCOPE_KEY = "toolCallScope";
const GROUNDING_METADATA_KEY = "groundingMetadata";
/**
 * Maximum raw assistant parts retained for replay. Part indexes record each
 * part's original stream position and are only required to increase: adjacent
 * text chunks are merged into one part, so a position can exceed this count.
 */
const MAX_GOOGLE_RAW_ASSISTANT_PARTS = 4_096;
export const MAX_GOOGLE_PROVIDER_METADATA_BYTES = 8 * 1024 * 1024;
const GOOGLE_PROVIDER_METADATA_SNAPSHOT_OPTIONS = {
  maxDepth: 64,
  maxNodes: 65_536,
  maxBytes: MAX_GOOGLE_PROVIDER_METADATA_BYTES,
} as const;

function snapshotGoogleProviderMetadata(value: unknown): JsonSnapshotValue {
  return snapshotProviderJsonValue(value, GOOGLE_PROVIDER_METADATA_SNAPSHOT_OPTIONS);
}

function asSnapshotRecord(value: JsonSnapshotValue): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readGoogleMetadataNamespace(
  providerMetadata: Record<string, unknown>,
): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(
      providerMetadata,
      GOOGLE_METADATA_KEY,
    );
  } catch {
    throw new TypeError("Google provider metadata could not be inspected");
  }
  if (descriptor === undefined) {
    return undefined;
  }
  if (
    descriptor.enumerable !== true ||
    !Object.hasOwn(descriptor, "value")
  ) {
    throw new TypeError(
      "Google provider metadata namespace must be an enumerable data property",
    );
  }
  return descriptor.value;
}

function readGoogleRawPartsValue(
  googleMetadata: unknown,
): unknown {
  if (
    googleMetadata === null ||
    typeof googleMetadata !== "object" ||
    Array.isArray(googleMetadata)
  ) {
    throw new TypeError("Google provider metadata must be an object");
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(
      googleMetadata,
      RAW_ASSISTANT_PARTS_KEY,
    );
  } catch {
    throw new TypeError("Google provider metadata could not be inspected");
  }
  if (descriptor === undefined) {
    return undefined;
  }
  if (
    descriptor.enumerable !== true ||
    !Object.hasOwn(descriptor, "value")
  ) {
    throw new TypeError(
      "Google raw assistant parts must be an enumerable data property",
    );
  }
  return descriptor.value;
}

function readGoogleRawPartIndexesValue(
  googleMetadata: unknown,
): unknown {
  if (
    googleMetadata === null ||
    typeof googleMetadata !== "object" ||
    Array.isArray(googleMetadata)
  ) {
    throw new TypeError("Google provider metadata must be an object");
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(
      googleMetadata,
      RAW_ASSISTANT_PART_INDEXES_KEY,
    );
  } catch {
    throw new TypeError("Google provider metadata could not be inspected");
  }
  if (descriptor === undefined) {
    return undefined;
  }
  if (
    descriptor.enumerable !== true ||
    !Object.hasOwn(descriptor, "value")
  ) {
    throw new TypeError(
      "Google raw assistant part indexes must be an enumerable data property",
    );
  }
  return descriptor.value;
}

function readGoogleToolCallScope(googleMetadata: unknown): string | undefined {
  if (
    googleMetadata === null || typeof googleMetadata !== "object" || Array.isArray(googleMetadata)
  ) {
    throw new TypeError("Google provider metadata must be an object");
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(googleMetadata, TOOL_CALL_SCOPE_KEY);
  } catch {
    throw new TypeError("Google provider metadata could not be inspected");
  }
  if (descriptor === undefined) return undefined;
  if (descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value")) {
    throw new TypeError("Google tool call scope must be an enumerable data property");
  }
  const value: unknown = descriptor.value;
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
  ) {
    throw new TypeError("Google tool call scope must be a UUID");
  }
  return value;
}

function hasGoogleReplayTriggerProperty(
  part: object,
  key: "thoughtSignature" | "executableCode" | "codeExecutionResult",
): boolean {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(part, key);
  } catch {
    throw new TypeError("Google assistant part could not be inspected");
  }
  if (descriptor === undefined) {
    return false;
  }
  // An accessor might conceal a replay trigger. Treat it as present so the
  // descriptor-based snapshot rejects it without invoking caller code.
  return !Object.hasOwn(descriptor, "value") || descriptor.value !== undefined;
}

function isGooglePartIndex(partKey: string | symbol, partsLength: number): partKey is string {
  if (partKey === "length" || typeof partKey !== "string") {
    return false;
  }
  const partIndex = Number(partKey);
  if (
    !Number.isSafeInteger(partIndex) ||
    partIndex < 0 ||
    partIndex >= partsLength ||
    String(partIndex) !== partKey
  ) {
    return false;
  }
  return true;
}

function readGoogleAssistantPartDescriptor(
  parts: Array<Record<string, unknown>>,
  partKey: string,
): PropertyDescriptor {
  let partDescriptor: PropertyDescriptor | undefined;
  try {
    partDescriptor = Object.getOwnPropertyDescriptor(
      parts,
      partKey,
    );
  } catch {
    throw new TypeError("Google assistant parts could not be inspected");
  }
  if (partDescriptor === undefined) {
    throw new TypeError("Google assistant parts changed while being inspected");
  }
  return partDescriptor;
}

function needsGoogleExactReplay(
  parts: Array<Record<string, unknown>>,
): boolean {
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(parts, "length");
  } catch {
    throw new TypeError("Google assistant parts could not be inspected");
  }
  if (
    lengthDescriptor === undefined ||
    !Object.hasOwn(lengthDescriptor, "value") ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  ) {
    throw new TypeError("Google assistant parts had an invalid length");
  }
  const partsLength = lengthDescriptor.value as number;
  let partKeys: (string | symbol)[];
  try {
    partKeys = Reflect.ownKeys(parts);
  } catch {
    throw new TypeError("Google assistant parts could not be inspected");
  }
  for (const partKey of partKeys) {
    if (!isGooglePartIndex(partKey, partsLength)) continue;
    const partDescriptor = readGoogleAssistantPartDescriptor(parts, partKey);
    if (!Object.hasOwn(partDescriptor, "value")) {
      // Force the protected snapshot path, which rejects array accessors
      // without invoking them.
      return true;
    }
    const part = partDescriptor.value;
    if (part === null || typeof part !== "object") {
      continue;
    }
    if (
      hasGoogleReplayTriggerProperty(part, "thoughtSignature") ||
      hasGoogleReplayTriggerProperty(part, "executableCode") ||
      hasGoogleReplayTriggerProperty(part, "codeExecutionResult")
    ) {
      return true;
    }
  }
  return false;
}

function validateReplayableGooglePart(
  part: Record<string, unknown>,
): GoogleSupportedPartDataField {
  if (part.thought !== undefined && typeof part.thought !== "boolean") {
    throw new TypeError("Google raw assistant thought marker must be a boolean");
  }
  const dataField = readGooglePartDataField(part);
  switch (dataField) {
    case "text":
      if (typeof part.text !== "string") {
        throw new TypeError("Google raw assistant text must be a string");
      }
      break;
    case "functionCall": {
      const functionCall = readRecord(part.functionCall);
      if (
        !functionCall ||
        typeof functionCall.name !== "string" ||
        functionCall.name.length === 0 ||
        (functionCall.args !== undefined && !readRecord(functionCall.args))
      ) {
        throw new TypeError("Google raw assistant function call is malformed");
      }
      if (
        functionCall.id !== undefined &&
        (typeof functionCall.id !== "string" || functionCall.id.length === 0)
      ) {
        throw new TypeError("Google raw assistant function call id is malformed");
      }
      break;
    }
    case "executableCode":
      readGoogleExecutableCode(part.executableCode);
      break;
    case "codeExecutionResult":
      readGoogleCodeExecutionResult(part.codeExecutionResult);
      break;
  }
  return dataField;
}

export function readGoogleThoughtSignature(
  part: Record<string, unknown>,
): string | undefined {
  const signature = part.thoughtSignature;
  if (signature === undefined) {
    return undefined;
  }
  if (typeof signature !== "string" || signature.length === 0) {
    throw new TypeError("Google thought signature must be a non-empty string");
  }
  return signature;
}

export function createGoogleProviderMetadata(
  parts: Array<Record<string, unknown>>,
  groundingMetadata?: Record<string, unknown>,
  rawAssistantPartIndexes?: readonly number[],
  toolCallScope?: string,
): Record<string, unknown> | undefined {
  const needsExactReplay = needsGoogleExactReplay(parts);
  if (!needsExactReplay && groundingMetadata === undefined) {
    return undefined;
  }
  let ownedParts: readonly Record<string, unknown>[] | undefined;
  const snapshotReplayParts = () => {
    const partsSnapshot = snapshotGoogleProviderMetadata(parts);
    if (!Array.isArray(partsSnapshot)) {
      throw new TypeError("Google raw assistant parts must be an array");
    }
    if (partsSnapshot.length > MAX_GOOGLE_RAW_ASSISTANT_PARTS) {
      throw new TypeError(
        `Google raw assistant parts exceeded ${MAX_GOOGLE_RAW_ASSISTANT_PARTS} entries`,
      );
    }
    const ownedPartIndexes = rawAssistantPartIndexes === undefined
      ? undefined
      : validateGoogleRawAssistantPartIndexes(
        snapshotGoogleProviderMetadata(rawAssistantPartIndexes),
        partsSnapshot.length,
      );
    const ownedParts = validateGoogleRawAssistantParts(
      partsSnapshot as readonly JsonSnapshotValue[],
      ownedPartIndexes,
      toolCallScope,
    );
    return { parts: ownedParts, partIndexes: ownedPartIndexes };
  };
  if (needsExactReplay) {
    const replayParts = snapshotReplayParts();
    ownedParts = replayParts.parts;
    rawAssistantPartIndexes = replayParts.partIndexes;
  }

  const metadata = snapshotGoogleProviderMetadata({
    [GOOGLE_METADATA_KEY]: {
      ...(needsExactReplay ? { [RAW_ASSISTANT_PARTS_KEY]: ownedParts } : {}),
      ...(needsExactReplay && rawAssistantPartIndexes !== undefined
        ? { [RAW_ASSISTANT_PART_INDEXES_KEY]: rawAssistantPartIndexes }
        : {}),
      ...(needsExactReplay && toolCallScope !== undefined
        ? { [TOOL_CALL_SCOPE_KEY]: toolCallScope }
        : {}),
      ...(groundingMetadata !== undefined ? { [GROUNDING_METADATA_KEY]: groundingMetadata } : {}),
    },
  });
  const metadataRecord = asSnapshotRecord(metadata);
  if (!metadataRecord) {
    throw new TypeError("Google provider metadata must be an object");
  }
  return metadataRecord;
}

function validateGoogleRawAssistantParts(
  rawParts: readonly JsonSnapshotValue[],
  rawPartIndexes?: readonly number[],
  toolCallScope?: string,
): readonly Record<string, unknown>[] {
  if (rawParts.length === 0) {
    throw new TypeError("Google raw assistant parts must be a non-empty array");
  }
  if (rawParts.length > MAX_GOOGLE_RAW_ASSISTANT_PARTS) {
    throw new TypeError(
      `Google raw assistant parts exceeded ${MAX_GOOGLE_RAW_ASSISTANT_PARTS} entries`,
    );
  }

  let hasThoughtSignature = false;
  let hasCodeExecution = false;
  const toolCallRegistry = createGoogleToolCallCorrelationRegistry(toolCallScope);
  const validateToolPart = (
    dataField: GoogleSupportedPartDataField,
    part: Record<string, unknown>,
    partIndex: number,
  ) => {
    if (dataField === "functionCall") {
      const functionCall = readRecord(part.functionCall);
      const functionCallId = typeof functionCall?.id === "string" ? functionCall.id : undefined;
      try {
        toolCallRegistry.registerFunctionCall(
          rawPartIndexes?.[partIndex] ?? partIndex,
          functionCallId,
        );
      } catch {
        throw new TypeError("Google raw assistant tool call id was duplicated");
      }
    } else if (dataField === "executableCode") {
      const executableCode = readGoogleExecutableCode(part.executableCode);
      hasCodeExecution = true;
      try {
        toolCallRegistry.registerCodeExecution(executableCode.providerId);
      } catch {
        throw new TypeError("Google raw assistant executable code id was duplicated");
      }
    } else if (dataField === "codeExecutionResult") {
      const result = readGoogleCodeExecutionResult(part.codeExecutionResult);
      hasCodeExecution = true;
      try {
        toolCallRegistry.resolveCodeExecutionResult(result.providerId);
      } catch {
        throw new TypeError(
          result.providerId === undefined
            ? "Google raw assistant code execution result had no matching executable code"
            : "Google raw assistant code execution result id did not match executable code",
        );
      }
    }
  };
  for (let partIndex = 0; partIndex < rawParts.length; partIndex += 1) {
    const rawPart = rawParts[partIndex];
    if (rawPart === undefined) {
      throw new TypeError("Google raw assistant parts must be dense");
    }
    const part = asSnapshotRecord(rawPart);
    if (!part) {
      throw new TypeError("Google raw assistant part must be an object");
    }
    const dataField = validateReplayableGooglePart(part);
    if (readGoogleThoughtSignature(part) !== undefined) {
      hasThoughtSignature = true;
    }
    validateToolPart(dataField, part, partIndex);
  }

  if (!hasThoughtSignature && !hasCodeExecution) {
    throw new TypeError(
      "Google raw assistant parts contained neither a thought signature nor code execution",
    );
  }
  try {
    toolCallRegistry.assertSettled();
  } catch {
    throw new TypeError("Google raw assistant executable code had no matching result");
  }
  // Return the exact frozen snapshot array that was validated. Do not rebuild
  // a shallow collection whose contents could diverge before serialization.
  return rawParts as readonly Record<string, unknown>[];
}

function validateGoogleRawAssistantPartIndexes(
  value: JsonSnapshotValue,
  partCount: number,
): readonly number[] {
  if (!Array.isArray(value) || value.length !== partCount) {
    throw new TypeError("Google raw assistant part indexes must match the raw parts");
  }
  let previous = -1;
  for (const index of value) {
    if (
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index <= previous ||
      index < 0
    ) {
      throw new TypeError("Google raw assistant part indexes must be increasing safe integers");
    }
    previous = index;
  }
  return value as readonly number[];
}

export type GoogleRawAssistantReplay = {
  parts: readonly Record<string, unknown>[];
  partIndexes: readonly number[];
  toolCallScope?: string;
};

export function readGoogleRawAssistantReplay(
  providerMetadata: Record<string, unknown> | undefined,
): GoogleRawAssistantReplay | undefined {
  if (providerMetadata === undefined) {
    return undefined;
  }
  const rawGoogleMetadata = readGoogleMetadataNamespace(providerMetadata);
  if (rawGoogleMetadata === undefined) {
    return undefined;
  }
  const toolCallScope = readGoogleToolCallScope(rawGoogleMetadata);
  const rawParts = readGoogleRawPartsValue(rawGoogleMetadata);
  const rawPartIndexes = readGoogleRawPartIndexesValue(rawGoogleMetadata);
  if (rawParts === undefined) {
    if (rawPartIndexes !== undefined || toolCallScope !== undefined) {
      throw new TypeError("Google raw assistant part indexes require raw parts");
    }
    return undefined;
  }
  const rawPartsSnapshot = snapshotGoogleProviderMetadata(rawParts);
  if (!Array.isArray(rawPartsSnapshot)) {
    throw new TypeError("Google raw assistant parts must be a non-empty array");
  }
  const partIndexes = rawPartIndexes === undefined
    ? rawPartsSnapshot.map((_part, index) => index)
    : validateGoogleRawAssistantPartIndexes(
      snapshotGoogleProviderMetadata(rawPartIndexes),
      rawPartsSnapshot.length,
    );
  return {
    parts: validateGoogleRawAssistantParts(
      rawPartsSnapshot as readonly JsonSnapshotValue[],
      partIndexes,
      toolCallScope,
    ),
    partIndexes,
    ...(toolCallScope !== undefined ? { toolCallScope } : {}),
  };
}

export function readGoogleRawAssistantParts(
  providerMetadata: Record<string, unknown> | undefined,
): readonly Record<string, unknown>[] | undefined {
  return readGoogleRawAssistantReplay(providerMetadata)?.parts;
}

/**
 * Remove provider tool parts that the runtime deliberately suppressed while
 * preserving the exact signed parts for every surviving Google tool call.
 */
export function reconcileGoogleProviderMetadata(
  providerMetadata: Record<string, unknown>,
  suppressedToolCalls: readonly { id: string; name: string }[],
): Record<string, unknown> | undefined {
  if (suppressedToolCalls.length === 0) {
    return providerMetadata;
  }

  const replay = readGoogleRawAssistantReplay(providerMetadata);
  if (replay === undefined) {
    return providerMetadata;
  }
  const { partIndexes, parts: rawAssistantParts, toolCallScope } = replay;

  const suppressedIds = new Set(suppressedToolCalls.map((toolCall) => toolCall.id));
  const matchedSuppressedIds = new Set<string>();
  const retainedParts: Record<string, unknown>[] = [];
  const retainedPartIndexes: number[] = [];
  const registry = createGoogleToolCallCorrelationRegistry(toolCallScope);
  let retainedToolPart = false;

  const resolveToolCallId = (
    part: Record<string, unknown>,
    partIndex: number,
    dataField: GoogleSupportedPartDataField,
  ) => {
    let toolCallId: string | undefined;
    if (dataField === "functionCall") {
      const functionCall = readRecord(part.functionCall);
      const providerId = typeof functionCall?.id === "string" ? functionCall.id : undefined;
      toolCallId = registry.registerFunctionCall(partIndexes[partIndex] ?? partIndex, providerId);
    } else if (dataField === "executableCode") {
      const executableCode = readGoogleExecutableCode(part.executableCode);
      toolCallId = registry.registerCodeExecution(executableCode.providerId);
    } else if (dataField === "codeExecutionResult") {
      const result = readGoogleCodeExecutionResult(part.codeExecutionResult);
      toolCallId = registry.resolveCodeExecutionResult(result.providerId);
    }
    return toolCallId;
  };

  for (let partIndex = 0; partIndex < rawAssistantParts.length; partIndex += 1) {
    const part = rawAssistantParts[partIndex];
    if (part === undefined) {
      throw new TypeError("Google raw assistant parts must be dense");
    }

    const dataField = readGooglePartDataField(part);
    const toolCallId = resolveToolCallId(part, partIndex, dataField);

    if (toolCallId !== undefined && suppressedIds.has(toolCallId)) {
      matchedSuppressedIds.add(toolCallId);
      continue;
    }

    retainedParts.push(part);
    retainedPartIndexes.push(partIndexes[partIndex] ?? partIndex);
    retainedToolPart ||= dataField === "functionCall" ||
      dataField === "executableCode" ||
      dataField === "codeExecutionResult";
  }

  registry.assertSettled();
  if (matchedSuppressedIds.size === 0) {
    return providerMetadata;
  }
  if (retainedParts.length === 0) {
    return undefined;
  }

  const reconciled = createGoogleProviderMetadata(
    retainedParts,
    undefined,
    retainedPartIndexes,
    toolCallScope,
  );
  if (reconciled === undefined && retainedToolPart) {
    throw new TypeError(
      "Google provider metadata could not preserve a surviving signed tool call",
    );
  }
  return reconciled;
}
