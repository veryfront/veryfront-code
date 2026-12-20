/** Interpreted raw schemas for runtimes that prohibit string code generation. */
import type { ErrorObject, ValidateFunction } from "ajv";
import type { JsonSchema } from "veryfront/extensions/schema";

type Check = (value: unknown, path: string, errors: ErrorObject[]) => void;
const own = (value: object, key: string) => Object.hasOwn(value, key);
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

/** Unsupported keywords fail closed, never become unenforced output assertions. */
export function compileNoEvalJsonSchema(root: JsonSchema): ValidateFunction<unknown> {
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
    for (const segment of decodeURIComponent(reference.slice(2)).split("/")) {
      const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!target || typeof target !== "object" || !own(target, key)) {
        throw new Error("Unresolved JSON Schema reference");
      }
      target = (target as Record<string, unknown>)[key];
    }
    return compile(target, reference);
  }
  function compile(raw: unknown, location: string): Check {
    if (++compilationWork > 24_000) {
      throw new RangeError("JSON Schema exceeds interpreted compilation work limit");
    }
    if (typeof raw === "boolean") {
      return (value, path, errors) => {
        if (!raw) fail(errors, path, location, "false schema", value);
      };
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new TypeError("JSON Schema must be an object or boolean");
    }
    if (active.has(raw)) {
      throw new Error("Recursive JSON Schema references are not supported without code generation");
    }
    active.add(raw);
    const schema = raw as Record<string, unknown>;
    if (draft7 && own(schema, "$ref")) {
      const check = compileReference(schema.$ref);
      active.delete(raw);
      return check;
    }
    if (location !== "#" && (own(schema, "$id") || own(schema, "$schema"))) {
      throw new Error("Nested JSON Schema resources are not supported without code generation");
    }
    for (const key of Object.keys(schema)) {
      if (!keywords.has(key) && !annotations.has(key)) {
        throw new Error(`JSON Schema keyword ${key} is not supported without code generation`);
      }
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
    const declaredTypes = schema.type === undefined
      ? []
      : Array.isArray(schema.type)
      ? schema.type
      : [schema.type];
    if (
      schema.type !== undefined &&
      (!declaredTypes.length || new Set(declaredTypes).size !== declaredTypes.length ||
        declaredTypes.some((type) => typeof type !== "string" || !types.has(type)))
    ) throw new TypeError("Invalid JSON Schema type");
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
    if (schema.pattern !== undefined && typeof schema.pattern !== "string") {
      throw new TypeError("Invalid JSON Schema pattern");
    }
    const pattern = typeof schema.pattern === "string"
      ? new RegExp(schema.pattern, "u")
      : undefined;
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
    const required = schema.required === undefined ? [] : schema.required;
    if (
      !Array.isArray(required) || required.some((key) => typeof key !== "string") ||
      new Set(required).size !== required.length
    ) throw new TypeError("Invalid JSON Schema required");
    const properties: [string, Check][] = [];
    for (const key of ["properties", "$defs", "definitions"]) {
      if (schema[key] === undefined) continue;
      if (!schema[key] || typeof schema[key] !== "object" || Array.isArray(schema[key])) {
        throw new TypeError(`Invalid JSON Schema ${key}`);
      }
      for (const [name, child] of Object.entries(schema[key])) {
        const check = compile(child, `${location}/${key}/${pointer(name)}`);
        if (key === "properties") properties.push([name, check]);
      }
    }
    const additional = schema.additionalProperties === undefined
      ? undefined
      : compile(schema.additionalProperties, `${location}/additionalProperties`);
    const items = schema.items === undefined
      ? undefined
      : compile(schema.items, `${location}/items`);
    const groups: [string, Check[]][] = [];
    for (const key of ["anyOf", "oneOf", "allOf"]) {
      if (schema[key] === undefined) continue;
      const children = schema[key];
      if (!Array.isArray(children) || !children.length) {
        throw new TypeError(`Invalid JSON Schema ${key}`);
      }
      groups.push([
        key,
        children.map((child, index) => compile(child, `${location}/${key}/${index}`)),
      ]);
    }
    const ref = schema.$ref === undefined ? undefined : compileReference(schema.$ref);
    active.delete(raw);
    return (value, path, errors) => {
      ref?.(value, path, errors);
      if (
        declaredTypes.length &&
        !declaredTypes.some((type) =>
          type === "null"
            ? value === null
            : type === "array"
            ? Array.isArray(value)
            : type === "object"
            ? !!value && typeof value === "object" && !Array.isArray(value)
            : type === "integer"
            ? typeof value === "number" && Number.isInteger(value)
            : typeof value === type
        )
      ) fail(errors, path, location, "type");
      if (own(schema, "const") && !equal(value, schema.const)) {
        fail(errors, path, location, "const");
      }
      if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => equal(value, candidate))) {
        fail(errors, path, location, "enum");
      }
      if (typeof value === "string") {
        const length = Array.from(value).length;
        if (typeof schema.minLength === "number" && length < schema.minLength) {
          fail(errors, path, location, "minLength");
        }
        if (typeof schema.maxLength === "number" && length > schema.maxLength) {
          fail(errors, path, location, "maxLength");
        }
        if (pattern && !pattern.test(value)) fail(errors, path, location, "pattern");
      }
      if (typeof value === "number") {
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
      }
      if (Array.isArray(value)) {
        if (typeof schema.minItems === "number" && value.length < schema.minItems) {
          fail(errors, path, location, "minItems");
        }
        if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
          fail(errors, path, location, "maxItems");
        }
        value.forEach((item, index) => items?.(item, `${path}/${index}`, errors));
      } else if (value && typeof value === "object") {
        for (const key of required) if (!own(value, key)) fail(errors, path, location, "required");
        for (const [key, check] of properties) {
          if (own(value, key)) {
            check((value as Record<string, unknown>)[key], `${path}/${pointer(key)}`, errors);
          }
        }
        for (const key of Object.keys(value)) {
          if (!properties.some(([name]) => name === key)) {
            additional?.(
              (value as Record<string, unknown>)[key],
              `${path}/${pointer(key)}`,
              errors,
            );
          }
        }
      }
      for (const [keyword, checks] of groups) {
        let matches = 0;
        for (const check of checks) {
          const local: ErrorObject[] = [];
          check(value, path, local);
          if (!local.length) matches++;
        }
        if (
          keyword === "allOf"
            ? matches !== checks.length
            : keyword === "oneOf"
            ? matches !== 1
            : matches === 0
        ) fail(errors, path, location, keyword);
      }
    };
  }
  function fail(
    errors: ErrorObject[],
    instancePath: string,
    schemaPath: string,
    keyword: string,
    _value?: unknown,
  ) {
    errors.push({
      instancePath,
      schemaPath: `${schemaPath}/${keyword}`,
      keyword,
      params: {},
      message: `must satisfy ${keyword}`,
    });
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
