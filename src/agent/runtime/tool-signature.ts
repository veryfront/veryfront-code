import {
  type BoundedJsonValue,
  snapshotByteBoundedJsonValue,
} from "#veryfront/schemas/json-value.ts";
import { mapPrivateArray } from "#veryfront/security/private-array.ts";
import { testPrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import type { ToolDefinition } from "#veryfront/tool";
import { readOwnDataProperty } from "./data-property-descriptor.ts";
import { isRuntimeProviderSchemaHiddenTool } from "./local-tool.ts";
import { isProviderNativeToolExposureDefinition } from "./provider-native-tool-inventory.ts";
import { inputOutline, numberRange } from "./tool-input-outline.ts";
import type { ToolMetadataMatch, ToolSearchMatch } from "./tool-exposure.ts";

const MAX_SIGNATURE_LENGTH = 256;
const MAX_INPUT_BYTES = 65_536;
const INPUT_TYPES = createPrivateSet([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);
const keys = Object.keys;
const isArray = Array.isArray;

function isRecord(value: BoundedJsonValue | undefined): value is Record<string, BoundedJsonValue> {
  return value !== null && typeof value === "object" && !isArray(value);
}

function requiredNames(
  value: BoundedJsonValue | undefined,
  properties: Record<string, BoundedJsonValue>,
  count: number,
): ReadonlySet<string> | undefined {
  const required = createPrivateSet<string>();
  if (value === undefined) return required;
  if (!isArray(value) || value.length > count) return;
  for (let i = 0; i < value.length; i++) {
    const name = value[i];
    if (typeof name !== "string" || properties[name] === undefined) return;
    required.add(name);
  }
  return required;
}

// These constraints can change which top-level arguments are valid or required.
const UNSUPPORTED_CONSTRAINTS = [
  "$ref",
  "$dynamicRef",
  "$recursiveRef",
  "oneOf",
  "anyOf",
  "allOf",
  "if",
  "not",
  "dependencies",
  "dependentRequired",
  "dependentSchemas",
  "patternProperties",
  "propertyNames",
  "minProperties",
  "maxProperties",
  "const",
  "enum",
];

function hasDynamicInputs(schema: Record<string, BoundedJsonValue>): boolean {
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
    return true;
  }
  if (schema.unevaluatedProperties !== undefined && schema.unevaluatedProperties !== false) {
    return true;
  }
  for (let i = 0; i < UNSUPPORTED_CONSTRAINTS.length; i++) {
    if (schema[UNSUPPORTED_CONSTRAINTS[i]!] !== undefined) return true;
  }
  return false;
}

function fieldType(field: BoundedJsonValue | undefined): string {
  return isRecord(field) && typeof field.type === "string" && INPUT_TYPES.has(field.type)
    ? field.type
    : "unknown";
}

// Read only the detached snapshot. Never interpolate descriptions, defaults or enum values.
function inputSignature(schema: BoundedJsonValue): string | undefined {
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) return;
  if (hasDynamicInputs(schema)) return;
  // A range that would cost the whole signature its place is left out instead.
  return formatSignature(schema.properties, schema.required, true) ??
    formatSignature(schema.properties, schema.required, false);
}

function formatSignature(
  properties: Record<string, BoundedJsonValue>,
  requiredFields: BoundedJsonValue | undefined,
  ranges: boolean,
): string | undefined {
  const names = keys(properties);
  const required = requiredNames(requiredFields, properties, names.length);
  if (!required) return;

  let mandatory = "";
  let optional = "";
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    if (!testPrivateRegExp(/^[A-Za-z_]\w*$/, name)) return;
    const type = fieldType(properties[name]) + (ranges ? numberRange(properties[name]) : "");
    if (required.has(name)) mandatory += `${mandatory ? ", " : ""}${name}: ${type}`;
    else optional += `${optional || required.size ? ", " : ""}${name}?: ${type}`;
    if (mandatory.length + optional.length + 2 > MAX_SIGNATURE_LENGTH) return;
  }
  return `(${mandatory}${optional})`;
}

function signatureFor(
  name: string,
  tools: readonly ToolDefinition[],
  summarize: (schema: BoundedJsonValue) => string | undefined,
): string | undefined {
  for (let i = 0; i < tools.length; i++) {
    const tool = tools[i]!;
    try {
      if (
        readOwnDataProperty(tool, "name", "tool") !== name ||
        isRuntimeProviderSchemaHiddenTool(tool)
      ) continue;
      if (isProviderNativeToolExposureDefinition(tool)) return;
      const parameters = readOwnDataProperty(tool, "parameters", "tool", false);
      const snapshot = snapshotByteBoundedJsonValue(parameters, MAX_INPUT_BYTES, true);
      return snapshot.success ? summarize(snapshot.value) : undefined;
    } catch {
      // A malformed contract must not prevent other matches from loading.
      continue;
    }
  }
}

/** What the outlines of one search result may add together: a few wide tools, never a whole group. */
const MAX_OUTLINES_LENGTH = 8_192;

/**
 * As `withToolSignatures`, for tools called through the proxy. The model never receives their schemas, so one without a
 * compact signature gets an outline of its inputs instead: without either it cannot be called at all.
 */
export function withProxyToolInputs<T extends ToolSearchMatch | ToolMetadataMatch>(
  matches: readonly T[],
  available: readonly ToolDefinition[],
  deferred: readonly ToolDefinition[],
): (T & { signature?: string; inputs?: string })[] {
  let left = MAX_OUTLINES_LENGTH;
  return mapPrivateArray(
    withToolSignatures(matches, available, deferred),
    (match): T & { signature?: string; inputs?: string } => {
      if (match.signature) return match;
      const tools = match.status === "available" ? available : deferred;
      const inputs = signatureFor(match.name, tools, inputOutline);
      if (!inputs || inputs.length > left) return match;
      left -= inputs.length;
      return { ...match, inputs };
    },
  );
}

/** Enrich only reported matches, after ranking and the step's loading limits. */
export function withToolSignatures<T extends ToolSearchMatch | ToolMetadataMatch>(
  matches: readonly T[],
  available: readonly ToolDefinition[],
  deferred: readonly ToolDefinition[],
): (T & { signature?: string })[] {
  return mapPrivateArray(matches, (match) => {
    const signature = signatureFor(
      match.name,
      match.status === "available" ? available : deferred,
      inputSignature,
    );
    return signature ? { ...match, signature } : match;
  });
}
