import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  __injectDepsForTests,
  extractRequestHeaders,
  resolveProject,
} from "./project-resolution.ts";
import type { DomainLookupResult } from "../utils/domain-lookup.ts";
import type { ParsedDomain } from "#veryfront/types";
import type { VeryfrontConfig } from "#veryfront/config";

const defaultParsedDomain: ParsedDomain = {
  slug: null,
  branch: null,
  environment: null,
  isVeryfrontDomain: false,
  isDraft: false,
  allowIframeEmbed: false,
};

describe("server/runtime-handler/project-resolution", () => {
  describe("extractRequestHeaders", () => {
    it("extracts project slug from header", () => {
      const req = new Request("http://localhost/", {
        headers: { "x-project-slug": "my-project" },
      });
      const headers = extractRequestHeaders(req, new URL(req.url));
      assertEquals(headers.projectSlug, "my-project");
    });

    it("ignores project id from an untrusted request", () => {
      const req = new Request("http://localhost/", {
        headers: { "x-project-id": "proj-123" },
      });
      const headers = extractRequestHeaders(req, new URL(req.url));
      assertEquals(headers.projectId, undefined);
    });

    it("extracts project id only at an operator-authenticated proxy boundary", () => {
      const req = new Request("http://localhost/", {
        headers: { "x-project-id": "proj-123" },
      });
      const headers = extractRequestHeaders(req, new URL(req.url), false, true);
      assertEquals(headers.projectId, "proj-123");
    });

    it("extracts release id from header", () => {
      const req = new Request("http://localhost/", {
        headers: { "x-release-id": "rel-456" },
      });
      const headers = extractRequestHeaders(req, new URL(req.url));
      assertEquals(headers.releaseId, "rel-456");
    });

    it("extracts branch id only at an operator-authenticated proxy boundary", () => {
      const req = new Request("http://localhost/", {
        headers: { "x-branch-id": "branch-1" },
      });
      const headers = extractRequestHeaders(req, new URL(req.url), false, true);
      assertEquals(headers.branchId, "branch-1");
    });

    it("extracts branch name only at an operator-authenticated proxy boundary", () => {
      const req = new Request("http://localhost/", {
        headers: { "x-branch-name": "feature-x" },
      });
      const headers = extractRequestHeaders(req, new URL(req.url), false, true);
      assertEquals(headers.branchName, "feature-x");
    });

    it("normalizes the trusted branch name like the default branch name", () => {
      const req = new Request("http://localhost/", {
        headers: {
          "x-branch-name": "vf-utf8:%20%20feature-x%20%20",
          "x-default-branch-name": "vf-utf8:%20%20trunk%20%20",
        },
      });
      const headers = extractRequestHeaders(req, new URL(req.url), false, true);
      assertEquals(headers.branchName, "feature-x");
      assertEquals(headers.defaultBranchName, "trunk");
    });

    it("extracts the default branch name only at an operator-authenticated proxy boundary", () => {
      const req = new Request("http://localhost/", {
        headers: { "x-default-branch-name": "trunk" },
      });
      assertEquals(
        extractRequestHeaders(req, new URL(req.url), false, true).defaultBranchName,
        "trunk",
      );
      assertEquals(
        extractRequestHeaders(req, new URL(req.url), false, false).defaultBranchName,
        undefined,
      );
    });

    it("ignores branch identity from an untrusted request", () => {
      const req = new Request("http://localhost/", {
        headers: {
          "x-branch-id": "branch-1",
          "x-branch-name": "feature-x",
          "x-default-branch-name": "trunk",
        },
      });
      const headers = extractRequestHeaders(req, new URL(req.url));
      assertEquals(headers.branchId, undefined);
      assertEquals(headers.branchName, undefined);
      assertEquals(headers.defaultBranchName, undefined);
    });

    it("keeps forwarded host resolution separate from proxy metadata", () => {
      Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
      try {
        const req = new Request("http://localhost/", {
          headers: {
            "x-forwarded-host": "demo.production.localhost",
            "x-environment": "production",
            "x-project-id": "proj-1",
          },
        });
        const headers = extractRequestHeaders(req, new URL(req.url));
        assertEquals(headers.projectSlug, "demo");
        assertEquals(headers.environment, undefined);
        assertEquals(headers.projectId, undefined);
        assertEquals(extractRequestHeaders(req, new URL(req.url), true).environment, "production");
      } finally {
        Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
      }
    });

    it("uses only the resolved proxy header for HTTP and WebSocket environments", () => {
      for (const path of ["/", "/_ws"]) {
        const url = new URL(`http://localhost${path}?x-environment=preview`);
        const req = new Request(url);
        assertEquals(extractRequestHeaders(req, url, true).environment, undefined);
        req.headers.set("x-environment", "production");
        assertEquals(extractRequestHeaders(req, url, true).environment, "production");
      }
    });

    it("extracts forwarded metadata after request-scoped proxy verification", () => {
      const req = new Request("http://127.0.0.1:3001/", {
        headers: {
          "x-environment": "preview",
          "x-forwarded-host": "my-project.preview.localhost",
        },
      });
      const headers = extractRequestHeaders(req, new URL(req.url), true);
      assertEquals(headers.environment, "preview");
      assertEquals(headers.projectSlug, "my-project");
    });

    it("ignores environment overrides when proxy headers are untrusted", async () => {
      const req = new Request("http://production.example/?x-environment=preview", {
        headers: { "x-environment": "preview" },
      });
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);

      assertEquals(headers.environment, undefined);

      const result = await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: "project", mode: "production", branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: undefined,
      });
      assertEquals(result.proxyEnv, undefined);
    });

    it("ignores environment-id from an untrusted request", () => {
      const req = new Request("http://localhost/", {
        headers: {
          "x-environment-id": "env-1",
          "x-environment-name": "production",
        },
      });
      const headers = extractRequestHeaders(req, new URL(req.url));
      assertEquals(headers.environmentId, undefined);
      assertEquals(headers.environmentName, undefined);
    });

    it("decodes trusted Unicode environment identity", () => {
      const req = new Request("http://localhost/", {
        headers: {
          "x-environment-id": "env-1",
          "x-environment-name": "vf-utf8:%E6%97%A5%E6%9C%AC%E8%AA%9E",
        },
      });
      const headers = extractRequestHeaders(req, new URL(req.url), false, true);
      assertEquals(headers.environmentName, "日本語");
    });

    it("extracts environment identity only at an operator-authenticated proxy boundary", () => {
      const req = new Request("http://localhost/", {
        headers: {
          "x-environment-id": "env-1",
          "x-environment-name": "staging",
        },
      });
      const headers = extractRequestHeaders(req, new URL(req.url), false, true);
      assertEquals(headers.environmentId, "env-1");
      assertEquals(headers.environmentName, "staging");
    });

    // x-forwarded-host is client-controlled and only honoured behind a trusted
    // proxy (VERYFRONT_TRUST_FORWARDED_HEADERS=1). The following cases exercise
    // the trusted-proxy contract; the untrusted-default case is asserted below.
    it("derives project slug from x-forwarded-host when proxy is trusted and slug header absent", () => {
      Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
      try {
        const req = new Request("http://127.0.0.1:3001/", {
          headers: { "x-forwarded-host": "my-project.preview.localhost" },
        });
        const headers = extractRequestHeaders(req, new URL(req.url));
        assertEquals(headers.projectSlug, "my-project");
      } finally {
        Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
      }
    });

    it("derives project slug from x-forwarded-host when proxy is trusted and x-project-slug is blank", () => {
      Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
      try {
        const req = new Request("http://127.0.0.1:3001/", {
          headers: {
            "x-forwarded-host": "my-project.preview.localhost",
            "x-project-slug": "   ",
          },
        });
        const headers = extractRequestHeaders(req, new URL(req.url));
        assertEquals(headers.projectSlug, "my-project");
      } finally {
        Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
      }
    });

    it("derives project slug from x-forwarded-host when proxy is trusted and x-project-slug is empty string", () => {
      Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
      try {
        const req = new Request("http://127.0.0.1:3001/", {
          headers: {
            "x-forwarded-host": "my-project.preview.localhost",
            "x-project-slug": "",
          },
        });
        const headers = extractRequestHeaders(req, new URL(req.url));
        assertEquals(headers.projectSlug, "my-project");
      } finally {
        Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
      }
    });

    it("takes the first entry from a comma-separated x-forwarded-host when proxy is trusted", () => {
      Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
      try {
        const req = new Request("http://127.0.0.1:3001/", {
          headers: {
            "x-forwarded-host": "my-project.preview.localhost, proxy2.internal",
          },
        });
        const headers = extractRequestHeaders(req, new URL(req.url));
        assertEquals(headers.projectSlug, "my-project");
      } finally {
        Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
      }
    });

    it("ignores x-forwarded-host for slug derivation when proxy is untrusted (default)", () => {
      // No VERYFRONT_TRUST_FORWARDED_HEADERS: a direct-access client cannot spoof
      // the project slug via x-forwarded-host; resolution falls back to the Host
      // header (127.0.0.1 here), which does not parse to the spoofed slug.
      const req = new Request("http://127.0.0.1:3001/", {
        headers: { "x-forwarded-host": "my-project.preview.localhost" },
      });
      const headers = extractRequestHeaders(req, new URL(req.url));
      assertEquals(headers.projectSlug !== "my-project", true);
    });

    it("extracts content-source-id from header", () => {
      const req = new Request("http://localhost/", {
        headers: { "x-content-source-id": "cs-1" },
      });
      const headers = extractRequestHeaders(req, new URL(req.url));
      assertEquals(headers.contentSourceId, "cs-1");
    });

    it("extracts project-path from header", () => {
      const req = new Request("http://localhost/", {
        headers: { "x-project-path": "/projects/my-proj" },
      });
      const headers = extractRequestHeaders(req, new URL(req.url));
      assertEquals(headers.projectPath, "/projects/my-proj");
    });

    it("returns undefined for missing headers", () => {
      const req = new Request("http://localhost/");
      const headers = extractRequestHeaders(req, new URL(req.url));
      assertEquals(headers.projectSlug, undefined);
      assertEquals(headers.projectId, undefined);
      assertEquals(headers.releaseId, undefined);
      assertEquals(headers.branchId, undefined);
      assertEquals(headers.branchName, undefined);
      assertEquals(headers.environment, undefined);
      assertEquals(headers.environmentId, undefined);
      assertEquals(headers.token, undefined);
      assertEquals(headers.contentSourceId, undefined);
      assertEquals(headers.projectPath, undefined);
    });
  });

  describe("resolveProject", () => {
    it("uses reqCtx.slug as projectSlug when available", async () => {
      __injectDepsForTests({
        parseProjectDomain: () => defaultParsedDomain,
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://localhost/");
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: "from-ctx", mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: undefined,
      });

      assertEquals(result.projectSlug, "from-ctx");
    });

    it("uses wsSlugOverride when reqCtx.slug is empty", async () => {
      __injectDepsForTests({
        parseProjectDomain: () => defaultParsedDomain,
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://localhost/");
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: undefined, mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: "ws-slug",
      });

      assertEquals(result.projectSlug, "ws-slug");
    });

    it("uses defaultProjectSlug when no other slug source", async () => {
      __injectDepsForTests({
        parseProjectDomain: () => defaultParsedDomain,
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://localhost/");
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: undefined, mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: "default-slug",
        defaultProjectId: "default-id",
        wsSlugOverride: undefined,
      });

      assertEquals(result.projectSlug, "default-slug");
      assertEquals(result.projectId, "default-id");
    });

    it("uses defaultReleaseId when no header release is present", async () => {
      __injectDepsForTests({
        parseProjectDomain: () => defaultParsedDomain,
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://localhost/");
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: undefined, mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: "default-slug",
        defaultProjectId: "default-id",
        defaultReleaseId: "local-release",
        wsSlugOverride: undefined,
      });

      assertEquals(result.releaseId, "local-release");
    });

    it("preserves header releaseId over defaultReleaseId", async () => {
      __injectDepsForTests({
        parseProjectDomain: () => defaultParsedDomain,
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://localhost/", {
        headers: { "x-release-id": "header-release" },
      });
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: undefined, mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: "default-slug",
        defaultProjectId: "default-id",
        defaultReleaseId: "local-release",
        wsSlugOverride: undefined,
      });

      assertEquals(result.releaseId, "header-release");
    });

    it("does not apply defaultProjectId when request resolved slug is different", async () => {
      __injectDepsForTests({
        parseProjectDomain: () => defaultParsedDomain,
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://localhost/");
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: "request-slug", mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: "default-slug",
        defaultProjectId: "default-id",
        wsSlugOverride: undefined,
      });

      assertEquals(result.projectSlug, "request-slug");
      assertEquals(result.projectId, undefined);
    });

    it("preserves defaultProjectId when resolved slug matches defaultProjectSlug", async () => {
      __injectDepsForTests({
        parseProjectDomain: () => defaultParsedDomain,
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://localhost/");
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: "default-slug", mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: "default-slug",
        defaultProjectId: "default-id",
        wsSlugOverride: undefined,
      });

      assertEquals(result.projectSlug, "default-slug");
      assertEquals(result.projectId, "default-id");
    });

    it("uses configured slug from config", async () => {
      __injectDepsForTests({
        parseProjectDomain: () => defaultParsedDomain,
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const config = {
        fs: { veryfront: { projectSlug: "config-slug" } },
      } as unknown as VeryfrontConfig;

      const req = new Request("http://localhost/");
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config,
        reqCtx: { slug: undefined, mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: undefined,
      });

      assertEquals(result.projectSlug, "config-slug");
    });

    it("extracts releaseId from headers", async () => {
      __injectDepsForTests({
        parseProjectDomain: () => defaultParsedDomain,
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://localhost/", {
        headers: { "x-release-id": "rel-1" },
      });
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: "test", mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: undefined,
      });

      assertEquals(result.releaseId, "rel-1");
    });

    it("performs custom domain lookup when conditions are met", async () => {
      const lookupResult: DomainLookupResult = {
        project_id: "proj-1",
        project_slug: "looked-up-slug",
        project_name: "Looked Up",
        environment: { id: "env-1", name: "Production" },
        release_id: "rel-99",
      };

      __injectDepsForTests({
        parseProjectDomain: () => defaultParsedDomain,
        lookupProjectByDomain: () => Promise.resolve(lookupResult),
        getEnvironmentType: () => "production" as const,
      });

      const config = {
        fs: { veryfront: { apiToken: "test-token", apiBaseUrl: "https://api.test.com" } },
      } as unknown as VeryfrontConfig;

      const req = new Request("http://custom-domain.example.com/");
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config,
        reqCtx: { slug: undefined, mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: undefined,
      });

      assertEquals(result.projectSlug, "looked-up-slug");
      assertEquals(result.projectId, "proj-1");
      assertEquals(result.releaseId, "rel-99");
      assertEquals(result.proxyEnv, "production");
    });

    it("uses x-forwarded-host for domain resolution when proxy is trusted", async () => {
      Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
      try {
        let capturedHost = "";
        __injectDepsForTests({
          parseProjectDomain: (host: string) => {
            capturedHost = host;
            return defaultParsedDomain;
          },
          lookupProjectByDomain: () => Promise.resolve(null),
          getEnvironmentType: () => undefined,
        });

        const req = new Request("http://localhost/", {
          headers: { "x-forwarded-host": "forwarded.example.com" },
        });
        const url = new URL(req.url);
        const headers = extractRequestHeaders(req, url);
        await resolveProject(req, url, headers, {
          config: undefined,
          reqCtx: { slug: "s", mode: undefined, branch: null, token: undefined },
          defaultProjectSlug: undefined,
          defaultProjectId: undefined,
          wsSlugOverride: undefined,
        });

        assertEquals(capturedHost, "forwarded.example.com");
      } finally {
        Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
      }
    });

    it("uses x-forwarded-host for domain resolution after request-scoped verification", async () => {
      let capturedHost = "";
      __injectDepsForTests({
        parseProjectDomain: (host: string) => {
          capturedHost = host;
          return defaultParsedDomain;
        },
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://localhost/", {
        headers: { "x-forwarded-host": "forwarded.example.com" },
      });
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url, true);
      await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: "s", mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: undefined,
        proxyTrusted: true,
      });

      assertEquals(capturedHost, "forwarded.example.com");
    });

    it("ignores x-forwarded-host for domain resolution when proxy is untrusted (default)", async () => {
      let capturedHost = "";
      __injectDepsForTests({
        parseProjectDomain: (host: string) => {
          capturedHost = host;
          return defaultParsedDomain;
        },
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://localhost/", {
        headers: { "x-forwarded-host": "forwarded.example.com" },
      });
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: "s", mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: undefined,
      });

      // Untrusted: forwarded host is not honoured; the Host header wins instead.
      assertEquals(capturedHost !== "forwarded.example.com", true);
    });

    it("returns parsedDomain in result", async () => {
      __injectDepsForTests({
        parseProjectDomain: () => ({
          ...defaultParsedDomain,
          slug: "my-project",
          isVeryfrontDomain: true,
        }),
        lookupProjectByDomain: () => Promise.resolve(null),
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://my-project.preview.localhost/");
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config: undefined,
        reqCtx: { slug: "my-project", mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: undefined,
      });

      assertEquals(result.parsedDomain.isVeryfrontDomain, true);
      assertEquals(result.parsedDomain.slug, "my-project");
    });

    it("resolves the active release for a production veryfront domain without an x-release-id", async () => {
      let lookupCount = 0;
      __injectDepsForTests({
        parseProjectDomain: () => ({
          ...defaultParsedDomain,
          slug: "my-project",
          environment: "production",
          isVeryfrontDomain: true,
          isDraft: false,
        }),
        lookupProjectByDomain: () => {
          lookupCount++;
          return Promise.resolve({
            project_id: "proj-7",
            project_slug: "my-project",
            project_name: "My Project",
            environment: { id: "env-7", name: "Production" },
            release_id: "rel-7",
          });
        },
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://my-project.production.veryfront.com/");
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config: { fs: { veryfront: { apiToken: "test-token" } } } as unknown as VeryfrontConfig,
        reqCtx: { slug: "my-project", mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: undefined,
      });

      assertEquals(lookupCount, 1, "a production veryfront domain must look up its release");
      assertEquals(
        result.releaseId,
        "rel-7",
        "a production veryfront domain must resolve its active release",
      );
      assertEquals(result.projectId, "proj-7", "the release lookup must supply the project id");
      assertEquals(
        result.environmentName,
        "Production",
        "the release lookup must supply the environment name",
      );
      assertEquals(
        result.proxyEnv,
        "production",
        "a resolved release pins the production environment",
      );
    });

    it("accepts a release for an environment address only from that environment", async () => {
      const lookup: DomainLookupResult = {
        project_id: "10000000-1000-4000-8000-100000000001",
        project_slug: "my-project",
        project_name: "My Project",
        environment: { id: "10000000-1000-4000-8000-100000000002", name: "Test Kitchen" },
        release_id: "rel-7",
      };
      const resolveWith = async (
        label: string,
        result: DomainLookupResult | null,
        defaultProjectSlug: string | undefined = "my-project",
      ) => {
        __injectDepsForTests({
          lookupProjectByDomain: () => Promise.resolve(result),
          getEnvironmentType: () => undefined,
        });
        const req = new Request(`http://${label}.production.veryfront.com/`);
        const url = new URL(req.url);
        const headers = extractRequestHeaders(req, url);
        assertEquals(headers.projectSlug, undefined);
        return await resolveProject(req, url, headers, {
          config: { fs: { veryfront: { apiToken: "test-token" } } } as unknown as VeryfrontConfig,
          reqCtx: { slug: "", mode: undefined, branch: null, token: undefined },
          defaultProjectSlug,
          defaultProjectId: undefined,
          wsSlugOverride: undefined,
        });
      };
      const label = "vfe---0y3mdbdz8bvsyssyv792px9mp-0y3mdbdz8bvsyssyv792px9mq";
      try {
        for (const defaultProjectSlug of ["my-project", ""]) {
          const served = await resolveWith(label, lookup, defaultProjectSlug);
          assertEquals(served.isUnknownEnvironmentAddress, false);
          assertEquals(served.projectSlug, "my-project");
          assertEquals(served.releaseId, "rel-7");
          assertEquals(served.environmentName, "Test Kitchen");
        }
        for (
          const [host, result] of [
            [`${label}0`, lookup],
            [label, { ...lookup, project_id: "other" }],
            [label, { ...lookup, project_slug: "other" }],
            [label, { ...lookup, environment: { id: "other", name: "production" } }],
            [label, { ...lookup, environment: null }],
            [label, null],
          ] as const
        ) {
          const refused = await resolveWith(host, result);
          assertEquals(refused.isUnknownEnvironmentAddress, true);
          assertEquals(refused.releaseId, undefined);
          assertEquals(refused.projectId, undefined);
          assertEquals(refused.environmentName, undefined);
        }
      } finally {
        __injectDepsForTests(null);
      }
    });

    it("uses the project slug the proxy resolved for an environment address", async () => {
      const req = new Request(
        "http://vfe---0y3mdbdz8bvsyssyv792px9mp-0y3mdbdz8bvsyssyv792px9mq.production.veryfront.com/",
        {
          headers: {
            "x-project-slug": "my-project",
            "x-project-id": "10000000-1000-4000-8000-100000000001",
            "x-environment-id": "10000000-1000-4000-8000-100000000002",
          },
        },
      );
      const url = new URL(req.url);
      const result = await resolveProject(req, url, extractRequestHeaders(req, url, true), {
        config: undefined,
        reqCtx: { slug: "my-project", mode: "production", branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: undefined,
        proxyTrusted: true,
      });
      assertEquals(result.isUnknownEnvironmentAddress, false);
      assertEquals(result.parsedDomain.slug, "my-project");
    });

    it("skips the release lookup for a draft veryfront domain", async () => {
      let lookupCount = 0;
      __injectDepsForTests({
        parseProjectDomain: () => ({
          ...defaultParsedDomain,
          slug: "my-project",
          environment: "production",
          isVeryfrontDomain: true,
          isDraft: true,
        }),
        lookupProjectByDomain: () => {
          lookupCount++;
          return Promise.resolve({
            project_id: "proj-7",
            project_slug: "my-project",
            project_name: "My Project",
            environment: { id: "env-7", name: "Production" },
            release_id: "rel-7",
          });
        },
        getEnvironmentType: () => undefined,
      });

      const req = new Request("http://my-project.production.veryfront.com/");
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);
      const result = await resolveProject(req, url, headers, {
        config: { fs: { veryfront: { apiToken: "test-token" } } } as unknown as VeryfrontConfig,
        reqCtx: { slug: "my-project", mode: undefined, branch: null, token: undefined },
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        wsSlugOverride: undefined,
      });

      assertEquals(lookupCount, 0, "a draft veryfront domain must not look up a release");
      assertEquals(
        result.releaseId,
        undefined,
        "a draft veryfront domain must not resolve a release",
      );
    });
  });
});
