/**
 * Turn-validation hooks a middleware can register on its own context.
 *
 * A middleware sees only `context.input`, but the runtime resolves that value
 * further before it persists and dispatches the turn: a later middleware can
 * replace the array or mutate a message in place, and conversation memory can
 * contribute earlier messages that the provider merges with this turn's. Both
 * are visible only to the runtime, so a middleware that needs to inspect the
 * committed shape registers a hook here. The runtime invokes it before the
 * turn is committed and again before dispatch when memory rewrites the shape.
 *
 * The hooks live in this middleware-agnostic module rather than in any one
 * middleware so the runtime depends on the contract, not on an implementation:
 * any middleware can register, and registrations compose.
 *
 * @module agent/middleware/turn-validation
 */

import type { ResolvedAgentOutputSchema } from "#veryfront/agent/output-schema.ts";
import type {
  AgentContext,
  AgentMiddleware,
  AgentSystem,
  Message,
} from "#veryfront/agent/types.ts";

/**
 * Validate the resolved post-middleware input for one turn.
 *
 * Receives exactly the messages the runtime is about to persist and dispatch.
 */
export type TurnInputValidator = (messages: Message[]) => Promise<void>;

/**
 * Validate the full provider-bound conversation assembled for one turn.
 *
 * Receives the persisted history and this turn's resolved input separately, so
 * a hook can tell which messages the turn is actually adding. For middleware
 * without a projection validator, a memory replacement that is not an ordered
 * subset falls back to the complete transcript as `turnInput` with empty
 * `history`. A registered projection validator receives rewrites separately.
 */
export type TurnMessageValidator = (history: Message[], turnInput: Message[]) => Promise<void>;

/**
 * Validate changed caller values and provider assemblies after a memory rewrite.
 * `previousMessages` is the detached pre-write transcript, including provider
 * replay provenance, so unchanged occurrences need not be validated again.
 */
export type TurnMessageProjectionValidator = (
  messages: Message[],
  previousMessages?: Message[],
) => Promise<void>;

/** Validate the effective system layers immediately before a provider request. */
export type TurnProviderRequestValidator = (
  providerSystem: AgentSystem,
  messages: Message[],
) => Promise<void>;

const turnInputValidators = new WeakMap<AgentContext, TurnInputValidator>();
const turnMessageValidators = new WeakMap<AgentContext, TurnMessageValidator>();
const turnMessageProjectionValidators = new WeakMap<AgentContext, TurnMessageProjectionValidator>();
const turnProviderRequestValidators = new WeakMap<AgentContext, TurnProviderRequestValidator>();
const statefulTurns = new WeakSet<AgentContext>();

/** @internal Mark a runtime turn whose response must be persisted with its input. */
export function markStatefulTurn(context: AgentContext): void {
  statefulTurns.add(context);
}

/** @internal Stateful turns cannot reuse a response without replaying its memory writes. */
export function isStatefulTurn(context: AgentContext): boolean {
  return statefulTurns.has(context);
}

const validatingMiddleware = new WeakSet<AgentMiddleware>();

/** @internal Mark middleware that registers validators, which only the runtime's process can call. */
export function markTurnValidatingMiddleware<T extends AgentMiddleware>(middleware: T): T {
  validatingMiddleware.add(middleware);
  return middleware;
}

/** @internal Whether {@link markTurnValidatingMiddleware} marked `middleware`. */
export function isTurnValidatingMiddleware(middleware: AgentMiddleware): boolean {
  return validatingMiddleware.has(middleware);
}

/** @internal Whether middleware registered a validator for this turn. */
export function hasTurnValidator(context: AgentContext): boolean {
  return turnInputValidators.has(context) || turnMessageValidators.has(context) ||
    turnMessageProjectionValidators.has(context) || turnProviderRequestValidators.has(context);
}

