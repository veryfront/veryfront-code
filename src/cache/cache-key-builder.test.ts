import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd";
import { assertEquals, assertNotEquals, assertThrows } from "#veryfront/testing/assert";
import type { HandlerContext } from "#veryfront/types";
import {
  type CacheKeyContext,
  extractCacheKeyContext,
  getContentHashKey,
  getCurrentCacheKeyContext,
  getProjectScopedKey,
  getProjectScopedKeyAlways,
  isRegistryScopeForProject,
  runWithCacheKeyContext,
  runWithoutCacheKeyContext,
  tryGetCacheKeyContext,
  tryGetRegistryScopeContext,
  tryGetRegistryScopeId,
} from "./cache-key-builder.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import { AsyncLocalStorage } from "node:async_hooks";

describe("cache-key-builder", () => {
  describe("getContentHashKey", () => {
    it("should build key without suffix", () => {
      assertEquals(
        getContentHashKey("prefix", "pages/index.tsx", "abc123"),
        "prefix:pages/index.tsx:abc123",
      );
    });

    it("should build key with suffix", () => {
      assertEquals(
        getContentHashKey("prefix", "pages/index.tsx", "abc123", "ssr"),
        "prefix:pages/index.tsx:abc123:ssr",
      );
    });
  });

  describe("runWithCacheKeyContext", () => {
    it("should provide context within callback", () => {
      const ctx: CacheKeyContext = {
        projectId: "test-project",
        mode: "production",
        versionId: "rel_123",
      };

      const result = runWithCacheKeyContext(ctx, getCurrentCacheKeyContext);

      assertEquals(result, ctx);
    });

    it("should throw on invalid context", () => {
      const invalidCtx: CacheKeyContext = {
        projectId: "",
        mode: "production",
        versionId: "rel_123",
      };

      assertThrows(() => runWithCacheKeyContext(invalidCtx, () => {}), Error);
    });

    it("uses captured async-context operations after project prototype mutation", () => {
      const originalGetStore = Object.getOwnPropertyDescriptor(
        AsyncLocalStorage.prototype,
        "getStore",
      )!;
      const originalRun = Object.getOwnPropertyDescriptor(
        AsyncLocalStorage.prototype,
        "run",
      )!;
      let poisonedCalls = 0;
      const poison = () => {
        poisonedCalls += 1;
        throw new Error("project AsyncLocalStorage hook must not run");
      };
      Object.defineProperty(AsyncLocalStorage.prototype, "getStore", {
        configurable: true,
        value: poison,
      });
      Object.defineProperty(AsyncLocalStorage.prototype, "run", {
        configurable: true,
        value: poison,
      });

      try {
        const ctx: CacheKeyContext = {
          projectId: "test-project",
          mode: "production",
          versionId: "rel_123",
        };
        const result = runWithCacheKeyContext(ctx, () => ({
          active: tryGetCacheKeyContext(),
          suppressed: runWithoutCacheKeyContext(tryGetCacheKeyContext),
        }));

        assertEquals(result.active, ctx);
        assertEquals(result.suppressed, null);
        assertEquals(poisonedCalls, 0);
      } finally {
        Object.defineProperty(AsyncLocalStorage.prototype, "getStore", originalGetStore);
        Object.defineProperty(AsyncLocalStorage.prototype, "run", originalRun);
      }
    });
  });

  describe("getCurrentCacheKeyContext", () => {
    it("should throw when no context set", () => {
      assertThrows(
        () => getCurrentCacheKeyContext(),
        Error,
        "No cache context available",
      );
    });
  });

  describe("tryGetCacheKeyContext", () => {
    it("should return null when no context set", () => {
      assertEquals(tryGetCacheKeyContext(), null);
    });

    it("should return context when set", () => {
      const ctx: CacheKeyContext = {
        projectId: "test",
        mode: "production",
        versionId: "v1",
      };

      const result = runWithCacheKeyContext(ctx, tryGetCacheKeyContext);

      assertEquals(result?.projectId, "test");
    });

    it("returns null when the ambient request has no project identity", async () => {
      const result = await runWithRequestContext(
        {
          projectSlug: "",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: "release-id",
        },
        async () => tryGetCacheKeyContext(),
      );

      assertEquals(
        result,
        null,
        "a request with no project identity must not fall back to a shared cache bucket",
      );
    });

    it("returns null when the ambient production request has no release", async () => {
      const result = await runWithRequestContext(
        {
          projectSlug: "slug",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: null,
        },
        async () => tryGetCacheKeyContext(),
      );

      assertEquals(result, null, "production without a releaseId must skip caching");
    });

    it("derives the ambient scope from project identity, release, and branch", async () => {
      const production = await runWithRequestContext(
        {
          projectSlug: "slug",
          projectId: "p",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: "r",
        },
        async () => tryGetCacheKeyContext(),
      );
      const preview = await runWithRequestContext(
        {
          projectSlug: "slug",
          token: "<TOKEN>",
          productionMode: false,
        },
        async () => tryGetCacheKeyContext(),
      );

      assertEquals(
        production,
        { projectId: "p", mode: "production", versionId: "r" },
        "projectId wins over slug for the ambient cache scope",
      );
      assertEquals(
        preview,
        { projectId: "slug", mode: "preview", versionId: "main" },
        "preview without a branch defaults to main",
      );
    });
  });

  describe("tryGetRegistryScopeContext", () => {
    it("returns null without project identity", async () => {
      const result = await runWithRequestContext(
        {
          projectSlug: "",
          token: "<TOKEN>",
          productionMode: true,
          environmentName: "Development",
        },
        async () => tryGetRegistryScopeContext(),
      );

      assertEquals(result, null);
    });

    it("uses immutable release and mutable branch scopes", async () => {
      const release = await runWithRequestContext(
        {
          projectSlug: "project",
          projectId: "project-id",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: "release-id",
        },
        async () => tryGetRegistryScopeContext(),
      );
      const branch = await runWithRequestContext(
        {
          projectSlug: "project",
          projectId: "project-id",
          token: "<TOKEN>",
          productionMode: false,
          branch: "feature",
        },
        async () => tryGetRegistryScopeContext(),
      );

      assertEquals(release, {
        scopeId: "project-id:production:release-id",
        immutable: true,
      });
      assertEquals(branch, {
        scopeId: "project-id:preview:feature",
        immutable: false,
      });
    });

    it("isolates release-less environments for the same project", async () => {
      const development = await runWithRequestContext(
        {
          projectSlug: "project",
          projectId: "project-id",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: null,
          environmentName: "Development",
        },
        async () => tryGetRegistryScopeContext(),
      );
      const production = await runWithRequestContext(
        {
          projectSlug: "project",
          projectId: "project-id",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: null,
          environmentName: "Production",
        },
        async () => tryGetRegistryScopeContext(),
      );

      assertEquals(development, {
        scopeId: "project-id:production:environment:Development",
        immutable: false,
      });
      assertEquals(production, {
        scopeId: "project-id:production:environment:Production",
        immutable: false,
      });
    });

    it("uses the canonical production environment when its name is omitted", async () => {
      const result = await runWithRequestContext(
        {
          projectSlug: "project",
          projectId: "project-id",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: null,
          environmentName: null,
        },
        async () => tryGetRegistryScopeContext(),
      );

      assertEquals(result, {
        scopeId: "project-id:production:environment:production",
        immutable: false,
      });
    });

    it("keeps an explicit cache scope authoritative inside a filesystem source", async () => {
      const result = await runWithRequestContext(
        {
          projectSlug: "project",
          projectId: "filesystem-project",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: "filesystem-release",
        },
        async () =>
          runWithCacheKeyContext(
            {
              projectId: "workflow-project",
              mode: "production",
              versionId: "workflow-release",
            },
            () => tryGetRegistryScopeContext(),
          ),
      );

      assertEquals(result, {
        scopeId: "workflow-project:production:workflow-release",
        immutable: true,
      });
    });

    it("keeps an outer explicit cache scope authoritative over nested filesystem work", async () => {
      const result = await runWithCacheKeyContext(
        {
          projectId: "project-id",
          mode: "production",
          versionId: "outer-release",
        },
        () =>
          runWithRequestContext(
            {
              projectSlug: "project",
              projectId: "project-id",
              token: "<TOKEN>",
              productionMode: true,
              releaseId: null,
              environmentName: "Development",
            },
            async () => tryGetRegistryScopeContext(),
          ),
      );

      assertEquals(result, {
        scopeId: "project-id:production:outer-release",
        immutable: true,
      });
    });

    it("keeps explicit cache contexts available without a filesystem source", () => {
      const scope = runWithCacheKeyContext(
        { projectId: "project-id", mode: "production", versionId: "release-id" },
        () => ({
          context: tryGetRegistryScopeContext(),
          id: tryGetRegistryScopeId(),
        }),
      );

      assertEquals(scope, {
        context: {
          scopeId: "project-id:production:release-id",
          immutable: true,
        },
        id: "project-id:production:release-id",
      });
    });

    it("encodes variable segments so distinct explicit scopes cannot collide", () => {
      const left = runWithCacheKeyContext(
        { projectId: "a:preview", mode: "preview", versionId: "x" },
        () => tryGetRegistryScopeId(),
      );
      const right = runWithCacheKeyContext(
        { projectId: "a", mode: "preview", versionId: "preview:x" },
        () => tryGetRegistryScopeId(),
      );
      const escapedDelimiter = runWithCacheKeyContext(
        { projectId: ":", mode: "preview", versionId: "x" },
        () => tryGetRegistryScopeId(),
      );
      const literalEscape = runWithCacheKeyContext(
        { projectId: "%3A", mode: "preview", versionId: "x" },
        () => tryGetRegistryScopeId(),
      );

      assertEquals(left, "a%3Apreview:preview:x");
      assertEquals(right, "a:preview:preview%3Ax");
      assertNotEquals(left, right);
      assertEquals(escapedDelimiter, "%3A:preview:x");
      assertEquals(literalEscape, "%253A:preview:x");
      assertNotEquals(escapedDelimiter, literalEscape);
    });

    it("encodes release, branch, and environment scope segments", async () => {
      const release = await runWithRequestContext(
        {
          projectSlug: "project",
          projectId: "project:id",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: "release:id",
        },
        async () => tryGetRegistryScopeId(),
      );
      const branch = await runWithRequestContext(
        {
          projectSlug: "project",
          projectId: "project:id",
          token: "<TOKEN>",
          productionMode: false,
          branch: "feature:branch",
        },
        async () => tryGetRegistryScopeId(),
      );
      const environment = await runWithRequestContext(
        {
          projectSlug: "project",
          projectId: "project:id",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: null,
          environmentName: "environment:name",
        },
        async () => tryGetRegistryScopeId(),
      );

      assertEquals(release, "project%3Aid:production:release%3Aid");
      assertEquals(branch, "project%3Aid:preview:feature%3Abranch");
      assertEquals(environment, "project%3Aid:production:environment:environment%3Aname");
    });

    it("keeps scope encoding total for lone UTF-16 surrogates", () => {
      const loneSurrogate = runWithCacheKeyContext(
        { projectId: "\uD800", mode: "preview", versionId: "x" },
        () => tryGetRegistryScopeId(),
      );
      const literalEscape = runWithCacheKeyContext(
        { projectId: "%uD800", mode: "preview", versionId: "x" },
        () => tryGetRegistryScopeId(),
      );

      assertEquals(loneSurrogate, "%uD800:preview:x");
      assertEquals(literalEscape, "%25uD800:preview:x");
      assertNotEquals(loneSurrogate, literalEscape);
    });

    it("matches encoded scope IDs to raw project IDs without scope-ID ambiguity", () => {
      const scopeId = "project%3Aid:preview:feature%3Abranch";

      assertEquals(isRegistryScopeForProject(scopeId, "project:id"), true);
      assertEquals(isRegistryScopeForProject(scopeId, "project"), false);
      assertEquals(isRegistryScopeForProject(scopeId, "project:id-other"), false);
      assertEquals(
        isRegistryScopeForProject("project:preview:main", "project:preview:main"),
        false,
      );
    });
  });

  describe("getProjectScopedKey", () => {
    it("should return null when no context", () => {
      assertEquals(getProjectScopedKey("prefix", "resource"), null);
    });

    it("should return null for preview mode", () => {
      const ctx: CacheKeyContext = {
        projectId: "test",
        mode: "preview",
        versionId: "main",
      };

      const key = runWithCacheKeyContext(ctx, () => getProjectScopedKey("prefix", "resource"));

      assertEquals(key, null);
    });

    it("should return key for production mode", () => {
      const ctx: CacheKeyContext = {
        projectId: "test",
        mode: "production",
        versionId: "rel_123",
      };

      const key = runWithCacheKeyContext(ctx, () => getProjectScopedKey("prefix", "resource"));

      assertEquals(key, "prefix:test:production:rel_123:resource");
    });
  });

  describe("extractCacheKeyContext", () => {
    const handlerContext = (overrides: Record<string, unknown>): HandlerContext =>
      overrides as unknown as HandlerContext;

    it("should return null without project identity", () => {
      assertEquals(
        extractCacheKeyContext(
          handlerContext({ resolvedEnvironment: "production", releaseId: "rel_1" }),
        ),
        null,
        "missing project identity must skip caching rather than share a default bucket",
      );
    });

    it("should return null for production without a release", () => {
      assertEquals(
        extractCacheKeyContext(
          handlerContext({ projectId: "p1", resolvedEnvironment: "production" }),
        ),
        null,
        "production without a releaseId must skip caching so releases cannot collide",
      );
    });

    it("should scope production by release and preview by branch", () => {
      assertEquals(
        extractCacheKeyContext(
          handlerContext({
            projectId: "p1",
            resolvedEnvironment: "production",
            releaseId: "rel_1",
          }),
        ),
        { projectId: "p1", mode: "production", versionId: "rel_1" },
        "production must scope the key by releaseId",
      );
      assertEquals(
        extractCacheKeyContext(
          handlerContext({
            projectSlug: "p-slug",
            resolvedEnvironment: "preview",
            parsedDomain: { branch: "feat-x" },
          }),
        ),
        { projectId: "p-slug", mode: "preview", versionId: "feat-x" },
        "preview must scope the key by the parsed branch",
      );
      assertEquals(
        extractCacheKeyContext(
          handlerContext({
            projectSlug: "p-slug",
            resolvedEnvironment: "preview",
            requestContext: { branch: "feat-y" },
            parsedDomain: { branch: "feat-x" },
          }),
        ),
        { projectId: "p-slug", mode: "preview", versionId: "feat-y" },
        "preview must scope the key by the branch of the request before that of its address",
      );
      assertEquals(
        extractCacheKeyContext(
          handlerContext({
            projectSlug: "p-slug",
            resolvedEnvironment: "preview",
            requestContext: { branch: "" },
          }),
        ),
        { projectId: "p-slug", mode: "preview", versionId: "main" },
        "an empty branch name must default to main",
      );
      assertEquals(
        extractCacheKeyContext(
          handlerContext({ projectSlug: "p-slug", resolvedEnvironment: "preview" }),
        ),
        { projectId: "p-slug", mode: "preview", versionId: "main" },
        "preview without a branch must default to main",
      );
    });
  });

  describe("getProjectScopedKeyAlways", () => {
    it("should return key even for preview mode", () => {
      const ctx: CacheKeyContext = {
        projectId: "test",
        mode: "preview",
        versionId: "main",
      };

      const key = runWithCacheKeyContext(
        ctx,
        () => getProjectScopedKeyAlways("prefix", "resource"),
      );

      assertEquals(key, "prefix:test:preview:main:resource");
    });
  });
});
