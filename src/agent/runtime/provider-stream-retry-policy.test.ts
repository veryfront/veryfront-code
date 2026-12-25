import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  MAX_RUNTIME_PROVIDER_STREAM_RETRY_DELAY_MS,
  resolveRuntimeProviderStreamRetryDelayMs,
} from "./provider-stream-retry-policy.ts";

describe("runtime provider stream retry delay", () => {
  it("replays at once when the provider gave no usable hint", () => {
    for (const hint of [undefined, null, "250", Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      assertEquals(resolveRuntimeProviderStreamRetryDelayMs(hint), 0, String(hint));
    }
  });

  it("waits for the provider hint", () => {
    assertEquals(resolveRuntimeProviderStreamRetryDelayMs(0), 0);
    assertEquals(resolveRuntimeProviderStreamRetryDelayMs(1_200), 1_200);
    assertEquals(resolveRuntimeProviderStreamRetryDelayMs(12.4), 13);
  });

  it("caps a long hint so the replay stays inside the stream watchdog headroom", () => {
    assertEquals(
      resolveRuntimeProviderStreamRetryDelayMs(60_000),
      MAX_RUNTIME_PROVIDER_STREAM_RETRY_DELAY_MS,
    );
  });

  it("takes at most half of the silence the outer watchdog still allows", () => {
    assertEquals(resolveRuntimeProviderStreamRetryDelayMs(5_000, 3_000), 1_500);
    assertEquals(resolveRuntimeProviderStreamRetryDelayMs(5_000, 150_000), 5_000);
    assertEquals(resolveRuntimeProviderStreamRetryDelayMs(100, 3_000), 100);
    assertEquals(resolveRuntimeProviderStreamRetryDelayMs(5_000, 0), 0);
    assertEquals(resolveRuntimeProviderStreamRetryDelayMs(5_000, -10), 0);
  });
});
