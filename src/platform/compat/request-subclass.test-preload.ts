// Match hosts such as Hono that install a subclass before loading framework
// modules. Each guard suite runs in its own subprocess, so no other suite sees
// this replacement.
globalThis.Request = class extends Request {};
await import("../../testing/preload.ts");
