import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { exportSPKI, generateKeyPair, SignJWT } from "npm:jose@5.9.6";
import { createAuthProvider } from "../../extensions/ext-auth-jwt/src/index.ts";
import { resolveRenderGenerationIdentity } from "./render-generation-binding.ts";
import {
  renderWithGenerationGrant,
  verifyRenderGenerationGrant,
} from "./render-generation-grant.ts";
import { RenderGenerationPool } from "./render-generation-pool.ts";
import { RenderGeneration } from "./render-generation.ts";

const binding = Object.freeze({
  projectId: "00000000-0000-4000-8000-000000000001",
  environmentId: "00000000-0000-4000-8000-000000000002",
  sourceSnapshotId: "source-1",
  configurationId: "config-1",
  dependencySnapshotId: "dependencies-1",
  artifactId: "artifact-1",
  frameworkId: "framework-1",
  runtimeId: "runtime-1",
  executionPolicyId: "policy-1",
});

describe("renderer generation grant consumption", () => {
  it("accepts the API grant contract for the captured framework binding", async () => {
    const fixture = await setup();
    assertEquals(await fixture.verify(await fixture.sign()), fixture.identity);
  });

  it("refuses every changed immutable input", async () => {
    const fixture = await setup();
    const token = await fixture.sign();
    for (const field of Object.keys(binding) as (keyof typeof binding)[]) {
      await assertRejects(() =>
        fixture.verify(token, { ...binding, [field]: binding[field] + "-other" })
      );
    }
  });

  it("refuses missing, broader and wrong-purpose claims even with a valid signature", async () => {
    const fixture = await setup();
    for (
      const claims of [
        { tokenUse: "project_scoped_service_account" },
        { aud: "veryfront-api" },
        { aud: ["veryfront-renderer"] },
        { scope: ["read"] },
        { userId: "synthetic-user" },
        { sub: "synthetic-user" },
        { iat: undefined },
        { exp: undefined },
        { exp: fixture.now - 1 },
        { iat: fixture.now + 60 },
        { exp: fixture.now + 301 },
        { exp: fixture.now },
      ]
    ) await assertRejects(() => fixture.sign(claims).then((token) => fixture.verify(token)));
    for (const typ of [null, "JWT", "vf-run+jwt"]) {
      await assertRejects(() => fixture.sign({}, typ).then((token) => fixture.verify(token)));
    }
  });

  it("refuses another signing key and malformed tokens with a content-free error", async () => {
    const fixture = await setup();
    const other = await setup();
    for (const token of [await other.sign(), "not-a-token", "", "x".repeat(16_385)]) {
      await assertRejects(() => fixture.verify(token), Error, "Invalid render generation grant");
    }
  });

  it("gates pool admission and preserves confirmed-stop artifact ownership", async () => {
    const fixture = await setup();
    const pool = new RenderGenerationPool({ maxGenerations: 1, maxConcurrentRenders: 1 });
    const events: string[] = [];
    const input = {
      ...fixture.input,
      request: new Request("https://example.test/"),
      pool,
      create: () => {
        events.push("create");
        return new RenderGeneration({
          maxConcurrentRenders: 1,
          drainTimeoutMs: 0,
          executor: {
            render: () => Promise.resolve(new Response("rendered")),
            stop: () => {
              events.push("stop");
              return Promise.resolve();
            },
          },
          releaseArtifacts: () => {
            events.push("release");
            return Promise.resolve();
          },
        });
      },
    };
    try {
      await assertRejects(() => renderWithGenerationGrant({ ...input, token: "invalid" }));
      assertEquals(events, []);
      const response = await renderWithGenerationGrant({ ...input, token: await fixture.sign() });
      assertEquals(await response.text(), "rendered");
      assertEquals(events, ["create"]);
    } finally {
      await pool.close();
    }
    assertEquals(events, ["create", "stop", "release"]);
  });
});

async function setup() {
  const keys = await generateKeyPair("RS256");
  const publicKey = await exportSPKI(keys.publicKey);
  const auth = createAuthProvider({});
  const identity = await resolveRenderGenerationIdentity(binding);
  const now = Math.floor(Date.now() / 1000);
  return {
    identity,
    now,
    input: { binding, publicKey, auth },
    async sign(
      changes: Record<string, unknown> = {},
      typ: string | null = "vf-render-generation+jwt",
    ) {
      return await new SignJWT({
        projectId: binding.projectId,
        environmentId: binding.environmentId,
        ...identity,
        tokenUse: "render_generation_grant",
        aud: "veryfront-renderer",
        iat: now,
        exp: now + 60,
        ...changes,
      }).setProtectedHeader({ alg: "RS256", ...(typ === null ? {} : { typ }) }).sign(
        keys.privateKey,
      );
    },
    verify(token: string, expected = binding) {
      return verifyRenderGenerationGrant({ token, binding: expected, publicKey, auth });
    },
  };
}
