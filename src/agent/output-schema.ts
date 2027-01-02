import { canonicalJsonSchema } from "#veryfront/schemas/schema-identity.ts";
import { isDeepStrictEqual } from "node:util";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
/**
 * Agent structured-output resolution.
 *
 * Turns the public `outputSchema` (a materialized `Schema<T>` or a raw JSON
 * Schema document) into the provider-neutral `RuntimeResponseFormat` the model
 * runtimes map to their native fields, plus the parser that turns the model's
 * text back into the typed `data` and compatibility `object` on the response.
 *
 * `responseFormat` stays internal vocabulary: callers only ever say
 * `outputSchema`.
 *
 * @module agent/output-schema
 */

import type {
  JsonSchema,
  JsonSchemaValidationIssue,
  Schema,
} from "#veryfront/extensions/schema/index.ts";
import type { RuntimeResponseFormat } from "#veryfront/provider/types.ts";
import {
  isContractSchema,
  isInferredJsonSchemaObject,
  snapshotJsonSchemaObject,
} from "#veryfront/schemas/schema-input.ts";
import {
  schemaToJsonSchema,
  tryCompileJsonSchemaValidator,
} from "#veryfront/schemas/json-schema.ts";
import { AGENT_ERROR, getErrorMessage } from "#veryfront/errors";
import { limitDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import { UncompilableOutputSchemaValidationError } from "#veryfront/schemas/validation-errors.ts";

const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const isSameValue = Object.is;
const objectFreeze = Object.freeze;
const reflectApply = Reflect.apply;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;

function weakMapRead<K extends WeakKey, V>(map: WeakMap<K, V>, key: K): V | undefined {
  return reflectApply(weakMapGet, map, [key]) as V | undefined;
}

function weakMapWrite<K extends WeakKey, V>(map: WeakMap<K, V>, key: K, value: V): void {
  reflectApply(weakMapSet, map, [key, value]);
}

/**
 * Response-format name sent to providers that require one.
 *
 * Deliberately a constant rather than the agent id: OpenAI constrains the name
 * to `[a-zA-Z0-9_-]`, which agent ids are not required to satisfy.
 */
const RESPONSE_FORMAT_NAME = "response";

/** A requested output schema paired with the parser that enforces it. */
export interface ResolvedAgentOutputSchema {
  readonly responseFormat: RuntimeResponseFormat;
  /**
   * `enforced` when `parseOutput` validates against the schema. The `schema_uncompilable`
   * member is retained for type compatibility only; resolution rejects unusable schemas
   * before calling the model.
   */
  readonly enforcement: "enforced" | "schema_uncompilable";
  /** The schema as the agent or the request declared it. */
  readonly declaration?: unknown;
  /** Parse and validate model text, or throw naming the failure. */
  parseOutput(text: string): Promise<unknown>;
}

const contextSchemaKeys = new WeakMap<Record<string, unknown>, string>();
const schemaIdentities = new WeakMap<object, number>();
let nextSchemaIdentity = 0;

/** Bind the effective schema to a middleware context without exposing its parser. */
export function bindOutputSchemaCacheKey(
  context: Record<string, unknown>,
  schema: ResolvedAgentOutputSchema | undefined,
): void {
  if (!schema) return;
  const declaration = schema.declaration;
  let identity = 0;
  if (typeof declaration === "object" && declaration !== null) {
    // External checks belong to one invocation. Only the cache shares the source declaration.
    const source = weakMapRead(externalChecks, declaration)?.source ?? declaration;
    identity = weakMapRead(schemaIdentities, source) ?? ++nextSchemaIdentity;
    weakMapWrite(schemaIdentities, source, identity);
  }
  // The document alone can occupy the full schema depth and node budget.
  const format = schema.responseFormat;
  const document = format.type === "json_schema" ? canonicalJsonSchema(format.schema) : format.type;
  weakMapWrite(contextSchemaKeys, context, `${identity}:${document}`);
}

/** The effective schema partition for a stateless response cache. */
export function outputSchemaCacheKey(context?: Record<string, unknown>): string {
  return context ? weakMapRead(contextSchemaKeys, context) ?? "" : "";
}

/** Give a copy of a middleware context the schema partition of the original. */
export function setOutputSchemaCacheKey(context: Record<string, unknown>, key: string): void {
  weakMapWrite(contextSchemaKeys, context, key);
}

const OUTPUT_SCHEMA_PARSER = Symbol("veryfront.agent.outputSchemaParser");

type OutputSchemaParserHost = {
  [OUTPUT_SCHEMA_PARSER]?: unknown;
};

/** The schema each attached parser enforces, to tell a response checked by another one apart. */
const parserDeclarations = new WeakMap<object, unknown>();

/** Why a reply was refused. Unlike the error's message, it holds nothing of the reply. */
export type OutputSchemaRejection = "invalid-json" | "mismatch";

const rejections = new WeakMap<object, OutputSchemaRejection>();

/** Why `error` refused a reply, or undefined when it reports something else. */
export function outputSchemaRejectionOf(error: unknown): OutputSchemaRejection | undefined {
  return typeof error === "object" && error !== null ? weakMapRead(rejections, error) : undefined;
}

/** What a check outside the agent runtime answered. */
export type ExternalOutputSchemaAnswer =
  | { success: true; data: unknown }
  | { success: false; message: string };

type CheckExternalOutput = (
  value: unknown,
  signal?: AbortSignal,
) => Promise<ExternalOutputSchemaAnswer>;

const externalChecks = new WeakMap<object, {
  check: CheckExternalOutput;
  source?: Schema<unknown>;
}>();

/**
 * An `outputSchema` whose document goes to the model and whose check runs somewhere else.
 *
 * An error that `check` throws is not an answer, so it reaches the caller unchanged.
 */
export function createExternalOutputSchema(
  document: JsonSchema,
  check: CheckExternalOutput,
  source?: Schema<unknown>,
): JsonSchema {
  const schema = objectFreeze({ ...document }) as JsonSchema;
  weakMapWrite(externalChecks, schema, { check, source });
  return schema;
}

/** Whether the check of this schema runs somewhere else, so that it can end without an answer. */
export function isCheckedExternally({ declaration }: ResolvedAgentOutputSchema): boolean {
  return typeof declaration === "object" && declaration !== null &&
    weakMapRead(externalChecks, declaration) !== undefined;
}

const mismatchReasons = new WeakMap<object, string>();

function outputMismatch(agentId: string, message: string): never {
  // A schema can name every part of a long answer.
  const reason = limitDiagnosticText(message);
  const error = AGENT_ERROR.create({
    detail: `Agent "${agentId}" returned output that failed outputSchema validation: ${reason}`,
  });
  weakMapWrite(rejections, error, "mismatch");
  weakMapWrite(mismatchReasons, error, reason);
  throw error;
}

/** Check a parsed value against `outputSchema`, for a process that holds only the schema. */
export async function checkOutputSchemaValue(
  outputSchema: unknown,
  value: unknown,
): Promise<ExternalOutputSchemaAnswer> {
  const resolved = resolveAgentOutputSchema(outputSchema, "");
  if (!resolved) throw new TypeError("No outputSchema is declared");
  try {
    return { success: true, data: await resolved.parseOutput(JSON.stringify(value)) };
  } catch (error) {
    const reason = typeof error === "object" && error !== null
      ? weakMapRead(mismatchReasons, error)
      : undefined;
    if (reason === undefined) throw error;
    return { success: false, message: reason };
  }
}

function outputSchemaError(
  agentId: string,
  message: string,
  rejection?: OutputSchemaRejection,
): never {
  const error = AGENT_ERROR.create({ detail: `Agent "${agentId}" ${message}` });
  if (rejection) weakMapWrite(rejections, error, rejection);
  throw error;
}

export function attachOutputSchemaParser<TResponse extends object>(
  response: TResponse,
  outputSchema: ResolvedAgentOutputSchema | undefined,
): TResponse {
  if (!outputSchema) return response;
  const parser = outputSchema.parseOutput.bind(outputSchema);
  weakMapWrite(parserDeclarations, parser, outputSchema.declaration);
  Object.defineProperty(response, OUTPUT_SCHEMA_PARSER, {
    value: parser,
    enumerable: false,
    configurable: false,
  });
  return response;
}

export function getOutputSchemaParser(
  response: unknown,
): ((text: string) => Promise<unknown>) | undefined {
  if (typeof response !== "object" || response === null) return undefined;
  const value = (response as OutputSchemaParserHost)[OUTPUT_SCHEMA_PARSER];
  return typeof value === "function" ? value as (text: string) => Promise<unknown> : undefined;
}

/** Whether the agent runtime checked `response` against exactly this declared schema. */
export function isResponseCheckedBy(response: unknown, declaration: unknown): boolean {
  const parser = getOutputSchemaParser(response);
  return parser !== undefined && weakMapRead(parserDeclarations, parser) === declaration;
}

/** Retain schema validation when middleware adds response metadata. */
export function copyOutputSchemaParser<TResponse extends object>(
  source: unknown,
  response: TResponse,
): TResponse {
  const parser = getOutputSchemaParser(source);
  if (parser) {
    Object.defineProperty(response, OUTPUT_SCHEMA_PARSER, {
      value: parser,
      enumerable: false,
      configurable: false,
    });
  }
  return response;
}

function formatValidationIssues(issues: readonly JsonSchemaValidationIssue[]): string {
  return issues
    .map((issue) =>
      `${issue.instancePath || "<root>"}: ${issue.message ?? `failed ${issue.keyword}`}`
    )
    .join("; ");
}

function parseOutputJson(text: string, agentId: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    outputSchemaError(
      agentId,
      `returned output that is not valid JSON for its outputSchema: ${getErrorMessage(error)}`,
      "invalid-json",
    );
  }
}

