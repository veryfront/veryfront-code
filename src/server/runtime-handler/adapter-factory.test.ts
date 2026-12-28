import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";
import { createHostedConfigRequestCancellation } from "#veryfront/config/request-cancellation.ts";
import { createDeclarativeConfigWorkerInfrastructureError } from "#veryfront/config/declarative-config-error.ts";
import { createControlPlaneSignature } from "../handlers/request/internal-agent-run.test-helpers.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { prepareDeclarativeConfigContext } from "#veryfront/config/declarative-evaluator.ts";
import type { ProjectContextOptions } from "#veryfront/platform/adapters/fs/veryfront/types.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { base64urlEncode, base64urlEncodeBytes } from "#veryfront/utils/base64url.ts";
import { API_CLIENT_ERROR, VeryfrontError } from "#veryfront/errors";
import { isSourceSnapshotChangedError } from "#veryfront/errors/source-snapshot-change.ts";
import { resolveAdapter } from "./adapter-factory.ts";
import { defaultDiscoveryCache, ProjectDiscoveryCache } from "./local-project-discovery.ts";

const localProjectCache = defaultDiscoveryCache.projects;
const localAdapterCache = defaultDiscoveryCache.adapters;

const encoder = new TextEncoder();

async function preparePreviewHostedConfigContext() {
  return {
    sourceContext: { productionMode: false, branch: "main" } as const,
    preparedContext: await prepareDeclarativeConfigContext({
      environmentName: "preview",
      environment: {},
    }),
  };
}

async function prepareProductionHostedConfigContext() {
  return {
    sourceContext: {
      productionMode: true,
      releaseId: "rel-1",
      environmentName: "staging",
    } as const,
    preparedContext: await prepareDeclarativeConfigContext({
      environmentName: "staging",
      environment: {},
    }),
  };
}

