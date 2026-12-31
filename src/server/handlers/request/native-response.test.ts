import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { copyNativeResponse } from "./native-response.ts";

describe("copyNativeResponse", () => {
  it("copies native status, headers and body without consulting shadowed getters", async () => {
    const source = new Response("content", {
      status: 201,
      statusText: "Created",
      headers: { "x-example": "one" },
    });
    for (const key of ["status", "statusText", "headers", "body"]) {
      Object.defineProperty(source, key, {
        get() {
          throw new Error("unexpected getter");
        },
      });
    }
    const copy = copyNativeResponse(source);
    assertEquals([copy.status, copy.statusText, copy.headers.get("x-example")], [
      201,
      "Created",
      "one",
    ]);
    assertEquals(await copy.text(), "content");
  });

  it("can omit the body without consuming the original", async () => {
    const source = new Response("original");
    assertEquals(copyNativeResponse(source, null).body, null);
    assertEquals(await source.text(), "original");
  });
});
