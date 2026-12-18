import { AsyncLocalStorage } from "node:async_hooks";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import {
  createDenoServer,
  createDenoServerWithRuntime,
} from "#veryfront/platform/adapters/runtime/deno/http-server.ts";
import {
  __registerLogRecordEmitter,
  __resetLoggerConfigForTests,
  __resetLogRecordEmitterForTests,
  type LogEntry,
  serverLogger,
} from "#veryfront/utils/logger/logger.ts";
import {
  getRequestContext,
  runWithRequestContextAsync,
} from "#veryfront/utils/logger/request-context.ts";
import {
  completeRequestTrackingOnResponseEnd,
  startRequestTracking,
} from "#veryfront/server/runtime-handler/request-lifecycle.ts";

const TEST_ENV_OVERLAY_KEYS = ["__vfTestDenoEnvOverlay", "__vfTestEnvOverlay"] as const;

/**
 * The test runner installs an env overlay whose run() wraps every request
 * handler. Production has no overlay, so create the server without it.
 */
async function createServerWithoutTestEnvOverlay(
  transport: Transport,
  ...args: Parameters<typeof createDenoServer>
): ReturnType<typeof createDenoServer> {
  const globals = globalThis as Record<string, unknown>;
  const saved = TEST_ENV_OVERLAY_KEYS.map((key) => [key, globals[key]] as const);
  for (const key of TEST_ENV_OVERLAY_KEYS) delete globals[key];
  try {
    return transport === "selected"
      ? await createDenoServer(...args)
      : await createDenoServerWithRuntime(
        Deno as unknown as Parameters<typeof createDenoServerWithRuntime>[0],
        ...args,
      );
  } finally {
    for (const [key, value] of saved) {
      if (value !== undefined) globals[key] = value;
    }
  }
}

/**
 * "selected" is the transport the adapter picks for the running Deno version;
 * "native" is `Deno.serve()` itself. Both read the response body after the
 * handler has returned.
 */
type Transport = "selected" | "native";

interface Observation {
  callback: "pull" | "transform" | "flush" | "cancel";
  request: string;
  /** Store entered with run() around the handler. */
  scoped: string | undefined;
  /** Store entered with enterWith() inside the handler. */
  entered: string | undefined;
  /** Request id of the ambient logger context. */
  logger: string | undefined;
}

const scopedStore = new AsyncLocalStorage<string>();
const enteredStore = new AsyncLocalStorage<string>();
const encoder = new TextEncoder();

function requestName(request: Request): string {
  return new URL(request.url).pathname.split("/")[1] ?? "";
}

function own(callback: Observation["callback"], request: string): Observation {
  return { callback, request, scoped: request, entered: request, logger: `${request}-id` };
}

