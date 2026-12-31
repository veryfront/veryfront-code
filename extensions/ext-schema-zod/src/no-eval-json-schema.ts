/** Interpreted raw schemas for runtimes that prohibit string code generation. */
import type { ErrorObject, ValidateFunction } from "ajv";

type Check = (value: unknown, path: string, errors: ErrorObject[]) => void;
const NO_ASSERTIONS: Check = () => {
  // An unconstrained schema accepts every admitted JSON value.
};
const own = Object.hasOwn;
const pointer = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
const annotations = new Set([
  "$schema",
  "$id",
  "$comment",
  "title",
  "description",
  "default",
  "examples",
  "readOnly",
  "writeOnly",
  "deprecated",
]);
const keywords = new Set([
  "type",
  "const",
  "enum",
  "properties",
  "propertyNames",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "anyOf",
  "oneOf",
  "allOf",
  "$defs",
  "definitions",
  "$ref",
]);
const types = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const equal = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = Object.keys(a), right = Object.keys(b);
  return left.length === right.length &&
    left.every((key) =>
      own(b, key) && equal((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
    );
};

type RawSchema = Record<string, unknown>;
type Compile = (raw: unknown, location: string) => Check;

function fail(
  errors: ErrorObject[],
  instancePath: string,
  schemaPath: string,
  keyword: string,
  params: Record<string, unknown> = {},
  message = `must satisfy ${keyword}`,
): void {
  errors.push({ instancePath, schemaPath: `${schemaPath}/${keyword}`, keyword, params, message });
}

function validateKeywords(schema: RawSchema): void {
  for (const key of Object.keys(schema)) {
    if (!keywords.has(key) && !annotations.has(key)) {
      throw new Error(`JSON Schema keyword ${key} is not supported without code generation`);
    }
  }
}

function validateAnnotations(schema: RawSchema, location: string): void {
  if (location !== "#" && (own(schema, "$id") || own(schema, "$schema"))) {
    throw new Error("Nested JSON Schema resources are not supported without code generation");
  }
  for (const key of ["$schema", "$id", "$comment", "title", "description"]) {
    if (schema[key] !== undefined && typeof schema[key] !== "string") {
      throw new TypeError(`Invalid JSON Schema ${key}`);
    }
  }
  for (const key of ["readOnly", "writeOnly", "deprecated"]) {
    if (schema[key] !== undefined && typeof schema[key] !== "boolean") {
      throw new TypeError(`Invalid JSON Schema ${key}`);
    }
  }
  if (schema.examples !== undefined && !Array.isArray(schema.examples)) {
    throw new TypeError("Invalid JSON Schema examples");
  }
}

function declaredTypes(schema: RawSchema): unknown[] {
  if (schema.type === undefined) return [];
  const result = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (
    !result.length || new Set(result).size !== result.length ||
    result.some((type) => typeof type !== "string" || !types.has(type))
  ) {
    throw new TypeError("Invalid JSON Schema type");
  }
  return result;
}

function validateBounds(schema: RawSchema): void {
  for (const key of ["minItems", "maxItems", "minLength", "maxLength"]) {
    if (
      schema[key] !== undefined &&
      (!Number.isSafeInteger(schema[key]) || (schema[key] as number) < 0)
    ) throw new TypeError(`Invalid JSON Schema ${key}`);
  }
  for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) {
    if (
      schema[key] !== undefined &&
      (typeof schema[key] !== "number" || !Number.isFinite(schema[key]))
    ) throw new TypeError(`Invalid JSON Schema ${key}`);
  }
}

function requiredKeys(schema: RawSchema): string[] {
  const result = schema.required === undefined ? [] : schema.required;
  if (
    !Array.isArray(result) || result.some((key) => typeof key !== "string") ||
    new Set(result).size !== result.length
  ) throw new TypeError("Invalid JSON Schema required");
  return result;
}

function matchesType(value: unknown, type: unknown): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    default:
      return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function primitiveCheck(schema: RawSchema, location: string): Check {
  const declared = declaredTypes(schema);
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length)) {
    throw new TypeError("Invalid JSON Schema enum");
  }
  if (
    Array.isArray(schema.enum) &&
    schema.enum.some((value, index, values) =>
      values.slice(0, index).some((other) => equal(value, other))
    )
  ) {
    throw new TypeError("Invalid JSON Schema enum: duplicate values");
  }
  if (!declared.length && !own(schema, "const") && schema.enum === undefined) return NO_ASSERTIONS;
  return (value, path, errors) => {
    if (declared.length && !declared.some((type) => matchesType(value, type))) {
      fail(errors, path, location, "type");
    }
    if (own(schema, "const") && !equal(value, schema.const)) fail(errors, path, location, "const");
    if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => equal(value, candidate))) {
      fail(errors, path, location, "enum");
    }
  };
}

