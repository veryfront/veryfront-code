import { parse } from "npm:@babel/parser@7.29.2";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";

const root = new URL("../../../", import.meta.url);
const promised = [
  "ApplicationIdentity",
  "applyCsrfCookie",
  "applySecurityHeaders",
  "AuthClaimPrimitive",
  "AuthClaimValue",
  "AuthConfig",
  "BasicAuthConfig",
  "BearerAuthConfig",
  "cors",
  "CORSConfig",
  "CORSOptions",
  "corsSimple",
  "createValidatedHandler",
  "createValidationError",
  "createValidator",
  "CSPDirectives",
  "CsrfConfig",
  "CsrfTokenOptions",
  "generateCsrfToken",
  "generateNonce",
  "INPUT_VALIDATION_FAILED",
  "isRequestBodyTooLargeError",
  "LexicalPathValidationOptions",
  "OidcAuthConfig",
  "OriginValidator",
  "parseFormData",
  "ParseFormOptions",
  "parseJsonBody",
  "ParseJsonOptions",
  "ParseQueryOptions",
  "parseQueryParams",
  "PathValidationPolicyOptions",
  "readBodyWithLimit",
  "RequestLimits",
  "SecurityConfig",
  "SerializedApplicationIdentity",
  "SerializedAuthClaims",
  "TrustedProxyAuthConfig",
  "validateCsrf",
  "ValidatedData",
  "ValidatedHandlerConfig",
  "ValidatedHandlerFunction",
  "validateLexicalPath",
  "ValidationLevel",
  "ValidationOptions",
  "ValidationResult",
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

it("security exports exactly the promised names and documented helpers", async () => {
  const policy = JSON.parse(
    await Deno.readTextFile(new URL("scripts/api/public-api.json", root)),
  );
  const source = await Deno.readTextFile(new URL("src/security/public.ts", root));
  assertEquals(policy.entries["./security"], { status: "stable" });
  assertEquals(exportedNames(source), [...promised].sort());
});

it("security keeps implementation helpers on the internal entry point", async () => {
  const config = JSON.parse(await Deno.readTextFile(new URL("deno.json", root)));
  assertEquals(config.exports["./security"], "./src/security/public.ts");
  assertEquals(config.imports["veryfront/security"], "./src/security/index.ts");
  assertEquals(config.exports["./internal/security"], "./src/security/index.ts");
  assertEquals(config.imports["veryfront/internal/security"], "./src/security/index.ts");
  const tsconfig = JSON.parse(await Deno.readTextFile(new URL("tsconfig.json", root)));
  assertEquals(tsconfig.compilerOptions.paths["veryfront/security"], ["./src/security/public.ts"]);
  assertEquals(tsconfig.compilerOptions.paths["veryfront/internal/security"], [
    "./src/security/index.ts",
  ]);
  const cli = await Deno.readTextFile(new URL("cli/commands/serve/split-mode.ts", root));
  assertEquals(cli.includes('from "veryfront/security"'), false);
  assertEquals(cli.includes('from "veryfront/internal/security"'), true);
});
