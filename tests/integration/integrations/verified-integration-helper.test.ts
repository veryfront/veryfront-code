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
import { getRemoteIntegrationToolDiscovery } from "#veryfront/integrations/remote-tools.ts";
import { logger } from "#veryfront/utils/logger/logger.ts";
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
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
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

/** Everything the credential receipt of one discovery recorded, at either severity. */
async function discoveryCredentialReceipts(
  claims: Awaited<ReturnType<typeof verified>> | undefined,
  contextToken: string,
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
    await discoveryBearer(claims, contextToken);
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
