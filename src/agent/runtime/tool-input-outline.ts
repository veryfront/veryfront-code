import type { BoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { testPrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";

/** One tool's outline: enough for the widest platform write, a fraction of its schema. */
export const MAX_OUTLINE_LENGTH = 4_096;
const MAX_DEPTH = 6;
const MAX_CHOICES = 40;
const FIELD_NAME = /^[A-Za-z_$][\w$-]{0,127}$/;
/** An allowed value is shown only when it reads as an identifier, so a tool cannot pass prose off as one. */
const SAFE_VALUE = /^[\w.:/@+-]{1,64}$/;
const PRIMITIVES = createPrivateSet(["string", "number", "integer", "boolean", "null"]);
// Rules that decide which listed fields go together. The outline names the fields and says the rules exist.
const CONDITIONS = [
  "if",
  "not",
  "oneOf",
  "anyOf",
  "allOf",
  "dependencies",
  "dependentRequired",
  "dependentSchemas",
];
const keys = Object.keys;
const isArray = Array.isArray;

type JsonRecord = Record<string, BoundedJsonValue>;

function isRecord(value: BoundedJsonValue | undefined): value is JsonRecord {
  return value !== null && typeof value === "object" && !isArray(value);
}

function literal(value: BoundedJsonValue | undefined): string | undefined {
  if (typeof value === "string") {
    return testPrivateRegExp(SAFE_VALUE, value) ? `"${value}"` : undefined;
  }
  return value === null || typeof value === "number" || typeof value === "boolean"
    ? `${value}`
    : undefined;
}

/** Joins the distinct choices of a union; `undefined` when one of them cannot be shown. */
function union(
  values: readonly BoundedJsonValue[],
  show: (value: BoundedJsonValue) => string | undefined,
): string | undefined {
  if (values.length === 0 || values.length > MAX_CHOICES) return;
  const seen = createPrivateSet<string>();
  let text = "";
  for (let i = 0; i < values.length; i++) {
    const shown = show(values[i]!);
    if (shown === undefined) return;
    if (seen.has(shown)) continue;
    seen.add(shown);
    text += `${text ? " | " : ""}${shown}`;
  }
  return text;
}

function typeOutline(schema: BoundedJsonValue | undefined, depth: number): string {
  if (!isRecord(schema)) return "unknown";
  // Before the alternatives: beside fields of its own they are rules about those fields, which the outline names.
  if (schema.type === "object" && isRecord(schema.properties)) {
    return (depth < MAX_DEPTH ? fieldsOutline(schema, depth + 1) : undefined) ?? "object";
  }
  if (schema.const !== undefined) return literal(schema.const) ?? "unknown";
  if (isArray(schema.enum)) {
    const choices = union(schema.enum, literal);
    if (choices) return choices;
  }
  const variants = schema.anyOf ?? schema.oneOf;
  if (isArray(variants)) {
    return union(variants, (variant) => typeOutline(variant, depth + 1)) ?? "unknown";
  }
  const { type } = schema;
  if (isArray(type)) {
    return union(type, (name) => typeOutline({ ...schema, type: name }, depth)) ?? "unknown";
  }
  if (type === "array") {
    const items = depth < MAX_DEPTH ? typeOutline(schema.items, depth + 1) : "unknown";
    return `array<${items}>`;
  }
  if (type === "object") return "object";
  return typeof type === "string" && PRIMITIVES.has(type) ? type : "unknown";
}

// Only where the schema says so, as in the compact signature: most schemas leave it unsaid, and inviting other fields
// there would have the model make them up.
function takesOtherFields(schema: JsonRecord): boolean {
  const { additionalProperties, unevaluatedProperties, patternProperties } = schema;
  return (additionalProperties !== undefined && additionalProperties !== false) ||
    (unevaluatedProperties !== undefined && unevaluatedProperties !== false) ||
    patternProperties !== undefined;
}

function fieldsOutline(schema: JsonRecord, depth: number): string | undefined {
  const properties = schema.properties as JsonRecord;
  const required = createPrivateSet<string>();
  if (schema.required !== undefined) {
    if (!isArray(schema.required)) return;
    for (let i = 0; i < schema.required.length; i++) {
      const name = schema.required[i];
      // A required field that is not described would make the outline wrong, not just short.
      if (typeof name !== "string" || properties[name] === undefined) return;
      required.add(name);
    }
  }
  const names = keys(properties);
  let mandatory = "";
  let optional = "";
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    if (!testPrivateRegExp(FIELD_NAME, name)) return;
    const type = typeOutline(properties[name], depth);
    if (required.has(name)) mandatory += `${mandatory ? ", " : ""}${name}: ${type}`;
    else optional += `${optional || required.size ? ", " : ""}${name}?: ${type}`;
    if (mandatory.length + optional.length > MAX_OUTLINE_LENGTH) return;
  }
  const open = takesOtherFields(schema)
    ? `${mandatory || optional ? ", " : ""}...other fields`
    : "";
  const fields = `{${mandatory}${optional}${open}}`;
  for (let i = 0; i < CONDITIONS.length; i++) {
    if (schema[CONDITIONS[i]!] !== undefined) return `${fields} (some fields depend on others)`;
  }
  return fields;
}

/**
 * The inputs of a tool whose compact signature would be too long or would hide a rule: every field, nested ones
 * included, with its type and allowed values. Descriptions and defaults are left out. `undefined` when the inputs
 * cannot be listed truthfully within the limit.
 */
export function inputOutline(schema: BoundedJsonValue): string | undefined {
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) return;
  return fieldsOutline(schema, 0);
}