/** What the host may do with a turn while its middleware runs somewhere else. */
export interface TurnControl {
  /** Aborts when the caller cancels, also after a tool ended the model and the tools. */
  readonly signal: AbortSignal | undefined;
  readonly outputSchema: ResolvedAgentOutputSchema | undefined;
  /** Ends the model and the tools of this turn only. A tool that ends its run uses it too. */
  readonly controller: AbortController;
  /** Settles once the input of the turn is stored. */
  readonly storeInput: () => Promise<unknown>;
}

/** Why `controller` aborts when the middleware ended and left the model and the tools running. */
export class TurnStoppedError extends Error {
  override readonly name = "TurnStoppedError";
}

/** @internal Whether only the model and the tools were stopped, and the turn itself goes on. */
export function isTurnStopped(signal: AbortSignal | undefined): boolean {
  return signal?.reason instanceof TurnStoppedError;
}

const turnControls = new WeakMap<AgentContext, TurnControl>();

/** @internal Give middleware of the host control over the turn of `context`. */
export function bindTurnControl(context: AgentContext, control: TurnControl): void {
  turnControls.set(context, control);
}

/** @internal The control that {@link bindTurnControl} gave. */
export function getTurnControl(context: AgentContext): TurnControl | undefined {
  return turnControls.get(context);
}

/**
 * Register a post-middleware input validator for a turn, composing with any
 * validator an earlier middleware registered on the same context.
 */
export function registerTurnInputValidator(
  context: AgentContext,
  validate: TurnInputValidator,
): void {
  const previous = turnInputValidators.get(context);
  turnInputValidators.set(
    context,
    previous
      ? async (messages) => {
        await previous(messages);
        await validate(messages);
      }
      : validate,
  );
}

/** Resolve the post-middleware input validator registered for a turn, if any. */
export function getTurnInputValidator(context: AgentContext): TurnInputValidator | undefined {
  return turnInputValidators.get(context);
}

/**
 * Register a cross-turn conversation validator for a turn, composing with any
 * validator an earlier middleware registered on the same context.
 */
export function registerTurnMessageValidator(
  context: AgentContext,
  validate: TurnMessageValidator,
): void {
  const previous = turnMessageValidators.get(context);
  turnMessageValidators.set(
    context,
    previous
      ? async (history, turnInput) => {
        await previous(history, turnInput);
        await validate(history, turnInput);
      }
      : validate,
  );
}

/** Resolve the cross-turn conversation validator registered for a turn, if any. */
export function getTurnMessageValidator(context: AgentContext): TurnMessageValidator | undefined {
  return turnMessageValidators.get(context);
}

/** Register validation for provider assemblies newly exposed by memory rewriting. */
export function registerTurnMessageProjectionValidator(
  context: AgentContext,
  validate: TurnMessageProjectionValidator,
): void {
  const previous = turnMessageProjectionValidators.get(context);
  turnMessageProjectionValidators.set(
    context,
    previous
      ? async (messages, previousMessages) => {
        await previous(messages, previousMessages);
        await validate(messages, previousMessages);
      }
      : validate,
  );
}

/** Resolve memory-projection validation registered for a turn, if any. */
export function getTurnMessageProjectionValidator(
  context: AgentContext,
): TurnMessageProjectionValidator | undefined {
  return turnMessageProjectionValidators.get(context);
}

/** Register validation for the exact provider-bound system assembly. */
export function registerTurnProviderRequestValidator(
  context: AgentContext,
  validate: TurnProviderRequestValidator,
): void {
  const previous = turnProviderRequestValidators.get(context);
  turnProviderRequestValidators.set(
    context,
    previous
      ? async (providerSystem, messages) => {
        await previous(providerSystem, messages);
        await validate(providerSystem, messages);
      }
      : validate,
  );
}

/** Resolve provider-request validation registered for a turn, if any. */
export function getTurnProviderRequestValidator(
  context: AgentContext,
): TurnProviderRequestValidator | undefined {
  return turnProviderRequestValidators.get(context);
}
