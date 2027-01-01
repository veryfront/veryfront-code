import { getErrorMessage, VeryfrontError } from "#veryfront/errors";
import { primordialArrayMap } from "#veryfront/platform/compat/primordials/array.ts";
import {
  INPUT_VALIDATION_FAILED_CODE,
  readSchemaValidationErrors,
  type SchemaValidationError,
} from "#veryfront/schemas/validation-errors.ts";
import {
  checkRunOutputBytes,
  measureSerializedRunOutputBytes,
  parseSerializedRunOutput,
  serializeRunOutput,
} from "#veryfront/task/run-output-limit.ts";
import type { ProjectRunExecuteResponse } from "./contract.ts";

const ArrayIsArray = Array.isArray;
const ObjectSetPrototypeOf = Object.setPrototypeOf;

/** A failure's message, read without the live global Error; never throws. */
function errorMessage(error: unknown): string {
  return getErrorMessage(error);
}

/**
 * A workflow input that failed its inputSchema, as a failed run carrying
 * `INPUT_VALIDATION_FAILED` and the validation errors.
 * Any other error yields `null`.
 */
export function createInputValidationFailure(
  error: unknown,
  durationMs: number,
): ProjectRunExecuteResponse | null {
  if (!(error instanceof VeryfrontError) || error.slug !== "input-validation-failed") return null;
  const context = error.context;
  const errors: SchemaValidationError[] | undefined = readSchemaValidationErrors(
    typeof context === "object" && context !== null
      ? (context as { errors?: unknown }).errors
      : undefined,
  );
  if (!errors) return null;
  return {
    success: false,
    error: error.message,
    error_code: INPUT_VALIDATION_FAILED_CODE,
    error_detail: { errors },
    logs: null,
    duration_ms: durationMs,
  };
}

/** Keep artifact identity outside the shared prototype graph during wire serialization. */
function serializeRunResponseEnvelope(response: ProjectRunExecuteResponse): string {
  const envelope = { __proto__: null, ...response };
  if (ArrayIsArray(envelope.artifacts)) {
    envelope.artifacts = ObjectSetPrototypeOf(
      primordialArrayMap(
        envelope.artifacts!,
        (artifact) =>
          typeof artifact === "object" && artifact !== null && !ArrayIsArray(artifact)
            ? { __proto__: null, ...artifact }
            : artifact,
      ),
      null,
    );
  }
  return serializeRunOutput(envelope) ?? "null";
}

/**
 * Applies the run output limit before a response is sent.
 * A successful result over the limit becomes an OUTPUT_TOO_LARGE failure without the result; a
 * failed response drops an oversized result and keeps its own error. Nothing is truncated.
 */
export function enforceRunOutputLimit(response: ProjectRunExecuteResponse): {
  response: ProjectRunExecuteResponse;
  wireJson: string;
} {
  if (!("result" in response)) {
    return { response, wireJson: serializeRunResponseEnvelope(response) };
  }
  // Serialize once: the checked serialization is the one sent, so a result whose `toJSON`
  // or getters change between serializations cannot slip past the limit.
  const serialized = serializeRunOutput(response.result);
  const tooLarge = checkRunOutputBytes(measureSerializedRunOutputBytes(serialized));
  if (!tooLarge) {
    const safeResponse = {
      ...response,
      result: serialized === undefined ? undefined : parseSerializedRunOutput(serialized),
    };
    // Emit the exact bytes that were measured. Re-serializing the parsed copy can grow it,
    // for example `JSON.rawJSON("1e20")` is 4 bytes checked but 21 bytes once parsed.
    const { result: _checked, ...envelope } = response;
    return {
      response: safeResponse,
      wireJson: withSerializedResult(serializeRunResponseEnvelope(envelope), serialized),
    };
  }

  const { result: _oversized, ...withoutResult } = response;
  const safeResponse = response.success
    ? {
      ...withoutResult,
      success: false,
      error: tooLarge.message,
      error_code: tooLarge.code,
      error_detail: tooLarge.detail,
    }
    : withoutResult;
  return { response: safeResponse, wireJson: serializeRunResponseEnvelope(safeResponse) };
}

/** Appends an already serialized `result` member to a serialized response envelope. */
function withSerializedResult(envelopeJson: string, serializedResult: string | undefined): string {
  if (serializedResult === undefined) return envelopeJson;
  const member = `"result":${serializedResult}`;
  return envelopeJson === "{}" ? `{${member}}` : `${envelopeJson.slice(0, -1)},${member}}`;
}

export function createExecutionFailure(
  error: unknown,
  durationMs: number,
): ProjectRunExecuteResponse {
  return {
    success: false,
    error: errorMessage(error),
    logs: null,
    duration_ms: durationMs,
  };
}
