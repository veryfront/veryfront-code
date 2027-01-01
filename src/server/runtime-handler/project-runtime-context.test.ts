import "#veryfront/schemas/_test-setup.ts";
import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { ProjectContextOptions } from "#veryfront/platform/adapters/fs/veryfront/types.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import type { ProjectEnvironmentScope } from "#veryfront/server/project-env/cache.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import {
  __registerLogRecordEmitter,
  __resetLoggerConfigForTests,
  __resetLogRecordEmitterForTests,
  type LogEntry,
} from "#veryfront/utils/logger/logger.ts";
import { getBaseLogger } from "#veryfront/utils/logger/logger.ts";
import {
  getRequestLogger,
  runWithRequestContextAsync,
} from "#veryfront/utils/logger/request-context.ts";
import { createRequestContext } from "../context/request-context.ts";
import { AuthHandler } from "#veryfront/security/http/auth.ts";
import { CsrfHandler } from "#veryfront/security/http/csrf/csrf-handler.ts";
import type { DomainLookupResult } from "../utils/domain-lookup.ts";
import type { ParsedDomain } from "#veryfront/types";
import { defaultDiscoveryCache } from "./local-project-discovery.ts";
import { __injectDepsForTests, extractRequestHeaders } from "./project-resolution.ts";
import {
  prepareProjectRequest,
  resolveProjectIdentity,
  resolveProjectRuntimeContext,
} from "./project-runtime-context.ts";
import { setProjectAttributes, setRequestAttributes } from "./tracing.ts";
import { preparePreviewDocumentSourceSnapshot } from "../handlers/request/source-snapshot-freshness.ts";

const defaultParsedDomain: ParsedDomain = {
  slug: null,
  branch: null,
  environment: null,
  isVeryfrontDomain: false,
  isDraft: false,
  allowIframeEmbed: false,
};

