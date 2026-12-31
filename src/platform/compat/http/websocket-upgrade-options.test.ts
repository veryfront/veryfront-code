import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { resolvePortableWebSocketUpgradeHeaders as resolve } from "./websocket-upgrade-options.ts";

const config = { platform: "test", runtimeName: "Test" };
function request(protocols?: string, upgrade = "websocket"): Request {
  const headers = new Headers({ upgrade });
  if (protocols !== undefined) headers.set("sec-websocket-protocol", protocols);
  return new Request("https://example.test/", { headers });
}
function rejects(run: () => unknown, slug = "invalid-argument"): void {
  const error = assertThrows(run) as Error & { slug: string; context: Record<string, unknown> };
  assertEquals(error.slug, slug);
  assertEquals(error.context.platform, "test");
  assertEquals(error.context.operation, "upgradeWebSocket");
}

describe("portable WebSocket upgrade options", () => {
  it("requires a WebSocket upgrade and selects only an explicitly offered protocol", () => {
    rejects(() => resolve(request(undefined, "h2c"), {}, config));
    assertEquals(
      resolve(request(undefined, "WebSocket"), {}, config).has("sec-websocket-protocol"),
      false,
    );
    assertEquals(
      resolve(request("chat, events"), { protocol: "events" }, config).get(
        "sec-websocket-protocol",
      ),
      "events",
    );
    rejects(() => resolve(request("chat"), { protocol: "other" }, config));
    rejects(() => resolve(request(), { protocol: "chat" }, config));
    for (const protocol of ["", "two words", "chat,events"]) {
      rejects(() => resolve(request("chat"), { protocol }, config));
    }
  });
  it("rejects empty, duplicate or malformed offered protocols even without selection", () => {
    for (const offered of ["", "chat,", "chat, chat", "two words", "chat,,events"]) {
      rejects(() => resolve(request(offered), {}, config));
    }
    assertEquals([...resolve(request("chat, CHAT"), {}, config)], []);
  });
  it("copies application headers without mutating the caller's headers", () => {
    const headers = new Headers({ "x-app": "value" });
    const result = resolve(request("chat"), { headers, protocol: "chat" }, config);
    assertEquals(result.get("x-app"), "value");
    assertEquals(headers.has("sec-websocket-protocol"), false);
    result.set("x-app", "changed");
    assertEquals(headers.get("x-app"), "value");
  });
  it("rejects every transport-managed header case-insensitively", () => {
    for (
      const name of [
        "Connection",
        "Upgrade",
        "Sec-WebSocket-Accept",
        "Sec-WebSocket-Extensions",
        "Sec-WebSocket-Protocol",
      ]
    ) {
      rejects(() => resolve(request(), { headers: { [name]: "value" } }, config));
    }
    rejects(() => resolve(request(), { headers: { "bad name": "value" } }, config));
  });
  it("distinguishes invalid timeout values from unsupported capabilities", () => {
    for (const idleTimeout of [-1, NaN, Infinity, -Infinity]) {
      rejects(() => resolve(request(), { idleTimeout }, config));
    }
    assertEquals([...resolve(request(), { idleTimeout: 0 }, config)], []);
    rejects(() => resolve(request(), { idleTimeout: 1 }, config), "not-supported");
    assertEquals([
      ...resolve(request(), { idleTimeout: 0.5 }, { ...config, supportsNonzeroIdleTimeout: true }),
    ], []);
    rejects(
      () =>
        resolve(request(), { headers: { "x-app": "value" } }, {
          ...config,
          supportsResponseHeaders: false,
        }),
      "not-supported",
    );
    assertEquals([...resolve(request(), {}, { ...config, supportsResponseHeaders: false })], []);
  });
});
