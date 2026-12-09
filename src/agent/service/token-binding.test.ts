import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { TokenPayload } from "#veryfront/extensions/auth/index.ts";
import { createHostedServiceAuth } from "./auth.ts";
import {
  isAdmittedRequestToken,
  matchesTokenBinding,
  readTokenType,
  RUN_BINDING,
  RUN_CONTROL_BINDING,
  RUN_EVENTS_BINDING,
} from "./token-binding.ts";

function base64Url(value: string): string {
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function tokenWithType(typ?: string): string {
  const header = typ === undefined ? { alg: "RS256" } : { alg: "RS256", typ };
  return `${base64Url(JSON.stringify(header))}.e30.signature`;
}

function authReturning(claims: TokenPayload) {
  return createHostedServiceAuth({
    authProvider: { verifyWithPublicKey: () => Promise.resolve(claims) },
    getConfig: () => ({
      OAUTH_PUBLIC_KEY: "public-key",
      NODE_ENV: "production",
      VERYFRONT_API_URL: "https://api.example.test",
    }),
  });
}

const runClaims = {
  userId: "service-account",
  tokenUse: "project_scoped_service_account",
  projectId: "project",
  runId: "run",
} as unknown as TokenPayload;

describe("agent/service/token-binding", () => {
  it("accepts a token without audience or with the generic type until binding is required", () => {
    for (const type of [undefined, "JWT", "jwt"]) {
      assertEquals(matchesTokenBinding({ audience: undefined, type }, [RUN_BINDING], false), true);
      assertEquals(matchesTokenBinding({ audience: undefined, type }, [RUN_BINDING], true), false);
    }
  });

  it("requires a present audience and type to match one binding", () => {
    assertEquals(
      matchesTokenBinding({ audience: "veryfront-api", type: "vf-run+jwt" }, [RUN_BINDING], true),
      true,
    );
    assertEquals(
      matchesTokenBinding({ audience: ["veryfront-api"], type: "vf-run+jwt" }, [RUN_BINDING]),
      true,
    );
    assertEquals(
      matchesTokenBinding({ audience: "veryfront-ai-gateway", type: undefined }, [RUN_BINDING]),
      false,
    );
    assertEquals(
      matchesTokenBinding({ audience: ["veryfront-api", "veryfront-runtime"], type: undefined }, [
        RUN_BINDING,
      ]),
      false,
    );
    assertEquals(
      matchesTokenBinding({ audience: undefined, type: "vf-run-events+jwt" }, [RUN_BINDING]),
      false,
    );
    assertEquals(
      matchesTokenBinding({ audience: "veryfront-api", type: "vf-run-control+jwt" }, [
        RUN_BINDING,
        RUN_CONTROL_BINDING,
      ]),
      false,
    );
    assertEquals(
      matchesTokenBinding({ audience: "veryfront-api/run-events", type: "vf-run-events+jwt" }, [
        RUN_EVENTS_BINDING,
      ]),
      true,
    );
  });

  it("admits only request token uses on the base authenticator", () => {
    const admitted = (tokenUse: unknown, admitRunCancellation = false) =>
      isAdmittedRequestToken(
        { tokenUse, audience: undefined, type: undefined },
        admitRunCancellation,
        false,
      );
    assertEquals(admitted(undefined), true);
    assertEquals(admitted("project_scoped_service_account"), true);
    assertEquals(admitted("run_scoped_service_account"), true);
    assertEquals(admitted("projectless_run_user"), true);
    for (
      const use of [
        "run_event_writer",
        "project_scoped_inference",
        "run_scoped_inference",
        "template_inference",
        "sandbox_data_plane_proxy",
        "environment_access",
        "managed_source_read",
        "published_source_read",
        "agent_registration",
        "unknown",
      ]
    ) assertEquals(admitted(use), false, use);
    assertEquals(admitted("projectless_run_cancellation"), false);
    assertEquals(admitted("projectless_run_cancellation", true), true);
  });

  it("refuses an unbound service token once binding is required, but not a session", () => {
    const unbound = { audience: undefined, type: undefined };
    assertEquals(
      isAdmittedRequestToken({ tokenUse: "run_scoped_service_account", ...unbound }, false, true),
      false,
    );
    assertEquals(
      isAdmittedRequestToken(
        {
          tokenUse: "run_scoped_service_account",
          audience: "veryfront-api",
          type: "vf-run+jwt",
        },
        false,
        true,
      ),
      true,
    );
    assertEquals(isAdmittedRequestToken({ tokenUse: undefined, ...unbound }, false, true), true);
  });

  it("admits the run control binding only on a registered cancellation request", () => {
    const control = { audience: "veryfront-runtime", type: "vf-run-control+jwt" };
    for (const tokenUse of [undefined, "project_scoped_service_account"]) {
      assertEquals(isAdmittedRequestToken({ tokenUse, ...control }, false), false);
      assertEquals(isAdmittedRequestToken({ tokenUse, ...control }, true), true);
    }
    assertEquals(
      isAdmittedRequestToken({
        tokenUse: undefined,
        audience: "veryfront-sandbox",
        type: undefined,
      }, false),
      false,
    );
  });

  it("reads the header type and tolerates malformed tokens", () => {
    const decode = (input: string) => atob(input.replace(/-/g, "+").replace(/_/g, "/"));
    assertEquals(readTokenType(tokenWithType("vf-run+jwt"), decode), "vf-run+jwt");
    assertEquals(readTokenType(tokenWithType(), decode), undefined);
    assertEquals(readTokenType("not-a-token", decode), undefined);
  });
});

describe("agent/service/auth request token admission", () => {
  it("refuses a run-event writer token as a request bearer", async () => {
    const result = await authReturning({
      ...runClaims,
      tokenUse: "run_event_writer",
    } as unknown as TokenPayload).verifyJwt(tokenWithType());
    assertEquals(result.success, false);
    if (result.success) throw new Error("Expected refusal");
    assertEquals(result.error.message, "Invalid token: not accepted by this service");
  });

  it("refuses a run token signed for another audience", async () => {
    const result = await authReturning({
      ...runClaims,
      aud: "veryfront-ai-gateway",
    } as unknown as TokenPayload).verifyJwt(tokenWithType());
    assertEquals(result.success, false);
  });

  it("accepts a run token with its own audience and type", async () => {
    const result = await authReturning(
      { ...runClaims, aud: "veryfront-api" } as unknown as TokenPayload,
    )
      .verifyJwt(tokenWithType("vf-run+jwt"));
    assertEquals(result.success, true);
  });

  it("refuses a run control token outside the cancellation route", async () => {
    const result = await authReturning({
      ...runClaims,
      aud: "veryfront-runtime",
    } as unknown as TokenPayload).verifyJwt(tokenWithType("vf-run-control+jwt"));
    assertEquals(result.success, false);
  });

  it("verifies cancellation only with the run control binding when one is present", async () => {
    const claims = {
      userId: "requester",
      tokenUse: "projectless_run_cancellation",
      scope: [],
      runId: "run",
      exp: Math.floor(Date.now() / 1000) + 60,
    } as unknown as TokenPayload;
    const verify = (extra: Record<string, unknown>, typ?: string) =>
      authReturning({ ...claims, ...extra } as unknown as TokenPayload).verifyRunCancellationToken({
        token: tokenWithType(typ),
        runId: "run",
      });
    assertEquals(await verify({ aud: "veryfront-runtime" }, "vf-run-control+jwt"), true);
    assertEquals(await verify({ aud: "veryfront-api" }), false);
    assertEquals(await verify({}, "vf-run+jwt"), false);
  });
});
