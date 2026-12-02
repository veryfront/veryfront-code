import {
  CANONICAL_V1_MAX_MEMBER_BYTES,
  CANONICAL_V1_MAX_STRING_BYTES,
} from "./canonical-v1/limits.ts";
import { withinCapturedProviderOptionsBounds } from "./provider-options-bounds.ts";
import { isCloudEventsString, isTraceState } from "./string-validation.ts";
import type {
  JsonSchema,
  JsonSchemaValidationFunction,
  JsonSchemaValidationResult,
  SchemaValidator,
} from "#veryfront/extensions/schema/index.ts";
import { cloneEventTargetParserSchemas } from "./contracts.ts";
import { assertEventSchemaValidator, getEventSchemaValidatorVersion } from "./schema-validator.ts";
import type { EventParseIssue, EventParseResult, EventRecord } from "./types.ts";

const TARGET_PAYLOAD_SCHEMA_ID = "urn:veryfront:run-events:target:payloads:1";
const LOCAL_REF_PREFIX = `${TARGET_PAYLOAD_SCHEMA_ID}#/$defs/`;
const LOCAL_REF_REPLACEMENT_PREFIX = "#/$defs/";

interface EventValidators {
  /** Takes the one snapshot of caller input, under the largest budget any event type has. */
  readonly snapshot: JsonSchemaValidationFunction<unknown>;
  readonly ordinary: JsonSchemaValidationFunction<EventRecord>;
  readonly modelInput: JsonSchemaValidationFunction<EventRecord>;
}

let compiledEventValidators: EventValidators | undefined;
let compiledEventValidatorVersion = -1;
const MODEL_INPUT_CAPTURED = "com.veryfront.model-call.input.captured";
const MODEL_INPUT_INSTANCE_LIMITS = {
  maxSerializedBytes: CANONICAL_V1_MAX_MEMBER_BYTES,
  maxStringBytes: CANONICAL_V1_MAX_STRING_BYTES,
} as const;

/** Reads only an adapter-owned snapshot, never caller input. */
function isModelInputSnapshot(snapshot: unknown): boolean {
  return isPlainRecord(snapshot) && snapshot.type === MODEL_INPUT_CAPTURED;
}

export interface EventParser {
  safeParseEvent(input: unknown): EventParseResult;
  parseEvent(input: unknown): EventRecord;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeSchemaForRuntime(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeSchemaForRuntime(item));
  }
  if (!isPlainRecord(value)) {
    return value;
  }

  const normalized: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (key.startsWith("x-")) continue;
    if (key === "format" && (raw === "ce-string" || raw === "w3c-tracestate")) {
      continue;
    }
    if (key === "$ref" && typeof raw === "string" && raw.startsWith(LOCAL_REF_PREFIX)) {
      normalized[key] = `${LOCAL_REF_REPLACEMENT_PREFIX}${raw.slice(LOCAL_REF_PREFIX.length)}`;
      continue;
    }
    normalized[key] = normalizeSchemaForRuntime(raw);
  }
  if (
    normalized.type === undefined &&
    normalized.$ref === undefined &&
    normalized.const === undefined &&
    normalized.enum === undefined &&
    (
      normalized.properties !== undefined ||
      normalized.required !== undefined ||
      normalized.additionalProperties !== undefined ||
      normalized.propertyNames !== undefined
    )
  ) {
    normalized.type = "object";
  }
  return normalized;
}

function targetEnvelopeSchemaForRuntime(): JsonSchema {
  const { envelopeSchema, payloadSchemas } = cloneEventTargetParserSchemas();
  const envelope = normalizeSchemaForRuntime(envelopeSchema);
  const payloads = normalizeSchemaForRuntime(payloadSchemas);
  if (
    !isPlainRecord(envelope) ||
    !isPlainRecord(envelope.properties) ||
    !isPlainRecord(payloads) ||
    !isPlainRecord(payloads.$defs)
  ) {
    throw new TypeError("Agent Events Protocol schema artifacts are malformed");
  }
  const schema = { ...envelope, $defs: payloads.$defs };
  patchStrictRequiredBranches(schema, envelope.properties);
  return schema as JsonSchema;
}

