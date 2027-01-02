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
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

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

/** A limit worth showing. Generated schemas bound every integer by the safe range, which says nothing. */
function bound(value: BoundedJsonValue | undefined): number | undefined {
  return typeof value === "number" && value > -MAX_SAFE_INTEGER && value < MAX_SAFE_INTEGER
    ? value
    : undefined;
}

/** The numbers a field takes: ` 1..55`, ` >=1`, ` >0`, or nothing when the schema sets no limit. */
export function numberRange(schema: BoundedJsonValue | undefined): string {
  if (!isRecord(schema) || (schema.type !== "integer" && schema.type !== "number")) return "";
  const minimum = bound(schema.minimum);
  const maximum = bound(schema.maximum);
  const above = bound(schema.exclusiveMinimum);
  const below = bound(schema.exclusiveMaximum);
  if (
    minimum !== undefined && maximum !== undefined && above === undefined && below === undefined
  ) {
    return ` ${minimum}..${maximum}`;
  }
  let text = "";
  if (minimum !== undefined) text += ` >=${minimum}`;
  if (above !== undefined) text += ` >${above}`;
  if (maximum !== undefined) text += ` <=${maximum}`;
  if (below !== undefined) text += ` <${below}`;
  return text;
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

function objectOutline(schema: JsonRecord, depth: number): string {
  if (!isRecord(schema.properties) || depth >= MAX_DEPTH) return "object";
  return fieldsOutline(schema, schema.properties, depth + 1) ?? "object";
}

function unionOutline(schema: JsonRecord, depth: number): string | undefined {
  const variants = schema.anyOf ?? schema.oneOf;
  if (isArray(variants)) {
    return union(variants, (variant) => typeOutline(variant, depth + 1)) ?? "unknown";
  }
  if (isArray(schema.type)) {
    return union(schema.type, (type) => typeOutline({ ...schema, type }, depth)) ?? "unknown";
  }
}

function namedTypeOutline(schema: JsonRecord, depth: number): string {
  const { type } = schema;
  if (type === "object") return "object";
  if (type === "array") {
    return `array<${depth < MAX_DEPTH ? typeOutline(schema.items, depth + 1) : "unknown"}>`;
  }
  return typeof type === "string" && PRIMITIVES.has(type)
    ? `${type}${numberRange(schema)}`
    : "unknown";
}

function typeOutline(schema: BoundedJsonValue | undefined, depth: number): string {
  if (!isRecord(schema)) return "unknown";
  // Before the alternatives: beside fields of its own they are rules about those fields, which the outline names.
  if (schema.type === "object" && isRecord(schema.properties)) return objectOutline(schema, depth);
  if (schema.const !== undefined) return literal(schema.const) ?? "unknown";
  const choices = isArray(schema.enum) ? union(schema.enum, literal) : undefined;
  return choices || (unionOutline(schema, depth) ?? namedTypeOutline(schema, depth));
}

// Only where the schema says so, as in the compact signature: most schemas leave it unsaid, and inviting other fields
// there would have the model make them up.
function takesOtherFields(schema: JsonRecord): boolean {
  const { additionalProperties, unevaluatedProperties, patternProperties } = schema;
  return (additionalProperties !== undefined && additionalProperties !== false) ||
    (unevaluatedProperties !== undefined && unevaluatedProperties !== false) ||
    patternProperties !== undefined;
}

function hasConditions(schema: JsonRecord): boolean {
  for (let i = 0; i < CONDITIONS.length; i++) {
    if (schema[CONDITIONS[i]!] !== undefined) return true;
  }
  return false;
}

/** The required names; `undefined` when one is not described, which would make the outline wrong, not just short. */
function requiredFields(schema: JsonRecord, properties: JsonRecord): Set<string> | undefined {
  const required = createPrivateSet<string>();
  if (schema.required === undefined) return required;
  if (!isArray(schema.required)) return;
  for (let i = 0; i < schema.required.length; i++) {
    const name = schema.required[i];
    if (typeof name !== "string" || properties[name] === undefined) return;
    required.add(name);
  }
  return required;
}

/** The required fields, or the others, joined; `undefined` when one cannot be named or they grow too long. */
function listFields(
  properties: JsonRecord,
  include: (name: string) => boolean,
  mark: string,
  depth: number,
): string | undefined {
  const names = keys(properties);
  let text = "";
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    if (!include(name)) continue;
    if (!testPrivateRegExp(FIELD_NAME, name)) return;
    text += `${text ? ", " : ""}${name}${mark}: ${typeOutline(properties[name], depth)}`;
    if (text.length > MAX_OUTLINE_LENGTH) return;
  }
  return text;
}

function fieldsOutline(
  schema: JsonRecord,
  properties: JsonRecord,
  depth: number,
): string | undefined {
  const required = requiredFields(schema, properties);
  if (!required) return;
  const mandatory = listFields(properties, (name) => required.has(name), "", depth);
  const optional = listFields(properties, (name) => !required.has(name), "?", depth);
  if (mandatory === undefined || optional === undefined) return;
  let fields = mandatory;
  if (optional) fields += `${fields ? ", " : ""}${optional}`;
  if (takesOtherFields(schema)) fields += `${fields ? ", " : ""}...other fields`;
  if (fields.length > MAX_OUTLINE_LENGTH) return;
  return `{${fields}}${hasConditions(schema) ? " (some fields depend on others)" : ""}`;
}

/**
 * The inputs of a tool whose compact signature would be too long or would hide a rule: every field, nested ones
 * included, with its type, number range and allowed values. Descriptions and defaults are left out. `undefined` when the inputs
 * cannot be listed truthfully within the limit.
 */
export function inputOutline(schema: BoundedJsonValue): string | undefined {
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) return;
  return fieldsOutline(schema, schema.properties, 0);
}
