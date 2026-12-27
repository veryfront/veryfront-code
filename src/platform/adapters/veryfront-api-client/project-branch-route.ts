import type { VeryfrontAPIOperations } from "./operations.ts";

const selectors = new WeakMap<VeryfrontAPIOperations, () => boolean>();
const apply = Reflect.apply;
const getSelector = WeakMap.prototype.get;
const setSelector = WeakMap.prototype.set;

// Kept off the published operations class. The selector runs again on every
// read because a client can change credentials between reads.
export function registerProjectBranchReader(
  operations: VeryfrontAPIOperations,
  select: () => boolean,
): void {
  apply(setSelector, selectors, [operations, select]);
}

/** Whether this read uses the hosted project credential, which needs the branch files endpoint. */
export function usesProjectBranchRoute(operations: VeryfrontAPIOperations): boolean {
  const select = apply(getSelector, selectors, [operations]) as (() => boolean) | undefined;
  return select?.() ?? false;
}