function encodePem(label: string, der: ArrayBuffer): string {
  const base64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  const lines = base64.match(/.{1,64}/g) ?? [base64];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

// Shared Ed25519 key pair and PEM-encoded public half. Lazily generated on the
// first makeReq({ trusted: true }) call so tests that don't need a valid JWS
// pay nothing for the key material.
let signingKeyPair: CryptoKeyPair | undefined;
let trustedPublicKeyPem: string | undefined;

async function ensureKeyMaterial(): Promise<void> {
  if (signingKeyPair && trustedPublicKeyPem) return;
  signingKeyPair = (await crypto.subtle.generateKey(
    "Ed25519",
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = await crypto.subtle.exportKey("spki", signingKeyPair.publicKey);
  trustedPublicKeyPem = encodePem("PUBLIC KEY", der);
}

async function mintTrustedDispatchJws(): Promise<string> {
  await ensureKeyMaterial();
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "EdDSA", typ: "JWT" };
  const claims = {
    iss: "veryfront-api",
    aud: "demo-project",
    sub: "dispatch-adapter-test",
    project_id: "proj_123",
    platform: "slack",
    body_sha256: "n/a",
    iat: now,
    exp: now + 60,
  };
  const encodedHeader = base64urlEncode(JSON.stringify(header));
  const encodedPayload = base64urlEncode(JSON.stringify(claims));
  const signingInput = encoder.encode(`${encodedHeader}.${encodedPayload}`);
  const signature = await crypto.subtle.sign("Ed25519", signingKeyPair!.privateKey, signingInput);
  return `${encodedHeader}.${encodedPayload}.${base64urlEncodeBytes(new Uint8Array(signature))}`;
}

/**
 * Build a Request suitable for resolveAdapter tests.
 *
 * @param options.projectPath Value for the `x-project-path` header (if provided)
 * @param options.trusted     When true, attaches a valid freshly-signed dispatch
 *                            JWS so isProxyTrusted() verifies. When "bogus",
 *                            attaches an unverifiable header value to simulate
 *                            the direct-access spoofing attack. Omit/false for
 *                            an untrusted client.
 * @param options.method      Optional HTTP method; defaults to GET.
 */
async function makeReq(
  options: { projectPath?: string; trusted?: boolean | "bogus"; method?: string } = {},
): Promise<Request> {
  const headers = new Headers();
  if (options.projectPath !== undefined) {
    headers.set("x-project-path", options.projectPath);
  }
  if (options.trusted === true) {
    headers.set("x-veryfront-dispatch-jws", await mintTrustedDispatchJws());
  } else if (options.trusted === "bogus") {
    headers.set("x-veryfront-dispatch-jws", "eyJhbGciOi.fake.value");
  }
  return new Request("http://example.com/", { headers, method: options.method });
}

function createMockAdapter(
  files: Record<string, { isDirectory: boolean; isFile?: boolean }>,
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
      get: (key: string) =>
        key === "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY" ? trustedPublicKeyPem : undefined,
      set: () => {},
      toObject: () => ({}),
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

async function resolveMutablePreviewAdapter(
  adapter: RuntimeAdapter,
  pathname: string,
): Promise<Awaited<ReturnType<typeof resolveAdapter>>> {
  return await resolveAdapter({
    projectDir: "/base/project",
    adapter,
    config: undefined,
    projectSlug: "mutable-config-project",
    projectId: "proj_mutable_config",
    proxyToken: "tok-123",
    releaseId: undefined,
    proxyEnv: "preview",
    branch: "main",
    environmentName: undefined,
    parsedDomain: {
      slug: null,
      branch: null,
      environment: null,
      isVeryfrontDomain: false,
      isDraft: false,
      allowIframeEmbed: false,
    },
    req: await makeReq(),
    pathname,
    isProxyMode: true,
    prepareHostedConfigContext: preparePreviewHostedConfigContext,
  });
}

describe("adapter-factory", () => {
  it("rejects unsupported execution protocol before non-proxy config or filesystem work", async () => {
    const runId = "run_protocol_gate";
    const pathname = `/api/control-plane/runs/${runId}/execute`;
    const body = JSON.stringify({ runId, projectId: "proj_123", schema_snapshot_protocol: 2 });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: runId,
      projectId: "proj_123",
      audience: "demo-project",
      requestMethod: "POST",
      requestPath: pathname,
    });
    let configCalls = 0;
    let filesystemCalls = 0;
    const adapter = createMockAdapter({});
    adapter.env.get = (key) =>
      key === "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY" ? publicKeyPem : undefined;
    adapter.fs.stat = async () => {
      filesystemCalls++;
      throw new Error("must not inspect project");
    };
    await assertRejects(
      () =>
        resolveAdapter({
          projectDir: "/base/project",
          adapter,
          config: undefined,
          projectSlug: "demo-project",
          projectId: "proj_123",
          proxyToken: undefined,
          releaseId: undefined,
          proxyEnv: undefined,
          branch: undefined,
          environmentName: undefined,
          parsedDomain: {
            slug: null,
            branch: null,
            environment: null,
            isVeryfrontDomain: false,
            isDraft: false,
            allowIframeEmbed: false,
          },
          req: new Request(`https://example.test${pathname}`, {
            method: "POST",
            headers: { "x-veryfront-control-plane-jws": jws },
            body,
          }),
          pathname,
          isProxyMode: false,
          prepareHostedConfigContext: async () => {
            configCalls++;
            return await preparePreviewHostedConfigContext();
          },
        }),
      Error,
      "Unsupported schema snapshot protocol",
    );
    assertEquals(configCalls, 0);
    assertEquals(filesystemCalls, 0);
  });

  afterEach(() => {
    localProjectCache.clear();
    localAdapterCache.clear();
    Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
  });

  it("ignores x-project-path override outside proxy mode", async () => {
    const adapter = createMockAdapter({
      "/trusted/project": { isDirectory: true },
      "/trusted/project/app": { isDirectory: true },
    });

    const result = await resolveAdapter({
      req: await makeReq({ projectPath: "/trusted/project", trusted: true }),
      projectDir: "/base/project",
      adapter,
      config: undefined,
      projectSlug: "myproject",
      projectId: "proj_123",
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      isProxyMode: false,
    });

    assertEquals(result.isLocalProject, false);
    assertEquals(result.projectDir, "/base/project");
    assertEquals(localProjectCache.has("myproject"), false);
  });

  it("accepts validated x-project-path override in proxy mode when proxy trusted", async () => {
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const adapter = createMockAdapter({
      "/trusted/project": { isDirectory: true },
      "/trusted/project/app": { isDirectory: true },
    });

    // Prevent runtime.get() calls in local adapter branch.
    localAdapterCache.set("/trusted/project", adapter);

    const result = await resolveAdapter({
      req: await makeReq({ projectPath: "/trusted/project", trusted: true }),
      projectDir: "/base/project",
      adapter,
      config: undefined,
      projectSlug: "myproject",
      projectId: "proj_123",
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      isProxyMode: true,
      prepareHostedConfigContext: preparePreviewHostedConfigContext,
    });

    assertEquals(result.isLocalProject, true);
    assertEquals(result.projectDir, "/trusted/project");
    assertEquals(localProjectCache.get("myproject"), "/trusted/project");
  });

  it("ignores x-project-path in proxy mode when request is NOT proxy-trusted (VULN-SRV-3)", async () => {
    // An attacker reaching the runtime directly (no dispatch-JWS, env not set)
    // must not be able to steer project discovery at arbitrary filesystem paths.
    const adapter = createMockAdapter({
      "/attacker/chosen/path": { isDirectory: true },
      "/attacker/chosen/path/app": { isDirectory: true },
    });

    const result = await resolveAdapter({
      req: await makeReq({ projectPath: "/attacker/chosen/path", trusted: false }),
      projectDir: "/base/project",
      adapter,
      config: undefined,
      projectSlug: "myproject",
      projectId: "proj_123",
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      isProxyMode: true,
      prepareHostedConfigContext: preparePreviewHostedConfigContext,
    });

    // The attacker-supplied path must not be adopted as the project root.
    assertEquals(result.isLocalProject, false);
    assertEquals(result.projectDir, "/base/project");
    assertEquals(localProjectCache.has("myproject"), false);
  });

  it(
    "ignores x-project-path in proxy mode when dispatch-JWS is present but unverifiable (Codex P1 regression)",
    async () => {
      // Historically `isProxyTrusted` trusted any request that merely carried an
      // `x-veryfront-dispatch-jws` header. The proxy does not strip that header
      // on ingress (it has to pass through to channel handlers), so a direct-
      // access attacker could attach any value — including gibberish — and
      // re-enable `x-project-path` spoofing. This test pins the fix: a bogus
      // (unsigned / unverifiable) dispatch JWS must NOT promote the request
      // into proxy-trusted territory.
      const adapter = createMockAdapter({
        "/attacker/chosen/path": { isDirectory: true },
        "/attacker/chosen/path/app": { isDirectory: true },
      });

      const result = await resolveAdapter({
        req: await makeReq({ projectPath: "/attacker/chosen/path", trusted: "bogus" }),
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "myproject",
        projectId: "proj_123",
        proxyToken: undefined,
        releaseId: undefined,
        proxyEnv: "preview",
        branch: null,
        environmentName: undefined,
        parsedDomain: {
          slug: null,
          branch: null,
          environment: null,
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        isProxyMode: true,
      });

      assertEquals(result.isLocalProject, false);
      assertEquals(result.projectDir, "/base/project");
      assertEquals(localProjectCache.has("myproject"), false);
    },
  );

  it("does not let a valid dispatch JWS authorize x-project-path", async () => {
    const adapter = createMockAdapter({
      "/trusted/project": { isDirectory: true },
      "/trusted/project/app": { isDirectory: true },
    });
    localAdapterCache.set("/trusted/project", adapter);

    const result = await resolveAdapter({
      req: await makeReq({ projectPath: "/trusted/project", trusted: true }),
      projectDir: "/base/project",
      adapter,
      config: undefined,
      projectSlug: "myproject",
      projectId: "proj_123",
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      isProxyMode: true,
      prepareHostedConfigContext: preparePreviewHostedConfigContext,
    });

    assertEquals(result.isLocalProject, false);
    assertEquals(result.projectDir, "/base/project");
  });

  it("returns original adapter when no local project found and not proxy mode", async () => {
    const adapter = createMockAdapter({});
    const result = await resolveAdapter({
      projectDir: "/base/project",
      adapter,
      config: undefined,
      projectSlug: "nonexistent",
      projectId: "proj_123",
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      req: await makeReq(),
      isProxyMode: false,
    });

    assertEquals(result.isLocalProject, false);
    assertEquals(result.projectDir, "/base/project");
    assertEquals(result.adapter, adapter);
    assertEquals(result.config, undefined);
  });

  it("skips local discovery in proxy mode when no x-project-path header is supplied", async () => {
    const adapter = createMockAdapter({
      "data/projects/myproject": { isDirectory: true },
      "data/projects/myproject/app": { isDirectory: true },
    });

    const result = await resolveAdapter({
      projectDir: "/base/project",
      adapter,
      config: undefined,
      projectSlug: "myproject",
      projectId: "proj_123",
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      req: await makeReq(),
      isProxyMode: true,
    });

    // In proxy mode without header, local discovery is skipped
    assertEquals(result.isLocalProject, false);
    assertEquals(result.projectDir, "/base/project");
  });

  it("skips local discovery when projectSlug is undefined", async () => {
    const adapter = createMockAdapter({
      "data/projects/myproject": { isDirectory: true },
      "data/projects/myproject/app": { isDirectory: true },
    });

    const result = await resolveAdapter({
      projectDir: "/base/project",
      adapter,
      config: undefined,
      projectSlug: undefined,
      projectId: undefined,
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      req: await makeReq(),
      isProxyMode: false,
    });

    assertEquals(result.isLocalProject, false);
  });

  it("preserves provided config when no local project is found", async () => {
    const adapter = createMockAdapter({});
    const existingConfig = { layout: "test-layout" } as any;

    const result = await resolveAdapter({
      projectDir: "/base/project",
      adapter,
      config: existingConfig,
      projectSlug: "missing",
      projectId: undefined,
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      req: await makeReq(),
      isProxyMode: false,
    });

    assertEquals(result.config, existingConfig);
  });

  it("returns all expected fields in result structure", async () => {
    const adapter = createMockAdapter({});

    const result = await resolveAdapter({
      projectDir: "/base/project",
      adapter,
      config: undefined,
      projectSlug: "test",
      projectId: "p1",
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      req: await makeReq(),
      isProxyMode: false,
    });

    assertEquals("projectDir" in result, true);
    assertEquals("adapter" in result, true);
    assertEquals("config" in result, true);
    assertEquals("isLocalProject" in result, true);
  });

  it("survives an adapter cache that drops the entry it was just given", async () => {
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const cache = new ProjectDiscoveryCache();
    const adapter = createMockAdapter({
      "/trusted/project": { isDirectory: true },
      "/trusted/project/app": { isDirectory: true },
    });

    // The adapter LRU estimates a RuntimeAdapter's size and evicts it again
    // when it exceeds the byte budget, so set() can silently store nothing.
    // Observed under Bun 1.3.6, where the same adapter object that caches
    // fine on Node is dropped: set() then has()===false and size===0.
    // resolveAdapter must not depend on reading back what it just wrote.
    cache.adapters.set = () => {};

    const result = await resolveAdapter({
      req: await makeReq({ projectPath: "/trusted/project", trusted: true }),
      projectDir: "/base/project",
      adapter,
      config: undefined,
      projectSlug: "myproject",
      projectId: "proj_123",
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      isProxyMode: true,
      cache,
      prepareHostedConfigContext: preparePreviewHostedConfigContext,
    });

    assertEquals(
      result.adapter === undefined || result.adapter === null,
      false,
      "resolveAdapter must hand on a real adapter even when the cache drops it",
    );
  });

  it("uses injected cache instead of default singleton", async () => {
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const cache = new ProjectDiscoveryCache();
    const adapter = createMockAdapter({
      "/trusted/project": { isDirectory: true },
      "/trusted/project/app": { isDirectory: true },
    });

    // Pre-populate the injected cache with an adapter to prevent runtime.get() calls
    cache.adapters.set("/trusted/project", adapter);

    const result = await resolveAdapter({
      req: await makeReq({ projectPath: "/trusted/project", trusted: true }),
      projectDir: "/base/project",
      adapter,
      config: undefined,
      projectSlug: "myproject",
      projectId: "proj_123",
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      isProxyMode: true,
      cache,
      prepareHostedConfigContext: preparePreviewHostedConfigContext,
    });

    assertEquals(result.isLocalProject, true);
    assertEquals(result.projectDir, "/trusted/project");
    // Injected cache should have the project
    assertEquals(cache.projects.get("myproject"), "/trusted/project");
    // Default singleton should NOT be affected
    assertEquals(localProjectCache.has("myproject"), false);
  });

  it("loads config for local project (uses pre-cached adapter)", async () => {
    const cache = new ProjectDiscoveryCache();
    const adapter = createMockAdapter({
      "/local/project": { isDirectory: true },
      "/local/project/app": { isDirectory: true },
    });

    // Pre-populate both caches: project path + adapter
    cache.projects.set("localslug", "/local/project");
    cache.adapters.set("/local/project", adapter);

    const result = await resolveAdapter({
      projectDir: "/base/project",
      adapter,
      config: undefined,
      projectSlug: "localslug",
      projectId: "proj_loc",
      proxyToken: undefined,
      releaseId: undefined,
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: null,
        branch: null,
        environment: null,
        isVeryfrontDomain: false,
        isDraft: false,
        allowIframeEmbed: false,
      },
      req: await makeReq(),
      isProxyMode: false,
      cache,
    });

    assertEquals(result.isLocalProject, true);
    assertEquals(result.projectDir, "/local/project");
    // A missing config file resolves to fresh defaults; malformed existing config fails closed.
    assertEquals(result.adapter, adapter);
  });

  it("rejects malformed existing config for a local project", async () => {
    const cache = new ProjectDiscoveryCache();
    const adapter = createMockAdapter({
      "/local/malformed-project": { isDirectory: true },
      "/local/malformed-project/app": { isDirectory: true },
      "/local/malformed-project/veryfront.config.ts": { isDirectory: false, isFile: true },
    });
    adapter.fs.readFile = (path: string) =>
      Promise.resolve(
        path.endsWith("veryfront.config.ts") ? "export default { integrations:" : "",
      );
    cache.projects.set("malformedslug", "/local/malformed-project");
    cache.adapters.set("/local/malformed-project", adapter);
    const req = await makeReq();

    await assertRejects(
      () =>
        resolveAdapter({
          projectDir: "/base/project",
          adapter,
          config: undefined,
          projectSlug: "malformedslug",
          projectId: "proj_loc",
          proxyToken: undefined,
          releaseId: undefined,
          proxyEnv: "preview",
          branch: null,
          environmentName: undefined,
          parsedDomain: {
            slug: null,
            branch: null,
            environment: null,
            isVeryfrontDomain: false,
            isDraft: false,
            allowIframeEmbed: false,
          },
          req,
          isProxyMode: false,
          cache,
        }),
    );
  });

  describe("proxy mode config loading", () => {
    function createExtendedMockAdapter() {
      const calls: Record<string, unknown[]> = {};
      const base = createMockAdapter({});
      // Add extended FS adapter properties to pass isExtendedFSAdapter type guard
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        runWithContext: (
          slug: string,
          token: string,
          fn: () => Promise<unknown>,
          projectId?: string,
          opts?: ProjectContextOptions,
        ) => {
          calls.runWithContext = [slug, token, projectId, opts];
          return runWithRequestContext(
            { projectSlug: slug, token, projectId, ...opts },
            fn,
          );
        },
      };
      return {
        adapter: { ...base, fs: extendedFs } as unknown as RuntimeAdapter,
        calls,
      };
    }

    it("binds authenticated production source context to hosted config", async () => {
      const { adapter, calls } = createExtendedMockAdapter();

      const result = await resolveAdapter({
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "proxy-slug",
        projectId: "proj_proxy",
        proxyToken: "tok-123",
        releaseId: "rel-1",
        proxyEnv: "production",
        branch: "main",
        environmentName: "staging",
        parsedDomain: {
          slug: null,
          branch: null,
          environment: null,
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        req: await makeReq(),
        isProxyMode: true,
        prepareHostedConfigContext: prepareProductionHostedConfigContext,
      });

      assertEquals(result.config?.title, "Veryfront App");
      const { initializationSignal } = calls.runWithContext![3] as ProjectContextOptions;
      assertInstanceOf(initializationSignal, AbortSignal);
      assertEquals(initializationSignal.aborted, false);
      assertEquals(calls.runWithContext, [
        "proxy-slug",
        "tok-123",
        "proj_proxy",
        {
          initializationSignal,
          productionMode: true,
          releaseId: "rel-1",
          branch: undefined,
          environmentName: "staging",
        },
      ]);
    });

    describe("immutable release config reuse", () => {
      /**
       * Counts how many times a hosted config load entered the project source
       * context. Every hosted read and declarative evaluation happens inside
       * that call, so the counter is the observable for "did this request
       * resolve the config again".
       */
      function createCountingAdapter() {
        const { adapter } = createExtendedMockAdapter();
        const counted = { loads: 0 };
        const fs = adapter.fs as unknown as {
          runWithContext: (...args: never[]) => unknown;
        };
        const inner = fs.runWithContext;
        fs.runWithContext = (...args: never[]) => {
          counted.loads++;
          return inner(...args);
        };
        return { adapter, counted };
      }

      async function resolveRelease(
        adapter: RuntimeAdapter,
        options: {
          cache: ProjectDiscoveryCache;
          releaseId: string;
          environmentName?: string;
          environment?: Record<string, string>;
        },
      ): Promise<Awaited<ReturnType<typeof resolveAdapter>>> {
        const environmentName = options.environmentName ?? "staging";
        return await resolveAdapter({
          projectDir: "/base/project",
          adapter,
          config: undefined,
          projectSlug: "release-config-project",
          projectId: "proj_release_config",
          proxyToken: "tok-123",
          releaseId: options.releaseId,
          proxyEnv: "production",
          branch: "main",
          environmentName,
          parsedDomain: {
            slug: null,
            branch: null,
            environment: null,
            isVeryfrontDomain: false,
            isDraft: false,
            allowIframeEmbed: false,
          },
          req: await makeReq(),
          isProxyMode: true,
          cache: options.cache,
          prepareHostedConfigContext: async () => ({
            sourceContext: {
              productionMode: true,
              releaseId: options.releaseId,
              environmentName,
            } as const,
            preparedContext: await prepareDeclarativeConfigContext({
              environmentName,
              environment: options.environment ?? {},
            }),
          }),
        });
      }

      it("resolves an immutable release config once across requests", async () => {
        const cache = new ProjectDiscoveryCache();
        const { adapter, counted } = createCountingAdapter();

        const first = await resolveRelease(adapter, { cache, releaseId: "rel-1" });
        const second = await resolveRelease(adapter, { cache, releaseId: "rel-1" });

        assertEquals(counted.loads, 1);
        assertEquals(second.configOutcome, "hosted");
        assertEquals(second.config, first.config);
      });

      it("re-resolves the config when the release changes", async () => {
        const cache = new ProjectDiscoveryCache();
        const { adapter, counted } = createCountingAdapter();

        await resolveRelease(adapter, { cache, releaseId: "rel-1" });
        await resolveRelease(adapter, { cache, releaseId: "rel-2" });

        assertEquals(counted.loads, 2);
      });

      it("re-resolves the config for another environment of the same release", async () => {
        const cache = new ProjectDiscoveryCache();
        const { adapter, counted } = createCountingAdapter();

        await resolveRelease(adapter, { cache, releaseId: "rel-1" });
        await resolveRelease(adapter, {
          cache,
          releaseId: "rel-1",
          environmentName: "production",
        });

        assertEquals(counted.loads, 2);
      });

      it("re-resolves the config when the tenant environment changes", async () => {
        // A declarative config may read environment variables, so an edited
        // variable must not keep serving a config evaluated from the old
        // values even though the release is unchanged.
        const cache = new ProjectDiscoveryCache();
        const { adapter, counted } = createCountingAdapter();

        await resolveRelease(adapter, {
          cache,
          releaseId: "rel-1",
          environment: { FEATURE: "off" },
        });
        await resolveRelease(adapter, {
          cache,
          releaseId: "rel-1",
          environment: { FEATURE: "on" },
        });

        assertEquals(counted.loads, 2);
      });

      it("keeps reading mutable preview sources on every request", async () => {
        const cache = new ProjectDiscoveryCache();
        const { adapter, counted } = createCountingAdapter();

        for (let i = 0; i < 2; i++) {
          await resolveAdapter({
            projectDir: "/base/project",
            adapter,
            config: undefined,
            projectSlug: "preview-config-project",
            projectId: "proj_preview_config",
            proxyToken: "tok-123",
            releaseId: undefined,
            proxyEnv: "preview",
            branch: "main",
            environmentName: undefined,
            parsedDomain: {
              slug: null,
              branch: null,
              environment: null,
              isVeryfrontDomain: false,
              isDraft: false,
              allowIframeEmbed: false,
            },
            req: await makeReq(),
            pathname: "/",
            isProxyMode: true,
            // The shared-runtime denial keeps this on the normal lease, so the
            // load does not need snapshot markers from the mock adapter.
            allowHostProjectCodeExecution: false,
            cache,
            prepareHostedConfigContext: preparePreviewHostedConfigContext,
          });
        }

        assertEquals(counted.loads, 2);
      });
    });

    it("loads preview config under the request environment name", async () => {
      // The proxy adapter cache key is environment-qualified in preview mode, and every
      // later request phase re-enters through runInProjectFilesystemContext with
      // ctx.environmentName. Loading config without it selects a SECOND concrete adapter
      // whose per-instance snapshot generation can never match the config-bound marker,
      // so every preview document request fails with
      // "the mutable source snapshot ... changed after request configuration was derived".
      // The preview source context carries no environment
      // name, so it must come from the resolution options.
      const { adapter, calls } = createExtendedMockAdapter();
      // A snapshot-capable adapter, so the strict preview config path runs to completion
      // rather than stopping earlier on a missing marker.
      const fs = (adapter as unknown as { fs: Record<string, unknown> }).fs;
      fs.getSourceSnapshotIdentity = () => "branch:preview-slug:main";
      fs.getSourceSnapshotVersion = () => 7;
      fs.ensureSourceSnapshotFresh = () => Promise.resolve();
      fs.refreshSourceSnapshot = () => Promise.resolve();
      fs.sourceSnapshotFreshnessOptionsVersion = 1;

      await resolveAdapter({
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "preview-slug",
        projectId: "proj_preview",
        proxyToken: "tok-123",
        releaseId: undefined,
        proxyEnv: "preview",
        branch: "main",
        environmentName: "preview",
        parsedDomain: {
          slug: null,
          branch: null,
          environment: null,
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        req: await makeReq(),
        isProxyMode: true,
        prepareHostedConfigContext: preparePreviewHostedConfigContext,
      });

      const opts = (calls.runWithContext ?? [])[3] as
        | { environmentName?: string | null }
        | undefined;
      assertEquals(
        opts?.environmentName,
        "preview",
        "config must load under the same environment every later phase uses, or the request resolves two adapters",
      );
    });

    it("refreshes mutable source before config for document and HEAD Markdown routes", async () => {
      let sourceFresh = false;
      const freshnessCalls: Array<{ reason?: string; maxAgeMs?: number }> = [];
      const base = createMockAdapter({
        "/veryfront.config.ts": { isDirectory: false, isFile: true },
      });
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        sourceSnapshotFreshnessOptionsVersion: 1 as const,
        runWithContext: (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
          projectId?: string,
          opts?: {
            productionMode?: boolean;
            releaseId?: string | null;
            branch?: string | null;
            environmentName?: string | null;
          },
        ) => runWithRequestContext({ projectSlug: _slug, token: _token, projectId, ...opts }, fn),
        ensureSourceSnapshotFresh: (reason?: string, options?: { maxAgeMs?: number }) => {
          freshnessCalls.push({ reason, maxAgeMs: options?.maxAgeMs });
          sourceFresh = true;
          return Promise.resolve();
        },
        getSourceSnapshotIdentity: () => "branch:mutable-config-project:main",
        getSourceSnapshotVersion: () => 1,
        readFile: (path: string) => {
          if (path !== "/veryfront.config.ts") {
            return Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
          }
          return Promise.resolve(
            `
              import { defineConfigWithEnv, getEnv } from "veryfront";
              export default defineConfigWithEnv((environmentName) => ({
                router: "${sourceFresh ? "pages" : "app"}",
                title: environmentName + ":" + getEnv("TENANT"),
              }));
            `,
          );
        },
      };
      const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;

      const result = await resolveAdapter({
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "mutable-config-project",
        projectId: "proj_mutable_config",
        proxyToken: "tok-123",
        releaseId: undefined,
        proxyEnv: "preview",
        branch: "main",
        environmentName: undefined,
        parsedDomain: {
          slug: null,
          branch: null,
          environment: null,
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        req: await makeReq(),
        pathname: "/",
        isProxyMode: true,
        prepareHostedConfigContext: async () => ({
          sourceContext: { productionMode: false, branch: "main" },
          preparedContext: await prepareDeclarativeConfigContext({
            environmentName: "preview",
            environment: { TENANT: "tenant-value" },
          }),
        }),
      });

      assertEquals(sourceFresh, true);
      assertEquals(freshnessCalls, [
        { reason: "config-load", maxAgeMs: undefined },
        { reason: "preview-document-routing", maxAgeMs: 0 },
      ]);
      assertEquals(result.config?.router, "pages");
      assertEquals(result.config?.title, "preview:tenant-value");
      assertEquals(result.previewDocumentSourceSnapshot, {
        identity: "branch:mutable-config-project:main",
        version: 1,
      });

      for (const pathname of ["/notes.md", "/items/record.v2", "/items/photo.png"]) {
        freshnessCalls.length = 0;
        sourceFresh = false;
        const headMarkdownResult = await resolveAdapter({
          projectDir: "/base/project",
          adapter,
          config: undefined,
          projectSlug: "mutable-config-project",
          projectId: "proj_mutable_config",
          proxyToken: "tok-123",
          releaseId: undefined,
          proxyEnv: "preview",
          branch: "main",
          environmentName: undefined,
          parsedDomain: {
            slug: null,
            branch: null,
            environment: null,
            isVeryfrontDomain: false,
            isDraft: false,
            allowIframeEmbed: false,
          },
          req: await makeReq({ method: "HEAD" }),
          pathname,
          isProxyMode: true,
          prepareHostedConfigContext: async () => ({
            sourceContext: { productionMode: false, branch: "main" },
            preparedContext: await prepareDeclarativeConfigContext({
              environmentName: "preview",
              environment: { TENANT: "tenant-value" },
            }),
          }),
        });

        assertEquals(freshnessCalls, [
          { reason: "config-load", maxAgeMs: undefined },
          { reason: "preview-document-routing", maxAgeMs: 0 },
        ]);
        assertEquals(headMarkdownResult.previewDocumentSourceSnapshot, {
          identity: "branch:mutable-config-project:main",
          version: 1,
        });
      }

      freshnessCalls.length = 0;
      sourceFresh = false;
      const deniedResult = await resolveAdapter({
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "mutable-config-project",
        projectId: "proj_mutable_config",
        proxyToken: "tok-123",
        releaseId: undefined,
        proxyEnv: "preview",
        branch: "main",
        environmentName: undefined,
        parsedDomain: {
          slug: null,
          branch: null,
          environment: null,
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        req: await makeReq(),
        pathname: "/",
        isProxyMode: true,
        allowHostProjectCodeExecution: false,
        prepareHostedConfigContext: async () => ({
          sourceContext: { productionMode: false, branch: "main" },
          preparedContext: await prepareDeclarativeConfigContext({
            environmentName: "preview",
            environment: { TENANT: "tenant-value" },
          }),
        }),
      });

      assertEquals(
        freshnessCalls,
        [{ reason: "config-load", maxAgeMs: undefined }],
        "a denied shared-runtime document keeps the normal config freshness lease",
      );
      assertEquals(deniedResult.previewDocumentSourceSnapshot, undefined);
    });

    it("keeps subresource and existing asset config loads on the normal freshness lease", async () => {
      const freshnessCalls: Array<{ reason?: string; maxAgeMs?: number }> = [];
      const base = createMockAdapter({
        "/veryfront.config.ts": { isDirectory: false, isFile: true },
        "/base/project/public/favicon.ico": { isDirectory: false, isFile: true },
      });
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        sourceSnapshotFreshnessOptionsVersion: 1 as const,
        runWithContext: (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
          projectId?: string,
          opts?: {
            productionMode?: boolean;
            releaseId?: string | null;
            branch?: string | null;
            environmentName?: string | null;
          },
        ) => runWithRequestContext({ projectSlug: _slug, token: _token, projectId, ...opts }, fn),
        ensureSourceSnapshotFresh: (reason?: string, options?: { maxAgeMs?: number }) => {
          freshnessCalls.push({ reason, maxAgeMs: options?.maxAgeMs });
          return Promise.resolve();
        },
        getSourceSnapshotIdentity: () => "branch:mutable-config-project:main",
        getSourceSnapshotVersion: () => 1,
        readFile: (path: string) => {
          if (path !== "/veryfront.config.ts") {
            return Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
          }
          return Promise.resolve(`export default { router: "pages" };`);
        },
      };
      const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;

      const results = await Promise.all(
        ["/_vf_modules/app/page.js", "/favicon.ico"].map(async (pathname) =>
          resolveAdapter({
            projectDir: "/base/project",
            adapter,
            config: undefined,
            projectSlug: "mutable-config-project",
            projectId: "proj_mutable_config",
            proxyToken: "tok-123",
            releaseId: undefined,
            proxyEnv: "preview",
            branch: "main",
            environmentName: undefined,
            parsedDomain: {
              slug: null,
              branch: null,
              environment: null,
              isVeryfrontDomain: false,
              isDraft: false,
              allowIframeEmbed: false,
            },
            req: await makeReq(),
            pathname,
            isProxyMode: true,
            prepareHostedConfigContext: preparePreviewHostedConfigContext,
          })
        ),
      );

      assertEquals(freshnessCalls, [
        { reason: "config-load", maxAgeMs: undefined },
        { reason: "config-load", maxAgeMs: undefined },
      ]);
      assertEquals(results.map((result) => result.config?.router), ["pages", "pages"]);
      assertEquals(
        results.map((result) => result.previewDocumentSourceSnapshot),
        [undefined, { identity: "branch:mutable-config-project:main", version: 1 }],
      );
    });

    it("fails closed for markerless remote static ownership", async () => {
      const base = createMockAdapter({
        "/veryfront.config.ts": { isDirectory: false, isFile: true },
        "/base/project/public/robots": { isDirectory: false, isFile: true },
      });
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        runWithContext: (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
          projectId?: string,
          opts?: { branch?: string | null },
        ) => runWithRequestContext({ projectSlug: _slug, token: _token, projectId, ...opts }, fn),
        refreshSourceSnapshot: () => Promise.resolve(),
        readFile: (path: string) =>
          path === "/veryfront.config.ts"
            ? Promise.resolve(`export default { router: "pages" };`)
            : Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`)),
      };
      const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;

      const rejection = await assertRejects(() => resolveMutablePreviewAdapter(adapter, "/robots"));

      assertInstanceOf(rejection, VeryfrontError);
      assertEquals(rejection.slug, "source-snapshot-freshness-unavailable");
    });

    it("probes relative and absolute in-project build output before strict freshness", async () => {
      const probeConfiguredOutput = async (
        outDir: string,
        outputDirectory = "custom-output",
      ) => {
        const freshnessCalls: Array<{ reason?: string; maxAgeMs?: number }> = [];
        const base = createMockAdapter({
          "/veryfront.config.ts": { isDirectory: false, isFile: true },
          [`/base/project/${outputDirectory}/robots`]: { isDirectory: false, isFile: true },
        });
        const extendedFs = {
          ...base.fs,
          isVeryfrontAdapter: () => true,
          getUnderlyingAdapter: () => ({}),
          isMultiProjectMode: () => false,
          sourceSnapshotFreshnessOptionsVersion: 1 as const,
          runWithContext: (
            _slug: string,
            _token: string,
            fn: () => Promise<unknown>,
            projectId?: string,
            opts?: { branch?: string | null },
          ) => runWithRequestContext({ projectSlug: _slug, token: _token, projectId, ...opts }, fn),
          ensureSourceSnapshotFresh: (reason?: string, options?: { maxAgeMs?: number }) => {
            freshnessCalls.push({ reason, maxAgeMs: options?.maxAgeMs });
            return Promise.resolve();
          },
          getSourceSnapshotIdentity: () => "branch:mutable-config-project:main",
          getSourceSnapshotVersion: () => 3,
          readFile: (path: string) =>
            path === "/veryfront.config.ts"
              ? Promise.resolve(
                `export default { router: "pages", build: { outDir: ${JSON.stringify(outDir)} } };`,
              )
              : Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`)),
        };
        const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;

        const result = await resolveMutablePreviewAdapter(adapter, "/robots");

        assertEquals(freshnessCalls, [{ reason: "config-load", maxAgeMs: undefined }]);
        assertEquals(result.previewDocumentSourceSnapshot, {
          identity: "branch:mutable-config-project:main",
          version: 3,
        });
      };

      await probeConfiguredOutput("custom-output");
      await probeConfiguredOutput("/base/project/custom-output");
      await probeConfiguredOutput("", "dist");
    });

    it("captures a marker before provisional configured-output reads", async () => {
      let sourceVersion = 1;
      let versionReads = 0;
      const base = createMockAdapter({
        "/veryfront.config.ts": { isDirectory: false, isFile: true },
        "/base/project/custom-output/robots": { isDirectory: false, isFile: true },
      });
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        sourceSnapshotFreshnessOptionsVersion: 1 as const,
        runWithContext: (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
          projectId?: string,
          opts?: { branch?: string | null },
        ) => runWithRequestContext({ projectSlug: _slug, token: _token, projectId, ...opts }, fn),
        ensureSourceSnapshotFresh: () => Promise.resolve(),
        getSourceSnapshotIdentity: () => "branch:mutable-config-project:main",
        getSourceSnapshotVersion: () => {
          if (++versionReads === 2) sourceVersion++;
          return sourceVersion;
        },
        readFile: (path: string) => {
          if (path !== "/veryfront.config.ts") {
            return Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
          }
          sourceVersion++;
          return Promise.resolve(
            `export default { router: "pages", build: { outDir: "custom-output" } };`,
          );
        },
      };
      const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;

      const rejection = await assertRejects(() => resolveMutablePreviewAdapter(adapter, "/robots"));

      assertInstanceOf(rejection, VeryfrontError);
      assertEquals(rejection.slug, "source-snapshot-freshness-unavailable");
    });

    it("rejects a default build hit excluded by the configured output root", async () => {
      const freshnessCalls: Array<{ reason?: string; maxAgeMs?: number }> = [];
      const base = createMockAdapter({
        "/veryfront.config.ts": { isDirectory: false, isFile: true },
        "/base/project/dist/robots": { isDirectory: false, isFile: true },
      });
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        sourceSnapshotFreshnessOptionsVersion: 1 as const,
        runWithContext: (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
          projectId?: string,
          opts?: { branch?: string | null },
        ) => runWithRequestContext({ projectSlug: _slug, token: _token, projectId, ...opts }, fn),
        ensureSourceSnapshotFresh: (reason?: string, options?: { maxAgeMs?: number }) => {
          freshnessCalls.push({ reason, maxAgeMs: options?.maxAgeMs });
          return Promise.resolve();
        },
        getSourceSnapshotIdentity: () => "branch:mutable-config-project:main",
        getSourceSnapshotVersion: () => 3,
        readFile: (path: string) =>
          path === "/veryfront.config.ts"
            ? Promise.resolve(
              `export default { router: "pages", build: { outDir: "custom-output" } };`,
            )
            : Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`)),
      };
      const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;

      const result = await resolveMutablePreviewAdapter(adapter, "/robots");

      assertEquals(freshnessCalls, [
        { reason: "config-load", maxAgeMs: undefined },
        { reason: "preview-document-routing", maxAgeMs: 0 },
      ]);
      assertEquals(result.previewDocumentSourceSnapshot, {
        identity: "branch:mutable-config-project:main",
        version: 3,
      });
    });

    it("keeps extensionless build-output files on the normal freshness lease", async () => {
      let buildFileExists = false;
      const freshnessCalls: Array<string | undefined> = [];
      const base = createMockAdapter({
        "/veryfront.config.ts": { isDirectory: false, isFile: true },
        "/base/project/dist/robots": { isDirectory: false, isFile: true },
      });
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        runWithContext: (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
          projectId?: string,
          opts?: {
            productionMode?: boolean;
            releaseId?: string | null;
            branch?: string | null;
            environmentName?: string | null;
          },
        ) => runWithRequestContext({ projectSlug: _slug, token: _token, projectId, ...opts }, fn),
        refreshSourceSnapshot: (reason?: string) => {
          freshnessCalls.push(reason);
          buildFileExists = true;
          return Promise.resolve();
        },
        getSourceSnapshotIdentity: () => "branch:mutable-config-project:main",
        getSourceSnapshotVersion: () => 1,
        stat: (path: string) => {
          if (path === "/base/project/dist/robots" && !buildFileExists) {
            return Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
          }
          return base.fs.stat(path);
        },
        readFile: (path: string) => {
          if (path !== "/veryfront.config.ts") {
            return Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
          }
          return Promise.resolve(`export default { router: "pages" };`);
        },
      };
      const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;

      const result = await resolveAdapter({
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "mutable-config-project",
        projectId: "proj_mutable_config",
        proxyToken: "tok-123",
        releaseId: undefined,
        proxyEnv: "preview",
        branch: "main",
        environmentName: undefined,
        parsedDomain: {
          slug: null,
          branch: null,
          environment: null,
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        req: await makeReq(),
        pathname: "/robots",
        isProxyMode: true,
        prepareHostedConfigContext: preparePreviewHostedConfigContext,
      });

      assertEquals(freshnessCalls, ["config-load"]);
      assertEquals(result.previewDocumentSourceSnapshot, {
        identity: "branch:mutable-config-project:main",
        version: 1,
      });
    });

    it("retains the generation used to classify public static ownership", async () => {
      const freshnessCalls: Array<{ reason?: string; maxAgeMs?: number }> = [];
      const base = createMockAdapter({
        "/veryfront.config.ts": { isDirectory: false, isFile: true },
        "/base/project/public/robots": { isDirectory: false, isFile: true },
        "/base/project/public/index.html": { isDirectory: false, isFile: true },
      });
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        sourceSnapshotFreshnessOptionsVersion: 1 as const,
        runWithContext: (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
          projectId?: string,
          opts?: {
            productionMode?: boolean;
            releaseId?: string | null;
            branch?: string | null;
            environmentName?: string | null;
          },
        ) => runWithRequestContext({ projectSlug: _slug, token: _token, projectId, ...opts }, fn),
        ensureSourceSnapshotFresh: (reason?: string, options?: { maxAgeMs?: number }) => {
          freshnessCalls.push({ reason, maxAgeMs: options?.maxAgeMs });
          return Promise.resolve();
        },
        getSourceSnapshotIdentity: () => "branch:mutable-config-project:main",
        getSourceSnapshotVersion: () => 7,
        readFile: (path: string) => {
          if (path !== "/veryfront.config.ts") {
            return Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
          }
          return Promise.resolve(`export default { router: "pages" };`);
        },
      };
      const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;
      const resolvePathname = async (pathname: string) =>
        await resolveAdapter({
          projectDir: "/base/project",
          adapter,
          config: undefined,
          projectSlug: "mutable-config-project",
          projectId: "proj_mutable_config",
          proxyToken: "tok-123",
          releaseId: undefined,
          proxyEnv: "preview",
          branch: "main",
          environmentName: undefined,
          parsedDomain: {
            slug: null,
            branch: null,
            environment: null,
            isVeryfrontDomain: false,
            isDraft: false,
            allowIframeEmbed: false,
          },
          req: await makeReq(),
          pathname,
          isProxyMode: true,
          prepareHostedConfigContext: preparePreviewHostedConfigContext,
        });

      const result = await resolvePathname("/robots");

      assertEquals(result.previewDocumentSourceSnapshot, {
        identity: "branch:mutable-config-project:main",
        version: 7,
      });
      assertEquals(freshnessCalls, [{ reason: "config-load", maxAgeMs: undefined }]);

      freshnessCalls.length = 0;
      await resolvePathname("/");
      assertEquals(freshnessCalls, [
        { reason: "config-load", maxAgeMs: undefined },
        { reason: "preview-document-routing", maxAgeMs: 0 },
      ]);
    });

    it("classifies public ownership after renewing the normal source lease", async () => {
      let publicFileExists = true;
      const freshnessCalls: Array<{ reason?: string; maxAgeMs?: number }> = [];
      const base = createMockAdapter({
        "/veryfront.config.ts": { isDirectory: false, isFile: true },
      });
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        sourceSnapshotFreshnessOptionsVersion: 1 as const,
        runWithContext: (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
          projectId?: string,
          opts?: {
            productionMode?: boolean;
            releaseId?: string | null;
            branch?: string | null;
            environmentName?: string | null;
          },
        ) => runWithRequestContext({ projectSlug: _slug, token: _token, projectId, ...opts }, fn),
        ensureSourceSnapshotFresh: (reason?: string, options?: { maxAgeMs?: number }) => {
          freshnessCalls.push({ reason, maxAgeMs: options?.maxAgeMs });
          if (reason === "config-load") publicFileExists = false;
          return Promise.resolve();
        },
        getSourceSnapshotIdentity: () => "branch:mutable-config-project:main",
        getSourceSnapshotVersion: () => 2,
        stat: (path: string) => {
          if (path === "/base/project/public/robots") {
            return publicFileExists
              ? Promise.resolve({ isDirectory: false, isFile: true })
              : Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
          }
          return base.fs.stat(path);
        },
        readFile: (path: string) => {
          if (path !== "/veryfront.config.ts") {
            return Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
          }
          return Promise.resolve(`export default { router: "pages" };`);
        },
      };
      const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;

      const result = await resolveAdapter({
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "mutable-config-project",
        projectId: "proj_mutable_config",
        proxyToken: "tok-123",
        releaseId: undefined,
        proxyEnv: "preview",
        branch: "main",
        environmentName: undefined,
        parsedDomain: {
          slug: null,
          branch: null,
          environment: null,
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        req: await makeReq(),
        pathname: "/robots",
        isProxyMode: true,
        prepareHostedConfigContext: preparePreviewHostedConfigContext,
      });

      assertEquals(freshnessCalls, [
        { reason: "config-load", maxAgeMs: undefined },
        { reason: "preview-document-routing", maxAgeMs: 0 },
      ]);
      assertEquals(result.previewDocumentSourceSnapshot, {
        identity: "branch:mutable-config-project:main",
        version: 2,
      });
    });

    it("rejects preview document config when the source generation changes during the read", async () => {
      let sourceVersion = 1;
      const base = createMockAdapter({
        "/veryfront.config.ts": { isDirectory: false, isFile: true },
      });
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        sourceSnapshotFreshnessOptionsVersion: 1 as const,
        runWithContext: (
          _slug: string,
          _token: string,
          fn: () => Promise<unknown>,
          projectId?: string,
          opts?: {
            productionMode?: boolean;
            releaseId?: string | null;
            branch?: string | null;
            environmentName?: string | null;
          },
        ) => runWithRequestContext({ projectSlug: _slug, token: _token, projectId, ...opts }, fn),
        ensureSourceSnapshotFresh: () => Promise.resolve(),
        getSourceSnapshotIdentity: () => "branch:mutable-config-project:main",
        getSourceSnapshotVersion: () => sourceVersion,
        readFile: (path: string) => {
          if (path !== "/veryfront.config.ts") {
            return Promise.reject(new Deno.errors.NotFound(`Not found: ${path}`));
          }
          sourceVersion++;
          return Promise.resolve(`export default { router: "pages" };`);
        },
      };
      const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;
      const req = await makeReq();

      const rejection = await assertRejects(() =>
        resolveAdapter({
          projectDir: "/base/project",
          adapter,
          config: undefined,
          projectSlug: "mutable-config-project",
          projectId: "proj_mutable_config",
          proxyToken: "tok-123",
          releaseId: undefined,
          proxyEnv: "preview",
          branch: "main",
          environmentName: undefined,
          parsedDomain: {
            slug: null,
            branch: null,
            environment: null,
            isVeryfrontDomain: false,
            isDraft: false,
            allowIframeEmbed: false,
          },
          req,
          pathname: "/",
          isProxyMode: true,
          prepareHostedConfigContext: preparePreviewHostedConfigContext,
        })
      );

      assertInstanceOf(rejection, VeryfrontError);
      assertEquals(rejection.slug, "source-snapshot-freshness-unavailable");
      // A concurrent edit, not an adapter defect: reported as a warning.
      assertEquals(isSourceSnapshotChangedError(rejection), true);
    });

    for (
      const { label, owned, aborted } of [
        { label: "caller cancellation", owned: true, aborted: true },
        { label: "independent worker abort", owned: false, aborted: true },
        { label: "unaborted caller", owned: true, aborted: false },
      ]
    ) {
      it(`preserves config failure reporting for ${label}`, async () => {
        const fault = owned
          ? createHostedConfigRequestCancellation()
          : createDeclarativeConfigWorkerInfrastructureError("worker-aborted");
        const controller = new AbortController();
        const entries: Array<{ level: string }> = [];
        const unsubscribe = __subscribeLogRecordEmitter((entry) => {
          if (entry.message === "Failed to load project config in proxy mode") entries.push(entry);
        });
        try {
          // Use an extended adapter whose runWithContext throws
          const base = createMockAdapter({});
          const extendedFs = {
            ...base.fs,
            isVeryfrontAdapter: () => true,
            getUnderlyingAdapter: () => ({}),
            isMultiProjectMode: () => false,
            runWithContext: () => {
              if (aborted) controller.abort("client disconnected");
              throw fault;
            },
          };
          const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;
          const req = new Request("https://example.test/", { signal: controller.signal });

          const rejection = await assertRejects(
            () =>
              resolveAdapter({
                projectDir: "/base/project",
                adapter,
                config: undefined,
                projectSlug: "proxy-slug",
                projectId: "proj_proxy",
                proxyToken: "tok-123",
                releaseId: undefined,
                proxyEnv: "preview",
                branch: null,
                environmentName: undefined,
                parsedDomain: {
                  slug: null,
                  branch: null,
                  environment: null,
                  isVeryfrontDomain: false,
                  isDraft: false,
                  allowIframeEmbed: false,
                },
                req,
                isProxyMode: true,
                prepareHostedConfigContext: preparePreviewHostedConfigContext,
              }),
          );
          assertStrictEquals(rejection, fault);
          assertEquals(entries.map((entry) => entry.level), owned && aborted ? [] : ["error"]);
        } finally {
          unsubscribe();
        }
      });
    }

    it("re-throws config loading errors in proxy mode", async () => {
      // Use an extended adapter whose runWithContext throws
      const base = createMockAdapter({});
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        runWithContext: () => {
          throw new Error("proxy config fail");
        },
      };
      const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;
      const req = await makeReq();

      await assertRejects(
        () =>
          resolveAdapter({
            projectDir: "/base/project",
            adapter,
            config: undefined,
            projectSlug: "proxy-slug",
            projectId: "proj_proxy",
            proxyToken: "tok-123",
            releaseId: undefined,
            proxyEnv: "preview",
            branch: null,
            environmentName: undefined,
            parsedDomain: {
              slug: null,
              branch: null,
              environment: null,
              isVeryfrontDomain: false,
              isDraft: false,
              allowIframeEmbed: false,
            },
            req,
            isProxyMode: true,
            prepareHostedConfigContext: preparePreviewHostedConfigContext,
          }),
        Error,
        "proxy config fail",
      );
    });

    for (
      const { method, pathname } of [
        { method: "POST", pathname: "/api/control-plane/runtime/capabilities" },
        { method: "POST", pathname: "/api/control-plane/runs/run_1/stream" },
        { method: "POST", pathname: "/api/control-plane/runs/run_1/resume" },
        { method: "DELETE", pathname: "/api/control-plane/runs/run_1" },
      ]
    ) {
      it(`leaves ${method} ${pathname} config resolution to the exact-source handler`, async () => {
        const base = createMockAdapter({});
        let outerContextCalls = 0;
        const extendedFs = {
          ...base.fs,
          isVeryfrontAdapter: () => true,
          getUnderlyingAdapter: () => ({}),
          isMultiProjectMode: () => false,
          runWithContext: () => {
            outerContextCalls++;
            throw new Error("outer source must not be read");
          },
        };
        const adapter = { ...base, fs: extendedFs } as unknown as RuntimeAdapter;
        const req = new Request(`http://example.com${pathname}`, { method });

        const result = await resolveAdapter({
          projectDir: "/base/project",
          adapter,
          config: undefined,
          projectSlug: "proxy-slug",
          projectId: "proj_proxy",
          proxyToken: pathname.endsWith("/capabilities") ? undefined : "tok-123",
          releaseId: undefined,
          proxyEnv: "production",
          branch: null,
          environmentName: "production",
          parsedDomain: {
            slug: null,
            branch: null,
            environment: null,
            isVeryfrontDomain: false,
            isDraft: false,
            allowIframeEmbed: false,
          },
          req,
          pathname,
          isProxyMode: true,
        });

        assertEquals(result.isLocalProject, false);
        assertEquals(result.config, undefined);
        assertEquals(outerContextCalls, 0);
      });
    }

    it("keeps config errors strict for control-plane execute requests", async () => {
      const base = createMockAdapter({});
      const extendedFs = {
        ...base.fs,
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        runWithContext: () => {
          throw new Error("execute config fail");
        },
      };
      const { createControlPlaneSignature } = await import(
        "../handlers/request/internal-agent-run.test-helpers.ts"
      );
      const body = JSON.stringify({
        runId: "run_1",
        projectId: "proj_proxy",
        kind: "task",
        target: "task:knowledge-ingest",
      });
      const signed = await createControlPlaneSignature(body, {
        audience: "proxy-slug",
        projectId: "proj_proxy",
        requestId: "run_1",
        requestMethod: "POST",
        requestPath: "/api/control-plane/runs/run_1/execute",
      });
      const adapter = {
        ...base,
        env: {
          ...base.env,
          get: (name: string) =>
            name === "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY"
              ? signed.publicKeyPem
              : base.env.get(name),
        },
        fs: extendedFs,
      } as unknown as RuntimeAdapter;
      const req = new Request("http://example.com/api/control-plane/runs/run_1/execute", {
        method: "POST",
        headers: { "x-veryfront-control-plane-jws": signed.jws },
        body,
      });

      await assertRejects(
        () =>
          resolveAdapter({
            projectDir: "/base/project",
            adapter,
            config: undefined,
            projectSlug: "proxy-slug",
            projectId: "proj_proxy",
            proxyToken: "tok-123",
            releaseId: "rel-stale",
            proxyEnv: "production",
            branch: null,
            environmentName: "production",
            parsedDomain: {
              slug: null,
              branch: null,
              environment: null,
              isVeryfrontDomain: false,
              isDraft: false,
              allowIframeEmbed: false,
            },
            req,
            pathname: "/api/control-plane/runs/run_1/execute",
            isProxyMode: true,
            prepareHostedConfigContext: async () => ({
              ...(await prepareProductionHostedConfigContext()),
              sourceContext: {
                productionMode: true,
                releaseId: "rel-stale",
                environmentName: "production",
              },
              preparedContext: await prepareDeclarativeConfigContext({
                environmentName: "production",
                environment: {},
              }),
            }),
          }),
        Error,
        "execute config fail",
      );
    });

    it("skips proxy config path when token is missing", async () => {
      const { adapter } = createExtendedMockAdapter();

      const result = await resolveAdapter({
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "proxy-slug",
        projectId: "proj_proxy",
        proxyToken: undefined, // no token
        releaseId: undefined,
        proxyEnv: "preview",
        branch: null,
        environmentName: undefined,
        parsedDomain: {
          slug: null,
          branch: null,
          environment: null,
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        req: await makeReq(),
        isProxyMode: true,
      });

      // Without token, proxy config path is skipped
      assertEquals(result.isLocalProject, false);
      assertEquals(result.config, undefined);
    });

    it("uses non-extended path for adapter without runWithContext", async () => {
      const base = createMockAdapter({});

      // Non-extended adapter (no runWithContext) takes the direct getConfig path.
      const result = await resolveAdapter({
        projectDir: "/base/project",
        adapter: base,
        config: undefined,
        projectSlug: "proxy-slug",
        projectId: "proj_proxy",
        proxyToken: "tok-123",
        releaseId: undefined,
        proxyEnv: "preview",
        branch: null,
        environmentName: undefined,
        parsedDomain: {
          slug: null,
          branch: null,
          environment: null,
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        req: await makeReq(),
        pathname: "/api/config-probe",
        isProxyMode: true,
        prepareHostedConfigContext: preparePreviewHostedConfigContext,
      });

      assertEquals(
        result.configOutcome,
        "hosted",
        "a non-extended adapter still loads the project config",
      );
      assertEquals(
        result.config?.title,
        "Veryfront App",
        "the loaded config, not a default, is returned",
      );
    });

    it("surfaces a missing evaluation context for a non-extended adapter", async () => {
      const base = createMockAdapter({});
      const req = await makeReq();

      const error = await assertRejects(() =>
        resolveAdapter({
          projectDir: "/base/project",
          adapter: base,
          config: undefined,
          projectSlug: "proxy-slug",
          projectId: "proj_proxy",
          proxyToken: "tok-123",
          releaseId: undefined,
          proxyEnv: "preview",
          branch: null,
          environmentName: undefined,
          parsedDomain: {
            slug: null,
            branch: null,
            environment: null,
            isVeryfrontDomain: false,
            isDraft: false,
            allowIframeEmbed: false,
          },
          req,
          isProxyMode: true,
        })
      );
      assertEquals(
        (error as { slug?: string }).slug,
        "cache-invariant-violation",
        "a missing evaluation context must surface, not be swallowed",
      );
    });

    it("defers config for a production proxy request with no resolved release", async () => {
      const { adapter } = createExtendedMockAdapter();

      const result = await resolveAdapter({
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "proxy-slug",
        projectId: "proj_proxy",
        proxyToken: "tok-123",
        releaseId: undefined,
        proxyEnv: "production",
        branch: null,
        environmentName: undefined,
        parsedDomain: {
          slug: null,
          branch: null,
          environment: null,
          isVeryfrontDomain: false,
          isDraft: false,
          allowIframeEmbed: false,
        },
        req: new Request("http://example.com/"),
        pathname: "/",
        isProxyMode: true,
        prepareHostedConfigContext: () => {
          throw new Error("hosted config must not be prepared before a release is resolved");
        },
      });

      assertEquals(result.config, undefined, "no config is loaded before a release is resolved");
      assertEquals(
        result.configOutcome,
        "deferred",
        "a production proxy request with no resolved releaseId must defer, not attempt a hosted config load",
      );
    });
  });

  it("uses defaults when the release published no config", async () => {
    // A release with no config file gets a legitimate 404 from the API. It used
    // to be re-thrown, so every request for such a project returned 404.
    const adapter = createMockAdapter({});
    (adapter.fs as unknown as Record<string, unknown>).sourceSnapshotFreshnessOptionsVersion = 1;
    adapter.fs.ensureSourceSnapshotFresh = () => Promise.resolve();
    adapter.fs.getSourceSnapshotIdentity = () => "branch:noconfig:main";
    adapter.fs.getSourceSnapshotVersion = () => 1;
    adapter.fs.readFile = () =>
      Promise.reject(
        API_CLIENT_ERROR.create({ detail: "API request failed: 404 Not Found", status: 404 }),
      );

    const result = await resolveAdapter({
      req: await makeReq(),
      projectDir: "/base/project",
      adapter,
      config: { router: "pages" } as never,
      projectSlug: "noconfig",
      projectId: "proj_noconfig",
      proxyToken: "token",
      releaseId: "rel_1",
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: "noconfig",
        branch: null,
        environment: null,
        isVeryfrontDomain: true,
        isDraft: false,
        allowIframeEmbed: false,
      },
      isProxyMode: true,
      prepareHostedConfigContext: preparePreviewHostedConfigContext,
    });

    // Defaults, not the caller's config.
    assertEquals(result.config, undefined);
    // Downstream substitutes the process-wide security config for an absent
    // project config, so the reason it is absent has to survive the return.
    assertEquals(result.configOutcome, "hosted-absent");
    assertEquals(result.previewDocumentSourceSnapshot, {
      identity: "branch:noconfig:main",
      version: 1,
    });
  });

  it("uses defaults when the 404 arrives wrapped rather than at the top level", async () => {
    // Same underlying 404, different error shape. readHostedConfigSource lets a
    // VeryfrontError through untouched but wraps anything else in
    // CONFIG_PARSE_ERROR, which buries the status one level down in `cause`.
    // Reading only the outermost object made the fallback fire for one shape and
    // not the other, so this project 404'd while an identical one did not.
    const adapter = createMockAdapter({});
    (adapter.fs as unknown as Record<string, unknown>).sourceSnapshotFreshnessOptionsVersion = 1;
    adapter.fs.ensureSourceSnapshotFresh = () => Promise.resolve();
    adapter.fs.getSourceSnapshotIdentity = () => "branch:noconfig:main";
    adapter.fs.getSourceSnapshotVersion = () => 1;
    adapter.fs.readFile = () =>
      Promise.reject(
        Object.assign(new Error("API request failed: 404 Not Found"), { status: 404 }),
      );

    const result = await resolveAdapter({
      req: await makeReq(),
      projectDir: "/base/project",
      adapter,
      config: { router: "pages" } as never,
      projectSlug: "noconfig",
      projectId: "proj_noconfig",
      proxyToken: "token",
      releaseId: "rel_1",
      proxyEnv: "preview",
      branch: null,
      environmentName: undefined,
      parsedDomain: {
        slug: "noconfig",
        branch: null,
        environment: null,
        isVeryfrontDomain: true,
        isDraft: false,
        allowIframeEmbed: false,
      },
      isProxyMode: true,
      prepareHostedConfigContext: preparePreviewHostedConfigContext,
    });

    assertEquals(result.config, undefined);
    assertEquals(result.configOutcome, "hosted-absent");
    assertEquals(result.previewDocumentSourceSnapshot, {
      identity: "branch:noconfig:main",
      version: 1,
    });
  });

  it("fails for a release when the config read answers 404", async () => {
    const adapter = createMockAdapter({});
    adapter.fs.readFile = () =>
      Promise.reject(
        API_CLIENT_ERROR.create({ detail: "API request failed: 404 Not Found", status: 404 }),
      );
    const req = await makeReq();

    const rejection = await assertRejects(() =>
      resolveAdapter({
        req,
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "release404",
        projectId: "proj_release404",
        proxyToken: "token",
        releaseId: "rel_1",
        proxyEnv: "production",
        branch: null,
        environmentName: "production",
        parsedDomain: {
          slug: "release404",
          branch: null,
          environment: null,
          isVeryfrontDomain: true,
          isDraft: false,
          allowIframeEmbed: false,
        },
        isProxyMode: true,
        prepareHostedConfigContext: async () => ({
          sourceContext: {
            productionMode: true,
            releaseId: "rel_1",
            environmentName: "production",
          },
          preparedContext: await prepareDeclarativeConfigContext({
            environmentName: "production",
            environment: {},
          }),
        }),
      })
    );

    assertEquals((rejection as VeryfrontError).status, 404);
  });

  it("rejects an absent config result when its source generation changes", async () => {
    let sourceVersion = 1;
    const adapter = createMockAdapter({});
    (adapter.fs as unknown as Record<string, unknown>).sourceSnapshotFreshnessOptionsVersion = 1;
    adapter.fs.ensureSourceSnapshotFresh = () => Promise.resolve();
    adapter.fs.getSourceSnapshotIdentity = () => "branch:noconfig:main";
    adapter.fs.getSourceSnapshotVersion = () => sourceVersion;
    adapter.fs.readFile = () => {
      sourceVersion++;
      return Promise.reject(
        API_CLIENT_ERROR.create({ detail: "API request failed: 404 Not Found", status: 404 }),
      );
    };
    const req = await makeReq();

    const rejection = await assertRejects(() =>
      resolveAdapter({
        req,
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "noconfig",
        projectId: "proj_noconfig",
        proxyToken: "token",
        releaseId: "rel_1",
        proxyEnv: "preview",
        branch: null,
        environmentName: undefined,
        parsedDomain: {
          slug: "noconfig",
          branch: null,
          environment: null,
          isVeryfrontDomain: true,
          isDraft: false,
          allowIframeEmbed: false,
        },
        isProxyMode: true,
        prepareHostedConfigContext: preparePreviewHostedConfigContext,
      })
    );

    assertInstanceOf(rejection, VeryfrontError);
    assertEquals(rejection.slug, "source-snapshot-freshness-unavailable");
  });

  it("still fails when a 404 comes from something other than the config read", async () => {
    // Only getHostedConfig's own 404 means "no config published". A 404 from the
    // snapshot refresh is a real failure and must not be read as absence.
    const adapter = createMockAdapter({});
    (adapter.fs as unknown as Record<string, unknown>).sourceSnapshotFreshnessOptionsVersion = 1;
    (adapter.fs as unknown as Record<string, unknown>).ensureSourceSnapshotFresh = () =>
      Promise.reject(
        API_CLIENT_ERROR.create({ detail: "API request failed: 404 Not Found", status: 404 }),
      );

    const req = await makeReq();
    await assertRejects(() =>
      resolveAdapter({
        req,
        projectDir: "/base/project",
        adapter,
        config: undefined,
        projectSlug: "snapshot404",
        projectId: "proj_snapshot404",
        proxyToken: "token",
        releaseId: "rel_1",
        proxyEnv: "preview",
        branch: null,
        environmentName: undefined,
        parsedDomain: {
          slug: "snapshot404",
          branch: null,
          environment: null,
          isVeryfrontDomain: true,
          isDraft: false,
          allowIframeEmbed: false,
        },
        isProxyMode: true,
        prepareHostedConfigContext: preparePreviewHostedConfigContext,
      })
    );
  });
});
