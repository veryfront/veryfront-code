import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  clientClosedRequestResponse,
  createClientDisconnectedError,
  isClientDisconnectedError,
} from "./client-disconnect.ts";

describe("client disconnect", () => {
  it("recognizes only errors the transport created", () => {
    const error = createClientDisconnectedError();
    assertEquals(error.name, "AbortError");
    assertEquals(isClientDisconnectedError(error), true);
    assertEquals(
      isClientDisconnectedError(new DOMException("HTTP client disconnected", "AbortError")),
      false,
    );
  });

  it("rejects non-objects and reads nothing from proxies", () => {
    assertEquals(isClientDisconnectedError(undefined), false);
    assertEquals(isClientDisconnectedError(null), false);
    assertEquals(isClientDisconnectedError("HTTP client disconnected"), false);
    let trapped = false;
    const proxy = new Proxy({}, {
      get() {
        trapped = true;
        return undefined;
      },
      getPrototypeOf() {
        trapped = true;
        return null;
      },
    });
    assertEquals(isClientDisconnectedError(proxy), false);
    assertEquals(trapped, false);
  });

  it("answers 499 with no body", async () => {
    const response = clientClosedRequestResponse();
    assertEquals(response.status, 499);
    assertEquals(await response.text(), "");
  });
});
