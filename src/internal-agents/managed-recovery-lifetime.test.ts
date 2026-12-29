import { AsyncLocalStorage } from "node:async_hooks";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { startManagedRecoveryLifetime } from "./managed-recovery-lifetime.ts";
import type { RecoverySessionOwner } from "./recovery-session-owner.ts";

describe("managed recovery lifetime", () => {
  it("renews its lease after project code replaces the ambient context lookup", async () => {
    let renewals = 0;
    let aborts = 0;
    const owner = {
      assertCurrentOwnership: () => {
        renewals++;
        return Promise.resolve({ leaseRemainingMs: 60_000 });
      },
    } as unknown as RecoverySessionOwner;
    const lifetime = await startManagedRecoveryLifetime(owner, () => aborts++);
    const original = AsyncLocalStorage.prototype.getStore;
    try {
      AsyncLocalStorage.prototype.getStore = () => {
        throw new Error("project replaced getStore");
      };
      await lifetime.assertCurrent();
      assertEquals(renewals, 2);
      assertEquals(aborts, 0);
    } finally {
      AsyncLocalStorage.prototype.getStore = original;
      lifetime.stop();
    }
  });
});
