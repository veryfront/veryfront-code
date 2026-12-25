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
import type { ToolSearchMatch } from "./tool-exposure.ts";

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

// Read only the detached snapshot. Never interpolate descriptions, defaults or enum values.
function inputSignature(schema: BoundedJsonValue): string | undefined {
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) return;
  if (
    schema.oneOf !== undefined || schema.anyOf !== undefined || schema.allOf !== undefined ||
    schema.$ref !== undefined || schema.if !== undefined
  ) return;
  const properties = schema.properties;
  const names = keys(properties);
  const required = requiredNames(schema.required, properties, names.length);
  if (!required) return;

  let mandatory = "";
  let optional = "";
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    if (!testPrivateRegExp(/^[A-Za-z_][A-Za-z0-9_]*$/, name)) return;
    const field = properties[name];
    const type = isRecord(field) && typeof field.type === "string" && INPUT_TYPES.has(field.type)
      ? field.type
      : "unknown";
    if (required.has(name)) mandatory += `${mandatory ? ", " : ""}${name}: ${type}`;
    else optional += `${optional || required.size ? ", " : ""}${name}?: ${type}`;
    if (mandatory.length + optional.length + 2 > MAX_SIGNATURE_LENGTH) return;
  }
  return `(${mandatory}${optional})`;
}

function signatureFor(name: string, tools: readonly ToolDefinition[]): string | undefined {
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
      return snapshot.success ? inputSignature(snapshot.value) : undefined;
    } catch {
      // A malformed contract must not prevent other matches from loading.
      continue;
    }
  }
}

/** Enrich only reported matches, after ranking and the step's loading limits. */
export function withToolSignatures(
  matches: readonly ToolSearchMatch[],
  available: readonly ToolDefinition[],
  deferred: readonly ToolDefinition[],
): ToolSearchMatch[] {
  return mapPrivateArray(matches, (match) => {
    const signature = signatureFor(match.name, match.status === "available" ? available : deferred);
    return signature ? { ...match, signature } : match;
  });
}
