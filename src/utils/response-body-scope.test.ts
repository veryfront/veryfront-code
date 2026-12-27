import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { holdResponseBodyScopes, withResponseBodyScope } from "./response-body-scope.ts";

describe("utils/response-body-scope", () => {
  it("releases before returning when no response body holds the scope", async () => {
    const events: string[] = [];
    const result = await withResponseBodyScope(
      () => {
        events.push("run");
        return "done";
      },
      () => {
        events.push("release");
      },
    );
    events.push("returned");

    assertEquals(result, "done");
    assertEquals(events, ["run", "release", "returned"]);
  });

  it("returns at once and releases every enclosing scope when the body ends", async () => {
    const body = Promise.withResolvers<void>();
    const outer = Promise.withResolvers<void>();
    const inner = Promise.withResolvers<void>();
    const events: string[] = [];

    const result = await withResponseBodyScope(
      () =>
        withResponseBodyScope(() => {
          holdResponseBodyScopes(body.promise);
          return "head";
        }, () => {
          events.push("inner");
          inner.resolve();
        }),
      () => {
        events.push("outer");
        outer.resolve();
      },
    );

    assertEquals(result, "head");
    assertEquals(events, [], "the scopes stay open while the body is open");
    // A body that fails ends the scopes as well.
    body.reject(new Error("body failed"));
    await Promise.all([inner.promise, outer.promise]);
    assertEquals(events.toSorted(), ["inner", "outer"]);
  });

  it("releases when the scoped work fails", async () => {
    let released = false;
    const failure = await withResponseBodyScope(
      () => Promise.reject(new Error("failed")),
      () => {
        released = true;
      },
    ).catch((error) => error);

    assertEquals(failure instanceof Error, true);
    assertEquals(released, true);
  });
});
