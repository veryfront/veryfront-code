import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  type ProviderDeadline,
  readProviderDeadline,
  recordProviderDeadline,
} from "./provider-deadline.ts";

describe("provider deadline provenance", () => {
  it("rejects arbitrary strings at the runtime boundary", () => {
    const error = new Error("private");
    recordProviderDeadline(error, "private model identifier" as ProviderDeadline);
    assertEquals(readProviderDeadline(error), undefined);
  });

  it("keeps metadata private and bound to the exact error", () => {
    const error = new Error("private");
    recordProviderDeadline(error, "stream-chunk");
    assertEquals(readProviderDeadline(error), "stream-chunk");
    assertEquals(Object.keys(error), []);
    assertEquals(
      readProviderDeadline(Object.assign(new Error("private"), {
        providerDeadline: "stream-chunk",
      })),
      undefined,
    );
    assertEquals(readProviderDeadline(null), undefined);
  });
});
