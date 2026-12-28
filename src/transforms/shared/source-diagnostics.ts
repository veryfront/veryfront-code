/**
 * Tell a problem in authored source apart from a failure of the build itself.
 *
 * Compilers and parsers attach a source position to the errors they raise about
 * the code they were given. An error without one is not evidence that the
 * source is at fault.
 *
 * @module transforms/shared/source-diagnostics
 */

const ESBUILD_SOURCE_DIAGNOSTIC = Symbol.for(
  "veryfront.bundler.esbuild-source-diagnostic",
);
const ObjectPrototypeHasOwnProperty = Object.prototype.hasOwnProperty;
const ReflectApply = Reflect.apply;
const ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;

function readOwnDataProperty(value: unknown, key: PropertyKey): unknown {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    return undefined;
  }
  try {
    const descriptor = ReflectGetOwnPropertyDescriptor(value, key);
    if (
      descriptor !== undefined &&
      ReflectApply(ObjectPrototypeHasOwnProperty, descriptor, ["value"]) === true
    ) {
      return descriptor.value;
    }
  } catch {
    // A hostile proxy cannot provide trusted source-diagnostic evidence.
  }
  return undefined;
}

/** True for an esbuild error that points at a location in the source. */
export function isEsbuildSourceDiagnostic(error: unknown): boolean {
  return readOwnDataProperty(error, ESBUILD_SOURCE_DIAGNOSTIC) === true;
}

/** True when the bundler refused a file, also when its check did not finish in time. */
export function isSourceCheckError(error: unknown): boolean {
  return readOwnDataProperty(error, "name") === "SourceCheckError";
}

/** True for a parser error that carries a position in the source. */
export function isParserSourceDiagnostic(error: unknown): boolean {
  const loc = readOwnDataProperty(error, "loc");
  if (loc !== null && typeof loc === "object") return true;
  if (readOwnDataProperty(error, "code") === "BABEL_PARSE_ERROR") return true;
  return typeof readOwnDataProperty(error, "pos") === "number";
}

/**
 * True for a message the MDX compiler raised about the source. Every such
 * message names the syntax package and rule that rejected it. An unclosed tag
 * carries its position only in the text, so a position cannot be required.
 */
export function isMdxSourceDiagnostic(error: unknown): boolean {
  const source = readOwnDataProperty(error, "source");
  return typeof source === "string" &&
    /(?:^|-)mdx(?:-|$)|micromark|remark|recma|rehype/.test(source) &&
    typeof readOwnDataProperty(error, "ruleId") === "string";
}