function codePointLength(value: string): number {
  let length = 0;
  let index = 0;
  while (index < value.length) {
    const first = value.charCodeAt(index);
    const second = value.charCodeAt(index + 1);
    const pair = first >= 0xD800 && first <= 0xDBFF && second >= 0xDC00 && second <= 0xDFFF;
    index += pair ? 2 : 1;
    length++;
  }
  return length;
}

function stringCheck(schema: RawSchema, location: string): Check {
  if (schema.pattern !== undefined && typeof schema.pattern !== "string") {
    throw new TypeError("Invalid JSON Schema pattern");
  }
  const pattern = typeof schema.pattern === "string" ? new RegExp(schema.pattern, "u") : undefined;
  const hasLength = typeof schema.minLength === "number" || typeof schema.maxLength === "number";
  if (!hasLength && !pattern) return NO_ASSERTIONS;
  return (value, path, errors) => {
    if (typeof value !== "string") return;
    const length = hasLength ? codePointLength(value) : 0;
    if (typeof schema.minLength === "number" && length < schema.minLength) {
      fail(errors, path, location, "minLength");
    }
    if (typeof schema.maxLength === "number" && length > schema.maxLength) {
      fail(errors, path, location, "maxLength");
    }
    if (pattern && !pattern.test(value)) fail(errors, path, location, "pattern");
  };
}

function numberCheck(schema: RawSchema, location: string): Check {
  if (
    ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"].every((key) =>
      schema[key] === undefined
    )
  ) return NO_ASSERTIONS;
  return (value, path, errors) => {
    if (typeof value !== "number") return;
    for (
      const [key, valid] of [
        ["minimum", value >= (schema.minimum as number)],
        ["maximum", value <= (schema.maximum as number)],
        ["exclusiveMinimum", value > (schema.exclusiveMinimum as number)],
        ["exclusiveMaximum", value < (schema.exclusiveMaximum as number)],
      ] as const
    ) {
      if (schema[key] !== undefined && !valid) fail(errors, path, location, key);
    }
  };
}

function arrayCheck(schema: RawSchema, location: string, compile: Compile): Check {
  const items = schema.items === undefined ? undefined : compile(schema.items, `${location}/items`);
  if (
    schema.minItems === undefined && schema.maxItems === undefined &&
    (!items || items === NO_ASSERTIONS)
  ) return NO_ASSERTIONS;
  return (value, path, errors) => {
    if (!Array.isArray(value)) return;
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      fail(errors, path, location, "minItems");
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      fail(errors, path, location, "maxItems");
    }
    if (items && items !== NO_ASSERTIONS) {
      value.forEach((item, index) => items(item, `${path}/${index}`, errors));
    }
  };
}

function compileProperties(
  schema: RawSchema,
  location: string,
  compile: Compile,
): Map<string, Check> {
  const properties = new Map<string, Check>();
  for (const key of ["properties", "$defs", "definitions"]) {
    if (schema[key] === undefined) continue;
    const children = schema[key];
    if (!isRecord(children)) throw new TypeError(`Invalid JSON Schema ${key}`);
    for (const [name, child] of Object.entries(children)) {
      const check = compile(child, `${location}/${key}/${pointer(name)}`);
      if (key === "properties") properties.set(name, check);
    }
  }
  return properties;
}

function objectCheck(schema: RawSchema, location: string, compile: Compile): Check {
  const required = requiredKeys(schema);
  const properties = compileProperties(schema, location, compile);
  const names = schema.propertyNames === undefined
    ? NO_ASSERTIONS
    : compile(schema.propertyNames, `${location}/propertyNames`);
  const additional = schema.additionalProperties === undefined
    ? NO_ASSERTIONS
    : compile(schema.additionalProperties, `${location}/additionalProperties`);
  const checkKeys = names !== NO_ASSERTIONS || additional !== NO_ASSERTIONS;
  if (
    !checkKeys && !required.length &&
    [...properties.values()].every((check) => check === NO_ASSERTIONS)
  ) return NO_ASSERTIONS;
  return (value, path, errors) => {
    if (!isRecord(value)) return;
    for (const key of required) {
      if (!own(value, key)) {
        fail(
          errors,
          path,
          location,
          "required",
          { missingProperty: key },
          `must have required property '${key}'`,
        );
      }
    }
    for (const [key, check] of properties) {
      if (own(value, key)) check(value[key], `${path}/${pointer(key)}`, errors);
    }
    if (!checkKeys) return;
    for (const key of Object.keys(value)) {
      names(key, path, errors);
      if (properties.has(key) || additional === NO_ASSERTIONS) continue;
      if (schema.additionalProperties === false) {
        fail(
          errors,
          path,
          location,
          "additionalProperties",
          { additionalProperty: key },
          `must not have additional property '${key}'`,
        );
      } else {
        additional(value[key], `${path}/${pointer(key)}`, errors);
      }
    }
  };
}

