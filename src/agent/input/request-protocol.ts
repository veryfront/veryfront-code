import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { INVALID_ARGUMENT, NETWORK_ERROR } from "#veryfront/errors";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import {
  getHumanInputFieldSchema,
  getHumanInputOptionSchema,
  humanInputRequestBaseFields,
} from "./human-input.ts";
export {
  buildInputRequestLifecycleDataEvent,
  getCreateInputRequestResponseSchema,
  getGetInputRequestResponseSchema,
  getInputRequestLifecycleDataEventSchema,
  getInputRequestOutputSchema,
  getInputRequestRestSchema,
  getInputResponseRestSchema,
  getInputResponseValuesSchema,
  type InputRequestOutput,
  type InputRequestRestOutput,
  type InputResponseRestOutput,
  parseCanonicalInputRequest,
} from "./request-lifecycle.ts";
import { type InputRequestOutput, parseCanonicalInputRequest } from "./request-lifecycle.ts";

// `formInputToolInputSchema` is `HumanInputRequestSchema` minus its `metadata`
// field. The contract DSL doesn't expose `.omit(...)`, so we share the base
// shape via `humanInputRequestBaseFields(v)` and construct two object schemas.
/** Zod schema for get form input tool input. */
export const getFormInputToolInputSchema = defineSchema((v) =>
  v.object(humanInputRequestBaseFields(v))
);

// The hosted model must not request presentation controls that the durable API rejects.
// Keep local form schemas and their public inferred types unchanged.
const getDurableHumanInputFieldSchema = defineSchema((v) => {
  const base = {
    name: v.string().min(1).max(128),
    label: v.string().min(1).max(256),
    description: v.string().max(1024).optional(),
    required: v.boolean().optional().default(false),
    secret: v.boolean().optional().default(false),
  };
  return v.discriminatedUnion("type", [
    v.object({
      ...base,
      type: v.enum(["text", "email", "url", "password", "number"] as const),
      defaultValue: v.string().optional(),
    }),
    v.object({ ...base, type: v.literal("textarea"), defaultValue: v.string().optional() }),
    v.object({
      ...base,
      type: v.literal("select"),
      options: v.array(getHumanInputOptionSchema()).min(1),
      multiple: v.boolean().optional(),
      allowOther: v.boolean().optional(),
      defaultValue: v.union([v.string(), v.array(v.string())]).optional(),
    }),
    v.object({
      ...base,
      type: v.literal("checkbox"),
      defaultValue: v.boolean().optional().default(false),
    }),
    v.object({
      ...base,
      type: v.literal("radio"),
      options: v.array(getHumanInputOptionSchema()).min(1),
      multiple: v.boolean().optional(),
      allowOther: v.boolean().optional(),
      defaultValue: v.union([v.string(), v.array(v.string())]).optional(),
    }),
    v.object({
      ...base,
      type: v.literal("confirm"),
      details: v.array(
        v.object({ label: v.string().min(1).max(1000), value: v.string().max(20000) }),
      ).max(100).optional(),
    }),
  ]).transform((field) => {
    // Existing renderers consume these defaults; they are not advertised to the model.
    if (field.type === "textarea") return { ...field, rows: 3 };
    if (field.type === "confirm") return { ...field, confirmLabel: "Yes", denyLabel: "No" };
    return field;
  });
});

/** Form controls supported by the owning Runs API for hosted execution. */
export const getDurableFormInputToolInputSchema = defineSchema((v) =>
  v.object({
    ...humanInputRequestBaseFields(v),
    fields: v.array(getDurableHumanInputFieldSchema()).min(1),
  })
);

/** Zod schema for get create input request request. */
export const getCreateInputRequestRequestSchema = defineSchema((v) =>
  v.object({
    run_id: v.string().min(1),
    tool_call_id: v.string().min(1),
    kind: v.literal("form"),
    requested_responder_type: v.literal("human"),
    title: v.string(),
    description: v.string().optional(),
    fields: v.array(getHumanInputFieldSchema()).min(1),
    // Note: original used `.datetime({ offset: true })`; the contract DSL only
    // exposes `.datetime()` without the offset option. Validation is slightly
    // looser (offset is no longer enforced); acceptable for migration.
    expires_at: v.string().datetime(),
    metadata: v.record(v.string(), v.unknown()).optional(),
  })
);

