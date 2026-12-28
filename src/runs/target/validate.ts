/**
 * Response validation against the pinned Runs contract. The schemas are generated from
 * `openapi.target.json`, so a payload the contract accepts is accepted here, and the
 * result is typed as the contract's component.
 */
import type { components } from "../contract/runs-api.generated.ts";
import { RUNS_RESPONSE_SCHEMAS } from "../contract/runs-response-schemas.generated.ts";

/** Contract components that `validateRunsResponse` checks. */
export type RunsResponseSchemaName =
  | "Run"
  | "ListRunsResponse"
  | "RunStreamFrame"
  | "RunEvent"
  | "ListRunEventsResponse"
  | "TargetRunEventsResponse"
  | "TargetRunEvent"
  | "ExactRunEvent"
  | "ExactRunEventsResponse"
  | "RunEventSnapshot"
  | "RunEventSummary"
  | "ListRunEventTypesResponse"
  | "RunWait"
  | "InputRequest"
  | "ListInputRequestsResponse"
  | "InputResponse";

/** The contract type of a validated response. */
export type RunsResponseOf<N extends RunsResponseSchemaName> = components["schemas"][N];

/** One place where a payload breaks the contract. */
export interface RunsResponseIssue {
  /** JSON Pointer to the offending value, `""` for the payload itself. */
  path: string;
  /** The contract rule the value breaks. */
  message: string;
}

/** A payload that satisfies the contract, or every issue that keeps it from doing so. */
export type RunsResponseValidation<N extends RunsResponseSchemaName> =
  | { ok: true; value: RunsResponseOf<N> }
  | { ok: false; issues: RunsResponseIssue[] };

type Schema = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
const patterns = new Map<string, RegExp>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    default:
      return false;
  }
}

function deepEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function pointer(path: string, key: string | number): string {
  return `${path}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function resolve(schema: Schema): Schema {
  const ref = schema.$ref;
  if (typeof ref !== "string") return schema;
  const target = RUNS_RESPONSE_SCHEMAS[ref.replace("#/components/schemas/", "")];
  if (!isRecord(target)) throw new Error(`Unknown Runs contract schema ${ref}`);
  return target;
}

function validDateTime(value: string): boolean {
  if (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value))) return false;
  const date = value.slice(0, 10);
  const calendar = new Date(`${date}T00:00:00Z`);
  return calendar.toISOString().slice(0, 10) === date && Number(value.slice(11, 13)) < 24;
}

function checkFormat(format: unknown, value: string): boolean {
  if (format === "uuid") return UUID.test(value);
  if (format === "date-time") return validDateTime(value);
  if (format === "uri") return /^[a-z][a-z0-9+.-]*:[^\s]*$/i.test(value) && URL.canParse(value);
  return true;
}

function checkString(schema: Schema, value: string, path: string, issues: RunsResponseIssue[]) {
  const length = [...value].length;
  if (typeof schema.minLength === "number" && length < schema.minLength) {
    issues.push({ path, message: `must have at least ${schema.minLength} characters` });
  }
  if (typeof schema.maxLength === "number" && length > schema.maxLength) {
    issues.push({ path, message: `must have at most ${schema.maxLength} characters` });
  }
  if (typeof schema.pattern === "string") {
    let pattern = patterns.get(schema.pattern);
    if (!pattern) {
      pattern = new RegExp(schema.pattern, "u");
      patterns.set(schema.pattern, pattern);
    }
    if (!pattern.test(value)) issues.push({ path, message: `must match ${schema.pattern}` });
  }
  if (!checkFormat(schema.format, value)) {
    issues.push({ path, message: `must be a ${String(schema.format)}` });
  }
}

function checkNumber(schema: Schema, value: number, path: string, issues: RunsResponseIssue[]) {
  if (typeof schema.minimum === "number" && value < schema.minimum) {
    issues.push({ path, message: `must be at least ${schema.minimum}` });
  }
  if (typeof schema.maximum === "number" && value > schema.maximum) {
    issues.push({ path, message: `must be at most ${schema.maximum}` });
  }
  if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
    issues.push({ path, message: `must be greater than ${schema.exclusiveMinimum}` });
  }
}

function checkArray(schema: Schema, value: unknown[], path: string, issues: RunsResponseIssue[]) {
  if (typeof schema.minItems === "number" && value.length < schema.minItems) {
    issues.push({ path, message: `must have at least ${schema.minItems} items` });
  }
  if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
    issues.push({ path, message: `must have at most ${schema.maxItems} items` });
  }
  if (isRecord(schema.items)) {
    const items = schema.items;
    value.forEach((item, index) => check(items, item, pointer(path, index), issues));
  }
}

function checkRequired(
  schema: Schema,
  value: Record<string, unknown>,
  path: string,
  issues: RunsResponseIssue[],
) {
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (typeof key === "string" && !Object.hasOwn(value, key)) {
        issues.push({ path: pointer(path, key), message: "is required" });
      }
    }
  }
  checkDependentRequired(schema, value, path, issues);
}

function checkDependentRequired(
  schema: Schema,
  value: Record<string, unknown>,
  path: string,
  issues: RunsResponseIssue[],
) {
  if (isRecord(schema.dependentRequired)) {
    for (const [key, needed] of Object.entries(schema.dependentRequired)) {
      if (!Object.hasOwn(value, key) || !Array.isArray(needed)) continue;
      for (const other of needed) {
        if (typeof other === "string" && !Object.hasOwn(value, other)) {
          issues.push({ path: pointer(path, other), message: `is required with ${key}` });
        }
      }
    }
  }
}

function checkObject(
  schema: Schema,
  value: Record<string, unknown>,
  path: string,
  issues: RunsResponseIssue[],
) {
  checkRequired(schema, value, path, issues);
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const keys = Object.keys(value);
  if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) {
    issues.push({ path, message: `must have at most ${schema.maxProperties} properties` });
  }
  for (const key of keys) {
    const child = pointer(path, key);
    if (isRecord(schema.propertyNames)) check(schema.propertyNames, key, child, issues);
    const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (isRecord(property)) check(property, value[key], child, issues);
    else if (schema.additionalProperties === false) {
      issues.push({ path: child, message: "is not allowed" });
    } else if (isRecord(schema.additionalProperties)) {
      check(schema.additionalProperties, value[key], child, issues);
    }
  }
}

function passes(schema: unknown, value: unknown, path: string): boolean {
  if (!isRecord(schema)) return true;
  const issues: RunsResponseIssue[] = [];
  check(schema, value, path, issues);
  return issues.length === 0;
}

function checkCombinators(
  schema: Schema,
  value: unknown,
  path: string,
  issues: RunsResponseIssue[],
) {
  if (Array.isArray(schema.allOf)) {
    for (const member of schema.allOf) if (isRecord(member)) check(member, value, path, issues);
  }
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((member) => passes(member, value, path))) {
    issues.push({ path, message: "must match one of the contract's variants" });
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((member) => passes(member, value, path)).length;
    if (matches !== 1) {
      issues.push({ path, message: "must match exactly one of the contract's variants" });
    }
  }
  checkConditional(schema, value, path, issues);
}

function checkConditional(
  schema: Schema,
  value: unknown,
  path: string,
  issues: RunsResponseIssue[],
) {
  if (isRecord(schema.not) && passes(schema.not, value, path)) {
    issues.push({ path, message: "must not match the excluded shape" });
  }
  if (isRecord(schema.if)) {
    const branch = passes(schema.if, value, path) ? schema.then : schema.else;
    if (isRecord(branch)) check(branch, value, path, issues);
  }
}

function check(raw: Schema, value: unknown, path: string, issues: RunsResponseIssue[]): void {
  const schema = resolve(raw);
  if (schema !== raw) {
    check(schema, value, path, issues);
    return;
  }
  const types = typeof schema.type === "string" ? [schema.type] : schema.type;
  if (Array.isArray(types) && !types.some((type) => typeMatches(String(type), value))) {
    issues.push({ path, message: `must be ${types.join(" or ")}` });
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => deepEqual(option, value))) {
    issues.push({ path, message: `must be one of ${JSON.stringify(schema.enum)}` });
  }
  if ("const" in schema && !deepEqual(schema.const, value)) {
    issues.push({ path, message: `must be ${JSON.stringify(schema.const)}` });
  }
  if (typeof value === "string") checkString(schema, value, path, issues);
  else if (typeof value === "number") checkNumber(schema, value, path, issues);
  else if (Array.isArray(value)) checkArray(schema, value, path, issues);
  else if (isRecord(value)) checkObject(schema, value, path, issues);
  checkCombinators(schema, value, path, issues);
}

function defaultRequestFields(request: components["schemas"]["InputRequest"]) {
  return {
    ...request,
    fields: request.fields.map((field) => ({ ...field, required: field.required ?? false })),
  };
}

function responseWithDefaults(name: RunsResponseSchemaName, value: unknown): unknown {
  if (name === "InputRequest") {
    return defaultRequestFields(value as components["schemas"]["InputRequest"]);
  }
  if (name === "ListInputRequestsResponse") {
    const page = value as components["schemas"]["ListInputRequestsResponse"];
    return { ...page, data: page.data.map(defaultRequestFields) };
  }
  return value;
}

/**
 * Check a Runs API response body against the pinned contract component `name`.
 *
 * @example
 * ```ts
 * import { validateRunsResponse } from "veryfront/runs/target";
 *
 * const result = validateRunsResponse("InputRequest", await response.json());
 * if (result.ok && result.value.can_respond) console.log("You can answer", result.value.title);
 * ```
 */
export function validateRunsResponse<N extends RunsResponseSchemaName>(
  name: N,
  value: unknown,
): RunsResponseValidation<N> {
  const schema = RUNS_RESPONSE_SCHEMAS[name];
  if (!isRecord(schema)) throw new Error(`Unknown Runs contract schema ${name}`);
  const issues: RunsResponseIssue[] = [];
  check(schema, value, "", issues);
  return issues.length === 0
    ? { ok: true, value: responseWithDefaults(name, value) as RunsResponseOf<N> }
    : { ok: false, issues };
}