function createMockAdapter(
  files: Record<string, { isDirectory: boolean; isFile?: boolean }> = {},
  env: Record<string, string> = {},
): RuntimeAdapter {
  return {
    id: "memory",
    name: "Memory",
    capabilities: {
      typescript: true,
      jsx: true,
      http2: false,
      websocket: true,
      workers: false,
      fileWatching: false,
      shell: false,
      kvStore: false,
      writableFs: true,
    },
    fs: {
      readFile: (path: string) =>
        path in files
          ? Promise.resolve("")
          : Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`)),
      writeFile: async () => {},
      exists: async (path: string) => path in files,
      readDir: async function* () {},
      stat: async (path: string) => {
        const entry = files[path];
        if (!entry) throw new Error(`Not found: ${path}`);
        return {
          size: 0,
          isFile: entry.isFile ?? !entry.isDirectory,
          isDirectory: entry.isDirectory,
          isSymlink: false,
          mtime: null,
        };
      },
      mkdir: async () => {},
      remove: async () => {},
      makeTempDir: async () => "/tmp/vf-test",
      watch: () => ({ close: () => {}, [Symbol.asyncIterator]: async function* () {} }),
    },
    env: {
      get: (key: string) => env[key],
      set: (key: string, value: string) => {
        env[key] = value;
      },
      toObject: () => ({ ...env }),
    },
    server: {
      upgradeWebSocket: () => {
        throw new Error("Not implemented");
      },
    },
    serve: async () => ({
      stop: async () => {},
      addr: { hostname: "127.0.0.1", port: 0 },
    }),
  };
}

function createExtendedMockAdapter(
  options: { onRunWithContext?: () => never | void } = {},
): RuntimeAdapter {
  const base = createMockAdapter();
  const extendedFs = {
    ...base.fs,
    isVeryfrontAdapter: () => true,
    getUnderlyingAdapter: () => ({}),
    isMultiProjectMode: () => false,
    runWithContext: (
      _slug: string,
      _token: string,
      fn: () => Promise<unknown>,
    ) => {
      options.onRunWithContext?.();
      return fn();
    },
  };
  return { ...base, fs: extendedFs } as unknown as RuntimeAdapter;
}

function createHostedConfigAdapter(source: string): RuntimeAdapter {
  const configPath = "/base/project/veryfront.config.ts";
  const adapter = createMockAdapter({
    [configPath]: { isDirectory: false, isFile: true },
  });
  (adapter.fs as unknown as Record<string, unknown>).sourceSnapshotFreshnessOptionsVersion = 1;
  adapter.fs.ensureSourceSnapshotFresh = () => Promise.resolve();
  adapter.fs.getSourceSnapshotIdentity = () => "branch:hosted-config-test:main";
  adapter.fs.getSourceSnapshotVersion = () => 1;
  adapter.fs.readFile = (path: string) =>
    path === configPath
      ? Promise.resolve(source)
      : Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
  return adapter;
}

function makeRuntimeContextInput(
  overrides: Record<string, unknown> = {},
): Parameters<typeof resolveProjectRuntimeContext>[0] {
  const req = new Request("http://remote-project.preview.localhost/page", {
    headers: {
      "x-project-slug": "remote-project",
      "x-project-id": "proj-remote",
      "x-token": "proxy-token",
      "x-environment-id": "env-remote",
      "x-environment-name": "preview",
      "x-default-branch-name": "trunk",
    },
  });
  const url = new URL(req.url);
  const headers = extractRequestHeaders(req, url, false, true);
  const requestContext = createRequestContext(req);
  const adapter = createMockAdapter();
  const config = {
    integrations: {
      allow: {
        github: { allowedTools: ["list_repos", "get_issue"] },
      },
    },
  } as unknown as VeryfrontConfig;

  return {
    req,
    url,
    projectDir: "/base/project",
    adapter,
    config,
    projectIdentity: {
      projectSlug: "remote-project",
      projectId: "proj-remote",
      releaseId: "rel-remote",
      environmentName: "Preview",
      proxyEnv: "preview",
      parsedDomain: defaultParsedDomain,
    },
    headers,
    requestContext,
    isProxyMode: false,
    proxyTrust: { proxyTrusted: undefined },
    securityConfig: { allowedOrigins: ["*"] } as any,
    debug: true,
    routeRegistry: {} as any,
    moduleServerUrl: "https://modules.example.test",
    envVarCache: {
      get: () => Promise.resolve({ REMOTE_ONLY: "1" }),
    },
    logDebug: () => {},
    ...overrides,
  } as Parameters<typeof resolveProjectRuntimeContext>[0];
}

afterEach(() => {
  defaultDiscoveryCache.projects.clear();
  defaultDiscoveryCache.adapters.clear();
  Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
  __resetLogRecordEmitterForTests();
  __resetLoggerConfigForTests();
});

async function assertJsonResponse(
  response: Response,
  expectedStatus: number,
  expectedBody: Record<string, string>,
): Promise<void> {
  assertEquals(response.status, expectedStatus);
  assertEquals(response.headers.get("Content-Type"), "application/json");
  assertEquals(await response.json(), expectedBody);
}

describe("async request records", () => {
  for (
    const installedProject of [
      undefined,
      {
        projectId: "proj-remote",
        projectSlug: "remote-project",
        releaseId: "rel-remote",
        environmentId: "env-remote",
        environmentName: "release",
      },
    ]
  ) {
    const mode = installedProject ? "installed" : "standalone";
    it(`returns prototype-free ${mode} request and identity records`, async () => {
      const { req, url } = makeRuntimeContextInput();
      const prepared = await prepareProjectRequest({
        req,
        url,
        isProxyMode: false,
        installedProject,
      });
      const project = await resolveProjectIdentity({
        req,
        url,
        installedProject,
        headers: prepared.headers,
        requestContext: prepared.requestContext,
        proxyTrust: prepared.proxyTrust,
        config: undefined,
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        defaultReleaseId: undefined,
        wsSlugOverride: undefined,
      });
      assertEquals(project.projectSlug, "remote-project");
      assertEquals(Object.getPrototypeOf(prepared), null);
      assertEquals(Object.getPrototypeOf(project), null);
    });
  }
});

describe("prepareProjectRequest", () => {
  it("uses the bound branch when the preview label carries IDs", async () => {
    const req = new Request("http://runtime.internal/page", {
      headers: {
        "x-forwarded-host":
          "vfp---0y3mdbdz8bvsyssyv792px9mp-0y3mdbdz8bvsyssyv792px9mq.preview.veryfront.org",
        "x-project-id": "10000000-1000-4000-8000-100000000001",
        "x-project-slug": "p".repeat(51),
        "x-branch-preview": "10000000-1000-4000-8000-100000000002:" + "b".repeat(46),
        "x-token": "test-token",
      },
    });
    const prepare = () =>
      prepareProjectRequest({
        req,
        url: new URL(req.url),
        isProxyMode: true,
        trustProxy: () => Promise.resolve(true),
      });
    const prepared = await prepare();
    assertEquals(prepared.proxyGuard, undefined);
    assertEquals(prepared.requestContext.branch, "b".repeat(46));
    req.headers.set("x-branch-preview", "10000000-1000-4000-8000-100000000003:wrong");
    assertEquals((await prepare()).proxyGuard?.response.status, 502);
  });

  it("requires the trusted identity to match an environment address", async () => {
    const label = "vfe---0y3mdbdz8bvsyssyv792px9mp-0y3mdbdz8bvsyssyv792px9mq";
    const projectId = "10000000-1000-4000-8000-100000000001";
    const environmentId = "10000000-1000-4000-8000-100000000002";
    const guard = async (host: string, headers: Record<string, string>) => {
      const req = new Request("http://runtime.internal/page", {
        headers: {
          "x-forwarded-host": host,
          "x-project-slug": "demo",
          "x-environment-name": "Test Kitchen",
          "x-token": "test-token",
          ...headers,
        },
      });
      const prepared = await prepareProjectRequest({
        req,
        url: new URL(req.url),
        isProxyMode: true,
        trustProxy: () => Promise.resolve(true),
      });
      return prepared.proxyGuard?.response.status;
    };
    const identity = { "x-project-id": projectId, "x-environment-id": environmentId };
    const host = `${label}.production.veryfront.org`;
    assertEquals(await guard(host, identity), undefined);
    assertEquals(await guard(host, { ...identity, "x-project-id": environmentId }), 502);
    assertEquals(await guard(host, { ...identity, "x-environment-id": projectId }), 502);
    assertEquals(await guard(`${label}0.production.veryfront.org`, identity), 502);
    assertEquals(await guard(`${label}.staging.veryfront.org`, identity), 502);
  });

  it("records preview target facts only from a trusted proxy", async () => {
    const req = new Request("http://runtime.internal/page", {
      headers: {
        host: "runtime.internal",
        "x-forwarded-host": "demo.preview.example.com",
        "x-project-slug": "demo",
        "x-token": "test-token",
        "x-environment": "preview",
      },
    });
    for (const trusted of [true, false]) {
      const prepared = await prepareProjectRequest({
        req,
        url: new URL(req.url),
        isProxyMode: true,
        trustProxy: () => Promise.resolve(trusted),
      });
      assertEquals(
        prepared.loggerFacts.domain,
        trusted ? "demo.preview.example.com" : "runtime.internal",
      );
      assertEquals(prepared.loggerFacts.environment, trusted ? "preview" : undefined);
    }
  });

  it("derives a trusted host-routed log environment when the header is absent, empty, or invalid", async () => {
    for (const headerValue of [undefined, "", "staging"]) {
      for (const environment of ["preview", "production"]) {
        const req = new Request("http://runtime.internal/page", {
          headers: {
            host: "runtime.internal",
            "x-forwarded-host": `demo.${environment}.example.com`,
            "x-project-slug": "demo",
            "x-token": "test-token",
            ...(headerValue === undefined ? {} : { "x-environment": headerValue }),
          },
        });
        const prepared = await prepareProjectRequest({
          req,
          url: new URL(req.url),
          isProxyMode: true,
          trustProxy: () => Promise.resolve(true),
        });
        assertEquals(prepared.proxyGuard, undefined);
        assertEquals(prepared.requestContext.mode, environment);
        assertEquals(prepared.loggerFacts.environment, environment);
      }
    }
  });

  it("keeps direct project metadata available for local development", async () => {
    const { req, url } = makeRuntimeContextInput();
    req.headers.set("x-environment", "production");
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const prepared = await prepareProjectRequest({ req, url, isProxyMode: false });
    assertEquals(prepared.headers.projectId, "proj-remote");
    assertEquals(prepared.headers.environmentId, "env-remote");
    assertEquals(prepared.headers.defaultBranchName, "trunk");
    assertEquals(prepared.headers.environment, undefined);
  });

  it("keeps standalone production settings independent of forwarding", async () => {
    const req = new Request("http://runtime.internal/page", {
      headers: {
        "x-forwarded-host": "demo--topic.preview.localhost",
        "x-project-slug": "other",
        "x-release-id": "rel-other",
        "x-content-source-id": "source-other",
        "x-project-path": "/other",
        "x-environment": "preview",
        "x-project-id": "project-id",
        "x-branch-id": "branch-id",
        "x-branch-name": "topic",
        "x-default-branch-name": "main",
        "x-environment-id": "env-id",
        "x-environment-name": "Preview",
      },
    });
    for (const forwarding of ["0", "1"]) {
      Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", forwarding);
      const prepared = await prepareProjectRequest({
        req,
        url: new URL(req.url),
        isProxyMode: false,
        defaultEnvironment: "production",
      });
      assertEquals(prepared.requestContext.mode, "production");
      assertEquals(prepared.requestContext.branch, null);
      assertEquals(prepared.headers.releaseId, undefined);
      assertEquals(prepared.headers.contentSourceId, undefined);
      assertEquals(prepared.headers.projectPath, undefined);
      assertEquals(prepared.headers.projectSlug === "other", false);
      assertEquals(prepared.requestContext.slug, prepared.headers.projectSlug ?? "");
      assertEquals(prepared.headers.environment, undefined);
      assertEquals(prepared.headers.projectId, undefined);
      assertEquals(prepared.headers.branchId, undefined);
      assertEquals(prepared.headers.branchName, undefined);
      assertEquals(prepared.headers.defaultBranchName, undefined);
      assertEquals(prepared.headers.environmentId, undefined);
      assertEquals(prepared.headers.environmentName, undefined);
      assertEquals(
        prepared.loggerFacts.domain,
        forwarding === "1" ? "demo--topic.preview.localhost" : "runtime.internal",
      );
    }
  });

  it("uses configured standalone proxy trust consistently for routing, logs, and traces", async () => {
    const req = new Request("http://runtime.internal/page", {
      headers: { "x-forwarded-host": "demo.preview.localhost", "x-project-slug": "demo" },
    });
    for (const trustForwarded of [false, true]) {
      Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", trustForwarded ? "1" : "0");
      const prepared = await prepareProjectRequest({
        req,
        url: new URL(req.url),
        isProxyMode: false,
      });
      const attributes: Record<string, unknown> = {};
      const span = {
        setAttribute: (key: string, value: unknown) => {
          attributes[key] = value;
        },
      };
      setRequestAttributes(
        span,
        req,
        new URL(req.url),
        prepared.proxyTrust.forwardedHeadersTrusted,
      );
      assertEquals(prepared.requestContext.mode, trustForwarded ? "preview" : "production");
      assertEquals(
        prepared.loggerFacts.domain,
        trustForwarded ? "demo.preview.localhost" : "runtime.internal",
      );
      const project = await resolveProjectIdentity({
        req,
        url: new URL(req.url),
        headers: prepared.headers,
        requestContext: prepared.requestContext,
        config: undefined,
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        defaultReleaseId: undefined,
        wsSlugOverride: undefined,
        proxyTrust: prepared.proxyTrust,
      });
      setProjectAttributes(
        span,
        project.projectSlug,
        project.proxyEnv,
        prepared.loggerFacts.environment,
      );
      assertEquals(attributes["http.host"], prepared.loggerFacts.domain);
      assertEquals(attributes["veryfront.project_slug"], "demo");
      assertEquals(prepared.loggerFacts.environment, undefined);
      assertEquals(attributes["veryfront.environment"], "unknown");
    }
  });

  it("reuses explicit false proxy trust for headers and request context", async () => {
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    let trustChecks = 0;
    const req = new Request("http://localhost/page", {
      headers: {
        host: "localhost",
        "x-forwarded-host": "forwarded-project.preview.localhost",
        "x-project-slug": "header-project",
        "x-token": "proxy-token",
        "x-release-id": "rel_123",
        "x-environment": "preview",
      },
    });
    const url = new URL(req.url);

    const prepared = await prepareProjectRequest({
      req,
      url,
      isProxyMode: true,
      trustProxy: () => {
        trustChecks += 1;
        return Promise.resolve(false);
      },
    });

    assertEquals(trustChecks, 1);
    assertStrictEquals(prepared.proxyTrust.proxyTrusted, false);
    assertStrictEquals(prepared.proxyTrust.identityHeadersTrusted, false);
    assertEquals(prepared.headers, extractRequestHeaders(req, url, false));
    assertEquals(
      prepared.requestContext,
      createRequestContext(req, {
        proxyTrusted: false,
        allowHostTokenFallback: false,
      }),
    );
    assertEquals(prepared.headers.environment, undefined);
    assertEquals(prepared.loggerFacts.projectSlug, "header-project");
    assertEquals(prepared.trackingFacts.releaseId, "rel_123");
    assertEquals(
      prepared.proxyGuard?.detail,
      "proxy mode requires an operator-trusted upstream proxy",
    );
  });

  it("returns the existing missing slug proxy guard response", async () => {
    const req = new Request("http://localhost/page", {
      headers: { "x-token": "proxy-token" },
    });

    const prepared = await prepareProjectRequest({
      req,
      url: new URL(req.url),
      isProxyMode: true,
      trustProxy: () => Promise.resolve(false),
    });

    assertEquals(prepared.proxyGuard?.detail, "x-project-slug header is required in proxy mode");
    await assertJsonResponse(prepared.proxyGuard!.response, 502, {
      error: "Missing project context",
      detail: "x-project-slug header is required in proxy mode",
    });
  });

  it("returns the existing missing token proxy guard response", async () => {
    const req = new Request("http://localhost/page", {
      headers: { "x-project-slug": "my-project" },
    });

    const prepared = await prepareProjectRequest({
      req,
      url: new URL(req.url),
      isProxyMode: true,
      trustProxy: () => Promise.resolve(false),
    });

    assertEquals(prepared.proxyGuard?.detail, "x-token header is required in proxy mode");
    await assertJsonResponse(prepared.proxyGuard!.response, 502, {
      error: "Missing authentication context",
      detail: "x-token header is required in proxy mode",
    });
  });

  it("delegates exact signed capability probes to their signature-verifying handler", async () => {
    for (
      const [method, path, signature, trusted, allowed] of [
        ["POST", "/api/control-plane/runtime/capabilities", "signed-envelope", true, true],
        ["POST", "/api/control-plane/runtime/capabilities", "", true, false],
        ["GET", "/api/control-plane/runtime/capabilities", "signed-envelope", true, false],
        ["POST", "/api/control-plane/runtime/capabilities/extra", "signed-envelope", true, false],
        ["POST", "/api/control-plane/agents/list", "signed-envelope", true, false],
        ["POST", "/api/control-plane/runtime/capabilities", "signed-envelope", false, false],
      ] as const
    ) {
      const req = new Request(`https://project.production.example.com${path}`, {
        method,
        headers: { "x-project-slug": "project", "X-Veryfront-Control-Plane-JWS": signature },
      });
      const prepared = await prepareProjectRequest({
        req,
        url: new URL(req.url),
        isProxyMode: true,
        trustProxy: () => Promise.resolve(trusted),
      });
      assertEquals(
        prepared.proxyGuard === undefined,
        allowed,
        `${method} ${path}: signed=${!!signature}, trusted=${trusted}`,
      );
    }
  });

  it("rejects every untrusted proxy identity, not only x-project-path", async () => {
    const forwardedOnly = new Request("http://localhost/page", {
      headers: {
        "x-project-slug": "my-project",
        "x-token": "proxy-token",
        "x-forwarded-host": "my-project.production.veryfront.com",
      },
    });

    const rejectedForwarded = await prepareProjectRequest({
      req: forwardedOnly,
      url: new URL(forwardedOnly.url),
      isProxyMode: true,
      trustProxy: () => Promise.resolve(false),
    });

    assertEquals(
      rejectedForwarded.proxyGuard?.detail,
      "proxy mode requires an operator-trusted upstream proxy",
    );

    const projectPath = new Request("http://localhost/page", {
      headers: {
        "x-project-slug": "my-project",
        "x-token": "proxy-token",
        "x-project-path": "/attacker/chosen/path",
      },
    });

    const rejected = await prepareProjectRequest({
      req: projectPath,
      url: new URL(projectPath.url),
      isProxyMode: true,
      trustProxy: () => Promise.resolve(false),
    });

    assertEquals(
      rejected.proxyGuard?.detail,
      "proxy mode requires an operator-trusted upstream proxy",
    );
    await assertJsonResponse(rejected.proxyGuard!.response, 502, {
      error: "Untrusted proxy context",
      detail: "proxy mode requires an operator-trusted upstream proxy",
    });
  });

  it("rejects unbound identity IDs even when a dispatch signature is trusted", async () => {
    const req = new Request("http://localhost/page", {
      headers: {
        "x-project-slug": "project-a",
        "x-project-id": "victim-project-id",
        "x-environment-id": "victim-environment-id",
        "x-environment-name": "victim-environment-name",
        "x-token": "project-token",
      },
    });

    const prepared = await prepareProjectRequest({
      req,
      url: new URL(req.url),
      isProxyMode: true,
      trustProxy: () => Promise.resolve(false),
    });

    assertEquals(prepared.headers.projectId, undefined);
    assertEquals(prepared.headers.environmentId, undefined);
    await assertJsonResponse(prepared.proxyGuard!.response, 502, {
      error: "Untrusted identity context",
      detail:
        "project, environment, and branch identity headers require an operator-authenticated proxy boundary",
    });
  });

  it("rejects an untrusted default branch identity on its own", async () => {
    const req = new Request("http://localhost/page", {
      headers: {
        "x-project-slug": "project-a",
        "x-default-branch-name": "attacker-branch",
        "x-token": "project-token",
      },
    });

    const prepared = await prepareProjectRequest({
      req,
      url: new URL(req.url),
      isProxyMode: true,
      trustProxy: () => Promise.resolve(false),
    });

    assertEquals(prepared.headers.defaultBranchName, undefined);
    await assertJsonResponse(prepared.proxyGuard!.response, 502, {
      error: "Untrusted identity context",
      detail:
        "project, environment, and branch identity headers require an operator-authenticated proxy boundary",
    });
  });

  it("accepts canonical identity IDs from an operator-authenticated proxy", async () => {
    const req = new Request("http://localhost/page", {
      headers: {
        "x-project-slug": "project-a",
        "x-project-id": "project-id-a",
        "x-environment-id": "environment-id-a",
        "x-environment-name": "staging",
        "x-token": "project-token",
      },
    });

    const prepared = await prepareProjectRequest({
      req,
      url: new URL(req.url),
      isProxyMode: true,
      trustProxy: () => Promise.resolve(true),
    });

    assertEquals(prepared.proxyTrust.identityHeadersTrusted, true);
    assertEquals(prepared.headers.projectId, "project-id-a");
    assertEquals(prepared.headers.environmentId, "environment-id-a");
    assertEquals(prepared.headers.environmentName, "staging");
    assertEquals(prepared.proxyGuard, undefined);
  });

  it("rejects an incomplete environment identity from a trusted proxy", async () => {
    const req = new Request("http://localhost/page", {
      headers: {
        "x-project-slug": "project-a",
        "x-project-id": "project-id-a",
        "x-environment-id": "environment-id-a",
        "x-token": "project-token",
      },
    });

    const prepared = await prepareProjectRequest({
      req,
      url: new URL(req.url),
      isProxyMode: true,
      trustProxy: () => Promise.resolve(true),
    });

    await assertJsonResponse(prepared.proxyGuard!.response, 502, {
      error: "Incomplete environment identity",
      detail: "x-environment-id and x-environment-name must be supplied together",
    });
  });

  it("rejects incomplete and conflicting branch identity from a trusted proxy", async () => {
    const invalidBranchIdentities: Array<Record<string, string>> = [
      { "x-branch-id": "branch-id-a" },
      { "x-branch-name": "feature-a" },
      {
        "x-branch-id": "branch-id-a",
        "x-branch-name": "feature-a",
        "x-default-branch-name": "main",
      },
    ];
    for (const identityHeaders of invalidBranchIdentities) {
      const req = new Request("http://localhost/page", {
        headers: {
          "x-project-slug": "project-a",
          "x-project-id": "project-id-a",
          "x-token": "project-token",
          ...identityHeaders,
        },
      });

      const prepared = await prepareProjectRequest({
        req,
        url: new URL(req.url),
        isProxyMode: true,
        trustProxy: () => Promise.resolve(true),
      });

      await assertJsonResponse(prepared.proxyGuard!.response, 502, {
        error: "Invalid branch identity",
        detail:
          "x-branch-id and x-branch-name must be supplied together and cannot be combined with x-default-branch-name",
      });
    }
  });

  it("accepts complete preview or default branch identity from a trusted proxy", async () => {
    const validBranchIdentities: Array<Record<string, string>> = [
      { "x-branch-id": "branch-id-a", "x-branch-name": "feature-a" },
      { "x-default-branch-name": "main" },
    ];
    for (const identityHeaders of validBranchIdentities) {
      const req = new Request("http://localhost/page", {
        headers: {
          "x-project-slug": "project-a",
          "x-project-id": "project-id-a",
          "x-token": "project-token",
          ...identityHeaders,
        },
      });

      const prepared = await prepareProjectRequest({
        req,
        url: new URL(req.url),
        isProxyMode: true,
        trustProxy: () => Promise.resolve(true),
      });

      assertEquals(prepared.proxyGuard, undefined);
    }
  });

  it("reports missing authentication before validating a trusted environment pair", async () => {
    const req = new Request("http://localhost/page", {
      headers: {
        "x-project-slug": "project-a",
        "x-project-id": "project-id-a",
        "x-environment-id": "environment-id-a",
      },
    });

    const prepared = await prepareProjectRequest({
      req,
      url: new URL(req.url),
      isProxyMode: true,
      trustProxy: () => Promise.resolve(true),
    });

    await assertJsonResponse(prepared.proxyGuard!.response, 502, {
      error: "Missing authentication context",
      detail: "x-token header is required in proxy mode",
    });
  });

  it("rejects untrusted websocket query identity", async () => {
    const req = new Request(
      "http://localhost/_ws?x-environment=preview&x-project-slug=test-project",
    );

    const prepared = await prepareProjectRequest({
      req,
      url: new URL(req.url),
      isProxyMode: true,
      trustProxy: () => Promise.resolve(false),
    });

    assertEquals(prepared.headers.environment, undefined);
    assertEquals(prepared.proxyGuard?.detail, "x-project-slug header is required in proxy mode");
  });

  it("applies the proxy guard to lightweight requests", async () => {
    const req = new Request("http://localhost/_veryfront/hydration-runtime.js", {
      headers: { "x-release-id": "rel_123" },
    });

    const prepared = await prepareProjectRequest({
      req,
      url: new URL(req.url),
      isProxyMode: true,
      trustProxy: () => Promise.resolve(false),
    });

    assertEquals(prepared.proxyGuard?.detail, "x-project-slug header is required in proxy mode");
  });
});

