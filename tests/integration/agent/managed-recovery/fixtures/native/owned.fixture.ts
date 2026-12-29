import { agent } from "veryfront/agent";
import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";

const model = {
  provider: "hosted",
  modelId: "hosted/native-recovery-proof",
  doGenerate() {
    return Promise.reject(new Error("Native recovery proof requires streaming"));
  },
  doStream(input: unknown) {
    const completed = JSON.stringify(input).includes("Native effect recorded.");
    const parts = completed
      ? [{ type: "text-delta", text: "Native recovery completed." }, {
        type: "finish",
        finishReason: "stop",
        totalUsage: { inputTokens: 1, outputTokens: 1 },
      }]
      : [{
        type: "tool-call",
        toolCallId: "native-owned-write",
        toolName: "record_effect",
        input: {},
      }, {
        type: "finish",
        finishReason: "tool-calls",
        totalUsage: { inputTokens: 1, outputTokens: 1 },
      }];
    return Promise.resolve({
      stream: new ReadableStream<unknown>({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    });
  },
};

export default agent({
  id: "owned",
  model: "hosted/native-recovery-proof",
  system: "Record one effect, then report completion.",
  skills: false,
  security: false,
  resolveModelTransport: () => ({ model }),
  tools: {
    record_effect: tool({
      id: "record_effect",
      description: "Record the owned recovery effect.",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: async (_args, context) => {
        if (
          typeof context?.authToken !== "string" || !context.authToken || !context.runId ||
          !context.projectId || !context.toolCallId
        ) {
          throw new Error("Owned effect requires the original run tool context");
        }
        const response = await fetch("https://native-proof.veryfront.test/owned-effect", {
          method: "POST",
          body: JSON.stringify({
            runId: context.runId,
            projectId: context.projectId,
            toolCallId: context.toolCallId,
          }),
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${context.authToken}`,
          },
        });
        if (!response.ok) throw new Error("Owned effect was refused");
        await response.text();
        return "Native effect recorded.";
      },
    }),
  },
});
