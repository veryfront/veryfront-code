/// <reference lib="deno.worker" />

// The real worker registers its message handler during module evaluation.
// Acquire the shared lock before the event loop can dispatch the first build.
// Deno releases it when it drops the worker's resources after coverage.
import "../../src/routing/api/module-loader/source-analysis-worker-entry.ts";

const lock = new URL(import.meta.url).searchParams.get("lock");
if (!lock) throw new Error("Missing analysis worker lifetime lock");
const lifetime = Deno.openSync(lock);
lifetime.lockSync();