/**
 * Resolve a configured or per-call `outputSchema`.
 *
 * Returns `undefined` only when no schema was requested. An unusable schema
 * throws instead: a requested schema is never dropped.
 */
export function resolveAgentOutputSchema(
  outputSchema: unknown,
  agentId: string,
  runContractParser: (fn: () => unknown) => unknown = (fn) => fn(),
  /** Read at each check: ends one that runs somewhere else. */
  readCheckSignal?: () => AbortSignal | undefined,
): ResolvedAgentOutputSchema | undefined {
  if (outputSchema === undefined || outputSchema === null) return undefined;

  const checkExternal = typeof outputSchema === "object"
    ? weakMapRead(externalChecks, outputSchema)?.check
    : undefined;
  if (checkExternal) {
    return {
      declaration: outputSchema,
      responseFormat: buildResponseFormat(outputSchema as JsonSchema),
      enforcement: "enforced",
      async parseOutput(text: string): Promise<unknown> {
        const answer = await checkExternal(
          parseOutputJson(text, agentId),
          readCheckSignal?.(),
        );
        if (answer.success) return answer.data;
        outputMismatch(agentId, answer.message);
      },
    };
  }

  if (isContractSchema(outputSchema)) {
    const schema = outputSchema;
    const parse = schema.parse;
    let jsonSchema: JsonSchema;
    try {
      jsonSchema = schemaToJsonSchema(schema);
    } catch (error) {
      outputSchemaError(agentId, `outputSchema conversion failed: ${getErrorMessage(error)}`);
    }
    return {
      declaration: outputSchema,
      responseFormat: buildResponseFormat(jsonSchema),
      enforcement: "enforced",
      async parseOutput(text: string): Promise<unknown> {
        const value = parseOutputJson(text, agentId);
        try {
          return await runContractParser(() => Reflect.apply(parse, schema, [value]));
        } catch (error) {
          outputMismatch(agentId, getErrorMessage(error));
        }
      },
    };
  }

  const jsonSchema = snapshotJsonSchemaObject(outputSchema);
  if (jsonSchema && isInferredJsonSchemaObject(jsonSchema)) {
    let validate: ReturnType<typeof tryCompileJsonSchemaValidator>;
    try {
      validate = tryCompileJsonSchemaValidator(jsonSchema);
    } catch (cause) {
      throw new UncompilableOutputSchemaValidationError(
        `Agent "${agentId}" outputSchema compilation failed`,
        { cause },
      );
    }
    if (!validate) {
      throw new UncompilableOutputSchemaValidationError(
        `Agent "${agentId}" outputSchema has no JSON Schema compiler`,
      );
    }
    return {
      declaration: outputSchema,
      responseFormat: buildResponseFormat(jsonSchema),
      enforcement: "enforced",
      async parseOutput(text: string): Promise<unknown> {
        const value = parseOutputJson(text, agentId);
        const result = await validate(value);
        if (result.success) return result.value;
        outputMismatch(agentId, formatValidationIssues(result.errors));
      },
    };
  }

  outputSchemaError(
    agentId,
    "outputSchema is not a valid Veryfront schema. Use defineSchema() or pass a JSON Schema object.",
  );
}

