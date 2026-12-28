import "#veryfront/schemas/_test-setup.ts";
import { generateKeyPairSync, sign } from "node:crypto";
import { Buffer } from "node:buffer";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { deleteEnv, getEnv, setEnv } from "#veryfront/compat/process.ts";
import { refreshEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { verifyControlPlaneRequest } from "#veryfront/internal-agents/control-plane-auth.ts";
import {
  createControlPlaneSignature,
  createCtx,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import {
  getRemoteIntegrationToolDiscovery,
  runRemoteIntegrationTool,
  runWithRemoteIntegrationToolDiscoveryScope,
} from "#veryfront/integrations/remote-tools.ts";
import { logger } from "#veryfront/utils/logger/logger.ts";
import { apiTokenBinding } from "#veryfront/agent/service/token-binding.test-helpers.ts";
import { redactSensitive } from "#veryfront/utils/logger/redact.ts";
import { runWithVerifiedIntegrationHelper } from "#veryfront/integrations/verified-integration-helper-context.ts";
import { verifyIntegrationHelperCredential } from "#veryfront/knowledge/hosted-runtime-lookup.ts";

// veryfront-issue-inbox#4019: framework-owned integration calls use the scoped
// helper credential instead of the run credential handed to project tools.

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const RUN_SCOPES = ["projects:read", "files:read", "integrations:read", "integrations:write"];
const HELPER_SCOPES = ["projects:read", "integrations:read", "integrations:write"];

function token(overrides: Record<string, unknown> = {}) {
  // Stamped like the API: the run binding for a project-scoped service account.
  const binding = apiTokenBinding(overrides.tokenUse ?? "project_scoped_service_account");
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: binding?.type ?? "JWT" }))
    .toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    ...(binding ? { aud: binding.audience } : {}),
    userId: "server-1",
    serviceAccountId: "server-1",
    actorType: "service_account",
    tokenUse: "project_scoped_service_account",
    runtimeInvocationPurpose: "agent_execution",
    projectId: "proj-1",
    runId: "run-1",
    agentId: "agent-1",
    exp: Math.floor(Date.now() / 1000) + 60,
    ...overrides,
  })).toString("base64url");
  return `${header}.${payload}.${
    sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), keys.privateKey).toString("base64url")
  }`;
}

async function verified(
  authToken: string,
  helperToken?: string,
  bodyChanges: Record<string, unknown> = {},
) {
  const body = JSON.stringify({
    run: { runId: "run-1", agentId: "agent-1", project: { projectId: "proj-1" } },
    credentials: { authToken },
    ...bodyChanges,
  });
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run-1" });
  const env = {
    CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem,
    OAUTH_PUBLIC_KEY: publicKey,
    SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: "server-1",
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, Deno.env.get(key)]));
  for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
  try {
    return await verifyControlPlaneRequest(
      new Request("https://example.test/api/control-plane/runs/run-1/stream", {
        method: "POST",
        headers: {
          "x-veryfront-control-plane-jws": jws,
          ...(helperToken === undefined ? {} : { "x-veryfront-helper-token": helperToken }),
        },
      }),
      createCtx(publicKeyPem),
      body,
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

/** The bearer the integration tool list request carried for `contextToken`. */
async function discoveryBearer(
  claims: Awaited<ReturnType<typeof verified>> | undefined,
  contextToken: string,
): Promise<string> {
  let authorization = "";
  const discover = () =>
    getRemoteIntegrationToolDiscovery({ authToken: contextToken, projectSlug: "proj-1" });
  await withMockFetch((input, init) => {
    authorization = new Request(input, init).headers.get("authorization") ?? "";
    return Promise.resolve(Response.json({ tools: [] }));
  }, () => claims ? runWithVerifiedIntegrationHelper(claims, discover) : discover());
  return authorization;
}

/** Every credential receipt one action recorded, at either severity. */
async function credentialReceipts(
  action: () => Promise<unknown>,
): Promise<{ info: unknown[]; debug: unknown[] }> {
  const info: unknown[] = [];
  const debug: unknown[] = [];
  const originalInfo = logger.info;
  const originalDebug = logger.debug;
  logger.info = (_message: string, fields?: unknown) => {
    info.push(fields);
  };
  logger.debug = (_message: string, fields?: unknown) => {
    debug.push(fields);
  };
  try {
    await action();
  } finally {
    logger.info = originalInfo;
    logger.debug = originalDebug;
  }
  // Logs pass through redaction before anyone reads them, so assert what survives it.
  const receipts = (entries: unknown[]) =>
    entries.filter((fields) =>
      typeof fields === "object" && fields !== null && "requestAuthority" in fields
    ).map((fields) => redactSensitive(fields));
  return { info: receipts(info), debug: receipts(debug) };
}

/** Everything the credential receipt of one discovery recorded, at either severity. */
function discoveryCredentialReceipts(
  claims: Awaited<ReturnType<typeof verified>> | undefined,
  contextToken: string,
): Promise<{ info: unknown[]; debug: unknown[] }> {
  return credentialReceipts(() => discoveryBearer(claims, contextToken));
}

const ENV_KEYS = ["VERYFRONT_API_BASE_URL", "VERYFRONT_API_URL", "PROXY_MODE"] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, getEnv(key)]));