function patchRequiredProperties(
  value: Record<string, unknown>,
  localProperties: Record<string, unknown>,
): void {
  if (Array.isArray(value.required)) {
    const properties = isPlainRecord(value.properties) ? value.properties : {};
    let patchedProperties: Record<string, unknown> | undefined;
    for (const requiredKey of value.required) {
      if (
        typeof requiredKey === "string" &&
        properties[requiredKey] === undefined
      ) {
        patchedProperties ??= { ...properties };
        patchedProperties[requiredKey] = localProperties[requiredKey] ?? {};
      }
    }
    if (patchedProperties) value.properties = patchedProperties;
  }
}

function patchStrictRequiredBranches(
  value: unknown,
  availableProperties: Record<string, unknown>,
): void {
  if (Array.isArray(value)) {
    for (const item of value) patchStrictRequiredBranches(item, availableProperties);
    return;
  }
  if (!isPlainRecord(value)) return;

  const localProperties = isPlainRecord(value.properties)
    ? { ...availableProperties, ...value.properties }
    : availableProperties;
  patchRequiredProperties(value, localProperties);

  for (const child of Object.values(value)) {
    patchStrictRequiredBranches(child, localProperties);
  }
}

function compileEventValidator(
  schemaValidator: SchemaValidator,
  modelInputOnly = false,
): JsonSchemaValidationFunction<EventRecord> {
  if (!schemaValidator.compileJsonSchema) {
    throw new TypeError(
      "veryfront/events requires a SchemaValidator implementation with compileJsonSchema support",
    );
  }
  const schema = targetEnvelopeSchemaForRuntime();
  if (modelInputOnly) {
    if (!isPlainRecord(schema) || !isPlainRecord(schema.properties)) {
      throw new TypeError("Invalid model input event schema");
    }
    // The larger instance budget is available only to this exact event type.
    schema.properties.type = { const: MODEL_INPUT_CAPTURED };
  }
  return schemaValidator.compileJsonSchema<EventRecord>(
    schema,
    modelInputOnly ? { instanceLimits: MODEL_INPUT_INSTANCE_LIMITS } : undefined,
  );
}

function compileEventValidators(schemaValidator: SchemaValidator): EventValidators {
  const ordinary = compileEventValidator(schemaValidator);
  const modelInput = compileEventValidator(schemaValidator, true);
  // compileEventValidator has already rejected an adapter without compileJsonSchema.
  const snapshot = schemaValidator.compileJsonSchema!<unknown>({}, {
    instanceLimits: MODEL_INPUT_INSTANCE_LIMITS,
  });
  return { snapshot, ordinary, modelInput };
}

function getEventValidators(): EventValidators {
  const version = getEventSchemaValidatorVersion();
  if (compiledEventValidators && compiledEventValidatorVersion === version) {
    return compiledEventValidators;
  }
  compiledEventValidators = compileEventValidators(assertEventSchemaValidator());
  compiledEventValidatorVersion = version;
  return compiledEventValidators;
}

function semanticIssue(message: string, instancePath: string): EventParseIssue {
  return {
    instancePath,
    schemaPath: "#/x-semantics",
    keyword: "x-semantics",
    params: {},
    message,
  };
}

