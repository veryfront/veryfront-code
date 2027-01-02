/** A namespace selected by application code for a set of named values. */
export interface MemorySlotScope {
  readonly type: "user" | "team" | "channel" | "project";
  readonly key: string;
}

/** One named text value in a scope. */
export interface MemorySlot {
  name: string;
  value: string;
}

/** Store named values independently of conversation history. */
export interface MemorySlotProvider {
  read(scope: MemorySlotScope, name: string): Promise<string | undefined>;
  write(scope: MemorySlotScope, slot: MemorySlot): Promise<void>;
  list(scope: MemorySlotScope): Promise<MemorySlot[]>;
  delete(scope: MemorySlotScope, name: string): Promise<void>;
}

/** Recall a scope before inference and optionally select a value after a completed turn. */
export interface MemorySlotsConfig {
  provider: MemorySlotProvider;
  scope: MemorySlotScope;
  /**
   * Select a value from the final user message and the completed reply.
   * Input is empty if the turn ends without a user message.
   * Return undefined to leave the scope unchanged.
   */
  capture?: (
    turn: { input: string; output: string },
  ) => MemorySlot | undefined | Promise<MemorySlot | undefined>;
}

/** Keep slots in this provider instance for reuse across conversations. */
export class InMemorySlotProvider implements MemorySlotProvider {
  readonly #scopes = new Map<string, Map<string, string>>();

  read(scope: MemorySlotScope, name: string): Promise<string | undefined> {
    return Promise.resolve(this.#scopes.get(scopeKey(scope))?.get(name));
  }

  write(scope: MemorySlotScope, { name, value }: MemorySlot): Promise<void> {
    const key = scopeKey(scope);
    const slots = this.#scopes.get(key) ?? new Map<string, string>();
    slots.set(name, value);
    this.#scopes.set(key, slots);
    return Promise.resolve();
  }

  list(scope: MemorySlotScope): Promise<MemorySlot[]> {
    const slots = this.#scopes.get(scopeKey(scope));
    return Promise.resolve(slots ? Array.from(slots, ([name, value]) => ({ name, value })) : []);
  }

  delete(scope: MemorySlotScope, name: string): Promise<void> {
    const key = scopeKey(scope);
    const slots = this.#scopes.get(key);
    slots?.delete(name);
    if (slots?.size === 0) this.#scopes.delete(key);
    return Promise.resolve();
  }
}

function scopeKey(scope: MemorySlotScope): string {
  return JSON.stringify([scope.type, scope.key]);
}
