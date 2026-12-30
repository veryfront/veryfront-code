import "#veryfront/schemas/_test-setup.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createEphemeralAgent } from "../factory.ts";
import { createAgUiHandler } from "./handler.ts";
import { createAgUiRuntimeHandler } from "./runtime-handler.ts";

describe("agent request input", () => {
  for (const route of ["ag-ui", "runtime", "respond"] as const) {
    for (const mode of ["default", "conversation"] as const) {
      it(`${route} forwards the supplied turns (${mode})`, async () => {
        const prompts: string[][] = [];
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const model: ModelRuntime<ModelRuntimeCallOptions> = {
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          doGenerate: () => {
            throw new Error("Expected streaming");
          },
          async doStream({ prompt }) {
            prompts.push(
              prompt.flatMap((message) =>
                message.role === "user"
                  ? message.content.flatMap((part) => part.type === "text" ? [part.text] : [])
                  : []
              ),
            );
            started.resolve();
            await finish.promise;
            return {
              stream: new ReadableStream({
                start(controller) {
                  controller.enqueue({ type: "text-delta", id: "text-1", delta: "done" });
                  controller.enqueue({ type: "finish", finishReason: "stop" });
                  controller.close();
                },
              }),
            };
          },
        };
        const agent = createEphemeralAgent({
          system: "Answer briefly.",
          model: "anthropic/claude-sonnet-4-6",
          memory: mode === "conversation" ? { type: mode } : undefined,
          resolveModelTransport: () => Promise.resolve({ model }),
        });
        const handlers = {
          "ag-ui": createAgUiHandler({ agent }),
          runtime: createAgUiRuntimeHandler({ agent }),
          respond: agent.respond,
        };
        const handle = handlers[route];
        const threadId = crypto.randomUUID();
        const send = (text: string) =>
          handle(
            new Request("http://localhost/api/agent", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                threadId,
                runId: crypto.randomUUID(),
                messages: [{
                  id: text,
                  role: "user",
                  ...(route === "runtime"
                    ? { content: text }
                    : { parts: [{ type: "text", text }] }),
                }],
              }),
            }),
          );
        const first = await send("alpha");
        assertEquals(first.status, 200);
        const firstBody = first.text();
        await Promise.race([started.promise, firstBody]);
        const pending = Promise.all([send("bravo"), send("charlie")]);
        const rest = await pending.finally(() => finish.resolve());
        for (const body of await Promise.all([firstBody, ...rest.map((r) => r.text())])) {
          assertStringIncludes(body, "done");
        }
        assertEquals(prompts.toSorted(), [["alpha"], ["bravo"], ["charlie"]]);
        assertEquals((await agent.getMemoryStats()).totalMessages, 0);
      });
    }
  }
});