function jsonPointerSegment(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function validateInputTokenSemantics(
  tokens: Record<string, unknown>,
  input: unknown,
  issues: EventParseIssue[],
): void {
  if (typeof input === "number") {
    for (const key of ["cacheRead", "cacheWrite"] as const) {
      const value = tokens[key];
      if (typeof value === "number" && value > input) {
        issues.push(
          semanticIssue(`${key} must not exceed input tokens`, `/data/tokens/${key}`),
        );
      }
    }
  }
}

function validateTokenSemantics(
  event: Extract<EventRecord, { readonly type: "com.veryfront.model-call.usage.recorded" }>,
  issues: EventParseIssue[],
): void {
  const tokens = event.data.tokens;
  if (isPlainRecord(tokens)) {
    const input = tokens.input;
    const output = tokens.output;
    validateInputTokenSemantics(tokens, input, issues);
    if (typeof output === "number") {
      const reasoning = tokens.reasoning;
      if (typeof reasoning === "number" && reasoning > output) {
        issues.push(
          semanticIssue("reasoning must not exceed output tokens", "/data/tokens/reasoning"),
        );
      }
    }
  }
}

function validateEventSemantics(event: EventRecord): readonly EventParseIssue[] {
  const issues: EventParseIssue[] = [];
  for (const [key, value] of Object.entries(event)) {
    if (key === "tracestate") continue;
    if (typeof value === "string" && !isCloudEventsString(value)) {
      issues.push(
        semanticIssue(
          `${key} must be a CloudEvents string`,
          `/${jsonPointerSegment(key)}`,
        ),
      );
    }
  }
  if (event.tracestate !== undefined && !isTraceState(event.tracestate)) {
    issues.push(semanticIssue("tracestate must follow W3C trace context syntax", "/tracestate"));
  }
  if (event.type === "com.veryfront.model-call.usage.recorded") {
    validateTokenSemantics(event, issues);
  }
  if (event.type === MODEL_INPUT_CAPTURED) {
    validateCapturedProviderOptions(event.data, issues);
  }
  return issues;
}

function validateCapturedProviderOptions(data: unknown, issues: EventParseIssue[]): void {
  if (!isPlainRecord(data) || !isPlainRecord(data.input)) return;
  const parameters = data.input.parameters;
  if (!isPlainRecord(parameters) || !Object.hasOwn(parameters, "providerOptions")) return;
  if (!withinCapturedProviderOptionsBounds(parameters.providerOptions)) {
    issues.push(
      semanticIssue(
        "providerOptions must not exceed depth 64, 65536 nodes or 8388608 UTF-8 JSON bytes",
        "/data/input/parameters/providerOptions",
      ),
    );
  }
}

function isPromiseLikeValidationResult<T>(
  value: JsonSchemaValidationResult<T> | PromiseLike<JsonSchemaValidationResult<T>>,
): value is PromiseLike<JsonSchemaValidationResult<T>> {
  return "then" in value && typeof value.then === "function";
}

function validationResultSync<T>(
  result: JsonSchemaValidationResult<T> | PromiseLike<JsonSchemaValidationResult<T>>,
): JsonSchemaValidationResult<T> {
  if (isPromiseLikeValidationResult(result)) {
    throw new TypeError("veryfront/events requires a synchronous JSON Schema validator");
  }
  return result;
}

function safeParseEventWithValidators(
  validators: EventValidators,
  input: unknown,
): EventParseResult {
  // Caller input is read once, into the adapter's snapshot; the event type that
  // selects the budget comes from that snapshot, which is then validated as is.
  const snapshot = validationResultSync(validators.snapshot(input));
  if (!snapshot.success) {
    return { success: false, issues: snapshot.errors };
  }
  const validator = isModelInputSnapshot(snapshot.value)
    ? validators.modelInput
    : validators.ordinary;
  return safeParseEventWithValidator(validator, snapshot.value);
}

function safeParseEventWithValidator(
  validator: JsonSchemaValidationFunction<EventRecord>,
  input: unknown,
): EventParseResult {
  const result = validationResultSync(validator(input));
  if (!result.success) {
    return { success: false, issues: result.errors };
  }
  const semanticIssues = validateEventSemantics(result.value);
  if (semanticIssues.length > 0) {
    return { success: false, issues: semanticIssues };
  }
  return { success: true, data: result.value };
}

function parseEventResult(result: EventParseResult): EventRecord {
  if (result.success) return result.data;
  const first = result.issues[0];
  const suffix = first?.message ? `: ${first.message}` : "";
  throw new TypeError(`Invalid Agent Events Protocol event${suffix}`);
}

export function createEventParser(schemaValidator: SchemaValidator): EventParser {
  const validators = compileEventValidators(schemaValidator);
  return {
    safeParseEvent(input: unknown): EventParseResult {
      return safeParseEventWithValidators(validators, input);
    },
    parseEvent(input: unknown): EventRecord {
      return parseEventResult(safeParseEventWithValidators(validators, input));
    },
  };
}

export function safeParseEvent(input: unknown): EventParseResult {
  return safeParseEventWithValidators(getEventValidators(), input);
}

export function parseEvent(input: unknown): EventRecord {
  return parseEventResult(safeParseEvent(input));
}
