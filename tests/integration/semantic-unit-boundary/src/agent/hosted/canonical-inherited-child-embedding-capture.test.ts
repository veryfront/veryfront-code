import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import {
  hostedInheritedRunAdmitter,
  registerHostedTerminalCredential,
} from "#veryfront/agent/hosted/terminal-credential.ts";
import type { ParsedHostedChatRequest } from "#veryfront/agent/hosted/chat-request-parser.ts";

// Moved from src/agent/hosted/canonical-inherited-child.test.ts: the managed
// embedding provider sends through global fetch, which this case replaces.
const parentId = "11111111-1111-4111-8111-111111111111";
const childId = "22222222-2222-4222-8222-222222222222";
const token = (runId: string, canonicalRunId: string, signature = "signature") =>
  `header.${
    btoa(
      JSON.stringify({
        runId,
        canonicalRunId,
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        dispatchNonce: "generation",
      }),
    )
  }.${signature}`;

for (const invalidCapture of [false, true]) {
  it(`serializes native inherited embedding against direct text producers (invalid ACK: ${invalidCapture})`, () =>
    // Embedding capture is a host opt-in; this case covers the capture path.
    withEnv({ VERYFRONT_EMBEDDING_CALL_CAPTURE: "1" }, async () => {
      const { runInheritedLocalAgent } = await import(
        "#veryfront/agent/composition/inherited-local-agent.ts"
      );
      const { createProjectRunInferenceEmbeddingModel, runWithProjectRunInferenceCredential } =
        await import("#veryfront/agent/runtime/project-run-inference-credential.ts");
      const { readEmbeddingCallDescriptor } = await import(
        "#veryfront/runtime/embedding-model-call-context.ts"
      );
      const { withMockFetch } = await import("#veryfront/testing/mock-fetch.ts");
      const parent = {
        projectId: parentId,
        authToken: "parent-invocation",
        durableRootRun: { runId: "parent" },
      } as ParsedHostedChatRequest;
      registerHostedTerminalCredential(parent, token("parent", parentId));
      let cursor = 0;
      let externalCursor = 0;
      let providerCalls = 0;
      let captureCalls = 0;
      let captureAcknowledged = false;
      const routes: string[] = [];
      const fixtureErrors: unknown[] = [];
      const transport: typeof fetch = async (input, init) => {
        try {
          const request = new Request(input, init);
          if (request.url.endsWith(":embedContent")) {
            providerCalls++;
            assertEquals(
              captureAcknowledged,
              true,
              "Private ACK must precede actual provider transport",
            );
            assertExists(request.headers.get("x-veryfront-model-call-capture-event-id"));
            return Response.json({ embedding: { values: Array(3072).fill(0.25) } });
          }
          if (request.url.endsWith("/finalize")) {
            return Response.json({ id: childId, status: invalidCapture ? "failed" : "completed" });
          }
          if (request.url.endsWith("/events") || request.url.endsWith("/embedding-contexts")) {
            const body = await request.json();
            const endpoint = request.url.endsWith("/embedding-contexts")
              ? "embedding-contexts"
              : "events";
            routes.push(endpoint);
            if (endpoint === "embedding-contexts") {
              assertEquals(body.expected_previous_event_id, cursor);
            } else assertEquals(body.expected_previous_external_event_sequence, externalCursor);
            const events = body.events as Array<Record<string, unknown>>;
            assert(events.length > 0);
            const captures = [];
            if (endpoint === "embedding-contexts") {
              captureCalls++;
              assertEquals(
                events.length,
                1,
                "Private capture cannot share a batch with stream events",
              );
              const event = events[0]!;
              assertEquals(event.type, "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED");
              assertEquals(event.kind, "embedding");
              const descriptor = readEmbeddingCallDescriptor(event.embedding);
              assertExists(descriptor);
              assertEquals(
                descriptor.body,
                JSON.stringify({ content: { parts: [{ text: "Synthetic inherited embedding" }] } }),
              );
              assertEquals(body.expected_previous_external_event_sequence, undefined);
              cursor++;
              captures.push({
                event_id: String(cursor),
                project_id: parentId,
                run_id: childId,
                model_call_id: event.modelCallId,
                ...(invalidCapture
                  ? {}
                  : { kind: "embedding", request_sha256: descriptor.requestSha256 }),
              });
              captureAcknowledged = !invalidCapture;
            } else {
              assert(
                events.every((event) =>
                  !(event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
                    event.kind === "embedding")
                ),
              );
              cursor += events.length;
              externalCursor += events.length;
            }
            return Response.json({
              run_id: childId,
              appended_count: events.length,
              latest_event_id: cursor,
              latest_external_event_sequence: externalCursor,
              ...(captures.length ? { model_call_captures: captures } : {}),
            });
          }
          return Response.json({
            id: childId,
            conversation_id: parentId,
            output_message_id: childId,
            status: "running",
          }, {
            headers: {
              "Cache-Control": "no-store",
              "X-Veryfront-Run-Lease-Expires-At": new Date(Date.now() + 60_000).toISOString(),
              "X-Veryfront-Inference-Token": "child-inference",
              "X-Veryfront-Run-Invocation-Token": "child-invocation",
              "X-Veryfront-Run-Terminal-Token": token("child", childId),
              "X-Veryfront-Run-Renewal-Token": "child-renewal",
              "X-Veryfront-Run-Event-Token": "child-event",
              "X-Veryfront-Run-Event-Sequence": "0",
              "X-Veryfront-Run-External-Event-Sequence": "0",
            },
          });
        } catch (error) {
          fixtureErrors.push(error);
          return Response.json({ error: "Synthetic fixture contract failure" }, { status: 403 });
        }
      };
      await withMockFetch(transport, async () => {
        const admit = hostedInheritedRunAdmitter(parent, {
          apiUrl: "https://api.example.test",
          fetch: transport,
        })!;
        const child = await admit("embedding-concurrency", "prompt")({
          authToken: "",
          apiUrl: "https://api.example.test",
          parentRunId: "parent",
          projectId: parentId,
          agentId: "agent",
        });
        let succeeded = false;
        try {
          const result = await runInheritedLocalAgent(child, {
            projectId: parentId,
            apiUrl: "https://api.example.test",
            fetch: transport,
          }, async (_signal, onEvent) => {
            assertExists(onEvent);
            await onEvent({ type: "text-delta", id: "text", delta: "Seed " });
            await runWithProjectRunInferenceCredential("child-inference", async () => {
              const model = createProjectRunInferenceEmbeddingModel(
                "veryfront-cloud/google/gemini-embedding-001",
              );
              assertExists(model);
              const results = await Promise.allSettled([
                model.doEmbed({ values: ["Synthetic inherited embedding"] }),
                (async () => {
                  for (let index = 0; index < 32; index++) {
                    await onEvent({ type: "text-delta", id: "text", delta: "Direct " });
                  }
                })(),
              ]);
              const embedding = results[0]!;
              if (embedding.status === "rejected") throw embedding.reason;
              assertEquals(embedding.value.embeddings[0]?.length, 3072);
              if (results[1]!.status === "rejected") throw results[1].reason;
            });
            await onEvent({ type: "text-delta", id: "text", delta: "After " });
            return {
              success: true,
              output: {
                status: "completed",
                text: "Seed " + "Direct ".repeat(32) + "After ",
                toolCalls: 0,
              },
              executionTime: 0,
            };
          });
          succeeded = result.success;
        } catch (error) {
          if (!invalidCapture) throw error;
        }
        if (fixtureErrors.length) throw fixtureErrors[0];
        assertEquals(succeeded, !invalidCapture);
      });
      assertEquals(providerCalls, invalidCapture ? 0 : 1);
      assertEquals(captureCalls, 1);
      assertEquals(routes[0], "events");
      assertEquals(routes.includes("embedding-contexts"), true);
      if (!invalidCapture) {
        assertEquals(routes.at(-1), "events");
        assertEquals(cursor, externalCursor + 1);
      }
    }));
}