function groupMatches(keyword: string, matches: number, total: number): boolean {
  if (keyword === "allOf") return matches === total;
  if (keyword === "oneOf") return matches === 1;
  return matches > 0;
}

function evaluateBranches(
  checks: Check[],
  value: unknown,
  path: string,
): { matches: number; errors: ErrorObject[] } {
  let matches = 0;
  const errors: ErrorObject[] = [];
  for (const check of checks) {
    const local: ErrorObject[] = [];
    check(value, path, local);
    if (!local.length) matches++;
    local.forEach((error) => errors.push(error));
  }
  return { matches, errors };
}

function groupHasAssertions(keyword: string, checks: Check[]): boolean {
  if (keyword === "allOf") return checks.some((check) => check !== NO_ASSERTIONS);
  if (keyword === "anyOf") return !checks.includes(NO_ASSERTIONS);
  return checks.length !== 1 || checks[0] !== NO_ASSERTIONS;
}

function groupCheck(schema: RawSchema, location: string, compile: Compile): Check {
  const groups: [string, Check[]][] = [];
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (schema[key] === undefined) continue;
    const children = schema[key];
    if (!Array.isArray(children) || !children.length) {
      throw new TypeError(`Invalid JSON Schema ${key}`);
    }
    const checks = children.map((child, index) => compile(child, `${location}/${key}/${index}`));
    if (groupHasAssertions(key, checks)) groups.push([key, checks]);
  }
  if (!groups.length) return NO_ASSERTIONS;
  return (value, path, errors) => {
    for (const [keyword, checks] of groups) {
      const result = evaluateBranches(checks, value, path);
      if (groupMatches(keyword, result.matches, checks.length)) continue;
      if (keyword === "allOf" || result.matches === 0) {
        result.errors.forEach((error) => errors.push(error));
      }
      if (keyword !== "allOf") fail(errors, path, location, keyword);
    }
  };
}

/** Unsupported keywords fail closed, never become unenforced output assertions. */
export function compileNoEvalJsonSchema(root: RawSchema): ValidateFunction<unknown> {
  const active = new Set<unknown>();
  const draft7 = typeof root.$schema === "string" && root.$schema.includes("draft-07");
  let compilationWork = 0;
  function compileReference(reference: unknown): Check {
    if (typeof reference !== "string" || !reference.startsWith("#/")) {
      throw new Error(
        "Only local JSON Schema pointer references are supported without code generation",
      );
    }
    let target: unknown = root;
    // Match Ajv's fragment handling: decode each path segment independently.
    for (const segment of reference.slice(2).split("/")) {
      const key = decodeURIComponent(segment).replaceAll("~1", "/").replaceAll("~0", "~");
      if ((!isRecord(target) && !Array.isArray(target)) || !own(target, key)) {
        throw new Error("Unresolved JSON Schema reference");
      }
      target = Reflect.get(target, key);
    }
    return compile(target, reference);
  }
  function compile(raw: unknown, location: string): Check {
    if (++compilationWork > 24_000) {
      throw new RangeError("JSON Schema exceeds interpreted compilation work limit");
    }
    if (typeof raw === "boolean") {
      if (raw) return NO_ASSERTIONS;
      return (_value, path, errors) => fail(errors, path, location, "false schema");
    }
    if (!isRecord(raw)) throw new TypeError("JSON Schema must be an object or boolean");
    if (active.has(raw)) {
      throw new Error("Recursive JSON Schema references are not supported without code generation");
    }
    active.add(raw);
    if (draft7 && own(raw, "$ref")) {
      const check = compileReference(raw.$ref);
      active.delete(raw);
      return check;
    }
    validateKeywords(raw);
    validateAnnotations(raw, location);
    validateBounds(raw);
    const checks = [
      primitiveCheck(raw, location),
      stringCheck(raw, location),
      numberCheck(raw, location),
      arrayCheck(raw, location, compile),
      objectCheck(raw, location, compile),
      groupCheck(raw, location, compile),
    ];
    if (raw.$ref !== undefined) checks.push(compileReference(raw.$ref));
    active.delete(raw);
    const asserted = checks.filter((check) => check !== NO_ASSERTIONS);
    if (!asserted.length) return NO_ASSERTIONS;
    return (value, path, errors) => {
      for (const check of asserted) check(value, path, errors);
    };
  }
  const check = compile(root, "#");
  const validate = ((value: unknown) => {
    const errors: ErrorObject[] = [];
    check(value, "", errors);
    validate.errors = errors.length ? errors : null;
    return errors.length === 0;
  }) as ValidateFunction<unknown>;
  return validate;
}
