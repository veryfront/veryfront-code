import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";

const callerMasking = createPrivateAsyncLocalStorage<boolean>();

/** Whether the running agent masks its streamed answers. */
export function isStreamMasked(): boolean {
  return callerMasking.getStore() === true;
}

/**
 * Run an agent turn with its streaming setting. An agent without one takes over
 * the setting of the agent whose turn it runs in.
 */
export function withStreamMasking<T>(own: boolean | undefined, turn: () => T): T {
  return callerMasking.run(own ?? isStreamMasked(), turn);
}
