import "#veryfront/schemas/_test-setup.ts";
import { startUpstreamServer } from "#veryfront/testing/upstream-websocket-server.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  connectUpstreamWebSocket,
  resolveUpstreamWebSocketStreamFactory,
  UpstreamWebSocket,
  type UpstreamWebSocketConnection,
  type UpstreamWebSocketStream,
} from "./websocket-client.ts";
import { buildRendererBridgeRequest } from "./websocket-bridge.ts";
import { parseProjectDomain } from "#veryfront/server/utils/domain-parser.ts";

function identityHeaders(): Headers {
  return new Headers({
    "x-token": "vf_proxy_minted_project_token",
    "x-project-slug": "support-agent-agodnc",
    "x-environment": "preview",
  });
}

/**
 * A stream whose readable never produces a frame, so the client's read stays
 * pending until something settles it. `close()` resolves `closed`, which is all
 * a real `WebSocketStream` does: it does not settle a read already awaiting the
 * next frame.
 */
function silentStream(cancel?: () => Promise<void>): {
  stream: UpstreamWebSocketStream;
  readCancelled: () => boolean;
} {
  let cancelled = false;
  let resolveClosed: (info: { closeCode?: number; reason?: string }) => void = () => {};
  const closed = new Promise<{ closeCode?: number; reason?: string }>((resolve) => {
    resolveClosed = resolve;
  });

  const readable = new ReadableStream<string | Uint8Array>({
    cancel() {
      cancelled = true;
      return cancel?.();
    },
  });

  return {
    stream: {
      opened: Promise.resolve({
        readable,
        writable: new WritableStream<string | Uint8Array>(),
      }),
      closed,
      close(closeInfo) {
        resolveClosed(closeInfo ?? {});
      },
    },
    readCancelled: () => cancelled,
  };
}

describe("upstream WebSocket reader retirement", () => {
  it("waits for reader cancellation when the message callback throws", async () => {
    const cancelStarted = Promise.withResolvers<void>();
    const canceled = Promise.withResolvers<void>();
    const streamClosed = Promise.withResolvers<{ closeCode?: number; reason?: string }>();
    const readable = new ReadableStream<string | Uint8Array>({
      start(controller) {
        controller.enqueue("synthetic message");
      },
      cancel() {
        cancelStarted.resolve();
        return canceled.promise;
      },
    });
    const writable = new WritableStream<string | Uint8Array>();
    const stream: UpstreamWebSocketStream = {
      opened: Promise.resolve({ readable, writable }),
      closed: streamClosed.promise,
      close() {
        streamClosed.resolve({});
      },
    };
    const socket = new UpstreamWebSocket("ws://upstream.test/_ws", new Headers(), () => stream);
    const closed = Promise.withResolvers<CloseEvent>();
    let closeCount = 0;
    socket.onmessage = () => {
      throw new Error("synthetic message callback failure");
    };
    socket.onclose = (event) => {
      closeCount++;
      closed.resolve(event);
    };
    try {
      assertEquals(
        await Promise.race([
          cancelStarted.promise.then(() => "cancel"),
          closed.promise.then(() => "close"),
        ]),
        "cancel",
        "a failed message callback must cancel its reader before reporting close",
      );
      assertEquals(socket.readyState, WebSocket.CLOSING);
      assertEquals(closeCount, 0);
    } finally {
      canceled.resolve();
      stream.close();
      await closed.promise;
      await readable.cancel();
    }
    assertEquals((await closed.promise).code, 1006);
    assertEquals(socket.readyState, WebSocket.CLOSED);
    assertEquals(readable.locked, false);
    assertEquals(writable.locked, false);
    assertEquals(closeCount, 1);
  });
});

