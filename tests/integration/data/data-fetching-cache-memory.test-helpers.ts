import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate } from "node:timers";
import { CacheManager } from "#veryfront/data/data-fetching-cache.ts";

// Run in a separate process with exposed GC, without the test runner's interval
// suppression. Request contexts must become unreachable after rendering ends.
const storage = new AsyncLocalStorage<object>();
const requests: WeakRef<object>[] = [];
const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
if (!gc) throw new Error("This fixture requires exposed garbage collection");

function renderRequests(count: number): void {
  for (let index = 0; index < count; index++) {
    const request = { index, payload: Array.from({ length: 100 }, (_, item) => item) };
    requests.push(new WeakRef(request));
    storage.run(request, () => {
      const cache = new CacheManager();
      cache.set("page", { data: { props: { index } }, timestamp: Date.now() });
    });
  }
}

async function retainedRequests(): Promise<number> {
  // WeakRef targets survive the current job by specification. Cross host task
  // boundaries before collecting, and dereference only after the final GC.
  for (let pass = 0; pass < 3; pass++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    gc!();
  }
  return requests.filter((request) => request.deref() !== undefined).length;
}

renderRequests(16);
const before = await retainedRequests();
renderRequests(512);
const after = await retainedRequests();
console.log(JSON.stringify({ before, after }));