/**
 * Build the provider-neutral response format.
 *
 * `strict` is left unset: strict structured output additionally requires every
 * property to be required and `additionalProperties: false`, which a schema
 * with optional fields does not satisfy, and a rejected request is worse than a
 * locally validated one.
 *
 * This governs the framework-level flag only. A provider that requires
 * `additionalProperties: false` regardless of this flag satisfies it in its own
 * request builder rather than narrowing what callers may declare here -- see
 * `closeObjectSchemas` in `extensions/ext-llm-anthropic`.
 */
function buildResponseFormat(schema: JsonSchema): RuntimeResponseFormat {
  return { type: "json_schema", name: RESPONSE_FORMAT_NAME, schema };
}

/** Read own structured result fields without invoking accessors. */
export function readStructuredAgentOutput(
  response: unknown,
): { data: unknown; object: unknown } | undefined {
  if (typeof response !== "object" || response === null) return undefined;
  const data = getOwnPropertyDescriptor(response, "data");
  const object = getOwnPropertyDescriptor(response, "object");
  if ((data && !("value" in data)) || (object && !("value" in object))) {
    throw AGENT_ERROR.create({ detail: "Agent result aliases must be own data properties." });
  }
  if (!data && !object) return undefined;
  if (data && object && !isSameValue(data.value, object.value)) {
    const left = snapshotBoundedJsonValue(data.value);
    const right = snapshotBoundedJsonValue(object.value);
    if (!left.success || !right.success || !isDeepStrictEqual(left.value, right.value)) {
      throw AGENT_ERROR.create({ detail: "Agent result data and object aliases conflict." });
    }
  }
  const value = data ? data.value : object!.value;
  return { data: value, object: value };
}

const wholeStructuredOutputs = new WeakMap<object, true>();

/** @internal Ask a durable run to store the structured value of `output` whole, not as an excerpt. */
export function keepWholeStructuredOutput<T extends object>(output: T): T {
  weakMapWrite(wholeStructuredOutputs, output, true);
  return output;
}

/** @internal Whether {@link keepWholeStructuredOutput} marked `output`. */
export function isWholeStructuredOutputKept(output: unknown): boolean {
  return typeof output === "object" && output !== null &&
    weakMapRead(wholeStructuredOutputs, output) === true;
}

/** Keep one canonical structured result on JSON wire boundaries; readers restore `object`. */
export function structuredAgentOutputForWire<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  const type = getOwnPropertyDescriptor(value, "type");
  if (!type || !("value" in type) || (type.value !== "message-finish" && type.value !== "finish")) {
    return value;
  }
  const data = getOwnPropertyDescriptor(value, "data");
  const object = getOwnPropertyDescriptor(value, "object");
  if (
    !data || !("value" in data) || !object || !("value" in object) ||
    !isSameValue(data.value, object.value)
  ) {
    return value;
  }
  const { object: _legacyAlias, ...wireValue } = value as Record<string, unknown>;
  return wireValue as T;
}
