import type { VeryfrontApiClient } from "./client.ts";
import type { VeryfrontAPIOperations } from "./operations.ts";

type BranchReader = Pick<VeryfrontApiClient, "listAllFiles"> | VeryfrontAPIOperations;
const selectors = new WeakMap<BranchReader, () => boolean>();
const apply = Reflect.apply;
const getSelector = WeakMap.prototype.get;
const setSelector = WeakMap.prototype.set;

// The filesystem and transport need the same request-time decision. Keep it
// off the published operations class and evaluate it again when credentials change.
export function registerProjectBranchReader(
  client: VeryfrontApiClient,
  operations: VeryfrontAPIOperations,
  select: () => boolean,
): void {
  apply(setSelector, selectors, [client, select]);
  apply(setSelector, selectors, [operations, select]);
}

/** The project branch route omits checksums, so it cannot reuse source contents. */
export function usesProjectBranchRoute(reader: BranchReader): boolean {
  const select = apply(getSelector, selectors, [reader]) as (() => boolean) | undefined;
  return select?.() ?? false;
}
