import { AsyncLocalStorage } from "node:async_hooks";
import { FakeTime } from "#std/testing/time";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createProjectRunOwnershipMonitor } from "./project-run-ownership-monitor.ts";
describe("project-run live ownership monitor", () => {
  it("keeps observing when project code replaces the ambient context lookup", async () => {
    const time = new FakeTime();
    const original = AsyncLocalStorage.prototype.getStore;
    let calls = 0;
    const monitor = createProjectRunOwnershipMonitor({
      initialExpiresAtMs: Date.now() + 1000,
      executionDeadlineAtMs: Date.now() + 5000,
      ownerSignal: new AbortController().signal,
      observe() {
        calls++;
        AsyncLocalStorage.prototype.getStore = () => {
          throw new Error("project replaced getStore");
        };
        return Promise.resolve({ expiresAtMs: Date.now() + 1000 });
      },
    });
    try {
      for (let tick = 0; tick < 3; tick++) await time.tickAsync(500);
      assertEquals(monitor.signal.aborted, false);
      assertEquals(calls, 3);
    } finally {
      AsyncLocalStorage.prototype.getStore = original;
      await monitor.close();
      time.restore();
    }
  });
  it("continues only on fresh observation and never beyond the execution deadline", async () => {
    const time = new FakeTime();
    const start = Date.now();
    let calls = 0;
    const monitor = createProjectRunOwnershipMonitor({
      initialExpiresAtMs: start + 1000,
      executionDeadlineAtMs: start + 2500,
      ownerSignal: new AbortController().signal,
      observe() {
        calls++;
        return Promise.resolve({ expiresAtMs: Date.now() + 1000 });
      },
    });
    try {
      for (let tick = 0; tick < 3; tick++) {
        await time.tickAsync(500);
        await Promise.resolve();
        await Promise.resolve();
      }
      assertEquals(monitor.signal.aborted, false);
      assertEquals(calls > 0, true);
      await time.tickAsync(1000);
      assertEquals(monitor.signal.aborted, true);
    } finally {
      await monitor.close();
      time.restore();
    }
  });
  it("stops immediately on refusal without waiting for the old expiry", async () => {
    const time = new FakeTime();
    const monitor = createProjectRunOwnershipMonitor({
      initialExpiresAtMs: Date.now() + 1000,
      executionDeadlineAtMs: Date.now() + 5000,
      ownerSignal: new AbortController().signal,
      observe() {
        return Promise.reject(new Error("revoked"));
      },
    });
    try {
      await time.tickAsync(500);
      assertEquals(monitor.signal.aborted, true);
    } finally {
      await monitor.close();
      time.restore();
    }
  });
  it("aborts at proof expiry while retaining stalled raw observation IO through close", async () => {
    const time = new FakeTime(), pending = Promise.withResolvers<{ expiresAtMs: number }>();
    const monitor = createProjectRunOwnershipMonitor({
      initialExpiresAtMs: Date.now() + 1000,
      executionDeadlineAtMs: Date.now() + 5000,
      ownerSignal: new AbortController().signal,
      observe: () => pending.promise,
    });
    try {
      await time.tickAsync(1000);
      assertEquals(monitor.signal.aborted, true);
      let closed = false;
      const closing = monitor.close().then(() => {
        closed = true;
      });
      await Promise.resolve();
      assertEquals(closed, false);
      pending.resolve({ expiresAtMs: Date.now() + 5000 });
      await closing;
      assertEquals(monitor.signal.aborted, true);
    } finally {
      pending.resolve({ expiresAtMs: 0 });
      await monitor.close();
      time.restore();
    }
  });
});