for (const transport of ["selected", "native"] as const) {
  Deno.test({
    name:
      `response body callbacks and request completion run in their own request's context (${transport} transport)`,
    async fn() {
      const originalLogLevel = Deno.env.get("LOG_LEVEL");
      const logs: LogEntry[] = [];
      Deno.env.set("LOG_LEVEL", "DEBUG");
      __resetLoggerConfigForTests();
      __registerLogRecordEmitter((entry) => logs.push(entry));

      const observations: Observation[] = [];
      const canceled = new Map<string, () => void>();
      const firstChunkSent = new Map<string, () => void>();

      const observe = (callback: Observation["callback"], request: string): void => {
        observations.push({
          callback,
          request,
          scoped: scopedStore.getStore(),
          entered: enteredStore.getStore(),
          logger: getRequestContext()?.requestId,
        });
      };

      const server = await createServerWithoutTestEnvOverlay(transport, (request) => {
        const name = requestName(request);
        const endless = new URL(request.url).searchParams.has("endless");
        const requestId = `${name}-id`;
        const context = {
          logger: serverLogger.child({
            requestId,
            domain: `${name}.example.test`,
            project_id: `${name}-project`,
          }),
          requestId,
          projectId: `${name}-project`,
          domain: `${name}.example.test`,
        };

        return scopedStore.run(name, () =>
          runWithRequestContextAsync(context, async () => {
            enteredStore.enterWith(name);
            await Promise.resolve();
            if (new URL(request.url).searchParams.has("import")) {
              // Loading a module on demand, as a request for project code does.
              await import(
                `data:text/javascript,export const nonce=${JSON.stringify(crypto.randomUUID())}`
              );
            }

            let chunks = 0;
            const source = new ReadableStream<Uint8Array>({
              async pull(controller) {
                observe("pull", name);
                // Yield to the event loop so other requests interleave.
                await new Promise((resolve) => setTimeout(resolve, 5));
                if (!endless && chunks === 2) {
                  controller.close();
                  return;
                }
                chunks++;
                controller.enqueue(encoder.encode(`${name}:${chunks};`));
                if (chunks === 1) firstChunkSent.get(name)?.();
              },
              cancel() {
                observe("cancel", name);
                canceled.get(name)?.();
              },
            }, { highWaterMark: 0 });
            const body = endless ? source : source.pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, controller) {
                  observe("transform", name);
                  controller.enqueue(chunk);
                },
                flush() {
                  observe("flush", name);
                },
              }),
            );

            const trackingKey = startRequestTracking(
              requestId,
              `${name}-slug`,
              `/${name}`,
              request.method,
              "preview",
              undefined,
            );
            return completeRequestTrackingOnResponseEnd(
              trackingKey,
              new Response(body, { headers: { "content-type": "text/html" } }),
              false,
            );
          }));
      }, { hostname: "127.0.0.1", port: 0 });

      const origin = `http://127.0.0.1:${server.addr.port}`;
      const completionLines = () =>
        logs.filter((entry) => /^GET \/\w+ 200/.test(entry.message)).map((entry) => {
          // Well-known fields are promoted to the top level of the record.
          const record = entry as unknown as Record<string, unknown>;
          return {
            request: String(record.project_slug).replace(/-slug$/, ""),
            requestId: record.requestId,
            domain: record.domain,
            project_id: record.project_id,
          };
        });
      const ownLine = (request: string) => ({
        request,
        requestId: `${request}-id`,
        domain: `${request}.example.test`,
        project_id: `${request}-project`,
      });
      const sortByRequest = <T extends { request: string }>(items: T[]): T[] =>
        [...items].sort((left, right) => left.request.localeCompare(right.request));

      try {
        // Two requests in sequence, then two overlapping.
        for (const name of ["alpha", "beta"]) {
          const response = await fetch(`${origin}/${name}${name === "alpha" ? "?import" : ""}`);
          assertEquals(await response.text(), `${name}:1;${name}:2;`);
        }
        await Promise.all(["gamma", "delta"].map(async (name) => {
          const response = await fetch(`${origin}/${name}`);
          assertEquals(await response.text(), `${name}:1;${name}:2;`);
        }));

        // A client that goes away mid-body, while another request is streaming.
        const canceledSeen = new Promise<void>((resolve) => canceled.set("epsilon", resolve));
        const firstChunk = new Promise<void>((resolve) => firstChunkSent.set("epsilon", resolve));
        const abort = new AbortController();
        const abandoned = fetch(`${origin}/epsilon?endless`, { signal: abort.signal });
        const other = fetch(`${origin}/zeta`);
        await firstChunk;
        const abandonedResponse = await abandoned;
        abort.abort();
        await abandonedResponse.body?.cancel().catch(() => {});
        assertEquals(await (await other).text(), "zeta:1;zeta:2;");
        await canceledSeen;
        // Completion of the canceled request is recorded after its cancel settles.
        for (let attempt = 0; attempt < 100 && completionLines().length < 6; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        const foreign = observations.filter((seen) =>
          seen.scoped !== seen.request || seen.entered !== seen.request ||
          seen.logger !== `${seen.request}-id`
        );
        assertEquals(foreign, [], "body callbacks saw a context that is not their request's");
        for (const name of ["alpha", "beta", "gamma", "delta", "zeta"]) {
          const seen = observations.filter((entry) => entry.request === name);
          assertEquals(seen, [
            own("pull", name),
            own("transform", name),
            own("pull", name),
            own("transform", name),
            own("pull", name),
            own("flush", name),
          ]);
        }
        assertEquals(
          observations.filter((entry) => entry.request === "epsilon").at(-1),
          own("cancel", "epsilon"),
        );

        assertEquals(
          sortByRequest(completionLines()),
          sortByRequest(["alpha", "beta", "gamma", "delta", "epsilon", "zeta"].map(ownLine)),
        );
      } finally {
        await server.stop();
        if (originalLogLevel === undefined) Deno.env.delete("LOG_LEVEL");
        else Deno.env.set("LOG_LEVEL", originalLogLevel);
        __resetLoggerConfigForTests();
        __resetLogRecordEmitterForTests();
      }
    },
  });

  Deno.test(
    `a response body that no request context was captured for never sees another request's stores (${transport} transport)`,
    async () => {
      const observations: Observation[] = [];
      const server = await createServerWithoutTestEnvOverlay(transport, (request) => {
        const name = requestName(request);
        // Entered for the whole request, before the handler first yields.
        enteredStore.enterWith(name);
        return scopedStore.run(name, async () => {
          if (name === "alpha") {
            await import(
              `data:text/javascript,export const nonce=${JSON.stringify(crypto.randomUUID())}`
            );
          }
          let sent = false;
          return new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                observations.push({
                  callback: "pull",
                  request: name,
                  scoped: scopedStore.getStore(),
                  entered: enteredStore.getStore(),
                  logger: getRequestContext()?.requestId,
                });
                await new Promise((resolve) => setTimeout(resolve, 5));
                if (sent) return controller.close();
                sent = true;
                controller.enqueue(encoder.encode(name));
              },
            }, { highWaterMark: 0 }),
          );
        });
      }, { hostname: "127.0.0.1", port: 0 });

      try {
        const origin = `http://127.0.0.1:${server.addr.port}`;
        for (const name of ["alpha", "beta"]) {
          assertEquals(await (await fetch(`${origin}/${name}`)).text(), name);
        }
        await Promise.all(["gamma", "delta"].map(async (name) => {
          assertEquals(await (await fetch(`${origin}/${name}`)).text(), name);
        }));

        // The body is read in the scope the request was dispatched in: stores
        // entered for the whole request are its own, everything else is empty.
        assertEquals(
          observations,
          observations.map(({ request }) => ({
            callback: "pull" as const,
            request,
            scoped: undefined,
            entered: request,
            logger: undefined,
          })),
        );
        assertEquals(observations.length, 8);
      } finally {
        await server.stop();
      }
    },
  );
}
