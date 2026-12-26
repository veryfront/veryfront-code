/**
 * The credit limit a gateway insufficient-credits problem names.
 *
 * A dependency-free leaf on purpose. The kind is a wire contract shared by the
 * provider error parser, the AG-UI RunError emitter and the chat decoder, and
 * `src/chat/ag-ui.ts` is a client bundle entry: importing these values from
 * `provider-errors.ts` would drag the provider HTTP loader -- and through it
 * `node:async_hooks` -- into the client graph (the #3661 hydration crash).
 */

/** The credit limits a gateway insufficient-credits problem can name. */
export const CREDIT_LIMIT_KINDS = ["account_balance", "agent_run", "provider_spend"] as const;

/** A credit limit kind named by the gateway's insufficient-credits problem. */
export type CreditLimitKind = typeof CREDIT_LIMIT_KINDS[number];

/** The limit on an INSUFFICIENT_CREDITS or AI_PROVIDER_SPEND_LIMIT_EXCEEDED error. */
export interface CreditLimit {
  kind: CreditLimitKind;
}

/** Whether a value is one of the three registered credit limit kinds. */
export function isCreditLimitKind(value: unknown): value is CreditLimitKind {
  return typeof value === "string" && (CREDIT_LIMIT_KINDS as readonly string[]).includes(value);
}
