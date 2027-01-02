import { parse } from "npm:@babel/parser@7.29.2";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

const root = new URL("../../../", import.meta.url);
const promisedNames = [
  "AGENT_CONTEXT_WINDOW_EXCEEDED",
  "AGENT_ERROR",
  "AGENT_NOT_FOUND",
  "AGENT_TIMEOUT",
  "ALREADY_EXISTS",
  "AUTHENTICATION_REQUIRED",
  "COST_LIMIT_EXCEEDED",
  "createErrorResponse",
  "createProblemResponse",
  "defineError",
  "ErrorCategory",
  "ErrorCreateOptions",
  "ErrorDefinition",
  "ErrorSlug",
  "errorToResponse",
  "getErrorMessage",
  "INPUT_VALIDATION_FAILED",
  "INVALID_ARGUMENT",
  "isVeryfrontError",
  "NETWORK_ERROR",
  "NOT_SUPPORTED",
  "PERMISSION_DENIED",
  "PROBLEM_JSON_CONTENT_TYPE",
  "RegisteredError",
  "RESOURCE_NOT_FOUND",
  "retryWithBackoff",
  "RetryWithBackoffOptions",
  "RFC9457Response",
  "SERVICE_OVERLOADED",
  "TIMEOUT_ERROR",
  "UNKNOWN_ERROR",
  "VeryfrontError",
  "VeryfrontErrorOptions",
];

function exportedNames(source: string): string[] {
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  return ast.program.body.flatMap((statement) => {
    assert(statement.type === "ExportNamedDeclaration");
    assertEquals(statement.declaration, null);
    assert(statement.source);
    return statement.specifiers.map((specifier) => {
      const name = specifier.exported;
      return name.type === "Identifier" ? name.name : name.value;
    });
  }).sort();
}

describe("stable errors entry point", () => {
  it("exports exactly the promised names", () => {
    const source = Deno.readTextFileSync(new URL("src/errors/index.ts", root));
    assertEquals(
      exportedNames(source),
      [...promisedNames].sort(),
    );
  });
});
