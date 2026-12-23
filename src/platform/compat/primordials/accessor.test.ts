import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  captureInheritedGetter,
  primordialPrototypeChain,
  resolveInheritedGetter,
} from "./accessor.ts";

describe("platform/compat/primordials/accessor", () => {
  it("walks to the prototype that owns the accessor, Object.prototype excluded", () => {
    class Subclassed extends Request {}
    const chain = primordialPrototypeChain(Subclassed.prototype);

    assertEquals(chain[0], Subclassed.prototype);
    assertEquals(chain[1], Request.prototype);
    assertEquals(chain.includes(Object.prototype), false);
    // The own descriptor a capture used to read is absent one hop down.
    assertEquals(Object.getOwnPropertyDescriptor(Subclassed.prototype, "headers"), undefined);
    assertEquals(
      resolveInheritedGetter(Subclassed.prototype, "headers"),
      Object.getOwnPropertyDescriptor(Request.prototype, "headers")!.get,
    );
  });

  it("reads through the resolved getter", () => {
    class Subclassed extends Request {}
    const readHeaders = captureInheritedGetter<Headers>(
      Subclassed.prototype,
      "headers",
      "Request",
    );
    const request = new Subclassed("https://api.example.test/", {
      headers: { "x-probe": "1" },
    });

    assertEquals(readHeaders(request).get("x-probe"), "1");
  });

  it("stops at a data property that shadows the accessor", () => {
    // What a read would reach is the data property, so the accessor below it
    // is not the member a caller would be reading.
    const shadowed = Object.create(Request.prototype, {
      headers: { value: new Headers(), configurable: true },
    });

    assertEquals(resolveInheritedGetter(shadowed, "headers"), undefined);
  });

  it("ignores a `get` planted on Object.prototype for a data descriptor", () => {
    // A descriptor object inherits from Object.prototype, so a data
    // property's missing `get` would otherwise read the planted one.
    const shadowed = Object.create(Request.prototype, {
      headers: { value: new Headers(), configurable: true },
    });
    let seen = false;
    Object.defineProperty(Object.prototype, "get", {
      configurable: true,
      get() {
        seen = true;
        return () => new Headers();
      },
    });
    try {
      assertEquals(resolveInheritedGetter(shadowed, "headers"), undefined);
    } finally {
      delete (Object.prototype as Record<string, unknown>)["get"];
    }
    assertEquals(seen, false);
  });

  it("resolves at load but refuses at the call when nothing in the chain has it", () => {
    // A polyfill that exposes the member as an instance field: the capture
    // must not throw while the module loads, because that fails the whole
    // importing graph, but the read itself has nothing safe to go through.
    class FieldHeaders {
      readonly headers = new Headers();
    }
    const readHeaders = captureInheritedGetter<Headers>(
      FieldHeaders.prototype,
      "headers",
      "Request",
    );

    assertThrows(
      () => readHeaders(new FieldHeaders()),
      TypeError,
      "no headers accessor on its prototype chain",
    );
  });

  it("walks a null-prototype object without reaching Object.prototype", () => {
    assertEquals(primordialPrototypeChain(Object.create(null)).length, 1);
    assertEquals(resolveInheritedGetter(Object.create(null), "headers"), undefined);
  });
});
