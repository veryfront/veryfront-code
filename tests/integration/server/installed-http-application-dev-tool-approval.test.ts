import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import { recordRequestPeerFromTransport } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { ErrorPages } from "#veryfront/server/utils/error-html.ts";
import { addNonceToHtmlTags } from "#veryfront/html/nonce-injection.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";
import { getInputRequestLifecycleDataEventSchema } from "#veryfront/agent/input/request-lifecycle.ts";
import { csrfMutationHeadersFor } from "#veryfront/security/csrf/browser-mutation-headers.ts";
import {
  answerDevApproval,
  devApprovalGateFor,
  installDevApprovalGate,
} from "#veryfront/tool/approval-dev-gate.ts";

const host = "localhost:8000";
const origin = `https://${host}`;

function localRequest(path: string, init: RequestInit = {}) {
  const request = new Request(origin + path, init);
  request.headers.set("host", host);
  recordRequestPeerFromTransport(request, {
    runtime: "deno",
    transport: "tcp",
    hostname: "127.0.0.1",
  });
  return request;
}

function openApproval() {
  const gate = devApprovalGateFor(localRequest("/api/chat"), { runId: "run-one" });
  assertExists(gate);
  const events: unknown[] = [];
  const pending = gate({
    toolName: "example",
    input: {},
    policy: {},
    publishDataEvent(event) {
      events.push(event);
    },
  });
  const { data } = getInputRequestLifecycleDataEventSchema().parse(events[0]);
  assertEquals(data.inputRequest.status, "open");
  return { id: data.inputRequest.id, pending };
}

const configuration = {
  projectId: "project-dev-tool-approval-id",
  projectSlug: "installed-dev-tool-approval",
  releaseId: "release-dev-tool-approval",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application tool approvals", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-dev-tool-approval-" });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    runtime = await withEnv({ PROXY_MODE: "0" }, () =>
      createExecutorHttpApplicationRuntime({
        installation: {
          version: 1,
          mode: "http",
          root: "project",
          owner: { scopeKind: "project", projectId: configuration.projectId },
          source: { type: "release", releaseId: configuration.releaseId },
          binding: {
            allocationId: "allocation-one",
            invocationId: "invocation-one",
            generation: 1,
          },
          environmentId: configuration.environmentId,
          configurationId: configuration.configurationId,
        },
        configuration,
        projectDir,
        signal: new AbortController().signal,
      }));
  });

  afterAll(async () => {
    try {
      await runtime?.close();
    } finally {
      const { projectIsolation } = await import(
        "#veryfront/server/runtime-handler/project-isolation.ts"
      );
      projectIsolation.shutdown();
      await cleanupBundler();
      if (projectDir) await remove(projectDir, { recursive: true });
    }
  });

  async function postDecision(path: string, decision: "approve" | "deny") {
    const page = await runtime.handle(
      localRequest("/missing-page", { headers: { accept: "text/html" } }),
    );
    const cookie = page.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    await page.text();
    const headers = csrfMutationHeadersFor(path, { cookie, baseURI: origin, origin }, {
      headers: { cookie, origin, "content-type": "application/json" },
    });
    assert(headers.has("x-csrf-token"), "POST must pass the CSRF check before routing");
    return runtime.handle(localRequest(path, {
      method: "POST",
      headers,
      body: JSON.stringify({ decision }),
    }));
  }

  for (
    const [name, decision, invalidId] of [
      ["POST approve", "approve", false],
      ["POST deny", "deny", false],
      ["POST with a non-UUID", "approve", true],
      ["GET", undefined, false],
    ] as const
  ) {
    it(`returns the ordinary 404 for ${name} and leaves the approval pending`, async () => {
      await withEnv({ PROXY_MODE: "0" }, async () => {
        const dispose = installDevApprovalGate();
        try {
          const { id, pending } = openApproval();
          const path = `/_veryfront/dev/tool-approvals/${invalidId ? "not-a-uuid" : id}`;
          const response = decision
            ? await postDecision(path, decision)
            : await runtime.handle(localRequest(path));
          const body = await response.text();
          assertEquals(response.status, 404);
          assertEquals(response.headers.get("content-type"), "text/html; charset=utf-8");
          const nonce = body.match(/<style nonce="([^"]+)"/)?.[1] ?? "";
          const expected = addNonceToHtmlTags(ErrorPages.notFound(path), nonce);
          assertEquals(body === expected, true, "Expected only the standard missing-page HTML");

          // Only a call that is still pending can accept this answer.
          assert(
            answerDevApproval(id, "deny"),
            "The installed request settled the pending approval",
          );
          assertEquals((await pending).outcome, "denied");
        } finally {
          dispose();
        }
      });
    });
  }
});
