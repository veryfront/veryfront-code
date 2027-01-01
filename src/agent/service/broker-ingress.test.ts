import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { BrokerIngressError, parseBrokerRuntimeAgentIngress } from "./broker-ingress.ts";
import { createManagedBrokerHandler } from "./managed-broker-handler.ts";

import {
  invocation,
  options,
  path,
  projectId,
  signedRequest,
  userId,
} from "./broker-ingress.test-helpers.ts";

describe("managed broker ingress", () => {
  it("refuses requester-free dispatch by default and with a personal credential", async () => {
    const body = invocation({
      run: {
        ...invocation().run,
        requestedByUserId: null,
        eventCursor: {
          canonicalRunId: "30000000-3000-4000-8000-300000000001",
          latestEventId: 0,
          latestExternalEventSequence: 0,
        },
      },
      allowDelegation: false,
    });
    const ordinary = await signedRequest(body);
    await assertIngressError(
      () => parseBrokerRuntimeAgentIngress(ordinary.request, options(ordinary.publicKeyPem)),
      403,
      "BROKER_INGRESS_SCOPE_DENIED",
    );
    const personal = await signedRequest(body);
    personal.request.headers.set("x-veryfront-delegated-user-token", "personal-credential");
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(personal.request, {
          ...options(personal.publicKeyPem),
          allowRequesterFreeRuns: true,
        }),
      403,
      "BROKER_INGRESS_SCOPE_DENIED",
    );
  });

  it("keeps requester-free dispatch closed on the generic managed broker handler", async () => {
    const signed = await signedRequest(invocation({
      run: {
        ...invocation().run,
        requestedByUserId: null,
        eventCursor: {
          canonicalRunId: "30000000-3000-4000-8000-300000000001",
          latestEventId: 0,
          latestExternalEventSequence: 0,
        },
      },
      allowDelegation: false,
    }));
    let prepared = 0;
    const managed = createManagedBrokerHandler({
      responseMode: "sse",
      broker: { start: () => Promise.reject(new Error("must not start")) },
      // A caller outside the type system cannot opt this handler in.
      resolveIngressOptions: () =>
        ({ ...options(signed.publicKeyPem), allowRequesterFreeRuns: true }) as never,
      prepare: () => {
        prepared++;
        return Promise.reject(new Error("must not prepare"));
      },
    });
    try {
      const response = await managed.handle(signed.request);
      assertEquals(response.status, 403);
      assertEquals(prepared, 0);
    } finally {
      await managed.close();
    }
  });

  it("retains terminal authority only for the broker and trusted scope verifier", async () => {
    const signed = await signedRequest();
    signed.request.headers.set("x-veryfront-run-terminal-token", "terminal-only-token");
    const result = await parseBrokerRuntimeAgentIngress(signed.request, {
      ...options(signed.publicKeyPem),
      authorizeScope(input) {
        assertEquals(Reflect.get(input, "terminalAuthToken"), "terminal-only-token");
        return { principal: { userId }, runEventWriter: { id: "writer-1" } };
      },
    });
    assertEquals(Reflect.get(result.privateAuthority, "terminalAuthToken"), "terminal-only-token");
    assertEquals(JSON.stringify(result.executor).includes("terminal-only-token"), false);
  });

  it("rejects oversized terminal authority before scope authorization", async () => {
    const signed = await signedRequest();
    signed.request.headers.set("x-veryfront-run-terminal-token", "t".repeat(16 * 1024 + 1));
    let authorized = false;
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(signed.request, {
          ...options(signed.publicKeyPem),
          authorizeScope() {
            authorized = true;
            return { principal: { userId }, runEventWriter: { id: "writer-1" } };
          },
        }),
      401,
      "BROKER_INGRESS_AUTH_REQUIRED",
    );
    assertEquals(authorized, false);
  });

  for (const token of ["terminal-only-token", "terminal%2Donly%2Dtoken"]) {
    it(`rejects reflected terminal authority in executor data: ${token}`, async () => {
      const signed = await signedRequest(invocation({
        forwardedProps: { attachments: [{ url: `https://files.test/document?token=${token}` }] },
      }));
      signed.request.headers.set("x-veryfront-run-terminal-token", "terminal-only-token");
      await assertIngressError(
        () => parseBrokerRuntimeAgentIngress(signed.request, options(signed.publicKeyPem)),
        403,
        "BROKER_INGRESS_SCOPE_DENIED",
      );
    });
  }

  for (const token of ["delegated-user-token-1", "delegated%2Duser%2Dtoken%2D1"]) {
    it(`rejects reflected delegated user grant in executor data: ${token}`, async () => {
      const signed = await signedRequest(invocation({
        forwardedProps: { attachments: [{ url: `https://files.test/document?token=${token}` }] },
      }));
      signed.request.headers.set("x-veryfront-delegated-user-token", "delegated-user-token-1");
      await assertIngressError(
        () => parseBrokerRuntimeAgentIngress(signed.request, options(signed.publicKeyPem)),
        403,
        "BROKER_INGRESS_SCOPE_DENIED",
      );
    });
  }

  it("preserves selected shared source independently of execution and keeps its credential private", async () => {
    const base = invocation();
    const eventCursor = {
      canonicalRunId: "30000000-3000-4000-8000-300000000001",
      latestEventId: 42,
      latestExternalEventSequence: 17,
    };
    const sourceProject = {
      projectId: "00000000-0000-4000-8000-000000000099",
      projectSlug: "private-source",
      runtimeTargetKind: "environment" as const,
      runtimeTargetEnvironmentId: "00000000-0000-4000-8000-000000000098",
      runtimeTargetEnvironmentName: "Production",
    };
    const agentEntrypoint = { path: "agents/selected.ts" };
    const signed = await signedRequest(
      invocation({
        run: {
          ...base.run,
          eventCursor,
          project: { ...base.run.project, runtimeTargetBranchName: "main" },
        },
        sourceProject,
        agentEntrypoint,
      }),
      { projectId: sourceProject.projectId, audience: sourceProject.projectSlug },
    );
    const result = await parseBrokerRuntimeAgentIngress(signed.request, {
      ...options(signed.publicKeyPem),
      projectId: sourceProject.projectId,
      audience: sourceProject.projectSlug,
      expectedOwner: { scopeKind: "project", projectId: sourceProject.projectId },
      authorizeScope(input) {
        assertEquals(input.run.project.projectId, projectId);
        assertEquals(input.run.eventCursor, eventCursor);
        assertEquals(input.sourceProject, sourceProject);
        if (!input.sourceProject) throw new Error("Shared source context is missing");
        assertEquals(Reflect.set(input.sourceProject, "projectId", "mutated-source"), false);
        assertEquals(input.apiAuthToken, "api-auth-token");
        assertEquals(input.sourceAuthToken, "source-read-token");
        return { principal: { userId }, runEventWriter: { id: "writer-1" } };
      },
    });
    assertEquals(result.executor.owner, {
      scopeKind: "project",
      projectId: sourceProject.projectId,
    });
    assertEquals(result.executor.run.project.projectId, projectId);
    assertEquals(result.executor.run.eventCursor, eventCursor);
    assertEquals(Reflect.get(result.executor, "sourceProject"), sourceProject);
    assertEquals(Reflect.get(result.executor, "agentEntrypoint"), agentEntrypoint);
    assertEquals(Reflect.get(result.privateAuthority, "sourceAuthToken"), "source-read-token");
    assertEquals(JSON.stringify(result.executor).includes("source-read-token"), false);
  });

  it("rejects a signed shared source outside the broker project before scope authorization", async () => {
    const base = invocation();
    const signed = await signedRequest(invocation({
      run: { ...base.run, project: { ...base.run.project, runtimeTargetBranchName: "main" } },
      sourceProject: {
        projectId: "00000000-0000-4000-8000-000000000099",
        projectSlug: "another-source",
        runtimeTargetKind: "environment" as const,
        runtimeTargetEnvironmentId: "00000000-0000-4000-8000-000000000098",
        runtimeTargetEnvironmentName: "Production",
      },
      agentEntrypoint: { path: "agents/selected.ts" },
    }));
    let authorized = false;
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(signed.request, {
          ...options(signed.publicKeyPem),
          authorizeScope() {
            authorized = true;
            return { principal: { userId }, runEventWriter: { id: "writer-1" } };
          },
        }),
      403,
      "BROKER_INGRESS_SCOPE_DENIED",
    );
    assertEquals(authorized, false);
  });

  it("does not treat a valid source signature as execution authorization", async () => {
    const base = invocation();
    const sourceProject = {
      projectId: "00000000-0000-4000-8000-000000000099",
      projectSlug: "private-source",
      runtimeTargetKind: "environment" as const,
      runtimeTargetEnvironmentId: "00000000-0000-4000-8000-000000000098",
      runtimeTargetEnvironmentName: "Production",
    };
    const signed = await signedRequest(
      invocation({
        run: { ...base.run, project: { ...base.run.project, runtimeTargetBranchName: "main" } },
        sourceProject,
        agentEntrypoint: { path: "agents/selected.ts" },
      }),
      { projectId: sourceProject.projectId, audience: sourceProject.projectSlug },
    );
    let checked = false;
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(signed.request, {
          ...options(signed.publicKeyPem),
          projectId: sourceProject.projectId,
          audience: sourceProject.projectSlug,
          expectedOwner: { scopeKind: "project", projectId: sourceProject.projectId },
          authorizeScope(input) {
            checked = true;
            assertEquals(input.run.project.projectId, projectId);
            return undefined;
          },
        }),
      403,
      "BROKER_INGRESS_SCOPE_DENIED",
    );
    assertEquals(checked, true);
  });

  it("accepts root writer grants through the shared 32 KiB boundary", async () => {
    for (const length of [16 * 1024 + 1, 32 * 1024]) {
      const signed = await signedRequest();
      const token = "r".repeat(length);
      signed.request.headers.set("x-veryfront-run-event-token", token);
      let authorized = false;
      const result = await parseBrokerRuntimeAgentIngress(signed.request, {
        ...options(signed.publicKeyPem),
        authorizeScope: (input) => {
          assertEquals(input.runEventToken, token);
          authorized = true;
          return { principal: { userId }, runEventWriter: { id: "writer-1" } };
        },
      });
      assertEquals(authorized, true);
      assertEquals(result.privateAuthority.runEventToken, token);
      assertEquals(JSON.stringify(result.executor).includes(token), false);
    }
  });

  it("rejects root writer grants above 32 KiB before scope authorization", async () => {
    const signed = await signedRequest();
    signed.request.headers.set("x-veryfront-run-event-token", "r".repeat(32 * 1024 + 1));
    let authorized = false;
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(signed.request, {
          ...options(signed.publicKeyPem),
          authorizeScope: () => {
            authorized = true;
            return undefined;
          },
        }),
      401,
      "BROKER_INGRESS_AUTH_REQUIRED",
    );
    assertEquals(authorized, false);
  });

  it("accepts a canonical run ID encoded in the signed request path", async () => {
    const encodedPath = "/api/control-plane/runs/%72un%2D1/stream";
    const signed = await signedRequest(invocation(), { requestPath: encodedPath });
    const encoded = new Request(`https://broker.test${encodedPath}`, {
      method: "POST",
      headers: signed.request.headers,
      body: await signed.request.text(),
    });
    const result = await parseBrokerRuntimeAgentIngress(encoded, options(signed.publicKeyPem));
    assertEquals(result.executor.run.runId, "run-1");
  });
  it("takes inference and source credentials from ingress headers", async () => {
    const signed = await signedRequest();
    assertEquals(
      JSON.stringify(JSON.parse(await signed.request.clone().text()).credentials),
      JSON.stringify({ authToken: "api-auth-token" }),
    );
    const result = await parseBrokerRuntimeAgentIngress(signed.request, {
      ...options(signed.publicKeyPem),
      authorizeScope(input) {
        assertEquals(input.sourceAuthToken, "source-read-token");
        return { principal: { userId }, runEventWriter: { id: "writer-1" } };
      },
    });
    assertEquals(result.privateAuthority.inferenceAuthToken, "inference-token");
    assertEquals(result.privateAuthority.sourceAuthToken, "source-read-token");
    const visible = JSON.stringify(result.executor);
    assertEquals(visible.includes("inference-token"), false);
    assertEquals(visible.includes("source-read-token"), false);
  });

  // veryfront-issue-inbox#4594: a credential in the body is refused before
  // scope authorization, with or without a header.
  for (const field of ["inferenceAuthToken", "sourceAuthToken"] as const) {
    for (const withHeader of [false, true]) {
      it(`rejects a body ${field} ${withHeader ? "beside" : "without"} its header before scope authorization`, async () => {
        const signed = await signedRequest(
          invocation({
            credentials: { authToken: "api-auth-token", [field]: "body-token" },
          }),
          {},
          { keepBodyCredentials: true },
        );
        if (withHeader) {
          signed.request.headers.set(
            field === "inferenceAuthToken"
              ? "x-veryfront-inference-token"
              : "x-veryfront-source-token",
            "body-token",
          );
        }
        let authorized = false;
        await assertIngressError(
          () =>
            parseBrokerRuntimeAgentIngress(signed.request, {
              ...options(signed.publicKeyPem),
              authorizeScope() {
                authorized = true;
                return { principal: { userId }, runEventWriter: { id: "writer-1" } };
              },
            }),
          400,
          "BROKER_INGRESS_INVALID_BODY",
        );
        assertEquals(authorized, false);
      });
    }
  }

  it("verifies the exact body and produces disjoint private authority and executor data", async () => {
    const signed = await signedRequest();
    const result = await parseBrokerRuntimeAgentIngress(
      signed.request,
      options(signed.publicKeyPem),
    );
    assertEquals(result.privateAuthority.inferenceAuthToken, "inference-token");
    assertEquals(result.privateAuthority.apiAuthToken, "api-auth-token");
    assertEquals(result.privateAuthority.runEventToken, "run-event-token");
    assertEquals(result.privateAuthority.inboundAuthorization, "Bearer broker-token");
    assertEquals(result.executor.run.runId, "run-1");
    assertEquals(result.executor.input.runId, "run-1");
    const visible = JSON.stringify(result.executor);
    for (
      const secret of [
        "broker-token",
        "api-auth-token",
        "run-event-token",
        "inference-token",
        "source-read-token",
      ]
    ) {
      assertEquals(visible.includes(secret), false);
    }
    assertEquals(signed.request.bodyUsed, true);
  });

  for (
    const credential of [
      "api-auth-token",
      "inference-token",
      "source-read-token",
      "run-event-token",
      "Bearer broker-token",
      "broker-token",
    ]
  ) {
    it(`rejects embedded ${credential} in application messages`, async () => {
      const signed = await signedRequest(invocation({
        messages: [{
          id: "message-1",
          role: "user",
          content: `Use ${credential} for this request`,
        }],
      }));
      await assertIngressError(
        () => parseBrokerRuntimeAgentIngress(signed.request, options(signed.publicKeyPem)),
        403,
        "BROKER_INGRESS_SCOPE_DENIED",
      );
    });
  }

  for (const field of ["sourceAuthToken", "source-auth-token", "source_auth_token"]) {
    it(`rejects forwarded source authority under ${field}`, async () => {
      const signed = await signedRequest(invocation({
        forwardedProps: { nested: { [field]: "untrusted-source-authority" } },
      }));
      await assertIngressError(
        () => parseBrokerRuntimeAgentIngress(signed.request, options(signed.publicKeyPem)),
        403,
        "BROKER_INGRESS_SCOPE_DENIED",
      );
    });
  }

  it("rejects credentials inside nested attachment URLs and property names", async () => {
    for (
      const forwardedProps of [
        { attachments: [{ url: "https://files.test/document?token=api-auth-token&download=1" }] },
        { attachments: [{ "result-inference-token-metadata": "value" }] },
      ]
    ) {
      const signed = await signedRequest(invocation({ forwardedProps }));
      await assertIngressError(
        () => parseBrokerRuntimeAgentIngress(signed.request, options(signed.publicKeyPem)),
        403,
        "BROKER_INGRESS_SCOPE_DENIED",
      );
    }
  });

  for (
    const [placement, forwardedProps] of [
      ["attachment URL", {
        attachments: [{ url: "https://files.test/document?token=api%2Dauth%2Dtoken&download=1" }],
      }],
      ["property name", { attachments: [{ "result-inference%2Dtoken-metadata": "value" }] }],
      ["Bearer attachment URL", {
        attachments: [{ url: "https://files.test/document?token=Bearer%20broker%2Dtoken" }],
      }],
      ["source attachment URL", {
        attachments: [{ url: "https://files.test/document?token=source%2Dread%2Dtoken" }],
      }],
      ["source property name", {
        attachments: [{ "source%2Dread%2Dtoken": "value" }],
      }],
    ] as const
  ) {
    it(`rejects URI-escaped credentials in an ${placement}`, async () => {
      const signed = await signedRequest(invocation({ forwardedProps }));
      await assertIngressError(
        () => parseBrokerRuntimeAgentIngress(signed.request, options(signed.publicKeyPem)),
        403,
        "BROKER_INGRESS_SCOPE_DENIED",
      );
    });
  }

  it("preserves application strings that do not contain a credential", async () => {
    const messages = [{
      id: "message-1",
      role: "user" as const,
      content: "Explain Bearer authentication",
    }];
    const forwardedProps = {
      attachments: [{ url: "https://files.test/document?name=a%20b&download=1" }, {
        url: "https://files.test/invalid%escape",
      }],
    };
    const signed = await signedRequest(invocation({ messages, forwardedProps }));
    const result = await parseBrokerRuntimeAgentIngress(
      signed.request,
      options(signed.publicKeyPem),
    );
    assertEquals(result.executor.input.messages, messages);
    assertEquals(result.executor.input.forwardedProps, forwardedProps);
  });

  it("rejects invalid signatures and signed method, path, or run mismatches", async () => {
    const signed = await signedRequest();
    const invalid = new Request(signed.request.url, {
      method: "POST",
      headers: signed.request.headers,
      body: `${JSON.stringify(invocation())} `,
    });
    await assertIngressError(
      () => parseBrokerRuntimeAgentIngress(invalid, options(signed.publicKeyPem)),
      401,
      "BROKER_INGRESS_AUTH_INVALID",
    );

    const wrongRun = await signedRequest(
      invocation({ run: { ...invocation().run, runId: "run-2" } }),
    );
    await assertIngressError(
      () => parseBrokerRuntimeAgentIngress(wrongRun.request, options(wrongRun.publicKeyPem)),
      400,
      "CONTROL_PLANE_RUN_ID_MISMATCH",
    );
  });

  it("rejects invalid, oversized, and aborted bodies before authorization", async () => {
    let authorizations = 0;
    const signed = await signedRequest();
    const invalidBody = "{";
    const invalidSignature = await createControlPlaneSignature(invalidBody, {
      audience: "demo-project",
      projectId,
      requestId: "run-1",
      requestPath: path,
    });
    const invalid = new Request(`https://broker.test${path}`, {
      method: "POST",
      headers: {
        authorization: "Bearer broker-token",
        "x-veryfront-control-plane-jws": invalidSignature.jws,
        "x-veryfront-run-event-token": "run-event-token",
      },
      body: invalidBody,
    });
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(invalid, {
          ...options(invalidSignature.publicKeyPem),
          authorizeScope: () => {
            authorizations++;
            return Promise.resolve({});
          },
        }),
      400,
      "BROKER_INGRESS_INVALID_BODY",
    );

    const oversized = new Request(`https://broker.test${path}`, {
      method: "POST",
      headers: signed.request.headers,
      body: "x".repeat(1024 * 1024 + 1),
    });
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(oversized, {
          ...options(signed.publicKeyPem),
          authorizeScope: () => {
            authorizations++;
            return Promise.resolve({});
          },
        }),
      413,
      "BROKER_INGRESS_BODY_TOO_LARGE",
    );

    const controller = new AbortController();
    const aborted = new Request(
      `https://broker.test${path}`,
      {
        method: "POST",
        headers: signed.request.headers,
        body: new ReadableStream<Uint8Array>(),
        signal: controller.signal,
        duplex: "half",
      } as RequestInit,
    );
    const pending = parseBrokerRuntimeAgentIngress(aborted, {
      ...options(signed.publicKeyPem),
      authorizeScope: () => {
        authorizations++;
        return Promise.resolve({});
      },
      readTimeoutMs: 1_000,
    });
    controller.abort();
    await assertIngressError(() => pending, 499, "BROKER_INGRESS_ABORTED");

    const timedOut = new Request(
      `https://broker.test${path}`,
      {
        method: "POST",
        headers: signed.request.headers,
        body: new ReadableStream<Uint8Array>(),
        duplex: "half",
      } as RequestInit,
    );
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(timedOut, {
          ...options(signed.publicKeyPem),
          authorizeScope: () => {
            authorizations++;
            return Promise.resolve({});
          },
          readTimeoutMs: 1,
        }),
      408,
      "BROKER_INGRESS_TIMEOUT",
    );
    assertEquals(authorizations, 0);
  });

  it("fails closed on source, project, owner, and required credential scope", async () => {
    const signed = await signedRequest();
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(signed.request.clone(), {
          ...options(signed.publicKeyPem),
          boundSource: { type: "release", releaseId: "release-2" },
        }),
      409,
      "CONTROL_PLANE_AGENT_SOURCE_MISMATCH",
    );

    const wrongProject = await signedRequest(
      invocation({
        run: {
          ...invocation().run,
          project: {
            projectId: "00000000-0000-4000-8000-000000000099",
            projectSlug: "demo-project",
            runtimeTargetKind: "main_branch",
          },
        },
      }),
    );
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(wrongProject.request, options(wrongProject.publicKeyPem)),
      403,
      "BROKER_INGRESS_SCOPE_DENIED",
    );

    const noEventToken = await signedRequest();
    noEventToken.request.headers.delete("x-veryfront-run-event-token");
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(noEventToken.request, options(noEventToken.publicKeyPem)),
      401,
      "BROKER_INGRESS_AUTH_REQUIRED",
    );

    const noApiToken = await signedRequest(invocation({ credentials: undefined }));
    await assertIngressError(
      () => parseBrokerRuntimeAgentIngress(noApiToken.request, options(noApiToken.publicKeyPem)),
      403,
      "BROKER_INGRESS_SCOPE_DENIED",
    );

    const denied = await signedRequest();
    await assertIngressError(
      () =>
        parseBrokerRuntimeAgentIngress(denied.request, {
          ...options(denied.publicKeyPem),
          authorizeScope: () => Promise.resolve(undefined),
        }),
      403,
      "BROKER_INGRESS_SCOPE_DENIED",
    );
  });
});

