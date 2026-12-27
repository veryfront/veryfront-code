import "#veryfront/schemas/_test-setup.ts";
import {
  bindHostedToolCallAdmissionWriter,
  createHostedRunEventWriterCapability,
} from "#veryfront/agent/hosted/child-run-event-writer-token.ts";
import {
  getHostedToolApprovalCapability,
  registerHostedToolApprovalCapability,
} from "#veryfront/agent/hosted/tool-approval-capability.ts";
import { executeConfiguredTool } from "#veryfront/agent/runtime/tool-helpers.ts";
import { runWithToolCallAdmissionReceipt } from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { toolCallRequestSha256 } from "#veryfront/tool/approval-input-request-gate.ts";
import { confirmingStarts } from "#veryfront/tool/approval-gate.test-helpers.ts";

const runId = "33333333-3333-4333-8333-333333333333";
const receipt = {
  runId,
  toolCallId: "provider-call",
  publicToolCallId: "canonical-call-7",
  startEventId: "9007199254740993123",
  admissionEventId: "9007199254740993124",
};

describe("hosted payment and transaction label approval", () => {
  for (
    const scenario of [
      "approved",
      "approved label",
      "changed label",
      "mixed-case project",
      "other writer project",
      "missing writer",
      "other run",
      "other project",
      "custom endpoint",
      "redirect",
      "missing location",
      "changed amount",
    ] as const
  ) {
    it(`restricts the hosted REST fallback: ${scenario}`, async () => {
      const projectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const label = scenario === "approved label" || scenario === "changed label";
      const changed = scenario === "changed amount" || scenario === "changed label";
      const accepted = scenario === "approved" || scenario === "mixed-case project" ||
        scenario === "approved label";
      const apiUrl = "https://api.example.test/prefix";
      const name = label ? "persona__label_transaction" : "mollie__create_refund";
      const payment = { paymentId: "test", amount: { currency: "EUR", value: "5.00" } };
      const transaction = { transactionId: "txn_ABC", meta: { label: "fraud" } };
      const args = label ? transaction : payment;
      const occurrenceId = crypto.randomUUID();
      const approved = await toolCallRequestSha256(name, args);
      const steps: string[] = [];
      const owner = scenario === "other writer project" ? runId : projectId;
      const capability = createHostedRunEventWriterCapability({
        apiUrl,
        runId: "external-run",
        canonicalRunId: runId,
        projectId: scenario === "mixed-case project" ? owner.toUpperCase() : owner,
        runEventAppendToken: "synthetic-append-token",
      });
      const admitted = {
        ...receipt,
        projectId,
        occurrenceId,
        ...(scenario === "other run" ? { runId: projectId } : {}),
        ...(scenario === "other project" ? { projectId: runId } : {}),
      };
      const callback = async () => admitted;
      if (scenario !== "missing writer") {
        bindHostedToolCallAdmissionWriter(callback, {
          capability,
          expectedRunId: "external-run",
          projectId,
        });
      }
      const carrier = { runId: "external-run" };
      registerHostedToolApprovalCapability(carrier, {
        ...carrier,
        apiUrl,
        authToken: "synthetic-approval-parent",
        fetch: confirmingStarts((url, init) => {
          if (String(url).endsWith("/approval-requirements")) {
            return Promise.resolve(Response.json({ data: [] }));
          }
          steps.push("approval");
          const body = JSON.parse(String(init?.body));
          assertEquals(body.metadata.tool_call_occurrence, occurrenceId);
          assertEquals(body.tool_call.arguments, args);
          return Promise.resolve(Response.json({
            ...body,
            input_request_id: crypto.randomUUID(),
            status: "submitted",
            response: { values: { decision: "approve" }, actor: { type: "human", id: "checker" } },
          }, { status: 201 }));
        }),
      });
      const gate = getHostedToolApprovalCapability(carrier, carrier.runId)!;
      const baseUrl = scenario === "custom endpoint" ? "https://elsewhere.test" : apiUrl;
      await runWithProjectEnv({ VERYFRONT_API_BASE_URL: baseUrl }, async () => {
        await withMockFetch(async (input, init) => {
          const request = input instanceof Request ? input : new Request(input, init);
          if (request.method !== "GET") {
            steps.push("dispatch");
            assertEquals(request.url, apiUrl + "/integration-tools/" + name + "/run");
            assertEquals(request.method, "POST");
            // The pinned transport returns redirects unfollowed for the guard to reject.
            assertEquals(request.redirect, "manual");
            const headers = request.headers;
            assert(headers.get("X-Veryfront-Run-Event-Token") === "synthetic-append-token");
            assert(headers.get("Authorization") === "Bearer synthetic-parent");
            assertEquals(await request.json(), {
              arguments: args,
              run_id: "external-run",
              tool_call_arguments_sha256: approved,
              tool_call_admission: {
                occurrence_id: occurrenceId,
                admission_event_id: receipt.admissionEventId,
                start_event_id: receipt.startEventId,
                tool_call_id: receipt.toolCallId,
                public_tool_call_id: receipt.publicToolCallId,
                run_id: runId,
                project_id: projectId,
              },
            });
            if (scenario === "missing location") {
              return new Response(
                new ReadableStream({
                  cancel() {
                    steps.push("cancelled");
                  },
                }),
                { status: 302 },
              );
            }
            return Promise.resolve(
              scenario === "redirect"
                ? Response.redirect("https://elsewhere.test", 307)
                : Response.json({ content: [], structuredContent: { ok: true } }),
            );
          }
          assert(!request.headers.has("X-Veryfront-Run-Event-Token"));
          return Promise.resolve(
            Response.json({
              tools: [{
                name,
                description: label ? "Label Transaction" : "Refund",
                inputSchema: {
                  type: "object",
                  properties: {},
                  ...(label ? {} : { "x-veryfront-payment-approval": true }),
                },
              }],
            }),
          );
        }, async () => {
          let dispatchArgs = args;
          if (scenario === "changed amount") {
            dispatchArgs = { ...payment, amount: { ...payment.amount, value: "25.00" } };
          } else if (scenario === "changed label") {
            dispatchArgs = { ...transaction, meta: { label: "legitimate" } };
          }
          const invoke = () =>
            runWithToolCallAdmissionReceipt(admitted, () => {}, () =>
              executeConfiguredTool(
                name,
                dispatchArgs,
                { [name]: true },
                {
                  authToken: "synthetic-parent",
                  runId: "external-run",
                  toolCallId: receipt.toolCallId,
                  requestToolApproval: changed
                    ? (request, signal) => gate({ ...request, input: args }, signal)
                    : gate,
                },
                [name],
              ), callback);
          if (accepted) assertEquals(await invoke(), { ok: true });
          else if (scenario === "changed label") {
            await assertRejects(invoke, Error, "does not match the hosted approval");
          } else if (scenario === "redirect") {
            await assertRejects(invoke, Error, "unexpected redirect with redirect mode 'error'");
          } else if (scenario === "missing location") {
            await assertRejects(invoke, Error, "cannot follow a redirect");
          } else await assertRejects(invoke);
        });
      });
      const expected = ["approval"];
      if (accepted || scenario === "redirect" || scenario === "missing location") {
        expected.push("dispatch");
      }
      if (scenario === "missing location") expected.push("cancelled");
      assertEquals(steps, expected);
    });
  }
});