describe("resolveProjectIdentity", () => {
  it("rejects unsupported identity operation names", async () => {
    const req = new Request("http://localhost/");
    const url = new URL(req.url);

    await assertRejects(
      () =>
        resolveProjectIdentity({
          operation: "runtime-context",
          req,
          url,
          headers: extractRequestHeaders(req, url),
          requestContext: createRequestContext(req),
          config: undefined,
          defaultProjectSlug: undefined,
          defaultProjectId: undefined,
          defaultReleaseId: undefined,
          wsSlugOverride: undefined,
          proxyTrust: { proxyTrusted: undefined },
        }),
      Error,
      "Unsupported project runtime context operation: runtime-context",
    );
  });

  it("derives identity from forwarded host only when proxy trust is explicit true", async () => {
    const req = new Request("http://localhost/", {
      headers: { "x-forwarded-host": "forwarded-project.preview.localhost" },
    });
    const url = new URL(req.url);

    const untrustedHeaders = extractRequestHeaders(req, url, false);
    const untrusted = await resolveProjectIdentity({
      req,
      url,
      headers: untrustedHeaders,
      requestContext: createRequestContext(req, { proxyTrusted: false }),
      config: undefined,
      defaultProjectSlug: undefined,
      defaultProjectId: undefined,
      defaultReleaseId: undefined,
      wsSlugOverride: undefined,
      proxyTrust: { proxyTrusted: false },
    });

    assertEquals(untrusted.projectSlug, undefined);

    const trustedHeaders = extractRequestHeaders(req, url, true);
    const trusted = await resolveProjectIdentity({
      req,
      url,
      headers: trustedHeaders,
      requestContext: createRequestContext(req, { proxyTrusted: true }),
      config: undefined,
      defaultProjectSlug: undefined,
      defaultProjectId: undefined,
      defaultReleaseId: undefined,
      wsSlugOverride: undefined,
      proxyTrust: { proxyTrusted: true },
    });

    assertEquals(trusted.projectSlug, "forwarded-project");
    assertEquals(trusted.parsedDomain.slug, "forwarded-project");
    assertEquals(trusted.parsedDomain.environment, "preview");
  });

  it("keeps host, project, and environment together on a host-routed preview span", async () => {
    const req = new Request("http://runtime.internal/page", {
      headers: {
        "x-forwarded-host": "demo.preview.localhost",
        "x-project-slug": "demo",
        "x-token": "test-token",
      },
    });
    const url = new URL(req.url);
    const prepared = await prepareProjectRequest({
      req,
      url,
      isProxyMode: true,
      trustProxy: () => Promise.resolve(true),
    });
    const project = await resolveProjectIdentity({
      req,
      url,
      headers: prepared.headers,
      requestContext: prepared.requestContext,
      config: undefined,
      defaultProjectSlug: undefined,
      defaultProjectId: undefined,
      defaultReleaseId: undefined,
      wsSlugOverride: undefined,
      proxyTrust: prepared.proxyTrust,
    });
    const attributes: Record<string, unknown> = {};
    const span = {
      setAttribute: (key: string, value: unknown) => {
        attributes[key] = value;
      },
    };
    setRequestAttributes(span, req, url, prepared.proxyTrust.forwardedHeadersTrusted);
    setProjectAttributes(
      span,
      project.projectSlug,
      project.proxyEnv,
      prepared.loggerFacts.environment,
    );
    assertEquals(attributes["http.host"], "demo.preview.localhost");
    assertEquals(attributes["veryfront.project_slug"], "demo");
    assertEquals(attributes["veryfront.environment"], "preview");
  });

  it("preserves the trusted canonical environment name when release identity is complete", async () => {
    for (const environmentName of ["staging", "production"]) {
      const req = new Request(`http://project.${environmentName}.veryfront.com/`, {
        headers: {
          "x-project-slug": "project",
          "x-project-id": "project-id",
          "x-release-id": `release-${environmentName}`,
          "x-environment": "production",
          "x-environment-id": `environment-${environmentName}`,
          "x-environment-name": environmentName,
          "x-token": "project-token",
        },
      });
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url, true, true);
      const result = await resolveProjectIdentity({
        req,
        url,
        headers,
        requestContext: createRequestContext(req, { proxyTrusted: true }),
        config: undefined,
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        defaultReleaseId: undefined,
        wsSlugOverride: undefined,
        proxyTrust: { proxyTrusted: true },
      });

      assertEquals(result.environmentName, environmentName);
      assertEquals(result.releaseId, `release-${environmentName}`);
      assertEquals(result.proxyEnv, "production");
    }
  });

  it("preserves explicit slug and suppresses unrelated default project id", async () => {
    __injectDepsForTests({
      parseProjectDomain: () => defaultParsedDomain,
      lookupProjectByDomain: () => Promise.resolve(null),
      getEnvironmentType: () => undefined,
    });
    try {
      const req = new Request("http://localhost/", {
        headers: { "x-project-slug": "request-slug", "x-branch-id": "branch-1" },
      });
      const url = new URL(req.url);
      const headers = extractRequestHeaders(req, url);

      const result = await resolveProjectIdentity({
        req,
        url,
        headers,
        requestContext: createRequestContext(req),
        config: undefined,
        defaultProjectSlug: "default-slug",
        defaultProjectId: "default-id",
        defaultReleaseId: undefined,
        wsSlugOverride: "ws-slug",
        proxyTrust: { proxyTrusted: undefined },
      });

      assertEquals(result.projectSlug, "request-slug");
      assertEquals(result.projectId, undefined);
    } finally {
      __injectDepsForTests(null);
    }
  });

  it("keeps header release ahead of default release and domain release lookup", async () => {
    let lookupCount = 0;
    __injectDepsForTests({
      parseProjectDomain: () => ({
        ...defaultParsedDomain,
        slug: "prod-project",
        environment: "production",
        isVeryfrontDomain: true,
        isDraft: false,
      }),
      lookupProjectByDomain: () => {
        lookupCount += 1;
        return Promise.resolve(
          {
            project_id: "domain-project-id",
            project_slug: "prod-project",
            project_name: "Prod Project",
            environment: { id: "env-1", name: "Production" },
            release_id: "domain-release",
          } satisfies DomainLookupResult,
        );
      },
      getEnvironmentType: () => "production",
    });
    try {
      const config = {
        fs: { veryfront: { apiToken: "test-token" } },
      } as unknown as VeryfrontConfig;
      const req = new Request("http://prod-project.veryfront.com/", {
        headers: { "x-release-id": "header-release" },
      });
      const url = new URL(req.url);

      const result = await resolveProjectIdentity({
        req,
        url,
        headers: extractRequestHeaders(req, url),
        requestContext: createRequestContext(req),
        config,
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        defaultReleaseId: "default-release",
        wsSlugOverride: undefined,
        proxyTrust: { proxyTrusted: undefined },
      });

      assertEquals(result.releaseId, "header-release");
      assertEquals(lookupCount, 0);
    } finally {
      __injectDepsForTests(null);
    }
  });

  it("preserves custom domain lookup identity and proxy environment", async () => {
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
      getEnvironmentType: () => "production",
    });
    try {
      const config = {
        fs: { veryfront: { apiToken: "test-token", apiBaseUrl: "https://api.test.com" } },
      } as unknown as VeryfrontConfig;
      const req = new Request("http://custom-domain.example.com/", {
        headers: { "x-token": "request-token" },
      });
      const url = new URL(req.url);

      const result = await resolveProjectIdentity({
        req,
        url,
        headers: extractRequestHeaders(req, url),
        requestContext: createRequestContext(req),
        config,
        defaultProjectSlug: undefined,
        defaultProjectId: undefined,
        defaultReleaseId: undefined,
        wsSlugOverride: undefined,
        proxyTrust: { proxyTrusted: undefined },
      });

      assertEquals(result.projectSlug, "looked-up-slug");
      assertEquals(result.projectId, "proj-1");
      assertEquals(result.releaseId, "rel-99");
      assertEquals(result.environmentName, "Production");
      assertEquals(result.proxyEnv, "production");
      assertEquals(result.parsedDomain, defaultParsedDomain);
    } finally {
      __injectDepsForTests(null);
    }
  });
});