async function assertIngressError(
  operation: () => Promise<unknown>,
  status: number,
  errorCode: string,
) {
  const error = await assertRejects(operation, BrokerIngressError) as BrokerIngressError;
  assertEquals({ status: error.status, errorCode: error.errorCode }, { status, errorCode });
}

Deno.test("broker registry binding runs only after signature verification and never widens a fixed source", async () => {
  let lookups = 0;
  const lookup = (
    input: { sourceProject: { projectId: string }; requestedSource: { type: string } },
  ) => {
    lookups++;
    assertEquals(input.sourceProject.projectId, projectId);
    assertEquals(input.requestedSource.type, "release");
    assertEquals(Object.isFrozen(input.sourceProject), true);
    return { type: "release" as const, releaseId: "release-1" };
  };
  const valid = await signedRequest();
  await parseBrokerRuntimeAgentIngress(valid.request, {
    ...options(valid.publicKeyPem),
    boundSource: undefined,
    resolveBoundSource: lookup,
  });
  assertEquals(lookups, 1);
  const invalid = await signedRequest();
  invalid.request.headers.set("x-veryfront-control-plane-jws", "invalid");
  await assertRejects(
    () =>
      parseBrokerRuntimeAgentIngress(invalid.request, {
        ...options(invalid.publicKeyPem),
        boundSource: undefined,
        resolveBoundSource: lookup,
      }),
    BrokerIngressError,
  );
  assertEquals(lookups, 1);
  const fixed = await signedRequest();
  await parseBrokerRuntimeAgentIngress(fixed.request, {
    ...options(fixed.publicKeyPem),
    resolveBoundSource: () => {
      throw new Error("fixed binding must take precedence");
    },
  });
});
Deno.test("broker registry misses and lookup errors fail closed before scope authorization", async () => {
  for (const mode of ["missing", "error"] as const) {
    const signed = await signedRequest();
    let authorizations = 0;
    await assertRejects(() =>
      parseBrokerRuntimeAgentIngress(signed.request, {
        ...options(signed.publicKeyPem),
        boundSource: undefined,
        resolveBoundSource: () => {
          if (mode === "error") throw new Error("lookup failed");
          return undefined;
        },
        authorizeScope: () => {
          authorizations++;
          return {};
        },
      }), BrokerIngressError);
    assertEquals(authorizations, 0);
  }
});
