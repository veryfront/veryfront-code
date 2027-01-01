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

import type { JsonSchema, JsonSchemaValidationIssue } from "#veryfront/extensions/schema/index.ts";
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
import { UncompilableOutputSchemaValidationError } from "#veryfront/schemas/validation-errors.ts";

const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const isSameValue = Object.is;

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
  /** Parse and validate model text, or throw naming the failure. */
  parseOutput(text: string): Promise<unknown>;
}

const OUTPUT_SCHEMA_PARSER = Symbol("veryfront.agent.outputSchemaParser");

type OutputSchemaParserHost = {
  [OUTPUT_SCHEMA_PARSER]?: unknown;
};

function outputSchemaError(agentId: string, message: string): never {
  throw AGENT_ERROR.create({ detail: `Agent "${agentId}" ${message}` });
}

export function attachOutputSchemaParser<TResponse extends object>(
  response: TResponse,
  outputSchema: ResolvedAgentOutputSchema | undefined,
): TResponse {
  if (!outputSchema) return response;
  Object.defineProperty(response, OUTPUT_SCHEMA_PARSER, {
    value: outputSchema.parseOutput.bind(outputSchema),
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
): ResolvedAgentOutputSchema | undefined {
  if (outputSchema === undefined || outputSchema === null) return undefined;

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
      responseFormat: buildResponseFormat(jsonSchema),
      enforcement: "enforced",
      async parseOutput(text: string): Promise<unknown> {
        const value = parseOutputJson(text, agentId);
        try {
          return await runContractParser(() => Reflect.apply(parse, schema, [value]));
        } catch (error) {
          outputSchemaError(
            agentId,
            `returned output that failed outputSchema validation: ${getErrorMessage(error)}`,
          );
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
      responseFormat: buildResponseFormat(jsonSchema),
      enforcement: "enforced",
      async parseOutput(text: string): Promise<unknown> {
        const value = parseOutputJson(text, agentId);
        const result = await validate(value);
        if (result.success) return result.value;
        outputSchemaError(
          agentId,
          `returned output that failed outputSchema validation: ${
            formatValidationIssues(result.errors)
          }`,
        );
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
