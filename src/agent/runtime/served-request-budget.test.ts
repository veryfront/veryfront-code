import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ModelRuntime } from "#veryfront/provider";
import type { Message } from "../types.ts";
import {
  fitRuntimeStepRequestToServedBudget,
  persistToolExposureCheckpointBeforeContinuation,
  projectOversizedAttachments,
  readServedModelLimit,
  requiresServedModelAdmission,
  type TurnProviderRequestAdmission,
} from "./served-request-budget.ts";
import {
  createToolExposureCheckpoint,
  createToolExposureState,
  type ToolExposureCheckpoint,
  type ToolExposurePlan,
} from "./tool-exposure.ts";

const localModel = { provider: "openai", modelId: "test" } as unknown as ModelRuntime;

function checkpoint(): ToolExposureCheckpoint {
  return createToolExposureCheckpoint([], createToolExposureState());
}

describe("served request budget", () => {
  it("persists the tool exposure checkpoint when a persister exists", async () => {
    const persisted: ToolExposureCheckpoint[] = [];
    const value = checkpoint();
    await persistToolExposureCheckpointBeforeContinuation({
      checkpoint: value,
      persist: (entry) => {
        persisted.push(entry);
      },
      required: true,
    });
    assertEquals(persisted.length, 1);
    assertStrictEquals(persisted[0], value);
  });

  it("rejects a required checkpoint without a persister", async () => {
    await assertRejects(
      () =>
        persistToolExposureCheckpointBeforeContinuation({
          checkpoint: checkpoint(),
          persist: undefined,
          required: true,
        }),
      Error,
      "Tool exposure checkpoint persistence is required before continuation",
    );
  });

  it("skips an optional checkpoint without a persister", async () => {
    await persistToolExposureCheckpointBeforeContinuation({
      checkpoint: checkpoint(),
      persist: undefined,
      required: false,
    });
  });

  it("reads no served limit or admission for a model outside Veryfront Cloud", () => {
    assertEquals(readServedModelLimit(localModel, "openai/test"), undefined);
    assertEquals(requiresServedModelAdmission(localModel, "openai/test"), false);
  });

  it("keeps messages without oversized attachments unchanged", () => {
    const user: Message = { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] };
    const assistant: Message = {
      id: "a1",
      role: "assistant",
      parts: [{ type: "text", text: "hello" }],
    };
    const projected = projectOversizedAttachments([user, assistant], 1000);
    assertStrictEquals(projected[0], user);
    assertStrictEquals(projected[1], assistant);
  });

  it("leaves the request unfitted when no served context limit applies", async () => {
    const messages: Message[] = [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }];
    const plan = { visible: [], deferred: [] } as unknown as ToolExposurePlan;
    const request = {
      providerSystemPrompt: "system",
      providerMessages: [],
      runtimeTools: undefined,
    };
    const admission: TurnProviderRequestAdmission = async () => {};
    const fitted = await fitRuntimeStepRequestToServedBudget({
      sourceMessages: messages,
      modelMessages: messages,
      plan,
      assembleRequest: () => request,
      toolResultContext: undefined,
      supportsToolCalling: true,
      deferredToolLoading: true,
      languageModel: localModel,
      model: "openai/test",
      reasoning: undefined,
      providerOptions: { store: false },
      responseFormat: undefined,
      requestedOutputTokens: 256,
      explicitOutputTokens: false,
      additionalOutputTokens: 0,
      toolExposureState: createToolExposureState(),
      persistToolExposureCheckpoint: undefined,
      requireToolExposureCheckpointPersistence: true,
      turnAdmission: admission,
    });
    assertStrictEquals(fitted.plan, plan);
    assertStrictEquals(fitted.modelMessages[0], messages[0]);
    await fitted.commitToolExposure();
    const budget = fitted.budgetFor(request);
    assertStrictEquals(budget.model, localModel);
    assertEquals(budget.system, "system");
    assertEquals(budget.limit, undefined);
    assertEquals(budget.providerOptions, { store: false });
    assertEquals("reasoning" in budget, false);
    assertEquals(budget.requestedOutputTokens, 256);
  });
});
