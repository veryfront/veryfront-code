import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isProductionMode, shouldHideRoute } from "./route-visibility-policy.ts";
import type { HandlerContext } from "../types.ts";

function createContext(overrides: Partial<HandlerContext> = {}): HandlerContext {
  return {
    projectDir: "/test",
    adapter: {} as HandlerContext["adapter"],
    securityConfig: null,
    ...overrides,
  };
}

const prodConfig = {
  fs: { veryfront: { apiBaseUrl: "http://test", productionMode: true } },
};

const previewRequestContext = {
  mode: "preview" as const,
  slug: "test",
  branch: null,
  token: "",
};

const productionRequestContext = {
  mode: "production" as const,
  slug: "test",
  branch: null,
  token: "",
};

describe("request route visibility policy", () => {
  it("honors an explicit production config override", () => {
    assertEquals(isProductionMode(createContext({ config: prodConfig })), true);
    assertEquals(
      isProductionMode(
        createContext({ config: prodConfig, requestContext: previewRequestContext }),
      ),
      true,
    );
  });

  it("uses resolved environment before request context mode", () => {
    assertEquals(
      isProductionMode(
        createContext({
          resolvedEnvironment: "preview",
          requestContext: productionRequestContext,
        }),
      ),
      false,
    );
    assertEquals(
      isProductionMode(createContext({ requestContext: productionRequestContext })),
      true,
    );
    assertEquals(isProductionMode(createContext()), false);
  });

  it("hides dot-segment routes on released sites and in hosted Previews", () => {
    const production = createContext({ requestContext: productionRequestContext });
    const preview = createContext({ requestContext: previewRequestContext });

    for (const ctx of [production, preview]) {
      for (const slug of [".veryfront/notes", "docs/.draft/page", ".notes"]) {
        assertEquals(shouldHideRoute(ctx, slug), true, slug);
      }
      for (const slug of ["", "docs/public", "items/record.v2", "files/src%2F.github"]) {
        assertEquals(shouldHideRoute(ctx, slug), false, slug);
      }
    }
    assertEquals(shouldHideRoute(production, ".well-known/security"), true);
    assertEquals(shouldHideRoute(preview, ".well-known/security"), false);
  });

  it("keeps dot-segment routes in local development", () => {
    const local = createContext({
      isLocalProject: true,
      requestContext: previewRequestContext,
    });
    assertEquals(shouldHideRoute(local, ".veryfront/notes"), false);
  });
});
