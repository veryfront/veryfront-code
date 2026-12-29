import {
  bindManagedRecoveryCredentials,
  createManagedRecoveryHttpTransport,
} from "#veryfront/internal-agents/managed-recovery-http.ts";
import {
  getBootManagedRecoveryFactory,
  prepareBootNativeRecoveryAdmission,
} from "#veryfront/internal-agents/managed-recovery-runtime-bootstrap.ts";
import { createNativeRecoveryExecutionView } from "#veryfront/internal-agents/native-recovery-execution-view.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createControlPlaneSignature,
  createCtx,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import {
  getVerifiedControlPlaneNativeRecoveryAdmission,
  getVerifiedNativeExecutionSource,
  verifyControlPlaneRequest,
} from "#veryfront/internal-agents/control-plane-auth.ts";
const projectId = "10000000-0000-4000-8000-000000000001";
const source = {
  kind: "execution_snapshot" as const,
  projectId,
  executionSnapshotId: "10000000-0000-4000-8000-000000000002",
  manifestVersion: 1 as const,
  manifestHash: "a".repeat(64),
  fileCount: 1,
  totalBytes: 1,
};
describe("native source exact-body operator grant", () => {
  it("retains source only on original signed claims and refuses wrong scope or altered bytes", async () => {
    const path = "/execute";
    const body = {
      run: { runId: "run-1", project: { projectId } },
      detachedExecution: {},
      nativeExecutionSource: source,
    };
    const rawBody = JSON.stringify(body);
    const signed = await createControlPlaneSignature(rawBody, { projectId, requestPath: path });
    const key = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
    const previous = Deno.env.get(key);
    Deno.env.set(key, signed.publicKeyPem);
    const request = () =>
      new Request(`https://veryfront.test${path}`, {
        method: "POST",
        headers: { "x-veryfront-control-plane-jws": signed.jws },
      });
    const ctx = { ...createCtx(signed.publicKeyPem), projectId };
    try {
      const claims = await verifyControlPlaneRequest(request(), ctx, rawBody);
      assertEquals(getVerifiedNativeExecutionSource(claims), source);
      assertEquals(getVerifiedNativeExecutionSource({ ...claims }), undefined);
      await assertRejects(() =>
        verifyControlPlaneRequest(
          request(),
          ctx,
          JSON.stringify({
            ...body,
            nativeExecutionSource: { ...source, manifestHash: "b".repeat(64) },
          }),
        )
      );
      const wrongBody = JSON.stringify({
        ...body,
        run: { ...body.run, project: { projectId: source.executionSnapshotId } },
      });
      const wrong = await createControlPlaneSignature(wrongBody, { projectId, requestPath: path });
      Deno.env.set(key, wrong.publicKeyPem);
      await assertRejects(() =>
        verifyControlPlaneRequest(
          new Request(`https://veryfront.test${path}`, {
            method: "POST",
            headers: { "x-veryfront-control-plane-jws": wrong.jws },
          }),
          { ...ctx, adapter: createCtx(wrong.publicKeyPem).adapter },
          wrongBody,
        )
      );
    } finally {
      if (previous === undefined) Deno.env.delete(key);
      else Deno.env.set(key, previous);
    }
  });
});