/** Input payload for form input tool. */
export type FormInputToolInput = InferSchema<ReturnType<typeof getFormInputToolInputSchema>>;
function toCanonicalInputRequestField(source: Record<string, unknown>) {
  const unsupportedOptions = [
    "placeholder",
    "pattern",
    "minLength",
    "maxLength",
    "min",
    "max",
    "rows",
    "confirmLabel",
    "denyLabel",
  ];
  for (const property of unsupportedOptions) {
    const value = source[property];
    if (value === undefined) continue;
    // These values are injected by the form parser and match the default controls.
    if (source.type === "textarea" && property === "rows" && value === 3) continue;
    if (source.type === "confirm" && property === "confirmLabel" && value === "Yes") continue;
    if (source.type === "confirm" && property === "denyLabel" && value === "No") continue;
    throw INVALID_ARGUMENT.create({
      detail: `Canonical input field "${source.name}" does not support "${property}"`,
    });
  }
  const type = source.secret === true ? "password" : source.type;
  let defaultValue = source.defaultValue;
  if (type === "number" && typeof defaultValue === "string") {
    if (defaultValue.trim() === "" || !Number.isFinite(Number(defaultValue))) {
      throw INVALID_ARGUMENT.create({
        detail:
          `Canonical input field "${source.name}" requires a finite, non-empty numeric defaultValue`,
      });
    }
    defaultValue = Number(defaultValue);
  }
  return Object.fromEntries(
    Object.entries({
      name: source.name,
      label: source.label,
      description: source.description,
      required: source.required,
      type,
      ...(type !== "password" ? { default: defaultValue } : {}),
      ...(source.options ? { options: source.options } : {}),
      ...(source.multiple !== undefined ? { multiple: source.multiple } : {}),
      ...(source.allowOther !== undefined ? { allowOther: source.allowOther } : {}),
      ...(source.details !== undefined ? { details: source.details } : {}),
    }).filter(([, value]) => value !== undefined),
  );
}

/** Request payload for create input. */
export async function createInputRequest(input: {
  visitorAnswers?: boolean;
  authToken: string;
  apiUrl: string;
  send?: typeof fetch;
  conversationId: string;
  runId: string;
  canonicalRunId?: string;
  toolCallId: string;
  form: FormInputToolInput;
  expiresAt: string;
}): Promise<InputRequestOutput> {
  const canonicalRunId = input.canonicalRunId ?? input.runId;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(canonicalRunId)) {
    throw NETWORK_ERROR.create({ detail: "Canonical run identity is required for input requests" });
  }
  const { run_id: _runId, kind: _kind, ...requestBody } = getCreateInputRequestRequestSchema()
    .parse({
      run_id: input.runId,
      tool_call_id: input.toolCallId,
      kind: "form",
      requested_responder_type: "human",
      title: input.form.title,
      ...(input.form.description ? { description: input.form.description } : {}),
      fields: input.form.fields,
      expires_at: input.expiresAt,
      ...(input.form.submitLabel ? { metadata: { submitLabel: input.form.submitLabel } } : {}),
    });
  const response = await (input.send ?? fetch)(
    `${input.apiUrl}/runs/${canonicalRunId}/input-requests`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.authToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `runtime-input:${await computeHash(
          `${canonicalRunId}:${input.toolCallId}`,
        )}`,
      },
      body: JSON.stringify({
        ...requestBody,
        // The live tool polls for the answer. Only a parked run can accept a tool result.
        ...(input.visitorAnswers
          ? { delivery: "none", metadata: { ...requestBody.metadata, visitor_answers: true } }
          : {}),
        fields: requestBody.fields.map((field) =>
          toCanonicalInputRequestField(field as Record<string, unknown>)
        ),
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw NETWORK_ERROR.create({
      detail: detail || `Failed to create durable input request (HTTP ${response.status})`,
    });
  }

  return parseCanonicalInputRequest(await response.json(), input.conversationId);
}

/** Request payload for get input. */
export async function getInputRequest(input: {
  authToken: string;
  apiUrl: string;
  send?: typeof fetch;
  conversationId: string;
  inputRequestId: string;
}): Promise<InputRequestOutput> {
  const response = await (input.send ?? fetch)(
    `${input.apiUrl}/input-requests/${input.inputRequestId}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${input.authToken}`,
      },
      signal: AbortSignal.timeout(15_000),
    },
  );

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw NETWORK_ERROR.create({
      detail: detail || `Failed to fetch durable input request (HTTP ${response.status})`,
    });
  }

  return parseCanonicalInputRequest(await response.json(), input.conversationId);
}