describe("resolveProjectRuntimeContext", () => {
  it("derives preview document config from the strict routing snapshot", async () => {
    let sourceFresh = false;
    let sourceVersion = 0;
    const freshnessCalls: Array<{ reason?: string; maxAgeMs?: number }> = [];
    const configPath = "/base/project/veryfront.config.ts";
    const adapter = createHostedConfigAdapter("");
    adapter.fs.readFile = (path: string) => {
      if (path !== configPath) {
        return Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
      }
      return Promise.resolve(
        `export default { router: "${sourceFresh ? "pages" : "app"}" };`,
      );
    };
    Object.assign(adapter.fs, {
      sourceSnapshotFreshnessOptionsVersion: 1,
      ensureSourceSnapshotFresh: (reason?: string, options?: { maxAgeMs?: number }) => {
        freshnessCalls.push({ reason, maxAgeMs: options?.maxAgeMs });
        sourceFresh = true;
        sourceVersion++;
        return Promise.resolve();
      },
      getSourceSnapshotIdentity: () => "branch:generation-config-project:main",
      getSourceSnapshotVersion: () => sourceVersion,
    });

    const result = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      adapter,
      config: undefined,
      isProxyMode: true,
      allowHostProjectCodeExecution: true,
      proxyTrust: { proxyTrusted: true },
      projectIdentity: {
        projectSlug: "generation-config-project",
        projectId: "proj_generation_config",
        releaseId: undefined,
        environmentName: undefined,
        proxyEnv: "preview",
        parsedDomain: defaultParsedDomain,
      },
    }));

    assertEquals(result.handlerContext?.config?.router, "pages");
    assertEquals(freshnessCalls, [
      { reason: "config-load", maxAgeMs: undefined },
      { reason: "preview-document-routing", maxAgeMs: 0 },
    ]);

    assertExists(result.handlerContext);
    await preparePreviewDocumentSourceSnapshot(result.handlerContext);
    assertEquals(
      freshnessCalls,
      [
        { reason: "config-load", maxAgeMs: undefined },
        { reason: "preview-document-routing", maxAgeMs: 0 },
      ],
      "routing must reuse the generation that produced config instead of advancing past it",
    );
  });

  it("evaluates staging config and security with the matching trusted environment secrets", async () => {
    const adapter = createHostedConfigAdapter(`
      import { defineConfigWithEnv, getEnv } from "veryfront";
      export default defineConfigWithEnv((environmentName) => ({
        title: environmentName + ":" + getEnv("TENANT_MARKER"),
        security: {
          auth: { bearer: { token: getEnv("AUTH_TOKEN") } },
          csrf: true,
        },
      }));
    `);
    const req = new Request("http://project.staging.veryfront.com/page", {
      headers: {
        "x-project-slug": "project",
        "x-project-id": "project-id",
        "x-release-id": "release-staging",
        "x-environment": "production",
        "x-environment-id": "environment-staging",
        "x-environment-name": "staging",
        "x-token": "project-token",
      },
    });
    const url = new URL(req.url);
    const headers = extractRequestHeaders(req, url, true, true);
    const requestContext = createRequestContext(req, { proxyTrusted: true });
    const projectIdentity = await resolveProjectIdentity({
      req,
      url,
      headers,
      requestContext,
      config: undefined,
      defaultProjectSlug: undefined,
      defaultProjectId: undefined,
      defaultReleaseId: undefined,
      wsSlugOverride: undefined,
      proxyTrust: { proxyTrusted: true },
    });
    let observedEnvironmentId: string | undefined;

    const result = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      req,
      url,
      adapter,
      headers,
      requestContext,
      projectIdentity,
      isProxyMode: true,
      proxyTrust: { proxyTrusted: true },
      envVarCache: {
        get: (scope: ProjectEnvironmentScope) => {
          observedEnvironmentId = scope.environmentId;
          return Promise.resolve({
            TENANT_MARKER: "staging-environment",
            AUTH_TOKEN: "staging-secret",
          });
        },
      },
    }));

    const hosted = await result.handlerContext?.prepareHostedConfigContext?.();
    assertExists(hosted);
    assertEquals(Object.getPrototypeOf(hosted), null);
    assertEquals(Object.getPrototypeOf(result.adapter), null);
    assertEquals(observedEnvironmentId, "environment-staging");
    assertEquals(result.handlerContext?.config?.title, "staging:staging-environment");
    assertEquals(result.handlerContext?.isProxyMode, true);
    assertEquals(result.handlerContext?.securityConfig?.auth, {
      bearer: { token: "staging-secret" },
    });
    assertEquals(result.rawEnvVars, {
      TENANT_MARKER: "staging-environment",
      AUTH_TOKEN: "staging-secret",
    });
  });

  it("resolves project trace settings from the authenticated hosted snapshot", async () => {
    const adapter = createHostedConfigAdapter(`
      import extOpenTelemetry from "@veryfront/ext-observability-opentelemetry";
      export default { extensions: [extOpenTelemetry()] };
    `);
    const result = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      adapter,
      config: undefined,
      isProxyMode: true,
      proxyTrust: { proxyTrusted: true },
      envVarCache: {
        get: (scope: ProjectEnvironmentScope) => {
          assertEquals(scope.projectId, "proj-remote");
          assertEquals(scope.environmentId, "env-remote");
          return Promise.resolve({
            OTEL_TRACES_ENABLED: "true",
            OTEL_EXPORTER_OTLP_ENDPOINT: "https://project-collector.example",
            OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer project-test-token",
          });
        },
      },
    }));
    assertEquals(result.projectTraceConfig.status, "enabled");
    if (result.projectTraceConfig.status !== "enabled") return;
    assertEquals(result.projectTraceConfig.config.projectId, "proj-remote");
    assertEquals(result.projectTraceConfig.config.environmentId, "env-remote");
    assertEquals(
      result.projectTraceConfig.config.endpoint,
      "https://project-collector.example/v1/traces",
    );
    assertEquals(
      result.projectTraceConfig.config.headers.authorization,
      "Bearer project-test-token",
    );
    assertEquals("projectTraceConfig" in result.handlerContext!, false);
  });

  it("reads the environment with the proxy's project token and keeps it from handlers", async () => {
    const scopes: ProjectEnvironmentScope[] = [];
    const base = makeRuntimeContextInput();
    const req = new Request(base.req, {
      headers: {
        ...Object.fromEntries(base.req.headers),
        "x-veryfront-project-token": "project-service-token",
      },
    });
    const result = await resolveProjectRuntimeContext({
      ...base,
      req: sealIngressCredentials(req),
      envVarCache: {
        get: (scope: ProjectEnvironmentScope) => {
          scopes.push(scope);
          return Promise.resolve({});
        },
      },
    });

    assertEquals(scopes.map(({ token, projectToken }) => ({ token, projectToken })), [
      { token: "proxy-token", projectToken: "project-service-token" },
    ]);
    assertEquals(result.handlerContext?.proxyToken, "proxy-token");
    assertEquals(
      JSON.stringify(result.handlerContext?.requestContext).includes("project-service-token"),
      false,
    );
  });

  it("returns handler context, raw env vars, and normalized source policy for remote requests", async () => {
    let envLoadCount = 0;
    const adapter = createMockAdapter();
    const routeRegistry = { execute: () => Promise.resolve(undefined) } as any;
    const securityConfig = { allowedOrigins: ["https://example.test"] } as any;
    const input = makeRuntimeContextInput({
      adapter,
      routeRegistry,
      securityConfig,
      envVarCache: {
        get: ({ environmentId, token, projectSlug, projectId }: ProjectEnvironmentScope) => {
          envLoadCount += 1;
          assertEquals(environmentId, "env-remote");
          assertEquals(token, "proxy-token");
          assertEquals(projectSlug, "remote-project");
          assertEquals(projectId, "proj-remote");
          return Promise.resolve({ REMOTE_ONLY: "1", SECRET_VALUE: "present" });
        },
      },
    });

    const result = await resolveProjectRuntimeContext(input);

    assertEquals(Object.getPrototypeOf(result), null);
    assertEquals(envLoadCount, 1);
    assertEquals(result.rawEnvVars, { REMOTE_ONLY: "1", SECRET_VALUE: "present" });
    assertEquals(result.sourceIntegrationPolicy, {
      schemaVersion: 1,
      mode: "allowlist",
      integrations: {
        github: { allowedToolIds: ["get_issue", "list_repos"] },
      },
    });
    assertExists(result.handlerContext);
    const ctx = result.handlerContext;
    assertStrictEquals(ctx.adapter, adapter);
    assertStrictEquals(ctx.securityConfig, securityConfig);
    assertStrictEquals(ctx.routeRegistry, routeRegistry);
    assertEquals(ctx.projectDir, "/base/project");
    assertEquals(ctx.projectSlug, "remote-project");
    assertEquals(ctx.projectId, "proj-remote");
    assertEquals(ctx.releaseId, "rel-remote");
    assertEquals(ctx.proxyToken, "proxy-token");
    assertEquals(ctx.environmentId, "env-remote");
    assertEquals(ctx.defaultBranchName, "trunk");
    assertEquals(ctx.moduleServerUrl, "https://modules.example.test");
    assertEquals(ctx.isProxyMode, false);
    assertEquals(ctx.requestContext?.mode, "preview");
    assertEquals(result.environment.resolvedEnvironment, "preview");
  });

  it("carries the trusted browser-visible request origin into handler context", async () => {
    const req = new Request("http://runtime.internal/page", {
      headers: {
        "x-forwarded-host": "app.example.com:8443",
        "x-forwarded-proto": "https",
      },
    });

    const result = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      req,
      url: new URL(req.url),
      proxyTrust: { proxyTrusted: true },
    }));

    assertEquals(result.handlerContext?.requestOrigin, "https://app.example.com:8443");
  });

  it("honors trusted local project paths, suppresses local proxy tokens, and skips enriched context", async () => {
    const adapter = createMockAdapter({
      "/trusted/project": { isDirectory: true },
      "/trusted/project/app": { isDirectory: true },
    });
    defaultDiscoveryCache.adapters.set("/trusted/project", adapter);
    const req = new Request("http://localhost/api/control-plane/runs/run_1/stream", {
      method: "POST",
      headers: {
        "x-project-slug": "local-project",
        "x-project-id": "proj-local",
        "x-token": "proxy-token",
        "x-project-path": "/trusted/project",
      },
    });
    const url = new URL(req.url);
    const headers = extractRequestHeaders(req, url, true);
    const requestContext = createRequestContext(req, { proxyTrusted: true });

    let envLoadCount = 0;
    const result = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      req,
      url,
      adapter,
      headers,
      requestContext,
      projectIdentity: {
        projectSlug: "local-project",
        projectId: "proj-local",
        releaseId: undefined,
        environmentName: undefined,
        proxyEnv: "preview",
        parsedDomain: defaultParsedDomain,
      },
      isProxyMode: true,
      proxyTrust: { proxyTrusted: true },
      skipEnrichedContext: true,
      envVarCache: {
        get: () => {
          envLoadCount += 1;
          return Promise.resolve({ SHOULD_NOT_LOAD: "1" });
        },
      },
    }));

    assertEquals(envLoadCount, 0);
    assertEquals(result.adapter.isLocalProject, true);
    assertEquals(result.adapter.projectDir, "/trusted/project");
    assertEquals(defaultDiscoveryCache.projects.get("local-project"), "/trusted/project");
    assertExists(result.handlerContext);
    const ctx = result.handlerContext;
    assertEquals(ctx.projectDir, "/trusted/project");
    assertStrictEquals(ctx.adapter, adapter);
    assertEquals(ctx.config, undefined);
    assertEquals(ctx.proxyToken, undefined);
    assertEquals(ctx.enriched, undefined);
    assertEquals(result.rawEnvVars, {});
  });

  it("passes explicit false proxy trust so untrusted x-project-path is suppressed", async () => {
    const adapter = createMockAdapter({
      "/attacker/chosen/path": { isDirectory: true },
      "/attacker/chosen/path/app": { isDirectory: true },
      "/base/project/veryfront.config.ts": { isDirectory: false, isFile: true },
    });
    adapter.fs.readFile = (path: string) =>
      path === "/base/project/veryfront.config.ts"
        ? Promise.resolve(`
          import { defineConfigWithEnv, getEnv } from "veryfront";
          export default defineConfigWithEnv((environmentName) => ({
            title: environmentName + ":" + getEnv("TENANT"),
            security: {
              auth: { bearer: { token: getEnv("AUTH_TOKEN") } },
              cors: { origin: ["https://client.example"] },
              csrf: true,
              csp: { defaultSrc: ["'none'"] },
            },
          }));
        `)
        : Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
    (adapter.fs as unknown as Record<string, unknown>).sourceSnapshotFreshnessOptionsVersion = 1;
    adapter.fs.ensureSourceSnapshotFresh = () => Promise.resolve();
    adapter.fs.getSourceSnapshotIdentity = () => "branch:remote-project:main";
    adapter.fs.getSourceSnapshotVersion = () => 1;
    defaultDiscoveryCache.adapters.set("/attacker/chosen/path", adapter);
    const req = new Request("http://localhost/page", {
      headers: {
        "x-project-slug": "remote-project",
        "x-project-id": "proj-remote",
        "x-token": "proxy-token",
        "x-environment-id": "env-remote",
        "x-project-path": "/attacker/chosen/path",
      },
    });
    const url = new URL(req.url);
    const headers = extractRequestHeaders(req, url, false);

    let envLoadCount = 0;
    const result = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      req,
      url,
      adapter,
      headers,
      requestContext: createRequestContext(req, { proxyTrusted: false }),
      isProxyMode: true,
      proxyTrust: { proxyTrusted: false },
      environmentId: "env-remote",
      projectIdentity: {
        projectSlug: "remote-project",
        projectId: "proj-remote",
        releaseId: undefined,
        environmentName: undefined,
        proxyEnv: "preview",
        parsedDomain: defaultParsedDomain,
      },
      envVarCache: {
        get: () => {
          envLoadCount += 1;
          return Promise.resolve({ TENANT: "tenant-value", AUTH_TOKEN: "tenant-secret" });
        },
      },
    }));

    assertEquals(envLoadCount, 1);
    assertEquals(result.adapter.isLocalProject, false);
    assertEquals(result.adapter.projectDir, "/base/project");
    assertEquals(defaultDiscoveryCache.projects.has("remote-project"), false);
    assertEquals(result.handlerContext?.config?.title, "preview:tenant-value");
    assertEquals(result.rawEnvVars, {
      TENANT: "tenant-value",
      AUTH_TOKEN: "tenant-secret",
    });
    const ctx = result.handlerContext!;
    assertEquals(ctx.securityConfig?.auth, {
      bearer: { token: "tenant-secret" },
    });
    assertEquals(ctx.securityConfig?.csrf, true);
    assertEquals(ctx.securityConfig?.cors, {
      origin: ["https://client.example"],
    });
    assertEquals(ctx.securityConfig?.csp, { defaultSrc: ["'none'"] });

    const authResult = await new AuthHandler().handle(
      new Request("http://localhost/page"),
      ctx,
    );
    assertEquals(authResult.response?.status, 401);
    const csrfResult = await new CsrfHandler().handle(
      new Request("http://localhost/action", { method: "POST" }),
      ctx,
    );
    assertEquals(csrfResult.response?.status, 403);
  });

  it("derives isolated hosted security snapshots for concurrent tenants", async () => {
    const makeTenantResolution = (
      projectSlug: string,
      projectId: string,
      token: string,
    ) => {
      const adapter = createHostedConfigAdapter(`
        import { defineConfigWithEnv, getEnv } from "veryfront";
        export default defineConfigWithEnv((environmentName) => ({
          title: environmentName,
          security: {
            auth: { bearer: { token: getEnv("AUTH_TOKEN") } },
            cors: { origin: [getEnv("CLIENT_ORIGIN")] },
            csrf: true,
            csp: { defaultSrc: [getEnv("CSP_SOURCE")] },
          },
        }));
      `);
      const req = new Request(`http://${projectSlug}.preview.localhost/page`, {
        headers: {
          "x-project-slug": projectSlug,
          "x-project-id": projectId,
          "x-token": "proxy-token",
          "x-environment-id": `env-${projectId}`,
        },
      });
      const url = new URL(req.url);
      return resolveProjectRuntimeContext(makeRuntimeContextInput({
        req,
        url,
        adapter,
        headers: extractRequestHeaders(req, url, true, true),
        requestContext: createRequestContext(req, { proxyTrusted: true }),
        isProxyMode: true,
        proxyTrust: { proxyTrusted: true },
        projectIdentity: {
          projectSlug,
          projectId,
          releaseId: undefined,
          environmentName: undefined,
          proxyEnv: "preview",
          parsedDomain: defaultParsedDomain,
        },
        envVarCache: {
          get: () =>
            Promise.resolve({
              AUTH_TOKEN: token,
              CLIENT_ORIGIN: `https://${projectSlug}.client.example`,
              CSP_SOURCE: `https://${projectSlug}.assets.example`,
            }),
        },
      }));
    };

    const [alpha, beta] = await Promise.all([
      makeTenantResolution("alpha-project", "proj-alpha-security", "alpha-secret"),
      makeTenantResolution("beta-project", "proj-beta-security", "beta-secret"),
    ]);

    const alphaSecurity = alpha.handlerContext?.securityConfig;
    const betaSecurity = beta.handlerContext?.securityConfig;
    assertEquals(alphaSecurity?.auth, { bearer: { token: "alpha-secret" } });
    assertEquals(betaSecurity?.auth, { bearer: { token: "beta-secret" } });
    assertEquals(alphaSecurity?.cors, {
      origin: ["https://alpha-project.client.example"],
    });
    assertEquals(betaSecurity?.cors, {
      origin: ["https://beta-project.client.example"],
    });
    // CSP now travels on the request-scoped securityConfig rather than a
    // parallel pre-serialized copy, so tenant isolation is asserted there.
    assertEquals(alphaSecurity?.csp, {
      defaultSrc: ["https://alpha-project.assets.example"],
    });
    assertEquals(betaSecurity?.csp, {
      defaultSrc: ["https://beta-project.assets.example"],
    });
    assertEquals(Object.isFrozen(alphaSecurity), true);
    assertEquals(Object.isFrozen(betaSecurity), true);
    assertEquals(alphaSecurity === betaSecurity, false);
  });

  it("enables the production CSRF default for hosted project config", async () => {
    const adapter = createHostedConfigAdapter("export default {};");
    const req = new Request("http://production-project.production.veryfront.com/page", {
      headers: {
        "x-project-slug": "production-project",
        "x-project-id": "proj-production-security",
        "x-token": "proxy-token",
        "x-release-id": "rel-production-security",
      },
    });
    const url = new URL(req.url);
    const result = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      req,
      url,
      adapter,
      headers: extractRequestHeaders(req, url, true, true),
      requestContext: createRequestContext(req, { proxyTrusted: true }),
      isProxyMode: true,
      proxyTrust: { proxyTrusted: true },
      projectIdentity: {
        projectSlug: "production-project",
        projectId: "proj-production-security",
        releaseId: "rel-production-security",
        environmentName: "Production",
        proxyEnv: "production",
        parsedDomain: defaultParsedDomain,
      },
    }));

    assertEquals(result.environment.resolvedEnvironment, "production");
    assertEquals(result.handlerContext?.securityConfig?.csrf, true);
    assertEquals(result.handlerContext?.securityConfig?.cors, false);
  });

  it("returns production 404 responses and standalone synthetic fallback from environment resolution", async () => {
    const remoteProduction = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      isProxyMode: true,
      projectIdentity: {
        projectSlug: "remote-project",
        projectId: "proj-remote",
        releaseId: undefined,
        environmentName: "Production",
        proxyEnv: "production",
        parsedDomain: defaultParsedDomain,
      },
    }));

    assertEquals(Object.getPrototypeOf(remoteProduction), null);
    assertEquals(Object.getPrototypeOf(remoteProduction.adapter), null);
    assertEquals(remoteProduction.environment.errorResponse?.status, 404);
    assertEquals(
      remoteProduction.environment.errorResponse?.headers.get("Content-Type"),
      "text/html; charset=utf-8",
    );

    const standaloneProduction = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      isProxyMode: false,
      dedicatedProjectId: "10000000-1000-4000-8000-10000000000a",
      sharedAccountAgents: true,
      allowHostProjectCodeExecution: true,
      defaultEnvironment: "production",
      projectIdentity: {
        projectSlug: "remote-project",
        projectId: "proj-remote",
        releaseId: undefined,
        environmentName: "Production",
        proxyEnv: "production",
        parsedDomain: defaultParsedDomain,
      },
    }));

    assertEquals(standaloneProduction.environment.errorResponse, undefined);
    assertEquals(standaloneProduction.environment.resolvedEnvironment, "production");
    assertEquals(standaloneProduction.environment.releaseId, "standalone-dev");
    assertExists(standaloneProduction.handlerContext);
    assertEquals(standaloneProduction.handlerContext.releaseId, "standalone-dev");
    assertEquals(
      standaloneProduction.handlerContext.dedicatedProjectId,
      "10000000-1000-4000-8000-10000000000a",
    );
    assertEquals(standaloneProduction.handlerContext.sharedAccountAgents, true);
    assertEquals(
      standaloneProduction.handlerContext.allowHostProjectCodeExecution,
      true,
    );
    assertEquals(standaloneProduction.handlerContext.isProxyMode, false);
  });

  it("returns production environment errors before reading source policy config", async () => {
    let sourcePolicyReads = 0;
    const config = {} as VeryfrontConfig;
    Object.defineProperty(config, "integrations", {
      get: () => {
        sourcePolicyReads += 1;
        throw new Error("source policy must not be read");
      },
    });
    const req = new Request("http://remote-project.production.veryfront.com/page", {
      headers: {
        "x-project-slug": "remote-project",
        "x-project-id": "proj-remote",
      },
    });
    const url = new URL(req.url);

    const result = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      req,
      url,
      config,
      headers: extractRequestHeaders(req, url),
      requestContext: createRequestContext(req),
      isProxyMode: true,
      projectIdentity: {
        projectSlug: "remote-project",
        projectId: "proj-remote",
        releaseId: undefined,
        environmentName: "Production",
        proxyEnv: "production",
        parsedDomain: defaultParsedDomain,
      },
    }));

    assertEquals(result.environment.errorResponse?.status, 404);
    assertEquals(result.handlerContext, undefined);
    assertEquals(result.rawEnvVars, {});
    assertEquals(result.sourceIntegrationPolicy, {
      schemaVersion: 1,
      mode: "unrestricted",
    });
    assertEquals(sourcePolicyReads, 0);
  });

  it("honors host-level forwarded trust when runtime proxy trust is unresolved", async () => {
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    __resetLoggerConfigForTests();
    const entries: LogEntry[] = [];
    __registerLogRecordEmitter((entry) => entries.push(entry));

    const req = new Request("http://internal.local/page", {
      headers: {
        host: "internal.local",
        "x-forwarded-host": "remote-project.production.veryfront.com",
        "x-project-slug": "remote-project",
        "x-project-id": "proj-remote",
      },
    });
    const url = new URL(req.url);

    await resolveProjectRuntimeContext(makeRuntimeContextInput({
      req,
      url,
      headers: extractRequestHeaders(req, url, undefined),
      requestContext: createRequestContext(req, { proxyTrusted: undefined }),
      isProxyMode: true,
      proxyTrust: { proxyTrusted: undefined },
      projectIdentity: {
        projectSlug: "remote-project",
        projectId: "proj-remote",
        releaseId: undefined,
        environmentName: "Production",
        proxyEnv: "production",
        parsedDomain: defaultParsedDomain,
      },
    }));

    const warning = entries.find((entry) =>
      entry.component === "environment-resolution" &&
      entry.message === "No active release found (proxy mode)"
    );
    assertEquals(warning?.context?.host, "remote-project.production.veryfront.com");
  });

  it("withholds a standalone environment when adapter resolution fails before execution", async () => {
    const req = new Request("http://ordinary.example.com/diagnostics");
    const prepared = await prepareProjectRequest({
      req,
      url: new URL(req.url),
      isProxyMode: false,
    });
    const entries: LogEntry[] = [];
    __registerLogRecordEmitter((entry) => entries.push(entry));
    let environmentResolved = false;
    await assertRejects(
      () =>
        runWithRequestContextAsync({
          requestId: "adapter-failure",
          logger: getBaseLogger("SERVER").child({ environment: prepared.loggerFacts.environment }),
        }, () =>
          resolveProjectRuntimeContext(makeRuntimeContextInput({
            req,
            url: new URL(req.url),
            headers: prepared.headers,
            requestContext: prepared.requestContext,
            isProxyMode: false,
            defaultEnvironment: "preview",
            projectIdentity: {
              projectSlug: "diagnostics",
              projectId: undefined,
              releaseId: undefined,
              environmentName: undefined,
              proxyEnv: undefined,
              parsedDomain: defaultParsedDomain,
            },
            onEnvironmentResolved: () => {
              environmentResolved = true;
            },
            profileAdapter: () => {
              getRequestLogger()?.error("Adapter resolution failed");
              throw new Error("Adapter resolution failed");
            },
          }))),
      Error,
      "Adapter resolution failed",
    );
    assertEquals(prepared.requestContext.mode, "production");
    assertEquals(environmentResolved, false);
    const error = entries.find((entry) => entry.message === "Adapter resolution failed");
    assertExists(error);
    assertEquals(error.environment, undefined);
  });

  it("notifies environment resolution before source policy access and later failures", async () => {
    const events: string[] = [];
    const config = {} as VeryfrontConfig;
    Object.defineProperty(config, "integrations", {
      get: () => {
        events.push("source-policy");
        throw new Error("source policy read failed");
      },
    });

    await assertRejects(
      () =>
        resolveProjectRuntimeContext(makeRuntimeContextInput({
          config,
          onEnvironmentResolved: () => {
            events.push("environment");
          },
        })),
      Error,
      "source policy read failed",
    );

    assertEquals(events, ["environment", "source-policy"]);
  });

  for (
    const [method, suffix, expectedLoads, isProxyMode] of [
      ["POST", "/execute", 1, true],
      ["POST", "/stream", 0, true],
      ["POST", "/resume", 0, true],
      ["DELETE", "", 0, true],
      ["POST", "/api/control-plane/runtime/capabilities", 0, true],
      ["POST", "/api/control-plane/runtime/capabilities", 0, false],
    ] as const
  ) {
    it(`preserves environment loading for ${method} ${suffix} (proxy=${isProxyMode})`, async () => {
      const path = suffix.startsWith("/api/") ? suffix : `/api/control-plane/runs/run_1${suffix}`;
      const adapter = createExtendedMockAdapter();
      const body = method === "POST" && suffix === "/execute"
        ? JSON.stringify({
          runId: "run_1",
          projectId: "proj-proxy",
          kind: "task",
          target: "task:knowledge-ingest",
        })
        : undefined;
      let jws: string | undefined;
      if (body) {
        const { createControlPlaneSignature } = await import(
          "../handlers/request/internal-agent-run.test-helpers.ts"
        );
        const signed = await createControlPlaneSignature(body, {
          audience: "proxy-project",
          projectId: "proj-proxy",
          requestId: "run_1",
          requestMethod: method,
          requestPath: path,
        });
        const originalGet = adapter.env.get.bind(adapter.env);
        adapter.env.get = (name: string) =>
          name === "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY" ? signed.publicKeyPem : originalGet(name);
        jws = signed.jws;
      }
      const req = new Request(`http://localhost${path}`, {
        method,
        ...(body ? { body } : {}),
        headers: {
          ...(jws ? { "x-veryfront-control-plane-jws": jws } : {}),
          "x-project-slug": "proxy-project",
          "x-project-id": "proj-proxy",
          "x-token": "proxy-token",
          "x-environment-id": "env-production",
        },
      });
      const url = new URL(req.url);
      let envLoads = 0;
      const result = await resolveProjectRuntimeContext(makeRuntimeContextInput({
        req,
        url,
        adapter,
        headers: extractRequestHeaders(req, url, isProxyMode, true),
        requestContext: createRequestContext(req, { proxyTrusted: true }),
        isProxyMode,
        projectIdentity: {
          projectSlug: "proxy-project",
          projectId: "proj-proxy",
          releaseId: undefined,
          environmentName: "Production",
          proxyEnv: "production",
          parsedDomain: defaultParsedDomain,
        },
        envVarCache: {
          get: async (scope: ProjectEnvironmentScope) => {
            envLoads++;
            assertEquals(scope, {
              environmentId: "env-production",
              token: "proxy-token",
              projectSlug: "proxy-project",
              projectId: "proj-proxy",
            });
            return { PROJECT_SECRET: "retained" };
          },
        },
      }));
      assertEquals(result.adapter.configOutcome, "deferred");
      assertEquals(envLoads, expectedLoads);
      assertEquals(result.rawEnvVars, expectedLoads ? { PROJECT_SECRET: "retained" } : {});
    });
  }

  it("keeps release listings in memory for project execution and agent discovery", async () => {
    const { createControlPlaneSignature } = await import(
      "../handlers/request/internal-agent-run.test-helpers.ts"
    );
    const runPath = "/api/control-plane/runs/run_1/execute";
    const body = JSON.stringify({
      runId: "run_1",
      projectId: "proj-proxy",
      kind: "task",
      target: "task:knowledge-ingest",
    });
    const signed = await createControlPlaneSignature(body, {
      audience: "proxy-project",
      projectId: "proj-proxy",
      requestId: "run_1",
      requestMethod: "POST",
      requestPath: runPath,
    });
    const contextMarkers = async (
      path: string,
      init: RequestInit,
      publicKey = signed.publicKeyPem,
    ) => {
      const markers: unknown[] = [];
      const adapter = createExtendedMockAdapter();
      const originalGet = adapter.env.get.bind(adapter.env);
      adapter.env.get = (name: string) =>
        name === "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY" ? publicKey : originalGet(name);
      Object.assign(adapter.fs, {
        runWithContext: (
          projectSlug: string,
          token: string,
          fn: () => Promise<unknown>,
          projectId?: string,
          options?: ProjectContextOptions,
        ) => {
          markers.push(options?.singleUseCredential);
          return runWithRequestContext({ projectSlug, token, projectId, ...options }, fn);
        },
      });
      const req = new Request(`http://localhost${path}`, {
        ...init,
        headers: {
          ...init.headers,
          "x-project-slug": "proxy-project",
          "x-project-id": "proj-proxy",
          "x-token": "proxy-token",
          "x-environment-id": "env-production",
        },
      });
      const url = new URL(req.url);
      await resolveProjectRuntimeContext(makeRuntimeContextInput({
        req,
        url,
        adapter,
        headers: extractRequestHeaders(req, url, true, true),
        requestContext: createRequestContext(req, { proxyTrusted: true }),
        isProxyMode: true,
        projectIdentity: {
          projectSlug: "proxy-project",
          projectId: "proj-proxy",
          releaseId: `rel-single-use-${req.method}-${path}`,
          environmentName: "Production",
          proxyEnv: "production",
          parsedDomain: defaultParsedDomain,
        },
        envVarCache: { get: () => Promise.resolve({}) },
      }));
      return markers;
    };

    // The config load and the CSP derivation; either can be the first to list files.
    assertEquals(
      await contextMarkers(runPath, {
        method: "POST",
        body,
        headers: { "x-veryfront-control-plane-jws": signed.jws },
      }),
      [true, true],
    );
    const listPath = "/api/control-plane/agents/list";
    const listBody = JSON.stringify({
      requestId: "list-1",
      projectId: "proj-proxy",
      surface: "channels",
    });
    const listing = await createControlPlaneSignature(listBody, {
      audience: "proxy-project",
      projectId: "proj-proxy",
      requestId: "list-1",
      requestPath: listPath,
      surface: "channels",
    });
    assertEquals(
      await contextMarkers(listPath, {
        method: "POST",
        body: listBody,
        headers: { "x-veryfront-control-plane-jws": listing.jws },
      }, listing.publicKeyPem),
      [true, true],
    );
    assertEquals(await contextMarkers(listPath, {}), [undefined, undefined]);
    assertEquals(await contextMarkers("/", {}), [undefined, undefined]);
  });

  it("keeps exact-source control-plane config undefined at the runtime-context boundary", async () => {
    __resetLoggerConfigForTests();
    const entries: LogEntry[] = [];
    __registerLogRecordEmitter((entry) => entries.push(entry));
    let outerContextCalls = 0;
    const adapter = createExtendedMockAdapter({
      onRunWithContext: () => {
        outerContextCalls += 1;
        throw new Error("outer source must not be read");
      },
    });
    const req = new Request("http://localhost/api/control-plane/runs/run_1/stream", {
      method: "POST",
      headers: {
        "x-project-slug": "proxy-project",
        "x-project-id": "proj-proxy",
        "x-token": "proxy-token",
      },
    });
    const url = new URL(req.url);
    const result = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      req,
      url,
      adapter,
      headers: extractRequestHeaders(req, url),
      requestContext: createRequestContext(req),
      isProxyMode: true,
      projectIdentity: {
        projectSlug: "proxy-project",
        projectId: "proj-proxy",
        releaseId: undefined,
        environmentName: "Production",
        proxyEnv: "production",
        parsedDomain: defaultParsedDomain,
      },
    }));

    assertEquals(outerContextCalls, 0);
    assertEquals(result.adapter.config, undefined);
    assertEquals(result.handlerContext?.config, undefined);
    // A config-less control-plane request is the intended shape, so it must
    // stay distinguishable from a project whose config failed to resolve.
    assertEquals(result.adapter.configOutcome, "deferred");
    assertEquals(result.projectTraceConfig, { status: "deferred" });
    // And it must stay silent. The exclusion is the whole reason the outcome
    // is threaded through: without it this path would warn on every
    // control-plane request and drown the signal it exists to carry.
    assertEquals(
      entries.filter((entry) => entry.message.includes("serving platform-default security headers"))
        .length,
      0,
    );
  });

  it("records the security fallback when a proxied request resolves no project config", async () => {
    // No proxy token, so no project-specific config load runs at all and the
    // caller's (absent) config stands. The response still gets security
    // headers -- from the process-wide config rather than the project's.
    const adapter = createExtendedMockAdapter();
    const req = new Request("http://localhost/page", {
      headers: {
        "x-project-slug": "proxy-project",
        "x-project-id": "proj-proxy",
      },
    });
    const url = new URL(req.url);
    const securityConfig = { allowedOrigins: ["*"] };
    __resetLoggerConfigForTests();
    const entries: LogEntry[] = [];
    __registerLogRecordEmitter((entry) => entries.push(entry));

    const result = await resolveProjectRuntimeContext(makeRuntimeContextInput({
      req,
      url,
      adapter,
      config: undefined,
      securityConfig,
      headers: extractRequestHeaders(req, url),
      requestContext: createRequestContext(req),
      isProxyMode: true,
      projectIdentity: {
        projectSlug: "proxy-project",
        projectId: "proj-proxy",
        releaseId: "rel-proxy",
        environmentName: "Preview",
        proxyEnv: "preview",
        parsedDomain: defaultParsedDomain,
      },
    }));

    assertEquals(result.adapter.config, undefined);
    // The outcome names the branch, which is what makes the accompanying warn
    // actionable: several unrelated paths leave `config` undefined and are
    // otherwise indistinguishable at the point of the fallback.
    assertEquals(result.adapter.configOutcome, "inherited");
    // And the degradation this records: the request falls back to the
    // process-wide security config, so the response carries platform-default
    // headers in place of the project's policy.
    assertStrictEquals(result.handlerContext?.securityConfig, securityConfig);

    // The whole point of the change: this is visible above debug level, and
    // carries the branch that produced the absent config.
    const warning = entries.find((entry) =>
      entry.level === "warn" &&
      entry.message.includes("serving platform-default security headers")
    );
    assertExists(warning);
    assertEquals(
      (warning.context as Record<string, unknown> | undefined)?.configOutcome,
      "inherited",
    );
  });

  it("rejects proxy config load failures at the runtime-context boundary", async () => {
    const adapter = createExtendedMockAdapter({
      onRunWithContext: () => {
        throw new Error("proxy config fail");
      },
    });
    const req = new Request("http://localhost/page", {
      headers: {
        "x-project-slug": "proxy-project",
        "x-project-id": "proj-proxy",
        "x-token": "proxy-token",
      },
    });
    const url = new URL(req.url);

    await assertRejects(
      () =>
        resolveProjectRuntimeContext(makeRuntimeContextInput({
          req,
          url,
          adapter,
          headers: extractRequestHeaders(req, url),
          requestContext: createRequestContext(req),
          isProxyMode: true,
          projectIdentity: {
            projectSlug: "proxy-project",
            projectId: "proj-proxy",
            releaseId: "rel-proxy",
            environmentName: "Preview",
            proxyEnv: "preview",
            parsedDomain: defaultParsedDomain,
          },
        })),
      Error,
      "proxy config fail",
    );
  });
});