describe("verified integration helper credential", () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) deleteEnv(key);
    setEnv("VERYFRONT_API_BASE_URL", "https://api.test");
    refreshEnvironmentConfig();
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) deleteEnv(key);
      else setEnv(key, value);
    }
    refreshEnvironmentConfig();
  });

  it("sends the scoped helper instead of the run credential, without exposing it in the claims", async () => {
    const run = token({ scope: RUN_SCOPES });
    const helper = token({ scope: HELPER_SCOPES });
    const claims = await verified(run, helper);
    assertEquals(JSON.stringify(claims).includes(helper), false);
    assertEquals(await discoveryBearer(claims, run) === `Bearer ${helper}`, true);
  });

  it("consumes the helper once per verified request", async () => {
    const run = token({ scope: RUN_SCOPES });
    const helper = token({ scope: HELPER_SCOPES });
    const claims = await verified(run, helper);
    assertEquals(await discoveryBearer(claims, run) === `Bearer ${helper}`, true);
    assertEquals(await discoveryBearer(claims, run) === `Bearer ${run}`, true);
  });

  it("keeps the run credential outside the verified run scope", async () => {
    const run = token({ scope: RUN_SCOPES });
    await verified(run, token({ scope: HELPER_SCOPES }));
    assertEquals(await discoveryBearer(undefined, run) === `Bearer ${run}`, true);
  });

  it("never swaps a credential other than the exact run credential", async () => {
    const run = token({ scope: RUN_SCOPES });
    const claims = await verified(run, token({ scope: HELPER_SCOPES }));
    assertEquals(await discoveryBearer(claims, "caller-token") === "Bearer caller-token", true);
  });

  it("keeps the legacy run credential for a helper that does not narrow it", async () => {
    const run = token({ scope: RUN_SCOPES });
    for (
      const helper of [
        "",
        "invalid",
        run,
        token({ scope: HELPER_SCOPES, runId: "other-run" }),
        token({ scope: HELPER_SCOPES, projectId: "other-project" }),
        token({ scope: HELPER_SCOPES, agentId: "other-agent" }),
        token({ scope: HELPER_SCOPES, exp: 1 }),
        token({ scope: HELPER_SCOPES, serviceAccountId: "other", userId: "other" }),
        token({ scope: [] }),
        // Losing an integration scope would refuse calls the run may make.
        token({ scope: ["projects:read", "integrations:read"] }),
        // A helper never adds authority the run does not hold.
        token({ scope: [...HELPER_SCOPES, "runs:write"] }),
      ]
    ) {
      const claims = await verified(run, helper);
      assertEquals(await discoveryBearer(claims, run) === `Bearer ${run}`, true);
    }
  });

  // Without a receipt the swap is invisible on a deployment: neither consumer logged it,
  // so three verify attempts on #4019 could not prove the isolation live. The class must
  // also survive redaction, which masks every key containing "credential".
  it("records a readable receipt naming the credential class of each discovery", async () => {
    const run = token({ scope: RUN_SCOPES });
    const helper = token({ scope: HELPER_SCOPES });
    const swapped = await discoveryCredentialReceipts(await verified(run, helper), run);
    assertEquals(swapped.info, [{
      phase: "discovery",
      requestAuthority: "scoped-helper",
      projectSlug: "proj-1",
    }]);
    assertEquals(swapped.debug, []);

    // The legacy credential is a debug receipt, so a quiet info log is unambiguous.
    const legacy = await discoveryCredentialReceipts(undefined, run);
    assertEquals(legacy.info, []);
    assertEquals(legacy.debug, [{
      phase: "discovery",
      requestAuthority: "run",
      projectSlug: "proj-1",
    }]);
  });

  // A receipt counts requests that went out, not credentials that were selected: the
  // agent loop discovers repeatedly inside one scope, and a cached catalog sends nothing.
  it("records one receipt per discovery request, not per cached lookup", async () => {
    const run = token({ scope: RUN_SCOPES });
    const helper = token({ scope: HELPER_SCOPES });
    const claims = await verified(run, helper);
    let fetches = 0;
    const discover = () =>
      getRemoteIntegrationToolDiscovery({ authToken: run, projectSlug: "proj-1" });
    const { info, debug } = await credentialReceipts(() =>
      withMockFetch(() => {
        fetches++;
        return Promise.resolve(Response.json({ tools: [] }));
      }, () =>
        runWithVerifiedIntegrationHelper(
          claims,
          () =>
            runWithRemoteIntegrationToolDiscoveryScope(async () => {
              await discover();
              await discover();
              await discover();
            }),
        ))
    );
    assertEquals(fetches, 1);
    assertEquals(info, [{
      phase: "discovery",
      requestAuthority: "scoped-helper",
      projectSlug: "proj-1",
    }]);
    assertEquals(debug, []);
  });

  it("records a call receipt only once the call request is dispatched", async () => {
    const run = token({ scope: RUN_SCOPES });
    const helper = token({ scope: HELPER_SCOPES });
    const context = { authToken: run, projectSlug: "proj-1" };
    const call = async (args: Record<string, unknown>) =>
      await runWithVerifiedIntegrationHelper(
        await verified(run, helper),
        () => runRemoteIntegrationTool("github__get_current_user", args, context),
      );

    let fetches = 0;
    const sent = await credentialReceipts(() =>
      withMockFetch(() => {
        fetches++;
        return Promise.resolve(Response.json({ content: [{ type: "text", text: "ok" }] }));
      }, () => call({})).catch(() => undefined)
    );
    assertEquals(fetches, 1);
    assertEquals(sent.info, [{
      phase: "call",
      requestAuthority: "scoped-helper",
      projectSlug: "proj-1",
      integration: "github",
    }]);

    // Arguments the transport refuses to serialize never reach the API, so a receipt
    // here would claim a credential was used by a request that was never made.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    let refusedFetches = 0;
    const refused = await credentialReceipts(() =>
      withMockFetch(() => {
        refusedFetches++;
        return Promise.resolve(Response.json({ content: [] }));
      }, () => call(cyclic)).catch(() => undefined)
    );
    assertEquals(refusedFetches, 0);
    assertEquals(refused.info, []);
    assertEquals(refused.debug, []);
  });

  it("never records the credential itself", async () => {
    const run = token({ scope: RUN_SCOPES });
    const helper = token({ scope: HELPER_SCOPES });
    const receipts = await discoveryCredentialReceipts(await verified(run, helper), run);
    const recorded = JSON.stringify(receipts);
    assertEquals(recorded.includes(helper), false);
    assertEquals(recorded.includes(run), false);
  });

  it("keeps the legacy path for shared-source dispatches", async () => {
    const run = token({ scope: RUN_SCOPES });
    const helper = token({ scope: HELPER_SCOPES });
    const body = {
      run: { runId: "run-1", agentId: "agent-1", project: { projectId: "proj-1" } },
      credentials: { authToken: run },
    };
    const identity = { projectId: "proj-1", runId: "run-1" };
    const env = { OAUTH_PUBLIC_KEY: publicKey, SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: "server-1" };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, Deno.env.get(key)]));
    for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
    try {
      const own = await verifyIntegrationHelperCredential(
        JSON.stringify(body),
        identity,
        null,
        helper,
      );
      assertEquals(own?.helperToken === helper, true);
      const shared = await verifyIntegrationHelperCredential(
        JSON.stringify({ ...body, sourceProject: { projectId: "proj-1", projectSlug: "proj-1" } }),
        identity,
        null,
        helper,
      );
      assertEquals(shared, null);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) Deno.env.delete(key);
        else Deno.env.set(key, value);
      }
    }
  });
});
