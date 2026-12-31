import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import type { WebSocketConnection } from "#veryfront/platform/adapters/base.ts";
import {
  addClient,
  clearAll,
  getClientCount,
  getOpenSockets,
  removeClient,
} from "./hmr-client-manager.ts";
import { getPingIntervalMs, startPingInterval, stopPingInterval } from "./hmr-ping-keepalive.ts";

function connect(
  id: string,
  projectSlug: string,
  send: WebSocketConnection["send"],
  readyState: number = WebSocket.OPEN,
) {
  const socket = { readyState, send, close() {}, addEventListener() {}, removeEventListener() {} };
  addClient({ id, projectSlug, socket, connectedAt: Date.now(), lastActivity: Date.now() });
  return socket;
}

describe("HMR clients", () => {
  it("filters open sockets by project and removes disconnected clients", () => {
    try {
      const active = connect("one", "app", () => {});
      connect("two", "app", () => {}, WebSocket.CLOSED);
      connect("three", "other", () => {});
      assertEquals(getOpenSockets("app"), [active]);
      removeClient("one");
      assertEquals(getOpenSockets("app"), []);
      assertEquals(getClientCount(), 2);
    } finally {
      clearAll();
    }
  });

  it("runs one ping timer, keeps sending after a socket failure and stops cleanly", () => {
    using time = new FakeTime();
    const messages: string[] = [];
    try {
      connect("one", "app", () => {
        throw new Error("socket closed");
      });
      connect("two", "other", (data) => messages.push(JSON.parse(String(data)).type));
      startPingInterval();
      startPingInterval();
      time.tick(getPingIntervalMs());
      assertEquals(messages, ["ping"]);
      stopPingInterval();
      time.tick(getPingIntervalMs());
      assertEquals(messages, ["ping"]);
    } finally {
      stopPingInterval();
      clearAll();
    }
  });
});
