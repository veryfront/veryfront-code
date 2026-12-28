import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { PERMISSION_DENIED, SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE } from "#veryfront/errors";
import { createSourceSnapshotChangedError } from "#veryfront/errors/source-snapshot-change.ts";
import { HTTP_GATEWAY_TIMEOUT } from "./request-utils.ts";
import { withRequestTimeout } from "./timeout-manager.ts";

import { ControlPlaneRequestError } from "#veryfront/internal-agents/control-plane-auth.ts";
import { InternalAgentRequestBodyTooLargeError } from "#veryfront/internal-agents/request-body.ts";

describe("timeout-manager", () => {
  describe("withRequestTimeout", () => {
    const toolPath = "/api/control-plane/tools/run";

    for (const [configured, budget] of [[900_000, 25_000], [10_000, 10_000]] as const) {
      it(`rejects a late direct tool result after ${budget} ms even if the timer is delayed`, async () => {
        let now = 100;
        let aborted = false;
        const { response, settled } = await withRequestTimeout(
          (signal) => {
            signal.addEventListener("abort", () => {
              aborted = true;
            });
            now += budget;
            return Promise.resolve(new Response("late success"));
          },
          toolPath,
          "POST",
          { timeoutMs: configured, now: () => now, settleResponseBody: true },
        );
        assertEquals(response.status, HTTP_GATEWAY_TIMEOUT);
        assertEquals((await response.json()).timeoutMs, budget);
        assertEquals(aborted, true);
        await settled;
      });
    }

    it("aborts pending tool work but only reports settlement when it finishes", async () => {
      const work = Promise.withResolvers<Response>();
      let signal: AbortSignal | undefined;
      const { response, settled } = await withRequestTimeout(
        (requestSignal) => {
          signal = requestSignal;
          return work.promise;
        },
        toolPath,
        "POST",
        { timeoutMs: 1, settleResponseBody: true },
      );

      assertEquals(response.status, HTTP_GATEWAY_TIMEOUT);
      assertEquals(signal?.aborted, true);
      let finished = false;
      void settled.then(() => {
        finished = true;
      });
      await Promise.resolve();
      assertEquals(finished, false);
      work.resolve(new Response("late"));
      await settled;
      assertEquals(finished, true);
    });

    it("treats a delayed failure as a timeout too", async () => {
      let now = 0;
      const { response, settled } = await withRequestTimeout(
        () => {
          now += 25_000;
          throw new Error("late failure");
        },
        toolPath,
        "POST",
        { now: () => now, timeoutMs: 75_000 },
      );
      assertEquals(response.status, HTTP_GATEWAY_TIMEOUT);
      await settled;
    });

    it("keeps earlier results and does not cap other requests", async () => {
      for (
        const [path, method, elapsed] of [
          [toolPath, "POST", 24_999],
          [toolPath, "GET", 40_000],
          ["/api/control-plane/runs/run/execute", "POST", 40_000],
        ] as const
      ) {
        let now = 100;
        const { response } = await withRequestTimeout(
          () => {
            now += elapsed;
            return Promise.resolve(new Response("ok"));
          },
          path,
          method,
          { timeoutMs: 75_000, now: () => now },
        );
        assertEquals(await response.text(), "ok");
      }
    });

    for (
      const failure of [
        new ControlPlaneRequestError(400, "private exception detail"),
        new ControlPlaneRequestError(401, "private signature detail"),
        new InternalAgentRequestBodyTooLargeError(),
      ]
    ) {
      it(`logs a safe reason when execute ingress refuses ${failure.status}`, async () => {
        const entries: Array<{ level: string; context?: Record<string, unknown> }> = [];
        const unsubscribe = __subscribeLogRecordEmitter((entry) => {
          if (entry.message === "Project run execute refused") entries.push(entry);
        });
        try {
          const { response, error } = await withRequestTimeout(
            async () => {
              throw failure;
            },
            "/api/control-plane/runs/private-run-id/execute",
            "POST",
          );
          assertEquals(response.status, failure.status);
          assertEquals(error, undefined);
          assertEquals(entries.map(({ level, context }) => ({ level, context })), [{
            level: "warn",
            context: {
              reasonCode: failure.status === 413 ? "body_too_large" : "control_plane_rejected",
              phase: "ingress",
              status: failure.status,
            },
          }]);
        } finally {
          unsubscribe();
        }
      });
    }

    it("does not report expected execute ingress rejections as application faults", async () => {
      for (
        const failure of [
          new ControlPlaneRequestError(400, "Invalid project run execute request"),
          new ControlPlaneRequestError(401, "Invalid control-plane signature"),
          new InternalAgentRequestBodyTooLargeError(),
        ]
      ) {
        const { response, error } = await withRequestTimeout(
          async () => {
            throw failure;
          },
          "/api/control-plane/runs/run/execute",
          "POST",
        );
        assertEquals(response.status, failure.status);
        assertEquals(await response.json(), { error: failure.message });
        assertEquals(error, undefined);
      }
    });

    it("keeps typed ingress errors opaque outside execute and ignores arbitrary status", async () => {
      for (
        const [path, method, failure] of [
          ["/other", "POST", new ControlPlaneRequestError(401, "private detail")],
          [
            "/api/control-plane/runs/run/execute",
            "GET",
            new ControlPlaneRequestError(401, "private detail"),
          ],
          [
            "/api/control-plane/runs/run/execute",
            "POST",
            Object.assign(new Error("private detail"), { status: 401 }),
          ],
        ] as const
      ) {
        const { response, error } = await withRequestTimeout(
          async () => {
            throw failure;
          },
          path,
          method,
        );
        assertEquals(response.status, 500);
        assertExists(error);
        assertEquals((await response.text()).includes("private detail"), false);
      }
    });

    it("returns handler response when it completes quickly", async () => {
      const expectedBody = "Hello, World!";
      const handler = async () => new Response(expectedBody);

      const { response, error } = await withRequestTimeout(handler, "/test", "GET");

      assertEquals(error, undefined);
      assertEquals(await response.text(), expectedBody);
    });

    it("returns handler response with status", async () => {
      const handler = async () => new Response("Not Found", { status: 404 });

      const { response } = await withRequestTimeout(handler, "/test", "GET");

      assertEquals(response.status, 404);
    });

    it("returns error wrapper for handler exceptions", async () => {
      const handler = async (): Promise<Response> => {
        throw new Error("Handler failed at /srv/secret/path?token=abc");
      };

      const { response, error } = await withRequestTimeout(handler, "/test", "GET");

      assertEquals(response.status, 500);
      assertExists(error);
      assertEquals(error.message, "Handler failed at /srv/secret/path?token=abc");
      assertEquals(
        response.headers.get("content-type"),
        "text/html; charset=utf-8",
        "unknown exceptions must keep the opaque HTML error page",
      );
      const html = await response.text();
      assertEquals(
        html.includes("Handler failed"),
        false,
        "the internal exception message must never reach the client",
      );
      assertEquals(html.length > 0, true, "the opaque page must still have a body");
    });

    for (const method of ["GET", "HEAD", "POST"]) {
      it(`returns actionable source-change refusals for ${method}`, async () => {
        const changed = createSourceSnapshotChangedError("Private snapshot detail");
        const { response, error } = await withRequestTimeout(
          () => Promise.reject(changed),
          "/test",
          method,
        );
        assertEquals(error, changed);
        assertEquals(response.status, 503);
        assertEquals(response.headers.get("content-type"), "application/problem+json");
        assertEquals(response.headers.get("retry-after"), method === "POST" ? null : "1");
        const problem = await response.json();
        assertEquals(problem.type, `https://veryfront.com/docs/code/guides/errors#${changed.slug}`);
        assertEquals(problem.title, "Source changed during request");
        assertEquals(problem.suggestion, "Wait for source updates to finish, then retry if safe.");
        assertEquals(problem.detail, undefined);
      });
    }

    it("preserves adapter-capability failures under the same error slug", async () => {
      const unavailable = SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE.create({
        detail: "The adapter cannot establish freshness",
      });
      const entries: string[] = [];
      const unsubscribe = __subscribeLogRecordEmitter((entry) => {
        if (entry.message === "Unhandled error in request handler") entries.push(entry.level);
      });
      try {
        const { response, error } = await withRequestTimeout(
          () => Promise.reject(unavailable),
          "/test",
          "GET",
        );
        assertEquals(error, unavailable);
        assertEquals(response.status, 503);
        assertEquals(response.headers.get("retry-after"), null);
        const problem = await response.json();
        assertEquals(problem.title, unavailable.title);
        assertEquals(problem.suggestion, unavailable.suggestion);
        assertEquals(entries, ["error"]);
      } finally {
        unsubscribe();
      }
    });

    it("returns error wrapper when a handler throws before returning a promise", async () => {
      const handler = (): Promise<Response> => {
        throw new Error("Synchronous handler failure");
      };

      const { response, error, settled } = await withRequestTimeout(handler, "/test", "GET");
      await settled;

      assertEquals(response.status, 500);
      assertExists(error);
      assertEquals(error.message, "Synchronous handler failure");
    });

    it("preserves registered env authorization errors at the outer request boundary", async () => {
      const registeredError = PERMISSION_DENIED.create({
        detail: "Project credential is not authorized for the requested environment",
      });
      const handler = async (): Promise<Response> => {
        throw registeredError;
      };

      const { response, error } = await withRequestTimeout(
        handler,
        "/hosted-project",
        "GET",
      );

      assertEquals(error, registeredError);
      assertEquals(response.status, 403);
      assertEquals(response.headers.get("content-type"), "application/problem+json");
      assertEquals(await response.json(), {
        type: "https://veryfront.com/docs/code/guides/errors#permission-denied",
        title: "File/resource permission denied",
        status: 403,
        detail: "Project credential is not authorized for the requested environment",
        instance: "/hosted-project",
        category: "GENERAL",
        suggestion: "Check file permissions and access rights",
      });
    });

    it("aborts the handler signal on timeout and reports settlement separately", async () => {
      let releaseHandler!: () => void;
      let handlerSignal: AbortSignal | undefined;
      const handler = (signal: AbortSignal): Promise<Response> => {
        handlerSignal = signal;
        return new Promise<Response>((resolve) => {
          releaseHandler = () => resolve(new Response("late response"));
        });
      };

      const { response, settled } = await withRequestTimeout(handler, "/test", "GET", {
        timeoutMs: 1,
      });

      assertEquals(response.status, HTTP_GATEWAY_TIMEOUT);
      assertEquals(handlerSignal?.aborted, true);

      let didSettle = false;
      void settled.then(() => {
        didSettle = true;
      });
      await Promise.resolve();
      assertEquals(didSettle, false);

      releaseHandler();
      await settled;
      assertEquals(didSettle, true);
    });

    it("preserves cancellation from the inbound request signal", async () => {
      const parentController = new AbortController();
      let handlerSignal: AbortSignal | undefined;
      const responsePromise = withRequestTimeout(
        (signal) => {
          handlerSignal = signal;
          return Promise.resolve(new Response("ok"));
        },
        "/test",
        "GET",
        { signal: parentController.signal },
      );

      parentController.abort("client disconnected");
      const { response } = await responsePromise;

      assertEquals(response.status, 200);
      assertEquals(handlerSignal?.aborted, true);
      assertEquals(handlerSignal?.reason, "client disconnected");
    });

    it("keeps the drain promise pending until an opted-in response body settles", async () => {
      let release: (() => void) | undefined;
      const responsePromise = withRequestTimeout(
        () =>
          Promise.resolve(
            new Response(
              new ReadableStream({
                pull(controller) {
                  controller.enqueue(new TextEncoder().encode("prefix"));
                  release = () => controller.close();
                },
              }, { highWaterMark: 0 }),
            ),
          ),
        "/hosted",
        "GET",
        { settleResponseBody: true },
      );
      const { response, settled } = await responsePromise;
      const reader = response.body!.getReader();
      await reader.read();
      let didSettle = false;
      void settled.then(() => {
        didSettle = true;
      });
      await Promise.resolve();
      assertEquals(didSettle, false);
      release!();
      await reader.read();
      await settled;
      assertEquals(didSettle, true);
    });

    it("wraps non-Error throws as Error", async () => {
      const handler = async (): Promise<Response> => {
        throw "string error";
      };

      const { response, error } = await withRequestTimeout(handler, "/test", "GET");

      assertEquals(response.status, 500);
      assertExists(error);
      assertEquals(error.message, "string error");
    });
  });

  describe("timeout response format", () => {
    // Test that the timeout response structure matches expected format
    // by verifying the HTTP_GATEWAY_TIMEOUT constant is correct
    it("uses 504 Gateway Timeout status", () => {
      assertEquals(HTTP_GATEWAY_TIMEOUT, 504);
    });
  });
});
