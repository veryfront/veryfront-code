import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createIncomingRequest,
  incomingRequestUrl,
  NODE_WEBSOCKET_UPGRADE_ID_HEADER,
} from "./incoming-request.ts";

describe("Node incoming request", () => {
  for (const target of ["http://proxy.test/api/items?q=1", "https://proxy.test/api/items?q=1"]) {
    it(`round trips an additional request target (${target.split(":")[0]})`, () => {
      const req = {
        url: target,
        httpVersionMajor: 1,
        headers: { host: "example.test" },
      } as unknown as import("node:http").IncomingMessage;
      assertEquals(incomingRequestUrl(req, "localhost"), "http://example.test/api/items?q=1");
    });
  }

  for (const version of [1, 2]) {
    it(`round trips an HTTP/${version} request target`, () => {
      const req = {
        url: "//catalog/items?q=1",
        httpVersionMajor: version,
        headers: version === 1 ? { host: "example.test" } : { ":authority": "example.test" },
      } as unknown as import("node:http").IncomingMessage;
      assertEquals(incomingRequestUrl(req, "localhost"), "http://example.test//catalog/items?q=1");
    });
  }

  it("uses HTTP/2 authority, omits pseudo-headers and preserves repeated fields", () => {
    const req = {
      url: "/example",
      httpVersionMajor: 2,
      headers: {
        ":scheme": "https",
        ":authority": "example.test",
        ":path": "/example",
        host: "other.test",
        "x-example": ["one", "two"],
        "set-cookie": ["a=1", "b=2"],
      },
    } as unknown as import("node:http2").Http2ServerRequest;
    const request = createIncomingRequest(req, incomingRequestUrl(req, "localhost"), "GET");
    assertEquals(request.url, "https://example.test/example");
    assertEquals(request.headers.get("host"), "example.test");
    assertEquals(request.headers.get("x-example"), "one, two");
    assertEquals(request.headers.getSetCookie(), ["a=1", "b=2"]);
    assertEquals([...request.headers.keys()].some((key) => key.startsWith(":")), false);
  });

  it("uses the transport upgrade ID and keeps the first value of repeated upgrade fields", () => {
    const req = {
      headers: {
        [NODE_WEBSOCKET_UPGRADE_ID_HEADER]: "input",
        "x-example": ["one", "two"],
      },
    } as unknown as import("node:http").IncomingMessage;
    const controller = new AbortController();
    const request = createIncomingRequest(
      req,
      incomingRequestUrl(req, "localhost"),
      "GET",
      controller.signal,
      "transport",
    );
    assertEquals(request.headers.get(NODE_WEBSOCKET_UPGRADE_ID_HEADER), "transport");
    assertEquals(request.headers.get("x-example"), "one");
    controller.abort();
    assertEquals(request.signal.aborted, true);
  });
});