describe("upstream WebSocket client", () => {
  it("settles stream ownership when the open callback throws", async () => {
    const cancelStarted = Promise.withResolvers<void>();
    const canceled = Promise.withResolvers<void>();
    const { stream } = silentStream(() => {
      cancelStarted.resolve();
      return canceled.promise;
    });
    const socket = new UpstreamWebSocket("ws://upstream.test/_ws", new Headers(), () => stream);
    const errored = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let closeCount = 0;
    socket.onopen = () => {
      throw new Error("synthetic open callback failure");
    };
    socket.onerror = () => errored.resolve();
    socket.onclose = () => {
      closeCount++;
      closed.resolve();
    };
    try {
      await errored.promise;
      await cancelStarted.promise;
      assertEquals(socket.readyState, WebSocket.CLOSING);
      assertEquals(closeCount, 0);
    } finally {
      canceled.resolve();
      stream.close();
    }
    await closed.promise;
    const connection = await stream.opened;
    assertEquals(socket.readyState, WebSocket.CLOSED);
    assertEquals(connection.readable.locked, false);
    assertEquals(connection.writable.locked, false);
    assertEquals(closeCount, 1);
  });

  it("waits for deferred reader cancellation before reporting close", async () => {
    const cancellationStarted = Promise.withResolvers<void>();
    const cancellationFinished = Promise.withResolvers<void>();
    const { stream } = silentStream(() => {
      cancellationStarted.resolve();
      return cancellationFinished.promise;
    });
    const socket = new UpstreamWebSocket("ws://upstream.test/_ws", new Headers(), () => stream);
    await new Promise<void>((resolve) => {
      socket.onopen = () => resolve();
    });
    let closeCount = 0;
    const closed = new Promise<void>((resolve) => {
      socket.onclose = () => {
        closeCount++;
        resolve();
      };
    });
    socket.close(1000, "done");
    await cancellationStarted.promise;
    try {
      assertEquals(
        closeCount,
        0,
        "close cannot claim completion before reader cancellation settles",
      );
    } finally {
      cancellationFinished.resolve();
      await closed;
    }
    assertEquals(closeCount, 1);
    const connection = await stream.opened;
    assertEquals(connection.readable.locked, false);
    assertEquals(connection.writable.locked, false);
  });

  it("waits for cancellation of a late unopened connection before reporting close", async () => {
    const opened = Promise.withResolvers<UpstreamWebSocketConnection>();
    const closed = Promise.withResolvers<{ closeCode?: number; reason?: string }>();
    const cancelStarted = Promise.withResolvers<void>();
    const canceled = Promise.withResolvers<void>();
    const socket = new UpstreamWebSocket("ws://upstream.test/_ws", new Headers(), () => ({
      opened: opened.promise,
      closed: closed.promise,
      close() {
        closed.resolve({ closeCode: 1000 });
      },
    }));
    let openCount = 0;
    let closeCount = 0;
    socket.onopen = () => {
      openCount++;
    };
    const closeEvent = new Promise<void>((resolve) => {
      socket.onclose = () => {
        closeCount++;
        resolve();
      };
    });
    socket.close();
    opened.resolve({
      readable: new ReadableStream<string | Uint8Array>({
        cancel() {
          cancelStarted.resolve();
          return canceled.promise;
        },
      }),
      writable: new WritableStream<string | Uint8Array>(),
    });
    await cancelStarted.promise;
    try {
      assertEquals(closeCount, 0);
      assertEquals(openCount, 0);
    } finally {
      canceled.resolve();
      await closeEvent;
    }
    assertEquals(closeCount, 1);
  });

  it("releases native loopback stream locks before each close event", async () => {
    const server = await startUpstreamServer();
    const nativeFactory = resolveUpstreamWebSocketStreamFactory();
    try {
      for (let attempt = 0; attempt < 32; attempt++) {
        let nativeStream: UpstreamWebSocketStream | undefined;
        const socket = connectUpstreamWebSocket(server.url, new Headers(), (url, init) => {
          nativeStream = nativeFactory(url, init);
          return nativeStream;
        });
        await new Promise<void>((resolve) => {
          socket.onopen = () => resolve();
        });
        const connection = await nativeStream!.opened;
        let locksAtClose: boolean[] = [];
        const closed = new Promise<void>((resolve) => {
          socket.onclose = () => {
            locksAtClose = [connection.readable.locked, connection.writable.locked];
            resolve();
          };
        });
        socket.close(1000, "done");
        await closed;
        assertEquals(locksAtClose, [false, false]);
      }
    } finally {
      await server.close();
    }
  });

  it("settles a pending read when the socket closes", async () => {
    // Regression guard for a leak that surfaced as an intermittent CI failure on
    // unrelated pull requests: closing left `read()` awaiting the next frame, so
    // `--trace-leaks` reported an async operation outliving the test.
    const { stream, readCancelled } = silentStream();
    const socket = new UpstreamWebSocket(
      "ws://upstream.test/_ws",
      identityHeaders(),
      () => stream,
    );

    await new Promise<void>((resolve) => {
      socket.onopen = () => resolve();
    });
    assertEquals(readCancelled(), false, "the read is pending while the socket is open");

    const closed = new Promise<void>((resolve) => {
      socket.onclose = () => resolve();
    });
    socket.close(1000, "done");
    await closed;

    assertEquals(
      readCancelled(),
      true,
      "closing must settle the read, or the operation outlives the connection",
    );
  });

  it("presents the proxy identity headers on the handshake", async () => {
    const server = await startUpstreamServer();
    try {
      const socket = connectUpstreamWebSocket(server.url, identityHeaders());
      const opened = new Promise<void>((resolve) => {
        socket.onopen = () => resolve();
      });
      await opened;

      const seen = await server.seenHeaders;
      assertEquals(seen["x-token"], "vf_proxy_minted_project_token");
      assertEquals(seen["x-project-slug"], "support-agent-agodnc");
      assertEquals(seen["x-environment"], "preview");
      assert(seen["sec-websocket-key"], "the client still performs a real handshake");

      const closed = new Promise<void>((resolve) => {
        socket.onclose = () => resolve();
      });
      socket.close(1000, "done");
      await closed;
    } finally {
      await server.close();
    }
  });

  it("carries a full browser-derived bridge header set through the handshake", async () => {
    // The forwarded set is whatever the browser sent minus hop-by-hop fields,
    // so the handshake must survive cookies, origin and friends riding along.
    const server = await startUpstreamServer();
    try {
      const browserRequest = new Request(
        "https://support-agent-agodnc.preview.veryfront.com/_ws",
        {
          headers: {
            host: "support-agent-agodnc.preview.veryfront.com",
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-version": "13",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-extensions": "permessage-deflate",
            origin: "https://support-agent-agodnc.preview.veryfront.com",
            cookie: "authToken=browser-session",
            "user-agent": "Mozilla/5.0",
            "accept-language": "en-GB",
          },
        },
      );
      const bridge = buildRendererBridgeRequest(
        browserRequest,
        new URL(browserRequest.url),
        {
          token: "vf_proxy_minted_project_token",
          projectSlug: "support-agent-agodnc",
          projectId: "prj_01hzzz",
          environment: "preview",
          contentSourceId: "src_01hzzz",
          host: "support-agent-agodnc.preview.veryfront.com",
          parsedDomain: parseProjectDomain("support-agent-agodnc.preview.veryfront.com"),
          isLocalProject: false,
        },
        `http://${server.url.host}`,
      );

      const socket = connectUpstreamWebSocket(server.url, bridge.headers);
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("the bridge handshake was rejected"));
      });

      const seen = await server.seenHeaders;
      assertEquals(seen["x-token"], "vf_proxy_minted_project_token");
      assertEquals(seen["x-project-slug"], "support-agent-agodnc");

      const closed = new Promise<void>((resolve) => {
        socket.onclose = () => resolve();
      });
      socket.close(1000, "done");
      await closed;
    } finally {
      await server.close();
    }
  });

  it("bridges frames in both directions", async () => {
    const server = await startUpstreamServer();
    try {
      const socket = connectUpstreamWebSocket(server.url, identityHeaders());
      const message = new Promise<string>((resolve) => {
        socket.onmessage = (event) => resolve(String(event.data));
      });
      await new Promise<void>((resolve) => {
        socket.onopen = () => resolve();
      });

      socket.send("ping");
      assertEquals(await message, "echo:ping");

      const closed = new Promise<void>((resolve) => {
        socket.onclose = () => resolve();
      });
      socket.close(1000, "done");
      await closed;
    } finally {
      await server.close();
    }
  });

  it("bridges binary frames byte-for-byte without reordering later frames", async () => {
    const server = await startUpstreamServer();
    try {
      const socket = connectUpstreamWebSocket(server.url, identityHeaders());
      const frames: Array<string | number[]> = [];
      let resolveFrames: () => void = () => {};
      const collected = new Promise<void>((resolve) => {
        resolveFrames = resolve;
      });
      socket.onmessage = (event) => {
        const { data } = event;
        frames.push(typeof data === "string" ? data : Array.from(data));
        if (frames.length === 3) resolveFrames();
      };
      // Bound the handshake wait too: if connection setup regresses and the
      // socket errors or closes without ever opening, an unbounded `onopen`
      // await would wedge the worker before the frame timeout below is armed.
      let openTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          socket.onopen = () => resolve();
          socket.onerror = () => reject(new Error("the upstream handshake errored before opening"));
          socket.onclose = (event) =>
            reject(new Error(`the upstream socket closed before opening (code ${event.code})`));
          openTimer = setTimeout(
            () => reject(new Error("timed out waiting for the upstream handshake to open")),
            5_000,
          );
        });
      } finally {
        if (openTimer !== undefined) clearTimeout(openTimer);
        socket.onerror = null;
        socket.onclose = null;
      }

      const buffer = new Uint8Array([1, 2, 3, 4, 5]);
      socket.send(buffer.subarray(2));
      socket.send(new Blob([new Uint8Array([9, 8])]));
      socket.send("after-blob");
      // Bound the wait: if the bridge drops or misorders a frame, `collected`
      // never settles, and an unbounded await would wedge the test worker
      // instead of failing. The timer is always cleared so the bounded wait
      // does not itself leak an op.
      let frameTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          collected,
          new Promise<void>((_, reject) => {
            frameTimer = setTimeout(
              () =>
                reject(
                  new Error(
                    `timed out waiting for 3 forwarded frames; received ${frames.length}`,
                  ),
                ),
              5_000,
            );
          }),
        ]);
      } finally {
        if (frameTimer !== undefined) clearTimeout(frameTimer);
      }

      assertEquals(
        frames[0],
        [3, 4, 5],
        "a view with a non-zero byteOffset must forward only its own bytes",
      );
      assertEquals(frames[1], [9, 8], "a Blob frame must forward exactly its own bytes");
      assertEquals(
        frames[2],
        "echo:after-blob",
        "an awaited Blob conversion must not reorder later frames",
      );

      // Bound the teardown wait the same way as the waits above: a close
      // handshake that never completes would wedge the worker after the
      // assertions already passed.
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const closed = new Promise<void>((resolve, reject) => {
          socket.onclose = () => resolve();
          socket.onerror = (event) => {
            const message = event instanceof ErrorEvent && event.message
              ? `: ${event.message}`
              : "";
            reject(new Error(`the upstream socket errored during teardown${message}`));
          };
          closeTimer = setTimeout(
            () => reject(new Error("timed out waiting for the upstream socket to close")),
            5_000,
          );
        });
        socket.close(1000, "done");
        await closed;
      } finally {
        if (closeTimer !== undefined) clearTimeout(closeTimer);
      }
    } finally {
      await server.close();
    }
  });

  it("surfaces a rejected handshake as an error and a close", async () => {
    // Exactly what production sees today when the renderer answers 502.
    const server = await startUpstreamServer({ rejectWith: 502 });
    try {
      const socket = connectUpstreamWebSocket(server.url, new Headers());
      const events: string[] = [];
      const settled = new Promise<void>((resolve) => {
        socket.onerror = () => events.push("error");
        socket.onclose = () => {
          events.push("close");
          resolve();
        };
      });
      await settled;

      assertEquals(events, ["error", "close"]);
      assertEquals(socket.readyState, WebSocket.CLOSED);
    } finally {
      await server.close();
    }
  });

  it("never falls back to a headerless socket when WebSocketStream is missing", () => {
    const scope = globalThis as { WebSocketStream?: unknown };
    const original = scope.WebSocketStream;
    delete scope.WebSocketStream;
    try {
      assertThrows(
        () => resolveUpstreamWebSocketStreamFactory(),
        TypeError,
        "WebSocketStream is unavailable",
      );
    } finally {
      if (original !== undefined) scope.WebSocketStream = original;
    }
  });

  it("tears the stream down when the close code is rejected by the client API", () => {
    const closeCalls: (undefined | { closeCode?: number; reason?: string })[] = [];
    const stream: UpstreamWebSocketStream = {
      opened: new Promise(() => {}),
      closed: new Promise(() => {}),
      close(closeInfo) {
        closeCalls.push(closeInfo);
        if (closeInfo) throw new TypeError("The close code must be 1000 or 3000-4999");
      },
    };

    const socket = new UpstreamWebSocket("ws://renderer/_ws", new Headers(), () => stream);
    socket.close(1011, "Server connection error");

    assertEquals(closeCalls.length, 2);
    assertEquals(closeCalls[0], { closeCode: 1011, reason: "Server connection error" });
    assertEquals(closeCalls[1], undefined);
    assertEquals(socket.readyState, WebSocket.CLOSING);
  });

  it("reports an already-closed local close write as abnormal without an error event", async () => {
    const closed = Promise.withResolvers<{ closeCode?: number; reason?: string }>();
    const stream: UpstreamWebSocketStream = {
      opened: Promise.resolve({
        readable: new ReadableStream<string | Uint8Array>(),
        writable: new WritableStream<string | Uint8Array>(),
      }),
      closed: closed.promise,
      close() {
        closed.reject(new DOMException("Connection is closed", "WebSocketError"));
      },
    };
    const socket = new UpstreamWebSocket("ws://renderer/_ws", new Headers(), () => stream);
    await new Promise<void>((resolve) => {
      socket.onopen = () => resolve();
    });
    let errorCount = 0;
    const closeEvent = new Promise<CloseEvent>((resolve) => {
      socket.onerror = () => {
        errorCount++;
      };
      socket.onclose = (event) => resolve(event);
    });

    socket.close(1000, "done");

    const event = await closeEvent;
    assertEquals(errorCount, 0);
    assertEquals(event.code, 1006);
    assertEquals(event.reason, "Connection is closed");
    assertEquals(event.wasClean, false);
    assertEquals(socket.readyState, WebSocket.CLOSED);
  });

  for (
    const { name, close, code, reason } of [
      {
        name: "with a code and reason",
        close: (socket: UpstreamWebSocket) => socket.close(1000, "done"),
        code: 1000,
        reason: "done",
      },
      {
        name: "without a code",
        close: (socket: UpstreamWebSocket) => socket.close(),
        code: 1005,
        reason: "",
      },
    ]
  ) {
    it(`reports a local close ${name} as clean when Deno surfaces the echo as an error`, async () => {
      // Deno's WebSocketStream reads again once a local close is sent. When that
      // read races the peer's echoed close frame, `closed` rejects with a
      // WebSocketError whose message is the echoed reason (empty for a close
      // without a code) and whose closeCode is null, and the readable errors
      // with the same value.
      const closed = Promise.withResolvers<{ closeCode?: number; reason?: string }>();
      let readableController: ReadableStreamDefaultController<string | Uint8Array> | undefined;
      const stream: UpstreamWebSocketStream = {
        opened: Promise.resolve({
          readable: new ReadableStream<string | Uint8Array>({
            start(controller) {
              readableController = controller;
            },
          }),
          writable: new WritableStream<string | Uint8Array>(),
        }),
        closed: closed.promise,
        close(closeInfo) {
          const error = new DOMException(closeInfo?.reason ?? "", "WebSocketError");
          closed.reject(error);
          readableController?.error(error);
        },
      };
      const socket = new UpstreamWebSocket("ws://renderer/_ws", new Headers(), () => stream);
      await new Promise<void>((resolve) => {
        socket.onopen = () => resolve();
      });
      const events: string[] = [];
      const closeEvent = new Promise<CloseEvent>((resolve) => {
        socket.onerror = (event) => {
          events.push(event instanceof ErrorEvent ? `error:${event.message}` : "error");
        };
        socket.onclose = (event) => resolve(event);
      });

      close(socket);

      const event = await closeEvent;
      assertEquals(events, []);
      assertEquals(event.code, code);
      assertEquals(event.reason, reason);
      assertEquals(event.wasClean, true);
      assertEquals(socket.readyState, WebSocket.CLOSED);
    });
  }

  it("preserves genuine upstream failures after local close", async () => {
    const closed = Promise.withResolvers<{ closeCode?: number; reason?: string }>();
    const stream: UpstreamWebSocketStream = {
      opened: Promise.resolve({
        readable: new ReadableStream<string | Uint8Array>(),
        writable: new WritableStream<string | Uint8Array>(),
      }),
      closed: closed.promise,
      close() {
        closed.reject(new DOMException("Unexpected EOF", "WebSocketError"));
      },
    };
    const socket = new UpstreamWebSocket("ws://renderer/_ws", new Headers(), () => stream);
    await new Promise<void>((resolve) => {
      socket.onopen = () => resolve();
    });
    const events: string[] = [];
    const closeEvent = new Promise<CloseEvent>((resolve) => {
      socket.onerror = (event) => {
        events.push(event instanceof ErrorEvent ? `error:${event.message}` : "error");
      };
      socket.onclose = (event) => resolve(event);
    });

    socket.close(1000, "done");

    const event = await closeEvent;
    assertEquals(events, ["error:Unexpected EOF"]);
    assertEquals(event.code, 1006);
    assertEquals(event.reason, "Unexpected EOF");
    assertEquals(event.wasClean, false);
    assertEquals(socket.readyState, WebSocket.CLOSED);
  });

  it("discards an upstream connection that arrives after close", async () => {
    let admit: (connection: UpstreamWebSocketConnection) => void = () => {};
    const opened = new Promise<UpstreamWebSocketConnection>((resolve) => {
      admit = resolve;
    });
    const stream: UpstreamWebSocketStream = {
      opened,
      closed: new Promise(() => {}),
      close() {},
    };
    let opens = 0;
    let cancels = 0;

    const socket = new UpstreamWebSocket("ws://renderer/_ws", new Headers(), () => stream);
    socket.onopen = () => {
      opens++;
    };
    socket.close(1000, "done");

    const writable = new WritableStream<string | Uint8Array>();
    admit({
      readable: new ReadableStream<string | Uint8Array>({
        cancel() {
          cancels++;
        },
      }),
      writable,
    });
    await opened;
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();

    assertEquals(opens, 0, "a connection inherited after close must not fire onopen");
    assertEquals(
      socket.readyState,
      WebSocket.CLOSING,
      "readyState must never move backwards from CLOSING to OPEN",
    );
    assertEquals(
      cancels,
      1,
      "the inherited readable must be cancelled so the renderer connection is not leaked",
    );
    assertEquals(
      writable.locked,
      false,
      "a discarded connection must not take a writer on the inherited writable",
    );
  });

  it("passes the headers straight through to the stream factory", () => {
    let seen: [string, string][] = [];
    const stream: UpstreamWebSocketStream = {
      opened: new Promise(() => {}),
      closed: new Promise(() => {}),
      close() {},
    };

    new UpstreamWebSocket("ws://renderer/_ws", identityHeaders(), (_url, init) => {
      seen = init.headers;
      return stream;
    });

    assert(
      seen.some(([name, value]) => name === "x-token" && value === "vf_proxy_minted_project_token"),
      `expected the upstream token header, got ${JSON.stringify(seen)}`,
    );
  });
});
