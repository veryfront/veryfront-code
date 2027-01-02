import type { AgentContext, AgentResponse, AgentSystem, Message } from "../types.ts";
import {
  getTurnInputValidator,
  getTurnMessageProjectionValidator,
  getTurnProviderRequestValidator,
} from "../middleware/turn-validation.ts";
import { copyOutputSchemaParser } from "../output-schema.ts";
import { filterPrivateArray } from "#veryfront/security/private-array.ts";
import { chainPrivatePromise } from "#veryfront/security/private-promise.ts";
import { serverLogger } from "#veryfront/utils";
import { resolveValidatedTurnInput } from "./input-utils.ts";
import type { recallMemorySlots } from "./memory-slots.ts";
import { runProjectAgentCode } from "./project-console.ts";
import { terminalReceiptPersistenceFailure } from "./terminal-run-control.ts";
import type { TurnProviderRequestAdmission } from "./served-request-budget.ts";

const logger = serverLogger.component("agent");

export interface PreparedTurn {
  messages: Message[];
  addMessage: (message: Message) => Promise<void>;
  prepareTerminalDispatch: () => Promise<void>;
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
  finalized: Promise<void>;
  slots?: Awaited<ReturnType<typeof recallMemorySlots>>;
}

export type PrepareTurnMessages = (
  inputMessages: Message[],
  context?: AgentContext,
  abortSignal?: AbortSignal,
  transactionalAdmission?: boolean,
) => Promise<PreparedTurn>;

async function rejectTurn(error: unknown): Promise<never> {
  throw error;
}

export function createTurnPersistence(
  inputMessages: Message[],
  context: AgentContext,
  abortSignal: AbortSignal | undefined,
  transactionalAdmission: boolean,
  prepareTurnMessages: PrepareTurnMessages,
): {
  persisted: boolean;
  persist: () => Promise<Message[]>;
  addMessage: (message: Message) => Promise<void>;
  prepareTerminalDispatch: () => Promise<void>;
  commit: () => Promise<void>;
  captureSlots: (response: AgentResponse, signal?: AbortSignal) => Promise<AgentResponse>;
  finalize: () => Promise<void>;
  validationState: () => "pending" | "accepted" | "rejected";
  validateProviderRequest: TurnProviderRequestAdmission;
} {
  // Memoized on the first call: persistence now runs inside the middleware
  // continuation, so a middleware that invokes `next()` more than once (a
  // retry or fallback wrapper) would otherwise write this turn's input to
  // memory once per attempt. Every attempt shares the first commit, including
  // its rejection, so a turn that failed validation stays rejected.
  let transaction: ReturnType<PrepareTurnMessages> | undefined;
  let finalization: Promise<void> | undefined;
  let rejection: { error: unknown } | undefined;
  let validationState: "pending" | "accepted" | "rejected" = "pending";
  const commit = async (): Promise<void> => {
    if (rejection) throw rejection.error;
    if (transaction === undefined) return;
    finalization ??= chainPrivatePromise(transaction, async (prepared) => {
      try {
        await prepared.commit();
      } catch (error) {
        rejection = { error: terminalReceiptPersistenceFailure(error, abortSignal) };
        validationState = "rejected";
        throw rejection.error;
      }
    });
    await finalization;
  };
  const rollback = async (): Promise<void> => {
    if (transaction === undefined) return;
    if (finalization !== undefined) {
      // The original caller observes commit or rollback errors. Cleanup must
      // still finish so streaming can report that error and close replay state.
      await chainPrivatePromise(finalization, () => undefined, () => undefined);
      return;
    }
    finalization = chainPrivatePromise(
      transaction,
      (prepared) => prepared.rollback(),
      () => undefined,
    );
    await finalization;
  };
  const persistence = {
    persisted: false,
    persist: (): Promise<Message[]> => {
      if (rejection) return rejectTurn(rejection.error);
      persistence.persisted = true;
      transaction ??= prepareTurnMessages(
        resolveValidatedTurnInput(context.input, inputMessages),
        context,
        abortSignal,
        transactionalAdmission,
      );
      return chainPrivatePromise(transaction, ({ messages }) => messages);
    },
    commit,
    captureSlots: async (response: AgentResponse, signal?: AbortSignal) => {
      const slots = (await transaction)?.slots;
      if (!slots) return response;
      if (response.status === "completed" && !signal?.aborted) {
        try {
          const validate = getTurnMessageProjectionValidator(context) ??
            getTurnInputValidator(context);
          await runProjectAgentCode(() => slots.capture(response.text, validate));
        } catch {
          // The reply is committed. Retrying the turn would duplicate it in history.
          logger.warn("Could not save a memory slot for the completed turn");
        }
      }
      // Clients may replay the response transcript as the next turn's history.
      const recalledId = slots.message?.id;
      if (!recalledId) return response;
      return copyOutputSchemaParser(response, {
        ...response,
        messages: filterPrivateArray(response.messages, (message) => message.id !== recalledId),
      });
    },
    prepareTerminalDispatch: async () => {
      if (rejection) throw rejection.error;
      if (validationState !== "accepted") {
        throw new Error("Terminal dispatch requires an accepted turn");
      }
      try {
        await persistence.persist();
        await (await transaction!).prepareTerminalDispatch();
      } catch (error) {
        rejection = { error: terminalReceiptPersistenceFailure(error, abortSignal) };
        validationState = "rejected";
        await rollback();
        throw rejection.error;
      }
    },
    addMessage: async (message: Message) => {
      if (rejection) throw rejection.error;
      try {
        await persistence.persist();
        await (await transaction!).addMessage(message);
      } catch (error) {
        rejection = { error: terminalReceiptPersistenceFailure(error, abortSignal) };
        validationState = "rejected";
        await rollback();
        throw rejection.error;
      }
    },
    finalize: () => validationState === "accepted" ? commit() : rollback(),
    validationState: () => validationState,
    validateProviderRequest: async (
      providerSystem: AgentSystem,
      messages: Message[],
      preparation?: Parameters<TurnProviderRequestAdmission>[2],
    ) => {
      if (rejection) throw rejection.error;
      try {
        await getTurnProviderRequestValidator(context)?.(providerSystem, messages);
      } catch (error) {
        rejection = { error: terminalReceiptPersistenceFailure(error, abortSignal) };
        validationState = "rejected";
        await rollback();
        throw rejection.error;
      }
      let accept: void | boolean;
      try {
        accept = await preparation?.beforeAcceptance?.();
      } catch (error) {
        // A later step can fail after an earlier request was dispatched. Keep
        // that accepted history, but roll back an undispatched first request.
        if (validationState === "accepted") throw error;
        rejection = { error: terminalReceiptPersistenceFailure(error, abortSignal) };
        validationState = "rejected";
        await rollback();
        throw rejection.error;
      }
      if (!preparation?.deferAcceptance && accept !== false) validationState = "accepted";
      // Keep validated stateful turns serialized until finalization. An
      // overlapping rollback could otherwise restore another rejected turn.
    },
  };
  return persistence;
}
