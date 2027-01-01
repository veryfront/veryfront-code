import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import * as securityModule from "./index.ts";
import * as internalSecurityModule from "./internal.ts";
import * as publicSecurityModule from "./public.ts";
import { AuthHandler } from "./http/auth.ts";
import { isValidSecurityConfig, loadSecurityConfig, SecurityConfigLoader } from "./http/config.ts";
import { setCors } from "./http/middleware/index.ts";
import { validatePathSync } from "./path-validation.ts";

describe("security/index.ts exports", () => {
  it("exposes separate public and internal security subpaths", async () => {
    const denoConfig = JSON.parse(
      await Deno.readTextFile(new URL("../../deno.json", import.meta.url)),
    ) as { exports?: Record<string, string> };

    assertEquals(denoConfig.exports?.["./security"], "./src/security/public.ts");
    assertEquals(denoConfig.exports?.["./internal/security"], "./src/security/internal.ts");
    assertStrictEquals(
      publicSecurityModule.applySecurityHeaders,
      securityModule.applySecurityHeaders,
    );
    assertStrictEquals(
      publicSecurityModule.validateLexicalPath,
      securityModule.validateLexicalPath,
    );
    assertStrictEquals(internalSecurityModule.AuthHandler, AuthHandler);
    assertStrictEquals(internalSecurityModule.SecurityConfigLoader, SecurityConfigLoader);
  });

  it("keeps the public runtime surface explicit", () => {
    assertEquals(
      Object.keys(publicSecurityModule).sort(),
      [
        "INPUT_VALIDATION_FAILED",
        "applyCsrfCookie",
        "applySecurityHeaders",
        "cors",
        "corsSimple",
        "createValidatedHandler",
        "createValidationError",
        "createValidator",
        "generateCsrfToken",
        "generateNonce",
        "isRequestBodyTooLargeError",
        "parseFormData",
        "parseJsonBody",
        "parseQueryParams",
        "readBodyWithLimit",
        "validateCsrf",
        "validateLexicalPath",
      ].sort(),
    );
  });

  it("keeps the moved runtime helpers available internally", () => {
    const helpers = [
      "AuthHandler",
      "BUILD_HELPER_PERMISSIONS",
      "BaseHandler",
      "CACHE_DURATIONS",
      "CORS_MAX_AGE",
      "CommonSchemas",
      "CsrfHandler",
      "DEFAULT_CORS_HEADERS",
      "DEFAULT_CORS_METHODS",
      "DEFAULT_LIMITS",
      "PathValidationError",
      "ResponseBuilder",
      "SECURITY_VIOLATION",
      "SERVER_PERMISSIONS",
      "SecureFs",
      "SecurityConfigLoader",
      "ValidationPresets",
      "WORKFLOW_RUN_PERMISSIONS",
      "applyCORSHeaders",
      "applyCORSHeadersSync",
      "buildCacheControl",
      "createResponseBuilder",
      "createSecureFs",
      "getSecurityHeader",
      "handleCORSPreflight",
      "isPreflightRequest",
      "sanitizePathForDisplay",
      "setCors",
      "shouldApplyCORS",
      "validateCORSConfig",
      "validateOrigin",
      "validateOriginSync",
      "validatePath",
      "validateRequestLimits",
      "wrapAdapterWithSecurity",
    ] as const;
    for (const name of helpers) {
      assert(Object.hasOwn(internalSecurityModule, name), name);
      assertStrictEquals(internalSecurityModule[name], securityModule[name], name);
    }
  });

  it("keeps the http security helpers wired to their source modules", () => {
    assertEquals(securityModule.AuthHandler, AuthHandler);
    assertEquals(securityModule.isValidSecurityConfig, isValidSecurityConfig);
    assertEquals(securityModule.loadSecurityConfig, loadSecurityConfig);
    assertEquals(securityModule.SecurityConfigLoader, SecurityConfigLoader);
    assertEquals(securityModule.setCors, setCors);
    assertEquals(securityModule.validatePathSync, validatePathSync);
  });
});