it("retains disjoint native admission only on exact signed claims and rejects expired or mixed grants", async () => {
  const name = "veryfront-server-5000000001";
  const admission = {
    version: 2 as const,
    identity: {
      projectId,
      canonicalRunId: projectId,
      publicRunId: "run-1",
      agentId: "proof",
      threadId: projectId,
    },
    generation: { workerId: "worker", dispatchNonce: projectId, transportRecoveryAttempt: 1 },
    source,
    physicalBinding: {
      installationId: projectId,
      processId: projectId,
      projectId,
      environmentId: projectId,
      serverId: projectId,
      clusterId: projectId,
      namespaceUid: projectId,
      pvcUid: projectId,
      statefulSetUid: projectId,
      podUid: projectId,
      namespace: name,
      statefulSet: name,
      pod: `${name}-0`,
      pvc: `data-${name}-0`,
      hostname: `${name}.${name}.svc.cluster.local`,
    },
    eventPersistence: "runtime-owned-v1",
    acknowledgedEventId: 3,
    acknowledgedExternalSequence: 1,
    leaseRemainingMs: 30000,
    expiresAt: Math.floor(Date.now() / 1000) * 1000 + 30000,
  };
  const key = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
  const previous = Deno.env.get(key);
  async function verify(body: unknown) {
    const rawBody = JSON.stringify(body);
    const signed = await createControlPlaneSignature(rawBody, {
      projectId,
      requestPath: "/execute",
    });
    Deno.env.set(key, signed.publicKeyPem);
    return await verifyControlPlaneRequest(
      new Request("https://veryfront.test/execute", {
        method: "POST",
        headers: { "x-veryfront-control-plane-jws": signed.jws },
      }),
      { ...createCtx(signed.publicKeyPem), projectId },
      rawBody,
    );
  }
  const body = {
    run: { runId: "run-1", project: { projectId } },
    detachedExecution: {},
    nativeExecutionSource: source,
    nativeRecoveryAdmission: admission,
  };
  try {
    const claims = await verify(body);
    assertEquals(getVerifiedControlPlaneNativeRecoveryAdmission(claims), admission);
    assertEquals(getVerifiedControlPlaneNativeRecoveryAdmission({ ...claims }), undefined);
    bindManagedRecoveryCredentials(claims, {
      authToken: "invocation",
      terminalToken: "terminal",
      writerToken: "writer",
    });
    // Signed credentials cannot replace the protected host mount in a worker.
    getBootManagedRecoveryFactory();
    await assertRejects(
      () => prepareBootNativeRecoveryAdmission(claims),
      Error,
      "Native recovery lacks protected boot custody",
    );
    const paths: string[] = [];
    const { eventPersistence: _persistence, expiresAt: _expires, ...ownership } = admission;
    const transport = createManagedRecoveryHttpTransport(
      "https://api.veryfront.test",
      async (url, init) => {
        const headers = new Headers(init?.headers);
        assertEquals(headers.get("authorization"), "Bearer invocation");
        assertEquals(headers.get("x-veryfront-run-terminal-token"), "terminal");
        const target = new URL(String(url));
        paths.push(target.pathname + target.search);
        return Response.json(ownership);
      },
    );
    assertEquals(await transport.readOwnership(claims), ownership);
    await transport.createEventAppender(claims);
    await transport.readRecoverySuffixPage(claims, {
      afterEventId: 1,
      throughEventId: 3,
      throughExternalSequence: 1,
      limit: 10,
    });
    const prefix = `/runs/${projectId}/runtime/native-recovery-`;
    assertEquals(paths, [
      prefix + "ownership",
      prefix + "ownership",
      prefix + "events?after_event_id=1&through_event_id=3&through_external_sequence=1&limit=10",
    ]);
    let ownershipReads = 0;
    await assertRejects(
      () =>
        createNativeRecoveryExecutionView({
          claims,
          boot: { receipt: admission.physicalBinding, assertCurrent() {} },
          validateCurrentOwnership: () => {
            ownershipReads++;
            return Promise.resolve({});
          },
        }),
      Error,
      "Native physical boot",
    );
    assertEquals(ownershipReads, 0);

    const { nativeExecutionSource: _source, ...missingSource } = body;
    await assertRejects(() => verify(missingSource));
    await assertRejects(() => verify({ ...body, managedRecoveryAdmission: {} }));
    await assertRejects(() =>
      verify({ ...body, nativeRecoveryAdmission: { ...admission, expiresAt: Date.now() - 1 } })
    );
    await assertRejects(() =>
      verify({
        ...body,
        nativeRecoveryAdmission: {
          ...admission,
          source: { ...source, manifestHash: "b".repeat(64) },
        },
      })
    );
    await assertRejects(() =>
      verify({
        ...body,
        nativeRecoveryAdmission: { ...admission, expiresAt: Date.now() + 86400000 },
      })
    );
  } finally {
    if (previous === undefined) Deno.env.delete(key);
    else Deno.env.set(key, previous);
  }
});
